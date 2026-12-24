import { mkdtemp, rm, appendFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { ChroniclesRuntime } from '../extensions/chronicles/capture.js';
import { DaemonClient } from '../extensions/chronicles/daemon-client.js';
import type { RpcClient } from '../extensions/chronicles/native.js';
import chronicles, { SearchParameters, ReadParameters } from '../extensions/chronicles/index.js';
import { historySearchArgs, statusText } from '../extensions/chronicles/history-tools.js';

class FakeClient implements RpcClient {
  calls: { op: string; args: Record<string, unknown> }[] = [];
  closed = false;
  blocked: Promise<unknown> | undefined;
  reply: unknown;
  async request(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    this.calls.push({ op, args });
    if (this.blocked) return this.blocked;
    if (this.reply !== undefined) return this.reply;
    return op === 'sync'
      ? { sources: [{ status: 'indexed' }], added: 1 }
      : { scanned: 1, results: [] };
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

describe('persisted session capture', () => {
  let directory: string;
  let file: string;
  const runtimes: ChroniclesRuntime[] = [];
  const clients: FakeClient[] = [];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'chronicles-extension-'));
    file = join(directory, 'session.jsonl');
    clients.length = 0;
  });
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.stop()));
    await rm(directory, { recursive: true, force: true });
  });

  function runtime(): ChroniclesRuntime {
    const result = new ChroniclesRuntime({
      indexDir: join(directory, 'index'),
      sessionRoots: [directory],
      clientFactory: () => {
        const value = new FakeClient();
        clients.push(value);
        return value;
      },
    });
    runtimes.push(result);
    return result;
  }

  function syncs(): { op: string; args: Record<string, unknown> }[] {
    return clients.flatMap((client) => client.calls).filter((call) => call.op === 'sync');
  }

  it('allocates no native resources for construction or ephemeral sessions', async () => {
    const capture = runtime();
    expect(clients).toHaveLength(0);
    capture.start();
    capture.schedule();
    await capture.stop();
    expect(clients).toHaveLength(0);
  });

  it('debounces lifecycle notifications until after Pi has saved the message', async () => {
    vi.useFakeTimers();
    const capture = runtime();
    capture.start(file);
    capture.schedule(file);
    expect(syncs()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(349);
    expect(syncs()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(syncs()).toHaveLength(1);
    expect(syncs()[0]?.args).toEqual({ paths: [file] });
  });

  it('captures writes outside agent events via the parent directory watcher', async () => {
    const capture = runtime();
    capture.start(file);
    await capture.flush();
    const before = syncs().length;
    await writeFile(file, '{"type":"session"}\n');
    await appendFile(file, '{"type":"custom","customType":"outside-agent","data":"remember"}\n');
    await vi.waitFor(() => expect(syncs().length).toBeGreaterThan(before), { timeout: 2000 });
  });

  it('falls back to polling when a fresh session directory does not yet exist', async () => {
    vi.useFakeTimers();
    const capture = runtime();
    const futureFile = join(directory, 'not-created-yet', 'session.jsonl');
    capture.start(futureFile);
    await vi.advanceTimersByTimeAsync(350);
    const before = syncs().length;
    await mkdir(join(directory, 'not-created-yet'));
    await writeFile(futureFile, '{"type":"session"}\n');
    await vi.advanceTimersByTimeAsync(5000);
    expect(syncs().length).toBeGreaterThan(before);
  });

  it('keeps slow backfill independent from live sync and closes its helper', async () => {
    const capture = runtime();
    let resolveScan: ((value: unknown) => void) | undefined;
    const scanning = capture.scan();
    const scanner = clients[0];
    expect(scanner).toBeDefined();
    await scanning;
    expect(scanner?.closed).toBe(true);
    // A second scan can remain active without occupying the main client's queue.
    const customScanner = new FakeClient();
    customScanner.blocked = new Promise((resolvePromise) => {
      resolveScan = resolvePromise;
    });
    const mainClient = new FakeClient();
    let count = 0;
    const independent = new ChroniclesRuntime({
      indexDir: directory,
      sessionRoots: [directory],
      clientFactory: () => (++count === 1 ? customScanner : mainClient),
    });
    runtimes.push(independent);
    const pendingScan = independent.scan();
    await expect(independent.request('search', { query: 'hello' })).resolves.toBeDefined();
    expect(mainClient.calls[0]?.op).toBe('search');
    resolveScan?.({ scanned: 1 });
    await pendingScan;
    expect(customScanner.closed).toBe(true);
  });

  it('flushes on shutdown and stops all polling, watchers, and clients', async () => {
    vi.useFakeTimers();
    const capture = runtime();
    capture.start(file);
    const shutdown = capture.stop();
    expect(capture.stop()).toBe(shutdown);
    await shutdown;
    const before = syncs().length;
    expect(before).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(syncs()).toHaveLength(before);
    expect(clients.every((client) => client.closed)).toBe(true);
    await expect(capture.request('status')).rejects.toThrow('shut down');
  });

  it('runs a requested forced scan after a background scan already in progress', async () => {
    const first = new FakeClient();
    const second = new FakeClient();
    let resolveFirst: ((value: unknown) => void) | undefined;
    first.blocked = new Promise((resolvePromise) => {
      resolveFirst = resolvePromise;
    });
    let count = 0;
    const capture = new ChroniclesRuntime({
      indexDir: directory,
      sessionRoots: [directory],
      clientFactory: () => (++count === 1 ? first : second),
    });
    runtimes.push(capture);
    const background = capture.scan(false);
    const forced = capture.scan(true);
    expect(second.calls).toHaveLength(0);
    resolveFirst?.({ scanned: 1 });
    await Promise.all([background, forced]);
    expect(first.calls[0]?.args['force']).toBe(false);
    expect(second.calls[0]?.args['force']).toBe(true);
    expect(first.closed && second.closed).toBe(true);
  });

  it('surfaces partial scan failures instead of reporting a complete backfill', async () => {
    const failed = new FakeClient();
    failed.reply = { scanned: 3, errors: 1, sources: [{ sourcePath: file, status: 'error' }] };
    const capture = new ChroniclesRuntime({
      indexDir: directory,
      sessionRoots: [directory],
      clientFactory: () => failed,
    });
    runtimes.push(capture);
    await expect(capture.scan()).rejects.toThrow('1 source errors');
    expect(failed.closed).toBe(true);
  });
});

describe('history queue admission in Pi', () => {
  const queueFull = 'Chronicles request queue is full; retry shortly.';
  const rejection = () => Object.assign(new Error(queueFull), { code: 'BUSY' });
  let directory: string;
  let shutdown: (() => unknown) | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'chronicles-admission-'));
    vi.stubEnv('PI_CODING_AGENT_DIR', directory);
    vi.stubEnv('PI_CHRONICLES_DIR', join(directory, 'index'));
    vi.stubEnv('PI_CHRONICLES_SESSION_ROOTS', '');
    await writeFile(
      join(directory, 'settings.json'),
      JSON.stringify({
        'pi-chronicles': { history: { enabled: true }, memory: { enabled: false } },
      }),
    );
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await shutdown?.();
    shutdown = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  function extension() {
    const request = vi.spyOn(DaemonClient.prototype, 'request').mockImplementation(async (op) => {
      switch (op) {
        case 'scan_history':
          return { added: 0, scanned: 1 };
        case 'sync':
          return { added: 3, sources: [{ status: 'indexed' }] };
        case 'status':
          return { entryCount: 1 };
        case 'search':
          return { hits: [{ sourceId: 'fixture', entryId: 'row' }], total: 1, offset: 0 };
        default:
          throw new Error(`Unexpected RPC: ${op}`);
      }
    });
    const events = new Map<string, (event: object, ctx: ExtensionContext) => unknown>();
    const registerCommand = vi.fn<ExtensionAPI['registerCommand']>();
    const registerTool = vi.fn<ExtensionAPI['registerTool']>();
    const notify = vi.fn();
    const ctx = {
      cwd: directory,
      isProjectTrusted: () => true,
      sessionManager: { getSessionFile: () => join(directory, 'sessions', 'fixture.jsonl') },
      ui: { notify },
    } as unknown as ExtensionCommandContext & ExtensionToolContext;
    chronicles({
      on: (event: string, handler: (event: object, ctx: ExtensionContext) => unknown) =>
        events.set(event, handler),
      registerCommand,
      registerTool,
    } as unknown as ExtensionAPI);
    shutdown = () => events.get('session_shutdown')!({}, ctx);
    const tool = registerTool.mock.calls.find(
      ([value]) => value.name === 'memory_search',
    )![0] as ToolDefinition<typeof SearchParameters>;
    return {
      async start() {
        await events.get('session_start')!({}, ctx);
        await vi.advanceTimersByTimeAsync(0);
      },
      command: (action: string) => registerCommand.mock.calls[0]![1].handler(action, ctx),
      async search() {
        const result = await tool.execute(
          'search',
          { query: 'fixture', source: 'history' },
          undefined,
          undefined,
          ctx,
        );
        expect(result.details).toMatchObject({ history: 1 });
        const content = result.content[0];
        if (content?.type !== 'text') throw new Error('Expected text search results');
        return JSON.parse(content.text.split('\n')[1]!);
      },
      request,
      notify,
    };
  }

  it('keeps an automatic admission rejection in status and search until a scan recovers', async () => {
    const { start, command, search, request, notify } = extension();
    request.mockRejectedValueOnce(rejection());
    await start();
    expect(notify).not.toHaveBeenCalled();

    const diagnostic = `History scan failed: ${queueFull}`;
    await command('status');
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(`Last indexing issue: ${diagnostic}`),
      'info',
    );
    notify.mockClear();
    expect(await search()).toMatchObject({ partial: [diagnostic] });
    expect(notify).not.toHaveBeenCalled();
    expect(request.mock.calls.filter(([op]) => op === 'scan_history')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(request.mock.calls.filter(([op]) => op === 'scan_history')).toHaveLength(2);
    expect(notify).not.toHaveBeenCalled();
    await command('status');
    expect(notify.mock.lastCall?.[0]).not.toContain('Last indexing issue');
    expect(await search()).toMatchObject({ partial: [] });
  });

  it.each(['live', 'bulk'])(
    'gives retry guidance for a manual %s admission rejection',
    async (phase) => {
      const { start, command, request, notify } = extension();
      await start();
      request.mockClear();
      if (phase === 'bulk')
        request.mockResolvedValueOnce({ added: 3, sources: [{ status: 'indexed' }] });
      request.mockRejectedValueOnce(rejection());

      await command('sync');
      const expected =
        phase === 'live'
          ? `pi-chronicles: Current session sync rejected: ${queueFull}`
          : `Historical sync incomplete: 3 entries added, bulk files checked: 0.\nBulk scan rejected: ${queueFull}`;
      expect(notify).toHaveBeenCalledExactlyOnceWith(expected, 'warning');
      expect(request.mock.calls.map(([op, args]) => [op, args?.['force']])).toEqual(
        phase === 'live'
          ? [['sync', true]]
          : [
              ['sync', true],
              ['scan_history', true],
            ],
      );
    },
  );
});

describe('Pi integration surface', () => {
  it('exposes distinct unified search/read schemas and preserves historical filters', () => {
    expect(SearchParameters.type).toBe('object');
    expect(SearchParameters.properties).toHaveProperty('source');
    expect(SearchParameters.properties).toHaveProperty('historyFilters');
    expect(SearchParameters.properties).toHaveProperty('bundles');
    expect(ReadParameters.properties).toHaveProperty('sourceId');
    expect(ReadParameters.properties).toHaveProperty('bundle');
    expect(() => historySearchArgs('🦀'.repeat(3000), 5, 0)).toThrow('8192 UTF-8 bytes');
    expect(historySearchArgs('', 5, 0, { role: 'user' })).toEqual({
      query: '',
      limit: 5,
      offset: 0,
      filters: { role: 'user' },
    });
  });

  it('presents status as a compact operational summary', () => {
    expect(
      statusText({ sourceCount: 12, entryCount: 340, sizeBytes: 1572864 }, { scanning: true }),
    ).toBe('Chronicles: 12 sessions, 340 records, 1.5 MiB · scanning');
  });

  it('registers only current session lifecycle events and no eager processes', async () => {
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
    const tools: { name: string }[] = [];
    const commands: string[] = [];
    const pi = {
      on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
        handlers.set(event, handler),
      registerTool: (tool: { name: string }) => tools.push(tool),
      registerCommand: (name: string) => commands.push(name),
    } as unknown as ExtensionAPI;
    const exitListeners = process.listenerCount('exit');
    chronicles(pi);
    expect(process.listenerCount('exit')).toBe(exitListeners);
    expect(tools.map((tool) => tool.name)).toEqual([
      'memory_search',
      'memory_read',
      'memory_write',
    ]);
    expect(commands).toEqual(['chronicles']);
    expect(handlers.has('session_start')).toBe(true);
    expect(handlers.has('session_shutdown')).toBe(true);
    expect(handlers.has('agent_settled')).toBe(true);
    expect(handlers.has('session_switch')).toBe(false);
    expect(handlers.has('session_fork')).toBe(false);
    const ctx = {
      sessionManager: { getSessionFile: () => undefined },
      ui: { notify: vi.fn() },
    } as unknown as ExtensionContext;
    await handlers.get('session_start')?.({ reason: 'startup' }, ctx);
    await handlers.get('session_shutdown')?.({ reason: 'quit' }, ctx);
    expect(process.listenerCount('exit')).toBe(exitListeners);
  });
});
