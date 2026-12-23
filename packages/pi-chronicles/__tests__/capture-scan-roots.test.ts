import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChroniclesRuntime } from '../extensions/chronicles/capture.js';
import { NativeError, type RpcClient } from '../extensions/chronicles/native.js';

let directory: string;
let runtime: ChroniclesRuntime | undefined;
const queueFull = 'Chronicles request queue is full; retry shortly.';
const queueRejection = () => Object.assign(new Error(queueFull), { code: 'BUSY' });

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'scan-roots-'));
});

afterEach(async () => {
  runtime?.suspend();
  await runtime?.stop();
  runtime = undefined;
  await rm(directory, { recursive: true, force: true });
});

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(rootCount: number) {
  const roots = Array.from({ length: rootCount }, (_, i) => join(directory, `root-${i}`));
  const policy = { agentDir: directory, cwd: directory, projectTrusted: true };
  const historyPolicy = vi.fn(() => policy);
  const request = vi.fn<RpcClient['request']>();
  const onError = vi.fn();
  const value = new ChroniclesRuntime({
    indexDir: directory,
    sessionRoots: roots,
    historyPolicy,
    onError,
    clientFactory: () => ({ request, close: async () => {} }),
  });
  runtime = value;
  return { value, roots, request, onError, historyPolicy, policy };
}

it.each([65, 66])('scans %i unique planned roots, including the live dirname', async (size) => {
  const { value, roots, request, historyPolicy, policy } = fixture(size - 1);
  roots.push(roots[0]!); // An exact recurring root does not consume a batch slot.
  const file = join(directory, 'live', 'session.jsonl');
  const planned = [...new Set([...roots, dirname(file)])];
  const first = gate<unknown>();
  request.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ scanned: 2, excluded: 1 });
  value.start(file);
  const pending = value.scan();
  expect(request).toHaveBeenCalledTimes(1);
  const newPolicy = { ...policy, projectTrusted: false };
  historyPolicy.mockReturnValue(newPolicy);
  first.resolve({ scanned: 3, added: 2, indexed: 2, unchanged: 1 });
  await expect(pending).resolves.toMatchObject({ scanned: 5, added: 2, indexed: 2, excluded: 1 });
  expect(request.mock.calls.map(([op, args]) => [op, args])).toEqual([
    ['scan_history', { roots: planned.slice(0, 64), force: false, historyPolicy: policy }],
    ['scan_history', { roots: planned.slice(64), force: false, historyPolicy: newPolicy }],
  ]);
});

it.each([true, false])('reports source error and lost reply (force=%s)', async (force) => {
  const { value, request, onError, roots } = fixture(129);
  const denied = join(directory, 'unreadable.jsonl');
  request
    .mockResolvedValueOnce({
      scanned: 2,
      added: 1,
      errors: 1,
      sources: [{ status: 'error', sourcePath: denied, error: 'permission denied' }],
    })
    .mockRejectedValueOnce(new NativeError('OUTCOME_UNKNOWN', 'changes may have committed'));
  const sourceIssue = expect.stringContaining(`${denied} (permission denied)`);
  const batchIssue = expect.stringMatching(/batch 2.*not confirmed.*changes may have committed/u);
  const counts = expect.stringContaining('1 entries added, 2 files checked');
  if (force) {
    const result = await value.syncHistory();
    expect(result).toMatchObject({ added: 1, scanned: 2 });
    expect(result.issues.join('\n')).toEqual(sourceIssue);
    expect(result.issues.join('\n')).toEqual(batchIssue);
    expect(onError).not.toHaveBeenCalled();
  } else {
    const failure = await value.scan().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toEqual(sourceIssue);
    expect((failure as Error).message).toEqual(batchIssue);
    expect((failure as Error).message).toEqual(counts);
    expect(onError).toHaveBeenCalledExactlyOnceWith(batchIssue);
    expect(onError).toHaveBeenCalledWith(sourceIssue);
    expect(onError).toHaveBeenCalledWith(counts);
    expect(value.state().scanIssue).toEqual(counts);
  }
  expect(value.state().scanIssue).toEqual(sourceIssue);
  expect(value.state().scanIssue).toEqual(batchIssue);
  expect(request.mock.calls.map(([op, args]) => [op, args?.['force'], args?.['roots']])).toEqual([
    ['scan_history', force, roots.slice(0, 64)],
    ['scan_history', force, roots.slice(64, 128)],
  ]);
});

it.each([false, true])('reports joined uncertainty (live held=%s)', async (held) => {
  const { value, request, onError, roots } = fixture(129);
  const second = gate<unknown>();
  const reached = gate<void>();
  const live = gate<unknown>();
  const file = join(roots[0]!, 'current.jsonl');
  const failed = { status: 'error', sourcePath: file, error: 'permission denied' };
  request
    .mockResolvedValueOnce({ scanned: 2, added: 1, sources: held ? [failed] : [] })
    .mockImplementationOnce(() => {
      reached.resolve();
      return second.promise;
    });
  if (held) request.mockReturnValueOnce(live.promise);
  request.mockResolvedValue({ scanned: 0, added: 0, sources: [{ status: 'indexed' }] });
  if (held) value.start(file);
  const automatic = value.scan();
  const lost = automatic.catch((error: unknown) => error);
  await reached.promise;
  const command = value.syncHistory();
  // Reject with a plain Error, as the daemon wire envelope can do.
  const failure = Object.assign(new Error('changes may have committed'), {
    code: 'OUTCOME_UNKNOWN',
  });
  second.resolve(Promise.reject(failure));
  if (held) {
    await lost;
    expect(value.state().scanning).toBe(false);
    live.resolve({ added: 3, sources: [{ status: 'indexed', sourcePath: file }] });
  }
  const result = await command;
  expect(result).toMatchObject({ added: held ? 4 : 1, scanned: 2 });
  expect(result.issues.join('\n')).toContain('batch 2 not confirmed');
  expect(result.issues.join('\n')).toContain('1 later root not dispatched');
  if (held) expect(result.issues.join('\n')).toContain(`${file} (permission denied)`);
  expect(value.state().lastError).not.toContain('Cannot index');
  expect(onError).not.toHaveBeenCalled();
  expect(await lost).toMatchObject({
    cause: failure,
    message: expect.stringContaining('batch 2 not confirmed'),
  });
  const scans = () => request.mock.calls.filter(([op]) => op === 'scan_history');
  expect(scans().map(([, args]) => args?.['force'])).toEqual([false, false]);
  await value.syncHistory(); // A later, independent command is allowed to rescan.
  expect(scans().map(([, args]) => args?.['force'])).toEqual([false, false, true, true, true]);
});

it.each([1, 2])('preserves acknowledged results after known failure of batch %i', async (batch) => {
  const { value, request, onError } = fixture(129);
  if (batch === 2) request.mockResolvedValueOnce({ scanned: 2, added: 1 });
  request.mockRejectedValueOnce(
    batch === 1
      ? new Error('Chronicles request exceeds 1 MiB.')
      : Object.assign(new Error('rejected by daemon'), { code: 'INVALID_ARGUMENT' }),
  );
  const result = await value.syncHistory();
  expect(result).toMatchObject({ added: batch === 1 ? 0 : 1, scanned: batch === 1 ? 0 : 2 });
  const issue = result.issues.join('\n');
  expect(issue).toContain(`batch ${batch} failed`);
  expect(issue).toContain(
    batch === 1 ? '65 later roots not dispatched' : '1 later root not dispatched',
  );
  expect(issue).not.toMatch(/unconfirmed|not confirmed|may have committed/);
  expect(value.state().scanIssue).toContain(`batch ${batch} failed`);
  expect(onError).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(batch);
});

it.each(['automatic', 'automatic with source issues', 'manual'])(
  'preserves acknowledged batches after a later admission rejection (%s)',
  async (mode) => {
    const { value, request, onError } = fixture(129);
    const warning = 'write committed; refresh failed';
    const hasSourceIssues = mode !== 'automatic';
    const failure = queueRejection();
    request
      .mockResolvedValueOnce({
        added: 3,
        scanned: 5,
        busy: true,
        deferred: 2,
        ...(hasSourceIssues
          ? {
              errors: 1,
              sources: [
                { status: 'error', sourcePath: 'denied.jsonl', error: 'permission denied' },
                { status: 'indexed', warning },
              ],
            }
          : {}),
      })
      .mockRejectedValueOnce(failure);

    const batchIssue = `batch 2 rejected: ${queueFull}`;
    const sourceIssue = 'denied.jsonl (permission denied)';
    if (mode === 'manual') {
      const result = await value.syncHistory();
      expect(result).toMatchObject({ added: 3, scanned: 5, warnings: [warning] });
      expect(result.issues.join('\n')).toContain(batchIssue);
      expect(result.issues.join('\n')).toContain(sourceIssue);
      expect(result.issues.join('\n')).not.toContain('may have committed');
      expect(onError).not.toHaveBeenCalled();
    } else {
      await expect(value.scan()).rejects.toMatchObject({
        cause: failure,
        report: { added: 3, scanned: 5 },
      });
      if (hasSourceIssues) {
        expect(onError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(sourceIssue));
        expect(onError.mock.lastCall?.[0]).toContain(warning);
        expect(onError.mock.lastCall?.[0]).toContain('3 entries added, 5 files checked');
        expect(onError.mock.lastCall?.[0]).not.toContain(queueFull);
      } else expect(onError).not.toHaveBeenCalled();
    }
    const { scanIssue, lastError } = value.state();
    expect(scanIssue).toContain(batchIssue);
    expect(scanIssue).toContain('1 later root not dispatched');
    expect(scanIssue).toContain('another scan is running; 2 deferred files');
    expect(scanIssue).toContain('3 entries added, 5 files checked');
    const { issues } = await value.flush(undefined, 'search');
    expect(issues).toContain(scanIssue);
    if (hasSourceIssues) {
      expect(scanIssue).toContain(sourceIssue);
      expect(lastError).toContain(warning);
      expect(issues).toContain(warning);
    }
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it('reports zero acknowledged work if the first batch reply is lost', async () => {
  const { value, request } = fixture(65);
  request.mockRejectedValueOnce(new NativeError('OUTCOME_UNKNOWN', 'changes may have committed'));
  const result = await value.syncHistory();
  expect(result).toMatchObject({ added: 0, scanned: 0 });
  expect(result.issues.join('\n')).toMatch(/batch 1 not confirmed.*may have committed/u);
  expect(result.issues.join('\n')).toContain('1 later root not dispatched');
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([false, true])('forces after a completed pass (source error=%s)', async (failed) => {
  const { value, request, onError } = fixture(65);
  const second = gate<unknown>();
  request
    .mockResolvedValueOnce({ added: 4, scanned: 3, errors: failed ? 1 : 0 })
    .mockReturnValueOnce(second.promise)
    .mockResolvedValue({ added: 0, scanned: 2, excluded: 2 });
  const automatic = value.scan();
  const settled = failed
    ? expect(automatic).rejects.toThrow('1 source errors')
    : expect(automatic).resolves.toMatchObject({ errors: 0 });
  const command = value.syncHistory();
  second.resolve({ added: 2, scanned: 1 });
  await settled;
  const result = await command;
  expect(result).toMatchObject({ added: 0, scanned: 4, excluded: 4 });
  if (failed) {
    expect(result.issues.join('\n')).toContain('1 source errors');
    expect(result.issues.join('\n')).toContain('6 entries added, 4 files checked');
  } else {
    expect(result.issues).toEqual([]);
  }
  expect(onError).not.toHaveBeenCalled();
  expect(request.mock.calls.map(([, args]) => args?.['force'])).toEqual([false, false, true, true]);
  await expect(value.syncHistory()).resolves.toMatchObject({ issues: [] });
});

it.each(['INVALID_ARGUMENT', 'BUSY'])(
  'reports a joined definitive batch failure (%s) after the forced follow-up',
  async (code) => {
    const { value, request, onError } = fixture(129);
    const second = gate<unknown>();
    request
      .mockResolvedValueOnce({ added: 6, scanned: 4 })
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue({ added: 0, scanned: 1, excluded: 1 });
    const batchIssue =
      code === 'BUSY' ? `batch 2 rejected: ${queueFull}` : 'batch 2 failed: rejected by daemon';
    const settled = expect(value.scan()).rejects.toThrow(batchIssue);
    const command = value.syncHistory();
    second.resolve(
      Promise.reject(
        code === 'BUSY' ? queueRejection() : new NativeError(code, 'rejected by daemon'),
      ),
    );
    await settled;
    const result = await command;
    expect(result).toMatchObject({ added: 0, scanned: 3, excluded: 3 });
    const issue = result.issues.join('\n');
    expect(issue).toContain(batchIssue);
    expect(issue).toContain('1 later root not dispatched');
    expect(issue).toContain('6 entries added, 4 files checked');
    expect(issue).not.toContain('may have committed');
    expect(onError).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([, args]) => args?.['force'])).toEqual([
      false,
      false,
      true,
      true,
      true,
    ]);
  },
);

it.each(['source error', 'admission rejection', 'both'])(
  'notifies only substantive joined issues if live sync prevents the summary (%s)',
  async (earlierIssue) => {
    const { value, request, onError, roots } = fixture(65);
    const reached = gate<void>();
    const second = gate<unknown>();
    const live = gate<unknown>();
    const sourceError = earlierIssue !== 'admission rejection';
    request
      .mockResolvedValueOnce({ added: 2, scanned: 2, errors: sourceError ? 1 : 0 })
      .mockImplementationOnce(() => {
        reached.resolve();
        return second.promise;
      })
      .mockReturnValueOnce(live.promise)
      .mockResolvedValue({ added: 0, scanned: 0, sources: [{ status: 'indexed' }] });
    value.start(join(roots[0]!, 'current.jsonl'));
    const rejected = earlierIssue !== 'source error';
    const settled = expect(value.scan()).rejects.toThrow(rejected ? queueFull : '1 source errors');
    await reached.promise;
    const failed = expect(value.syncHistory()).rejects.toThrow('live request failed');
    second.resolve(rejected ? Promise.reject(queueRejection()) : { added: 1, scanned: 1 });
    await settled;
    live.resolve(Promise.reject(new Error('live request failed')));
    await failed;
    if (sourceError) {
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('1 source errors'));
      expect(onError.mock.lastCall?.[0]).toContain(
        rejected ? '2 entries added, 2 files checked' : '3 entries added, 3 files checked',
      );
      expect(onError.mock.lastCall?.[0]).not.toContain(queueFull);
    } else expect(onError).not.toHaveBeenCalled();
    await expect(value.syncHistory()).resolves.toMatchObject({ issues: [] });
  },
);

it('still forces after a joined unconfirmed single request', async () => {
  const { value, request } = fixture(64);
  const first = gate<unknown>();
  const failure = new NativeError('OUTCOME_UNKNOWN', 'changes may have committed');
  const forced = { scanned: 1, added: 2 };
  request.mockReturnValueOnce(first.promise).mockResolvedValueOnce(forced);
  const older = expect(value.scan()).rejects.toBe(failure);
  const command = value.syncHistory();
  first.resolve(Promise.reject(failure));
  await older;
  await expect(command).resolves.toMatchObject({ ...forced, issues: [] });
  expect(request.mock.calls.map(([, args]) => args?.['force'])).toEqual([false, true]);
});

it.each([undefined, 'OUTCOME_UNKNOWN'])(
  'does not mute background errors mentioning queue admission (code=%s)',
  async (code) => {
    const { value, request, onError } = fixture(1);
    const error = code
      ? new NativeError(code, `Scan may have committed. ${queueFull}`)
      : new Error(queueFull);
    request.mockRejectedValueOnce(error);
    await expect(value.scan()).rejects.toBe(error);
    expect(onError).toHaveBeenCalledExactlyOnceWith(`History scan failed: ${error.message}`);
  },
);

it.each([false, true])(
  'keeps source warnings on acknowledged background reports (error=%s)',
  async (failed) => {
    const { value, request, onError } = fixture(1);
    const warning = 'write committed; refresh failed';
    request.mockResolvedValueOnce({
      busy: true,
      errors: failed ? 1 : 0,
      sources: [{ status: 'indexed', warning }],
    });
    if (failed) await expect(value.scan()).rejects.toThrow('1 source errors');
    else await expect(value.scan()).resolves.toMatchObject({ busy: true });
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(warning));
    if (failed) expect(onError.mock.lastCall?.[0]).toContain('1 source errors');
    else expect(value.state().scanIssue).toContain('another scan is running');
  },
);

it('preserves one request, the successful result and the rejection at the cap', async () => {
  const { value, request, policy, roots } = fixture(64);
  const report = { scanned: 3, busy: false, sources: [{ status: 'indexed' }] };
  const fail = new Error('request failed');
  request.mockResolvedValueOnce(report).mockRejectedValueOnce(fail);
  await expect(value.scan()).resolves.toBe(report);
  await expect(value.scan()).rejects.toBe(fail);
  expect(request.mock.calls.map(([op, args]) => [op, args])).toEqual(
    Array.from({ length: 2 }, () => [
      'scan_history',
      { roots, force: false, historyPolicy: policy },
    ]),
  );
});

it('keeps a later source error and warning when earlier details fill the sample', async () => {
  const { value, request } = fixture(65);
  request
    .mockResolvedValueOnce({
      scanned: 100,
      added: 100,
      sources: Array.from({ length: 100 }, () => ({ status: 'indexed' })),
    })
    .mockResolvedValueOnce({
      scanned: 2,
      added: 1,
      errors: 1,
      sources: [
        { status: 'error', error: 'unreadable' },
        { status: 'indexed', warning: 'write committed; refresh failed' },
      ],
    });
  const report = await value.scan(true);
  expect(report.sources).toHaveLength(100);
  expect(report.sources).toContainEqual({ status: 'error', error: 'unreadable' });
  expect(report.sources).toContainEqual({
    status: 'indexed',
    warning: 'write committed; refresh failed',
  });
  expect(value.state().lastError).toContain('unreadable');
  expect(value.state().lastError).toContain('write committed; refresh failed');
});

it('does not dispatch later roots after invalidating the scan wait', async () => {
  const { value, request, onError } = fixture(66);
  const held = gate<unknown>();
  request.mockReturnValueOnce(held.promise);
  const pending = value.scan();
  const signal = request.mock.calls[0]?.[2];
  value.suspend();
  expect(signal?.aborted).toBe(true);
  held.resolve({ added: 1, scanned: 1 });
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(request).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
});
