import { watch, type FSWatcher } from 'node:fs';
import { dirname, basename, delimiter, join } from 'node:path';
import { homedir } from 'node:os';
import { expandPath, type RpcClient } from './native.js';
import { DaemonClient } from './daemon-client.js';

export interface RuntimeOptions {
  indexDir: string;
  sessionRoots: string[];
  binary?: string;
  clientFactory?: () => RpcClient;
  onError?: (message: string) => void;
}

export function runtimeOptions(): RuntimeOptions {
  const agentDir = expandPath(
    process.env['PI_CODING_AGENT_DIR'] || join(homedir(), '.pi', 'agent'),
  );
  const roots = [
    join(agentDir, 'sessions'),
    ...(process.env['PI_CHRONICLES_SESSION_ROOTS'] ?? '').split(delimiter).filter(Boolean),
  ];
  return {
    indexDir: expandPath(process.env['PI_CHRONICLES_DIR'] || join(homedir(), '.pi', 'chronicles')),
    sessionRoots: [...new Set(roots.map(expandPath))],
  };
}

/** Observes persisted files, never copies pre-persistence extension events. */
export class ChroniclesRuntime {
  private readonly options: RuntimeOptions;
  private main: RpcClient | undefined;
  private scanner: RpcClient | undefined;
  private watcher: FSWatcher | undefined;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private poll: ReturnType<typeof setInterval> | undefined;
  private scanTimer: ReturnType<typeof setInterval> | undefined;
  private syncing: Promise<unknown> | undefined;
  private scanning: Promise<unknown> | undefined;
  private scanningForced = false;
  private dirty = false;
  private started = false;
  private stopping = false;
  private closed = false;
  private stopPromise: Promise<void> | undefined;
  private file: string | undefined;
  private lastError: string | undefined;

  constructor(options: RuntimeOptions) {
    this.options = options;
  }

  private createClient(): RpcClient {
    return (
      this.options.clientFactory?.() ??
      new DaemonClient({
        indexDir: this.options.indexDir,
        ...(this.options.binary ? { binary: this.options.binary } : {}),
      })
    );
  }

  start(sessionFile?: string): void {
    if (this.stopping) return;
    this.setFile(sessionFile);
    if (this.started) return;
    this.started = true;
    // --no-session deliberately supplies no file. Do not start a capture process for it.
    if (!this.file) return;
    this.schedule();
    void this.scan().catch((error: unknown) => this.report(error));
    this.poll = setInterval(() => {
      this.ensureWatcher();
      this.schedule();
    }, 5000);
    this.poll.unref();
    this.scanTimer = setInterval(() => {
      void this.scan().catch((error: unknown) => this.report(error));
    }, 60_000);
    this.scanTimer.unref();
  }

  private setFile(sessionFile?: string): void {
    const file = sessionFile ? expandPath(sessionFile) : undefined;
    if (file === this.file) return;
    this.watcher?.close();
    this.watcher = undefined;
    this.file = file;
    this.ensureWatcher();
  }

  private ensureWatcher(): void {
    if (this.watcher || !this.file || this.stopping) return;
    // Watching the parent also sees initial file creation and atomic replacements.
    try {
      const expected = basename(this.file);
      this.watcher = watch(dirname(this.file), { persistent: false }, (_event, name) => {
        if (!name || name.toString() === expected) this.schedule();
      });
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      // New Pi session directories can be absent; the 5-second poll retries them.
    }
  }

  schedule(sessionFile?: string): void {
    if (this.stopping) return;
    if (sessionFile !== undefined) this.setFile(sessionFile);
    if (!this.file || this.debounce) return;
    // message_end runs before Pi saves the final (possibly replaced) message.
    this.debounce = setTimeout(() => {
      this.debounce = undefined;
      void this.flush().catch((error: unknown) => this.report(error));
    }, 350);
    this.debounce.unref();
  }

  flush(signal?: AbortSignal): Promise<unknown> {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = undefined;
    if (!this.file) return Promise.resolve(undefined);
    this.dirty = true;
    if (this.syncing)
      return this.syncing.then((result) => (this.dirty ? this.flush(signal) : result));
    this.syncing = (async () => {
      let result: unknown;
      while (this.dirty) {
        this.dirty = false;
        result = await this.request('sync', { paths: [this.file] }, signal);
        const sources = (
          result as
            | {
                sources?: {
                  status?: string;
                  sourcePath?: string;
                  error?: string;
                  diagnostics?: unknown;
                }[];
              }
            | undefined
        )?.sources;
        const failed = sources?.find((source) => source.status === 'error');
        if (failed)
          throw new Error(
            `Cannot index ${failed.sourcePath ?? 'current session'}: ${failed.error ?? JSON.stringify(failed.diagnostics ?? 'native sync failed')}`,
          );
        this.lastError = undefined;
      }
      return result;
    })().finally(() => {
      this.syncing = undefined;
    });
    return this.syncing;
  }

  scan(force = false): Promise<unknown> {
    if (this.stopping) return Promise.resolve(undefined);
    if (this.scanning) {
      if (!force || this.scanningForced) return this.scanning;
      return this.scanning
        .catch((error: unknown) => this.report(error))
        .then(() => this.scan(true));
    }
    const scanner = this.createClient();
    this.scanner = scanner;
    // A scanner IPC client sends work to the one shared writer daemon.
    // The daemon coalesces redundant backfills from multiple Pi sessions.
    const roots = [
      ...new Set([...this.options.sessionRoots, ...(this.file ? [dirname(this.file)] : [])]),
    ];
    this.scanningForced = force;
    this.scanning = scanner
      .request('scan', { roots, force })
      .then((result) => {
        const scan = result as
          | {
              errors?: unknown;
              sources?: {
                status?: string;
                sourcePath?: string;
                error?: string;
                diagnostics?: unknown;
              }[];
            }
          | undefined;
        const failed = scan?.sources?.filter((source) => source.status === 'error') ?? [];
        if (failed.length || (typeof scan?.errors === 'number' && scan.errors > 0)) {
          throw new Error(
            `Chronicles scan encountered ${typeof scan?.errors === 'number' ? scan.errors : failed.length} source errors${failed[0]?.sourcePath ? `; first: ${failed[0].sourcePath}` : ''}${failed[0]?.error ? ` (${failed[0].error.slice(0, 512)})` : ''}. Run /chronicles sync after fixing source access.`,
          );
        }
        return result;
      })
      .finally(async () => {
        await scanner.close();
        if (this.scanner === scanner) this.scanner = undefined;
        this.scanning = undefined;
      });
    return this.scanning;
  }

  request(op: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('Chronicles session has shut down.'));
    this.main ??= this.createClient();
    return this.main.request(op, args, signal);
  }

  state(): Record<string, unknown> {
    return {
      sourcePath: this.file,
      syncing: !!this.syncing,
      scanning: !!this.scanning,
      lastError: this.lastError,
    };
  }

  private report(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (message === this.lastError || this.stopping) return;
    this.lastError = message;
    this.options.onError?.(message);
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    if (this.debounce) clearTimeout(this.debounce);
    if (this.poll) clearInterval(this.poll);
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.debounce = undefined;
    this.watcher?.close();
    this.watcher = undefined;
    this.stopPromise = (async () => {
      // A startup backfill must never hold up session replacement or process exit.
      const scannerClose = this.scanner?.close(500);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.flush().catch(() => undefined),
          new Promise<void>((resolvePromise) => {
            deadline = setTimeout(resolvePromise, 2000);
          }),
        ]);
      } finally {
        if (deadline) clearTimeout(deadline);
        await Promise.all([this.main?.close(2000), scannerClose]);
        this.closed = true;
      }
    })();
    return this.stopPromise;
  }
}
