import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_QUEUED_REQUESTS = 32;
export const SCAN_TIMEOUT_MS = 15 * 60_000;

export function expandPath(path: string): string {
  return resolve(
    path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path,
  );
}

export function nativeBinary(): string {
  const override = process.env['PI_CHRONICLES_BIN'];
  if (override) return expandPath(override);
  const name = `native/bin/${process.platform}-${process.arch}/pi-chronicles${process.platform === 'win32' ? '.exe' : ''}`;
  // Pi loads this module from extensions/chronicles/. The standalone daemon
  // loads its compiled copy from dist/extensions/chronicles/. Support both,
  // without requiring PI_CHRONICLES_BIN on normal installs.
  const sourcePath = fileURLToPath(new URL(`../../${name}`, import.meta.url));
  if (existsSync(sourcePath)) return sourcePath;
  return fileURLToPath(new URL(`../../../${name}`, import.meta.url));
}

export interface RpcClient {
  request(op: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  close(timeoutMs?: number): Promise<void>;
}

export class NativeError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = 'NativeError';
    this.code = code;
    this.retryable = retryable;
  }
}

const MUTATIONS = new Set([
  'sync',
  'scan',
  'scan_history',
  '_scan_next',
  '_scan_sync',
  'forget',
  'knowledge_refresh',
  'knowledge_search',
  'shutdown',
]);

export function unacknowledgedMutation(op: string, error: Error): NativeError | undefined {
  if (!MUTATIONS.has(op)) return undefined;
  return new NativeError(
    'OUTCOME_UNKNOWN',
    `Chronicles ${op} may have committed; no acknowledgement received. ${error.message}`,
  );
}

interface Pending {
  id: number;
  op: string;
  pipeError?: NativeError;
  resolve(value: unknown): void;
  reject(error: Error): void;
  dispose(): void;
}

export interface NativeClientOptions {
  indexDir: string;
  binary?: string;
  /** Used by tests and wrappers; these precede --index-dir. */
  binaryArgs?: string[];
  timeoutMs?: number;
}

/** One warm native helper. Requests are serialized; interrupted reads can retry once. */
export class NativeClient implements RpcClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly children = new Set<ChildProcessWithoutNullStreams>();
  private pending: Pending | undefined;
  private sequence = 0;
  private readonly queue = new Set<() => void>();
  private running = false;
  private closing = false;
  private closingPromise: Promise<void> | undefined;
  private exitHookInstalled = false;
  private readonly options: NativeClientOptions;
  private readonly onParentExit = (): void => {
    for (const child of this.children) child.kill('SIGKILL');
  };

  constructor(options: NativeClientOptions) {
    this.options = options;
  }

  private packet(op: string, args: Record<string, unknown>, id: number): string {
    return `${JSON.stringify({ ...args, id, op })}\n`;
  }

  // The history scheduler is the sole caller on its client, with no other frame queued.
  fitsNextFrame(op: string, args: Record<string, unknown>): boolean {
    return Buffer.byteLength(this.packet(op, args, this.sequence + 1)) <= MAX_REQUEST_BYTES;
  }

  request(
    op: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
    dispatchSignal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closing)
      return Promise.reject(new NativeError('CLOSED', 'Chronicles is shutting down.'));
    if (signal?.aborted || dispatchSignal?.aborted)
      return Promise.reject(new NativeError('ABORTED', 'Chronicles request cancelled.'));
    if (this.queue.size + Number(this.running) >= MAX_QUEUED_REQUESTS)
      return Promise.reject(
        new NativeError('BUSY', 'Chronicles request queue is full; retry shortly.'),
      );
    // A disconnect can remove a queued job, but only the operation signal
    // can abort (and retire) a helper after dispatch.
    const waiting =
      signal && dispatchSignal
        ? AbortSignal.any([signal, dispatchSignal])
        : (dispatchSignal ?? signal);
    return new Promise((resolvePromise, reject) => {
      const onAbort = (): void => {
        if (this.queue.delete(start))
          reject(new NativeError('ABORTED', 'Chronicles request cancelled.'));
      };
      const start = (): void => {
        waiting?.removeEventListener('abort', onAbort);
        void this.run(op, args, signal)
          .finally(() => {
            this.running = false;
            this.dispatch();
          })
          .then(resolvePromise, reject);
      };
      this.queue.add(start);
      waiting?.addEventListener('abort', onAbort, { once: true });
      if (!this.running) queueMicrotask(() => this.dispatch());
    });
  }

  private dispatch(): void {
    if (this.running) return;
    const next = this.queue.values().next().value;
    if (!next) return;
    this.queue.delete(next);
    this.running = true;
    next();
  }

  private async run(op: string, args: Record<string, unknown>, signal?: AbortSignal) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.perform(op, args, signal);
      } catch (error) {
        if (
          !(error instanceof NativeError) ||
          !error.retryable ||
          op === '_scan_start' ||
          attempt ||
          this.closing ||
          signal?.aborted
        )
          throw error;
      }
    }
  }

  private async perform(
    op: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.child) {
      if (op === '_scan_next' || op === '_scan_sync')
        throw new NativeError('CURSOR_LOST', 'The native helper holding the scan has exited.');
      // A replacement writer must not race the exit of the previous lock holder.
      if (this.children.size) await this.waitForExits();
    }
    if (this.closing)
      return Promise.reject(new NativeError('CLOSED', 'Chronicles is shutting down.'));
    if (signal?.aborted)
      return Promise.reject(new NativeError('ABORTED', 'Chronicles request cancelled.'));
    const id = ++this.sequence;
    const packet = this.packet(op, args, id);
    const child = this.ensureChild();
    const timeoutMs =
      this.options.timeoutMs ??
      (op === 'scan' || op === 'scan_history' || op === '_scan_start' || op === '_scan_next'
        ? SCAN_TIMEOUT_MS
        : op === 'sync' || op === '_scan_sync'
          ? 120_000
          : 30_000);
    return new Promise((resolvePromise, reject) => {
      const timeout = setTimeout(() => {
        this.fail(
          child,
          this.pending?.pipeError ??
            new NativeError(
              'TIMEOUT',
              `Chronicles ${op} exceeded ${timeoutMs} ms. Source logs remain available for retry.`,
            ),
        );
      }, timeoutMs);
      const onAbort = (): void =>
        this.fail(child, new NativeError('ABORTED', 'Chronicles request cancelled.'));
      this.pending = {
        id,
        op,
        resolve: resolvePromise,
        reject,
        dispose: () => {
          clearTimeout(timeout);
          signal?.removeEventListener('abort', onAbort);
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdin.write(packet, (error) => {
        if (error) this.failPipe(child, error);
      });
      if (signal?.aborted) onAbort();
    });
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const child = spawn(
      this.options.binary ?? nativeBinary(),
      [...(this.options.binaryArgs ?? []), '--index-dir', this.options.indexDir],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    this.child = child;
    this.children.add(child);
    if (!this.exitHookInstalled) {
      process.on('exit', this.onParentExit);
      this.exitHookInstalled = true;
    }
    let buffer = '';
    let stderr = '';
    const decoder = new StringDecoder('utf8');
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      buffer += decoder.write(chunk);
      // The daemon still enforces its unchanged 2 MiB public response limit.
      // Allow just the private done/ready/result wrapper and a wider step id here.
      const limit = MAX_RESPONSE_BYTES + (this.pending?.op.startsWith('_scan_') ? 64 : 0);
      if (Buffer.byteLength(buffer, 'utf8') > limit) {
        this.fail(
          child,
          new NativeError('PROTOCOL', 'Chronicles response exceeded the 2 MiB transport limit.'),
        );
        return;
      }
      for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        try {
          const response = JSON.parse(line) as {
            id?: unknown;
            ok?: unknown;
            result?: unknown;
            error?: { code?: unknown; message?: unknown };
          };
          const pending = this.pending;
          if (!pending || response.id !== pending.id || typeof response.ok !== 'boolean')
            throw new Error('unexpected response id or envelope');
          pending.dispose();
          this.pending = undefined;
          if (response.ok) pending.resolve(response.result);
          else
            pending.reject(
              new NativeError(
                String(response.error?.code ?? 'NATIVE'),
                String(response.error?.message ?? 'Native request failed.'),
              ),
            );
        } catch (error) {
          this.fail(
            child,
            new NativeError(
              'PROTOCOL',
              `Invalid Chronicles response: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
          return;
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8192);
    });
    child.stdin.on('error', (error) => this.failPipe(child, error));
    child.on('error', (error: NodeJS.ErrnoException) => {
      const message =
        error.code === 'ENOENT'
          ? 'Chronicles native binary is missing. Run npm run build:native in the pi-chronicles package, or set PI_CHRONICLES_BIN.'
          : `Cannot start Chronicles: ${error.message}`;
      this.fail(child, new NativeError('SPAWN', message));
    });
    child.on('close', (code, signal) => {
      this.children.delete(child);
      const diagnostic = stderr.trim();
      const pipeError = this.pending?.pipeError;
      this.fail(
        child,
        pipeError && !diagnostic
          ? pipeError
          : new NativeError(
              'EXIT',
              `Chronicles exited (${signal ?? code ?? 'unknown'})${diagnostic ? `: ${diagnostic}` : '.'}`,
              true,
            ),
      );
    });
    return child;
  }

  private failPipe(child: ChildProcessWithoutNullStreams, error: NodeJS.ErrnoException): void {
    if (this.child !== child) return;
    const failure = new NativeError('TRANSPORT', `Chronicles pipe failed: ${error.message}`, true);
    if (error.code === 'EPIPE' && this.pending) {
      // A startup failure can close stdin before stderr drains. The existing
      // request deadline bounds the wait for the child's close event.
      this.pending.pipeError ??= failure;
      return;
    }
    this.fail(child, failure);
  }

  private fail(child: ChildProcessWithoutNullStreams, error: NativeError): void {
    if (this.child !== child) return;
    this.child = undefined;
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      pending.dispose();
      // A spawn failure proves there was no helper to receive the frame.
      pending.reject(
        (error.code === 'SPAWN' ? undefined : unacknowledgedMutation(pending.op, error)) ?? error,
      );
    }
  }

  private waitForExits(): Promise<void[]> {
    return Promise.all(
      [...this.children].map((child) => new Promise<void>((done) => child.once('close', done))),
    );
  }

  close(timeoutMs = 3000): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closing = true;
    this.closingPromise = (async () => {
      // Wait for even retired helpers to exit, not just for SIGKILL to be
      // sent, before the daemon can tell a caller its writers are released.
      const exits = this.waitForExits();
      const child = this.child;
      const timeout =
        child &&
        setTimeout(() => {
          this.fail(
            child,
            new NativeError(
              'CLOSED',
              'Chronicles shutdown timed out; persisted logs will be reconciled on restart.',
            ),
          );
        }, timeoutMs);
      child?.stdin.end();
      await exits;
      clearTimeout(timeout);
      if (this.exitHookInstalled) {
        process.off('exit', this.onParentExit);
        this.exitHookInstalled = false;
      }
    })();
    return this.closingPromise;
  }
}
