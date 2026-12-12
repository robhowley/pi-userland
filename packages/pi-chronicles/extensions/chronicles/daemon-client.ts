import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { RpcClient } from './native.js';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const STARTUP_TIMEOUT_MS = 12_000;
const TRANSIENT = new Set(['ENOENT', 'ECONNREFUSED', 'EAGAIN', 'EPIPE', 'ECONNRESET']);

/** Resolve aliases even before the daemon has created the index directory. */
export function normalizeIndexDir(indexDir: string): string {
  // Keep path components intact until the filesystem follows any symlinks.
  let directory = indexDir;
  if (indexDir === '~' || indexDir.startsWith('~/')) {
    directory = `${homedir() || '.'}${indexDir.slice(1)}`;
  }
  if (!isAbsolute(directory)) directory = `${process.cwd()}/${directory}`;
  const missing: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(directory), ...missing);
    } catch (error) {
      const parent = dirname(directory);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === directory) throw error;
      missing.unshift(basename(directory));
      directory = parent;
    }
  }
}

export function daemonSocket(indexDir: string): string {
  if (process.platform === 'win32') {
    // The native OKF addon currently supports macOS and glibc Linux only.
    throw new Error('pi-chronicles shared daemon currently requires macOS or Linux.');
  }
  // macOS AF_UNIX paths can be as short as 104 bytes. The index root stays
  // user-private, but a short per-user socket filename avoids path overflow.
  const indexKey = createHash('sha256')
    .update(normalizeIndexDir(indexDir))
    .digest('hex')
    .slice(0, 24);
  const userKey = typeof process.getuid === 'function' ? String(process.getuid()) : 'local';
  return join('/tmp', `pi-chronicles-${userKey}`, `${indexKey}.sock`);
}

export interface DaemonClientOptions {
  indexDir: string;
  binary?: string;
  timeoutMs?: number;
  /** CLI and tests can probe without creating a service. */
  autoStart?: boolean;
  daemonScript?: string;
}

/** One short Unix socket connection per request, shared by all Pi processes. */
export class DaemonClient implements RpcClient {
  private readonly lifetime = new AbortController();
  private readonly indexDir: string;
  private readonly socketPath: string;
  private lastSpawnAt = 0;
  constructor(private readonly options: DaemonClientOptions) {
    this.indexDir = normalizeIndexDir(options.indexDir);
    this.socketPath = daemonSocket(this.indexDir);
  }

  private start(): void {
    if (this.options.autoStart === false) return;
    // Throttle competing boots from the same client. The daemon owns an
    // exclusive startup lease to arbitrate launches across Pi processes.
    if (Date.now() - this.lastSpawnAt < 3000) return;
    this.lastSpawnAt = Date.now();
    const entry =
      this.options.daemonScript ??
      fileURLToPath(new URL('../../scripts/daemon.mjs', import.meta.url));
    const child = spawn(process.execPath, [entry, '--index-dir', this.indexDir], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        ...(this.options.binary ? { PI_CHRONICLES_BIN: this.options.binary } : {}),
      },
    });
    // A failed spawn is surfaced by the eventual connection timeout. Avoid
    // unhandled 'error' events in the agent process.
    child.on('error', () => undefined);
    child.unref();
  }

  async request(
    op: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    const lifetime = this.lifetime.signal;
    try {
      return await this.sendWithStart(
        op,
        args,
        signal ? AbortSignal.any([lifetime, signal]) : lifetime,
      );
    } catch (error) {
      lifetime.throwIfAborted();
      if (signal?.aborted) throw new Error('Chronicles request aborted.');
      throw error;
    }
  }

  private async sendWithStart(
    op: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    let error: unknown;
    for (;;) {
      signal.throwIfAborted();
      try {
        return await this.send(op, args, signal);
      } catch (cause) {
        signal.throwIfAborted();
        error = cause;
        const code = (cause as NodeJS.ErrnoException).code;
        if (!code || !TRANSIENT.has(code) || this.options.autoStart === false) throw cause;
        if (Date.now() >= deadline) break;
        this.start();
        await delay(100, undefined, { signal });
      }
    }
    const log = join(this.indexDir, 'daemon-error.log');
    const startupError = await stat(log)
      .then(async (info) =>
        Date.now() - info.mtimeMs < 60_000
          ? (await readFile(log, { encoding: 'utf8', signal })).slice(0, 1600)
          : '',
      )
      .catch(() => '');
    signal.throwIfAborted();
    throw new Error(
      `Cannot connect to pi-chronicles writer daemon (${this.socketPath}). ${startupError || `Verify installed dependencies and daemon build. Last error: ${String(error)}`}`,
    );
  }

  private send(op: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const id = randomUUID();
    const packet = `${JSON.stringify({ id, op, args })}\n`;
    signal.throwIfAborted();
    if (Buffer.byteLength(packet, 'utf8') > 1024 * 1024)
      return Promise.reject(new Error('Chronicles request exceeds 1 MiB.'));
    const timeoutMs =
      this.options.timeoutMs ??
      (op === 'scan' || op === 'scan_history'
        ? 15 * 60_000
        : ['sync', 'knowledge_search', 'knowledge_refresh'].includes(op)
          ? 120_000
          : 30_000);
    return new Promise((done, fail) => {
      const socket = createConnection(this.socketPath);
      let settled = false;
      let received = '';
      const decoder = new StringDecoder('utf8');
      const finish = (error?: Error, result?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        socket.destroy();
        if (error) fail(error);
        else done(result);
      };
      const onAbort = (): void => finish(new Error('Chronicles request aborted.'));
      const timer = setTimeout(
        () => finish(new Error(`Chronicles ${op} exceeded ${timeoutMs} ms.`)),
        timeoutMs,
      );
      signal.addEventListener('abort', onAbort, { once: true });
      socket.on('connect', () => {
        if (!settled) socket.write(packet);
      });
      socket.on('error', (error: NodeJS.ErrnoException) => finish(error));
      socket.on('end', () => {
        if (!settled)
          finish(
            Object.assign(new Error('Chronicles daemon closed without responding.'), {
              code: 'ECONNRESET',
            }),
          );
      });
      socket.on('data', (chunk: Buffer) => {
        received += decoder.write(chunk);
        if (Buffer.byteLength(received, 'utf8') > MAX_RESPONSE_BYTES) {
          finish(new Error('Chronicles daemon response exceeded 2 MiB.'));
          return;
        }
        const newline = received.indexOf('\n');
        if (newline < 0) return;
        try {
          const envelope = JSON.parse(received.slice(0, newline)) as {
            id?: string;
            ok?: boolean;
            result?: unknown;
            error?: { code?: string; message?: string };
          };
          if (envelope.id !== id || typeof envelope.ok !== 'boolean')
            throw new Error('invalid response envelope');
          if (envelope.ok) finish(undefined, envelope.result);
          else {
            const error = new Error(envelope.error?.message ?? 'Daemon request failed.');
            Object.assign(error, { code: envelope.error?.code ?? 'DAEMON_ERROR' });
            finish(error);
          }
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
  }

  async close(): Promise<void> {
    // Cancel local I/O and retries, not the shared daemon or work it accepted.
    this.lifetime.abort(new Error('Chronicles client closed.'));
  }
}
