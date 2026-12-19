import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChroniclesRuntime } from '../extensions/chronicles/capture.js';
import type { RpcClient } from '../extensions/chronicles/native.js';

const indexed = { sources: [{ status: 'indexed' }], added: 1 };
let directory: string;
let file: string;
let runtime: ChroniclesRuntime | undefined;

function gate<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'c-'));
  file = join(directory, 'session.jsonl');
  vi.useFakeTimers();
});

afterEach(async () => {
  const stopped = runtime?.stop();
  await vi.advanceTimersByTimeAsync(2000);
  await stopped;
  runtime = undefined;
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

async function capture() {
  const request = vi.fn<RpcClient['request']>().mockResolvedValue(indexed);
  const close = vi.fn<RpcClient['close']>().mockResolvedValue(undefined);
  const onError = vi.fn();
  const historyPolicy = vi.fn(() => ({
    agentDir: directory,
    cwd: directory,
    projectTrusted: true,
  }));
  const scanner = { request: async () => ({}), close: async () => {} };
  const main = { request, close };
  const factory = vi
    .fn()
    .mockReturnValueOnce(scanner)
    .mockReturnValueOnce(main)
    .mockReturnValue(scanner);
  const value = new ChroniclesRuntime({
    indexDir: directory,
    sessionRoots: [directory],
    clientFactory: factory,
    onError,
    historyPolicy,
  });
  runtime = value;
  value.start(file);
  await value.scan();
  return { value, request, onError, historyPolicy, close };
}

it('abandons only the cancelled search wait and leaves an independent waiter the live result', async () => {
  const { value, request, onError } = await capture();
  const reason = new Error('query cancelled');
  await expect(value.flush(AbortSignal.abort(reason), 'search')).rejects.toBe(reason);
  expect(request).not.toHaveBeenCalled();

  const held = gate<unknown>();
  request.mockReturnValueOnce(held.promise);
  const owner = new AbortController();
  const cancelled = expect(value.flush(owner.signal, 'search')).rejects.toBe(reason);
  const survivor = value.flush(undefined, 'search');
  expect(request).toHaveBeenCalledTimes(1);
  const generation = request.mock.calls[0]?.[2];
  owner.abort(reason);
  await cancelled; // No clock advancement or RPC completion to release the cancelled wait.
  expect(generation?.aborted).toBe(false);
  expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0);
  held.resolve(indexed);
  await expect(survivor).resolves.toStrictEqual({ issues: [] });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]?.[2]).toBe(generation);
  expect(onError).not.toHaveBeenCalled();
});

it.each([false, true])(
  'waits for ordinary capture after a held force (search times out=%s)',
  async (timesOut) => {
    const { value, request, historyPolicy } = await capture();
    const forced = gate<unknown>();
    const ordinary = gate<unknown>();
    const snapshots: string[] = [];
    await writeFile(file, 'forced snapshot\n');
    request
      .mockImplementationOnce(async () => {
        snapshots.push(readFileSync(file, 'utf8'));
        return forced.promise;
      })
      .mockImplementationOnce(async () => {
        snapshots.push(readFileSync(file, 'utf8'));
        return ordinary.promise;
      });
    const manual = value.syncHistory();
    await writeFile(file, 'forced snapshot\nnewer persisted data\n');
    const owner = new AbortController();
    const reason = new Error('query cancelled');
    const cancelled = expect(value.flush(owner.signal, 'search')).rejects.toBe(reason);
    const completed = vi.fn();
    const survivor = value.flush(undefined, 'search');
    void survivor.then(completed, completed);
    owner.abort(reason);
    await cancelled;
    const generation = request.mock.calls[0]?.[2];
    expect(generation?.aborted).toBe(false);
    expect(request.mock.calls[0]?.[1]?.['force']).toBe(true);

    await vi.advanceTimersByTimeAsync(75);
    historyPolicy.mockReturnValue({ agentDir: directory, cwd: directory, projectTrusted: false });
    forced.resolve({ ...indexed, added: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(snapshots).toEqual(['forced snapshot\n', 'forced snapshot\nnewer persisted data\n']);
    expect(request.mock.calls[1]?.[1]).toEqual({
      paths: [file],
      historyPolicy: { agentDir: directory, cwd: directory, projectTrusted: false },
    });
    expect(request.mock.calls[1]?.[2]).toBe(generation);
    expect(completed).not.toHaveBeenCalled();
    await expect(manual).resolves.toMatchObject({ added: 2, issues: [] });

    if (timesOut) {
      await vi.advanceTimersByTimeAsync(24);
      expect(completed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(survivor).resolves.toStrictEqual({
        issues: [],
        currentSessionSyncPending: true,
      });
    }
    ordinary.resolve(indexed);
    if (!timesOut) await expect(survivor).resolves.toStrictEqual({ issues: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it('detaches a timed-out search listener and handles a shared failure even with no waiters left', async () => {
  const { value, request, onError } = await capture();
  const held = gate<unknown>();
  request.mockReturnValueOnce(held.promise);
  const owner = new AbortController();
  const timedOut = value.flush(owner.signal, 'search');
  await vi.advanceTimersByTimeAsync(100);
  await expect(timedOut).resolves.toStrictEqual({ issues: [], currentSessionSyncPending: true });
  expect(getEventListeners(owner.signal, 'abort')).toHaveLength(0);
  held.reject(new Error('late failure'));
  await vi.advanceTimersByTimeAsync(0);
  expect(onError.mock.calls).toEqual([['late failure']]);
});

it('retains the preceding sync warning when a new search wait times out', async () => {
  const { value, request } = await capture();
  const warning = 'write committed; refresh failed';
  request.mockResolvedValueOnce({ sources: [{ status: 'indexed', warning }] });
  await expect(value.flush(undefined, 'search')).resolves.toStrictEqual({ issues: [warning] });

  const held = gate<unknown>();
  request.mockReturnValueOnce(held.promise);
  const pending = value.flush(undefined, 'search');
  await vi.advanceTimersByTimeAsync(100);
  await expect(pending).resolves.toStrictEqual({
    issues: [warning],
    currentSessionSyncPending: true,
  });
  held.resolve(indexed);
});

it('makes one freshly policy-checked shutdown attempt with newer bytes after an older failure', async () => {
  const { value, request, historyPolicy } = await capture();
  await writeFile(file, 'older snapshot\n');
  const older = gate<unknown>();
  const snapshots: string[] = [];
  request
    .mockImplementationOnce(async () => {
      snapshots.push(readFileSync(file, 'utf8'));
      return older.promise;
    })
    .mockImplementationOnce(async () => {
      snapshots.push(readFileSync(file, 'utf8'));
      return indexed;
    });
  const failed = expect(value.flush()).rejects.toThrow('older pass failed');
  const stopped = value.stop();
  expect(value.stop()).toBe(stopped);
  expect(request).toHaveBeenCalledTimes(1);
  await writeFile(file, 'older snapshot\nnewer persisted data\n');
  historyPolicy.mockReturnValue({ agentDir: directory, cwd: directory, projectTrusted: false });
  older.reject(new Error('older pass failed'));
  await Promise.all([failed, stopped]);
  expect(snapshots).toEqual(['older snapshot\n', 'older snapshot\nnewer persisted data\n']);
  expect(request.mock.calls[1]?.[1]).toMatchObject({ historyPolicy: { projectTrusted: false } });
});

it('keeps the original two-second shutdown budget when an older failure needs a fresh attempt', async () => {
  const { value, request, close } = await capture();
  const older = gate<unknown>();
  request
    .mockReturnValueOnce(older.promise)
    .mockImplementationOnce(
      async (_op, _args, signal) =>
        new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
    );
  const failed = expect(value.flush()).rejects.toThrow('older pass failed');
  const stopped = value.stop();
  await vi.advanceTimersByTimeAsync(1700);
  older.reject(new Error('older pass failed'));
  await failed;
  await vi.advanceTimersByTimeAsync(299);
  expect(request).toHaveBeenCalledTimes(2);
  expect(close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await stopped;
  expect(request.mock.calls[1]?.[2]?.aborted).toBe(true);
  expect(close).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  'does not retry a failed final pass (joined an older pass=%s)',
  async (joining) => {
    const { value, request } = await capture();
    const older = gate<unknown>();
    if (joining) request.mockReturnValueOnce(older.promise);
    request.mockRejectedValueOnce(new Error('final pass failed'));
    const observed = joining
      ? expect(value.flush()).rejects.toThrow('final pass failed')
      : undefined;
    const stopped = value.stop();
    if (joining) older.resolve(indexed);
    await Promise.all([observed, stopped]);
    expect(request).toHaveBeenCalledTimes(joining ? 2 : 1);
  },
);
