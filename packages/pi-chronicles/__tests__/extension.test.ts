import { mkdtemp, rm, appendFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChroniclesRuntime } from '../extensions/chronicles/capture.js';
import type { RpcClient } from '../extensions/chronicles/native.js';
import chronicles, { SearchParameters, ReadParameters } from '../extensions/chronicles/index.js';
import { historySearchArgs, statusText } from '../extensions/chronicles/history-tools.js';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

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
