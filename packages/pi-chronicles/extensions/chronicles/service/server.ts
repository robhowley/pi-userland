import { chmodSync, lstatSync } from 'node:fs';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StringDecoder } from 'node:string_decoder';
import type { OkfSearchOptions } from 'okf-search-native';
import { daemonSocket, normalizeIndexDir, requireDirectoryOwnerAccess } from '../daemon-client.js';
import type { MemoryBundle } from '../memory/config.js';
import { MAX_SELECTED_BUNDLES } from '../memory/limits.js';
import { MemorySearch } from '../memory/search.js';
import { MAX_QUEUED_REQUESTS, NativeClient, NativeError, SCAN_TIMEOUT_MS } from '../native.js';

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const SOCKET_IDLE_MS = 5_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const OWNER_LOCK_FILE = '.daemon-owner.sqlite';
const SQLITE_BUSY = 5;

function ownerBusy(): Error {
  return Object.assign(
    new Error('A pi-chronicles writer daemon already owns this index or socket.'),
    {
      code: 'DAEMON_OWNER_BUSY',
    },
  );
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Arguments must be an object.');
  return value as Record<string, unknown>;
}
function listBundles(value: unknown, maxCount?: number): MemoryBundle[] {
  if (!Array.isArray(value) || (maxCount !== undefined && value.length > maxCount))
    throw new Error('Invalid memory bundle list.');
  return value.map((v) => {
    const b = asObject(v);
    if (typeof b['name'] !== 'string' || !b['name'] || typeof b['path'] !== 'string' || !b['path'])
      throw new Error('Memory bundles require name and path.');
    return {
      name: b['name'],
      path: b['path'],
      description: typeof b['description'] === 'string' ? b['description'] : '',
      readOnly: b['readOnly'] === true,
    };
  });
}

async function privateDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new Error(`Cannot create private Chronicles directory ${path}: ${errorText(error)}`);
  }
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new Error(`${path} must be a directory, not a symlink.`);
  if (typeof process.getuid === 'function' && info.uid !== process.getuid())
    throw new Error(`Chronicles directory ${path} is not owned by the current user.`);
  requireDirectoryOwnerAccess(path, info.mode);
  if ((info.mode & 0o077) !== 0) await chmod(path, 0o700);
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

// An empty SQLite file supplies a kernel-held writer lock on macOS and
// Linux. Never unlink it: every daemon must lock the same inode. The OS
// releases it on process death, so neither recovery nor stop checks a PID.
function acquireOwner(path: string): DatabaseSync {
  const lock = new DatabaseSync(path, { timeout: 0 });
  try {
    lock.exec('BEGIN IMMEDIATE');
    return lock;
  } catch (error) {
    lock.close();
    if (
      errorCode(error) === 'ERR_SQLITE_ERROR' &&
      (error as { errcode?: number }).errcode === SQLITE_BUSY
    )
      throw ownerBusy();
    throw error;
  }
}

/** An absent listener may still mean a daemon is starting. Do not claim it stopped. */
export function daemonHasOwner(indexArg: string): boolean {
  const path = join(normalizeIndexDir(indexArg), OWNER_LOCK_FILE);
  try {
    lstatSync(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
  try {
    acquireOwner(path).close();
    return false;
  } catch (error) {
    if (errorCode(error) === 'DAEMON_OWNER_BUSY') return true;
    throw error;
  }
}

async function removeStaleSocket(path: string): Promise<void> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return;
  if (!stat.isSocket()) throw new Error(`${path} is not a socket; refusing to replace it.`);
  // Even with the lock, do not unlink a listening socket left by an older
  // version that did not use this lock.
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(path);
    socket.setTimeout(1000, () => socket.destroy(new Error(`Timed out probing ${path}.`)));
    socket.once('connect', () => {
      socket.destroy();
      reject(ownerBusy());
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy();
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve();
      else reject(error);
    });
  });
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

interface HistoryWrite {
  waitForScan?: boolean;
  op: string;
  args: Record<string, unknown>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

function scanReply(value: unknown, flag: 'done' | 'ready'): { result: unknown } | undefined {
  const frame = asObject(value);
  if (frame[flag] === false) return undefined;
  if (frame[flag] === true && Object.hasOwn(frame, 'result')) return { result: frame['result'] };
  throw new NativeError('PROTOCOL', `Invalid native scan reply (expected ${flag}).`);
}

class HistoryWriter {
  private client: NativeClient;
  private readonly queue: HistoryWrite[] = [];
  private draining: Promise<void> | undefined;
  private closing = false;

  constructor(private readonly indexDir: string) {
    this.client = new NativeClient({ indexDir });
  }

  request(op: string, args: Record<string, unknown>): Promise<unknown> {
    if (this.closing)
      return Promise.reject(new NativeError('CLOSED', 'Chronicles is shutting down.'));
    if (this.queue.length + Number(!!this.draining) >= MAX_QUEUED_REQUESTS)
      return Promise.reject(
        new NativeError('BUSY', 'Chronicles request queue is full; retry shortly.'),
      );
    return new Promise((resolve, reject) => {
      this.queue.push({ op, args, resolve, reject });
      this.draining ??= this.drain();
    });
  }

  private async drain(): Promise<void> {
    for (let job; (job = this.queue.shift()); ) {
      try {
        job.resolve(
          await (job.op === 'scan' || job.op === 'scan_history'
            ? this.scan(job.op, job.args)
            : this.client.request(job.op, job.args)),
        );
      } catch (error) {
        job.reject(error);
      }
    }
    this.draining = undefined;
  }

  private async scan(op: string, args: Record<string, unknown>): Promise<unknown> {
    const deadline = AbortSignal.timeout(SCAN_TIMEOUT_MS);
    const start = { request: { ...args, op } };
    // Keep the public 1 MiB input contract. Select serial execution before
    // dispatch if only the private wrapper would overflow the native frame.
    if (!this.client.fitsNextFrame('_scan_start', start))
      return this.client.request(op, args, deadline);
    let frame: unknown;
    try {
      frame = await this.client.request('_scan_start', start, deadline);
    } catch (error) {
      // Only an explicit rejection before any scan work permits a serial fallback.
      if (errorCode(error) === 'UNKNOWN_OPERATION') return this.client.request(op, args, deadline);
      throw error;
    }
    try {
      let done = scanReply(frame, 'done');
      while (!done) {
        done = scanReply(await this.client.request('_scan_next', {}, deadline), 'done');
        if (!done && !deadline.aborted) await this.tryLive();
      }
      return done.result;
    } catch (error) {
      // Partial commits survive. Drop the cursor and await this generation's exit
      // before serving queued work. Never restart the logical scan.
      await this.client.close(1000);
      this.client = new NativeClient({ indexDir: this.indexDir });
      throw new NativeError(
        'OUTCOME_UNKNOWN',
        `Chronicles ${op} may have partially committed. ${errorText(error)}`,
      );
    }
  }

  private async tryLive(): Promise<void> {
    const job = this.queue[0];
    if (!job || job.waitForScan || job.op !== 'sync') return;
    const { paths, historyPolicy, force } = job.args;
    if (
      !Array.isArray(paths) ||
      paths.length !== 1 ||
      typeof paths[0] !== 'string' ||
      !historyPolicy ||
      (force !== undefined && force !== false)
    )
      return;
    if (!this.client.fitsNextFrame('_scan_sync', job.args)) {
      job.waitForScan = true;
      return;
    }
    try {
      const ready = scanReply(await this.client.request('_scan_sync', job.args), 'ready');
      if (!ready) return;
      this.queue.shift();
      job.resolve(ready.result);
    } catch (error) {
      // No frame was executed against a missing cursor. Keep this job for FIFO.
      if (errorCode(error) === 'CURSOR_LOST') throw error;
      this.queue.shift();
      if (errorCode(error) === 'INVALID_ARGUMENT') {
        job.reject(error);
        return;
      }
      job.reject(
        new NativeError(
          'OUTCOME_UNKNOWN',
          `Chronicles sync may have committed. ${errorText(error)}`,
        ),
      );
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.draining;
    await this.client.close(1000);
  }
}

class EngineOwner {
  private readonly historyWriter: HistoryWriter;
  private readonly historyReader: NativeClient;
  private readonly knowledge: MemorySearch;
  private readonly scans = new Map<string, Promise<unknown>>();

  constructor(indexDir: string) {
    // One permanent history-write client. The independent read-only helper
    // is not used for sync/scan/forget, so backfills do not block queries.
    this.historyWriter = new HistoryWriter(indexDir);
    this.historyReader = new NativeClient({ indexDir });
    this.knowledge = new MemorySearch(join(indexDir, 'okf'));
  }

  async request(
    op: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    connection: AbortSignal,
  ): Promise<unknown> {
    switch (op) {
      case 'ping':
        return { pid: process.pid, writer: 'active', services: ['history', 'knowledge'] };
      case 'sync':
      case 'scan_history':
      case 'forget':
        return this.historyWriter.request(op, args);
      case 'search':
      case 'read':
      case 'status':
        return this.historyReader.request(op, args, undefined, connection);
      case 'scan': {
        const { roots, force, ...extra } = args;
        if (Object.hasOwn(args, 'force') && typeof force !== 'boolean')
          throw Object.assign(new Error('force must be boolean'), { code: 'INVALID_ARGUMENT' });
        if (!Array.isArray(roots) || !roots.every((v) => typeof v === 'string'))
          throw new Error('scan requires roots: string[].');
        // Only raw, operator-selected scans can share in-flight work. Guarded
        // scans re-evaluate live settings in separate writer requests.
        const key = JSON.stringify([[...new Set(roots)].sort(), extra]);
        if (force === true) {
          this.scans.delete(key);
          return this.historyWriter.request('scan', { roots, force, ...extra });
        }
        const previous = this.scans.get(key);
        if (previous) return previous;
        const task = this.historyWriter.request('scan', { roots, force: false, ...extra });
        this.scans.set(key, task);
        try {
          return await task;
        } finally {
          if (this.scans.get(key) === task) this.scans.delete(key);
        }
      }
      case 'knowledge_register':
        this.knowledge.register(listBundles(args['registeredBundles']));
        return { registered: true };
      case 'knowledge_refresh':
        return this.knowledge.refresh(listBundles(args['registeredBundles'] ?? args['bundles']));
      case 'knowledge_changed': {
        const registered = listBundles(args['registeredBundles']);
        const [bundle] = listBundles([args['bundle']]);
        const path = args['path'];
        if (typeof path !== 'string') throw new Error('knowledge_changed requires a path string.');
        // The source write already committed. Do not cancel exact ingestion on disconnect.
        return this.knowledge.changed(registered, bundle!, path);
      }
      case 'knowledge_search': {
        connection.throwIfAborted();
        const bundles = listBundles(args['bundles'], MAX_SELECTED_BUNDLES);
        // The ownership registry can be wider than the selected folders.
        const registered = listBundles(args['registeredBundles'] ?? args['bundles']);
        const query = args['query'];
        if (typeof query !== 'string') throw new Error('knowledge_search requires query string.');
        if (query.length > 8192) throw new Error('knowledge query exceeds 8192 characters.');
        const options = { ...(args['options'] as OkfSearchOptions | undefined) };
        const serializedAsOf = (options as { asOf?: unknown }).asOf;
        if (typeof serializedAsOf === 'string') {
          options.asOf = new Date(serializedAsOf);
          if (Number.isNaN(options.asOf.getTime())) throw new Error('Invalid asOf date.');
        }
        return this.knowledge.search(query, bundles, options, signal, registered);
      }
      default:
        throw new Error(`Unknown daemon operation ${op}.`);
    }
  }
  async close(): Promise<void> {
    await Promise.all([
      this.knowledge.close(),
      this.historyWriter.close(),
      this.historyReader.close(1000),
    ]);
  }
}

function serveConnection(
  socket: Socket,
  request: (op: string, args: Record<string, unknown>, connection: AbortSignal) => Promise<unknown>,
): void {
  const connection = new AbortController();
  let buffer = '';
  const decoder = new StringDecoder('utf8');
  let started = false;
  let ended = false;
  const respond = (response: unknown): void => {
    if (ended) return;
    ended = true;
    let payload = `${JSON.stringify(response)}\n`;
    if (Buffer.byteLength(payload) > MAX_RESPONSE_BYTES)
      payload = `${JSON.stringify({ id: (response as { id?: unknown }).id, ok: false, error: { code: 'RESPONSE_TOO_LARGE', message: 'Response exceeds 2 MiB. Narrow your query.' } })}\n`;
    socket.setTimeout(SOCKET_IDLE_MS);
    socket.end(payload);
  };
  socket.on('timeout', () => socket.destroy());
  socket.setTimeout(SOCKET_IDLE_MS);
  socket.on('close', () => {
    ended = true;
    connection.abort();
  });
  socket.on('error', () => {
    ended = true;
    socket.destroy();
  });
  socket.on('data', (bytes: Buffer) => {
    if (started) return;
    buffer += decoder.write(bytes);
    if (Buffer.byteLength(buffer, 'utf8') > MAX_REQUEST_BYTES) {
      started = true;
      respond({
        id: null,
        ok: false,
        error: { code: 'REQUEST_TOO_LARGE', message: 'Request exceeds 1 MiB.' },
      });
      return;
    }
    const newline = buffer.indexOf('\n');
    if (newline < 0) return;
    started = true;
    socket.setTimeout(0);
    void (async () => {
      let id: unknown = null;
      try {
        const envelope = asObject(JSON.parse(buffer.slice(0, newline)));
        buffer = '';
        id = envelope['id'];
        const op = envelope['op'];
        if (typeof id !== 'string' || typeof op !== 'string')
          throw new Error('Malformed request envelope.');
        const result = await request(op, asObject(envelope['args'] ?? {}), connection.signal);
        respond({ id, ok: true, result });
      } catch (error) {
        respond({
          id,
          ok: false,
          error: {
            code: errorCode(error) ?? 'DAEMON_ERROR',
            message: errorText(error),
          },
        });
      }
    })();
  });
}

export async function runDaemon(indexArg: string): Promise<void> {
  process.umask(0o077);
  if (process.platform === 'win32') throw new Error('pi-chronicles requires macOS or Linux.');
  const indexDir = normalizeIndexDir(indexArg);
  try {
    await privateDirectory(indexDir);
  } catch (error) {
    throw new NativeError('DAEMON_INDEX_REFUSED', errorText(error));
  }
  const socketPath = daemonSocket(indexDir);
  await privateDirectory(dirname(socketPath));
  const lease = acquireOwner(join(indexDir, OWNER_LOCK_FILE));
  const lifetime = new AbortController();
  const sockets = new Set<Socket>();
  const stopRequests = new Set<Socket>();
  let server: Server | undefined;
  let owner: EngineOwner | undefined;
  let closing: Promise<void> | undefined;
  const closeOtherSockets = (): void => {
    for (const socket of sockets) if (!stopRequests.has(socket)) socket.destroy();
  };
  const cleanup = (): Promise<void> =>
    (closing ??= (async () => {
      // If a native close or filesystem read refuses to finish, let the OS
      // release ownership on exit. Never send a successful stop in that case.
      const expires = performance.now() + SHUTDOWN_TIMEOUT_MS;
      const deadline = setTimeout(() => shutdownFailed('deadline exceeded'), SHUTDOWN_TIMEOUT_MS);
      try {
        lifetime.abort(new Error('Chronicles daemon is shutting down.'));
        closeOtherSockets();
        await owner?.close();
        // Node unlinks its own listening socket when closed. Keep the owner
        // lock until that is done; no socket cleanup follows the handoff.
        server?.close();
        closeOtherSockets();
        if (performance.now() >= expires) shutdownFailed('deadline exceeded');
        lease.close();
      } catch (error) {
        shutdownFailed(error);
      } finally {
        clearTimeout(deadline);
        process.off('SIGTERM', terminate);
        process.off('SIGINT', terminate);
      }
    })());
  const terminate = (): void => {
    void cleanup();
  };
  const shutdownFailed = (error: unknown): never => {
    console.error(`pi-chronicles daemon shutdown failed: ${errorText(error)}`);
    process.exit(1);
  };
  try {
    await removeStaleSocket(socketPath);
    await unlink(join(indexDir, 'daemon-error.log')).catch(() => undefined);
    const engine = new EngineOwner(indexDir);
    owner = engine;
    const listener = createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => {
        sockets.delete(socket);
        stopRequests.delete(socket);
      });
      serveConnection(socket, async (op, args, connection) => {
        if (op === 'shutdown') {
          stopRequests.add(socket);
          await cleanup();
          return { stopped: true, pid: process.pid };
        }
        lifetime.signal.throwIfAborted();
        return engine.request(op, args, lifetime.signal, connection);
      });
    });
    server = listener;
    await listen(listener, socketPath);
    chmodSync(socketPath, 0o600);
    process.on('SIGTERM', terminate);
    process.on('SIGINT', terminate);
  } catch (error) {
    await cleanup();
    throw error;
  }
}
