import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { daemonSocket } from '../daemon-client.js';
import { expandPath, NativeClient } from '../native.js';
import { MemorySearch } from '../memory/search.js';
import type { MemoryBundle } from '../memory/config.js';
import type { OkfSearchOptions } from 'okf-search-native';

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const BOOT_GRACE_MS = 5_000;

function isAlive(pid: unknown): boolean {
  if (!Number.isSafeInteger(pid) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Arguments must be an object.');
  return value as Record<string, unknown>;
}
function listBundles(value: unknown): MemoryBundle[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error('Invalid memory bundle list.');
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
  if ((info.mode & 0o077) !== 0) await chmod(path, 0o700);
}

/** One directory lease to elect the only active owner across all Pi sessions.
 * After an unclean exit, a dead PID's lease can be removed and the archive
 * recovered from original session JSONL and OKF documents.
 */
async function acquireOwner(indexDir: string): Promise<() => Promise<void>> {
  const lease = join(indexDir, '.daemon-owner');
  const token = randomUUID();
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      await mkdir(lease, { mode: 0o700 });
      await writeFile(join(lease, 'owner.json'), JSON.stringify({ pid: process.pid, token }), {
        mode: 0o600,
        flag: 'wx',
      });
      return async () => {
        try {
          const current = JSON.parse(await readFile(join(lease, 'owner.json'), 'utf8')) as {
            token?: string;
          };
          if (current.token === token) await rm(lease, { recursive: true, force: true });
        } catch {
          /* A replacement owner is responsible for its own lease. */
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let info;
      try {
        info = await stat(lease);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw e;
      }
      let pid: unknown;
      try {
        pid = (JSON.parse(await readFile(join(lease, 'owner.json'), 'utf8')) as { pid?: unknown })
          .pid;
      } catch {
        /* The winner may still be writing its owner marker. */
      }
      if (isAlive(pid)) throw new Error('A pi-chronicles writer daemon already owns this index.');
      if (Date.now() - info.mtimeMs < BOOT_GRACE_MS) {
        await new Promise<void>((done) => setTimeout(done, 100));
        continue;
      }
      // Rename is atomic. Only one recovery process can rename this directory.
      const old = `${lease}.stale-${randomUUID()}`;
      try {
        await rename(lease, old);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw e;
      }
      await rm(old, { recursive: true, force: true });
    }
  }
  throw new Error('Timed out acquiring the Chronicles daemon startup lease.');
}

class EngineOwner {
  private readonly historyWriter: NativeClient;
  private readonly historyReader: NativeClient;
  private readonly knowledge: MemorySearch;
  private readonly scans = new Map<string, { time: number; task: Promise<unknown> }>();

  constructor(indexDir: string) {
    // One permanent history-write client. The independent read-only helper
    // is not used for sync/scan/forget, so backfills do not block queries.
    this.historyWriter = new NativeClient({ indexDir });
    this.historyReader = new NativeClient({ indexDir });
    this.knowledge = new MemorySearch(join(indexDir, 'okf'));
  }

  async ready(): Promise<void> {
    // Initialize the index through the writer before allowing readers to open.
    await this.historyWriter.request('status');
  }

  async request(op: string, args: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case 'ping':
        return { pid: process.pid, writer: 'active', services: ['history', 'knowledge'] };
      case 'shutdown':
        return { shuttingDown: true, pid: process.pid };
      case 'sync':
      case 'forget':
        return this.historyWriter.request(op, args);
      case 'search':
      case 'read':
      case 'status':
        return this.historyReader.request(op, args);
      case 'scan': {
        const roots = args['roots'];
        if (!Array.isArray(roots) || !roots.every((v) => typeof v === 'string'))
          throw new Error('scan requires roots: string[].');
        const key = JSON.stringify([...new Set(roots)].sort());
        const previous = this.scans.get(key);
        if (previous && args['force'] !== true) {
          if (Date.now() - previous.time < 45_000) {
            return previous.task;
          }
        }
        const task = this.historyWriter.request('scan', { roots, force: args['force'] === true });
        this.scans.set(key, { time: Date.now(), task });
        try {
          return await task;
        } catch (error) {
          if (this.scans.get(key)?.task === task) this.scans.delete(key);
          throw error;
        }
      }
      case 'knowledge_search':
      case 'knowledge_refresh': {
        const bundles = listBundles(args['bundles']);
        const registered = listBundles(args['registeredBundles'] ?? args['bundles']);
        const query = op === 'knowledge_refresh' ? '' : args['query'];
        if (typeof query !== 'string') throw new Error('knowledge_search requires query string.');
        if (query.length > 8192) throw new Error('knowledge query exceeds 8192 characters.');
        const options =
          op === 'knowledge_refresh'
            ? { limit: 0 }
            : { ...(args['options'] as OkfSearchOptions | undefined) };
        const serializedAsOf = (options as { asOf?: unknown }).asOf;
        if (typeof serializedAsOf === 'string') {
          options.asOf = new Date(serializedAsOf);
          if (Number.isNaN(options.asOf.getTime())) throw new Error('Invalid asOf date.');
        }
        return this.knowledge.search(query, bundles, options, undefined, registered);
      }
      default:
        throw new Error(`Unknown daemon operation ${op}.`);
    }
  }
  async close(): Promise<void> {
    await Promise.allSettled([
      this.knowledge.close(),
      this.historyWriter.close(),
      this.historyReader.close(),
    ]);
  }
}

function serveConnection(socket: Socket, owner: EngineOwner, shutdown: () => void): void {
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
    socket.end(payload);
  };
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
    let id: unknown = null;
    let op = '';
    void (async () => {
      try {
        const request = asObject(JSON.parse(buffer.slice(0, newline)));
        id = request['id'];
        if (typeof id !== 'string' || typeof request['op'] !== 'string')
          throw new Error('Malformed request envelope.');
        op = request['op'];
        const args = asObject(request['args'] ?? {});
        const result = await owner.request(op, args);
        respond({ id, ok: true, result });
        if (op === 'shutdown') shutdown();
      } catch (error) {
        respond({
          id,
          ok: false,
          error: {
            code: (error as { code?: string }).code ?? 'DAEMON_ERROR',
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
  const indexDir = expandPath(indexArg);
  await privateDirectory(indexDir);
  const socketPath = daemonSocket(indexDir);
  await privateDirectory(dirname(socketPath));
  const release = await acquireOwner(indexDir);
  let server: Server | undefined;
  let owner: EngineOwner | undefined;
  let stopping = false;
  const cleanup = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (server) await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
    await owner?.close();
    await unlink(socketPath).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
    await release();
  };
  const terminate = (): void => {
    void cleanup().then(() => {
      process.exitCode = 0;
    });
  };
  try {
    // Safe only after acquiring exclusive ownership. Any existing socket here
    // belongs to the previous crashed process, not another live server.
    if (existsSync(socketPath)) await unlink(socketPath);
    owner = new EngineOwner(indexDir);
    await owner.ready();
    await unlink(join(indexDir, 'daemon-error.log')).catch(() => undefined);
    server = createServer((socket) => serveConnection(socket, owner!, terminate));
    await new Promise<void>((resolveListen, rejectListen) => {
      server!.once('error', rejectListen);
      server!.listen(socketPath, () => {
        server!.off('error', rejectListen);
        resolveListen();
      });
    });
    await chmod(socketPath, 0o600);
    process.once('SIGTERM', terminate);
    process.once('SIGINT', terminate);
  } catch (error) {
    await cleanup();
    throw error;
  }
}
