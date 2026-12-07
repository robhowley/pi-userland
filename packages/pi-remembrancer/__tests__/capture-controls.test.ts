import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { preserveHandoff } from '../extensions/remembrancer/capture-handoff.js';
import { captureExecution } from '../extensions/remembrancer/config.js';
import { CheckpointStore } from '../extensions/remembrancer/checkpoints.js';
import { launchCaptureWorker } from '../extensions/remembrancer/capture-worker.js';
import {
  parseRemembrancerCommandArgs,
  getRemembrancerArgumentCompletions,
} from '../extensions/remembrancer/index.js';
import { captureExtension } from './fixtures/capture-extension.js';
import { NATIVE_READER_UNAVAILABLE_DIAGNOSTIC } from '../extensions/remembrancer/native-reader.js';

vi.mock('../extensions/remembrancer/capture-worker.js', () => ({
  launchCaptureWorker: vi.fn().mockResolvedValue(123),
}));
let fixture: ReturnType<typeof captureExtension>;
const launch = vi.mocked(launchCaptureWorker);
const command = (args: string) =>
  fixture.commands.get('remembrancer')!.handler(args, { ...fixture.ctx, isIdle: () => true });
const inbox = () => join(dirname(fixture.db!.file), 'capture-inbox');
const ready = () =>
  existsSync(inbox()) ? readdirSync(inbox()).filter((name) => name.endsWith('.ready.json')) : [];

beforeEach(() => {
  vi.clearAllMocks();
  launch.mockResolvedValue(123);
  fixture = captureExtension(true);
  fixture.settings({ disabled: true, autoCapture: false });
});
afterEach(async () => fixture.close());

async function admit(sessionId = 'outgoing') {
  const accepted = await preserveHandoff({
    id: randomUUID(),
    inbox: join(dirname(fixture.db!.file), 'capture-inbox'),
    source: { file: fixture.file, sessionId },
    execution: captureExecution(fixture.ctx),
  });
  const owner = fixture.db!.claimCaptureWorker();
  try {
    fixture.db!.importCaptureJob(owner, accepted.manifest);
  } finally {
    owner.release();
  }
  return accepted.manifest.id;
}

async function fail(
  retryEligible = false,
  sessionId = 'outgoing',
  diagnostic = 'Review rejected: invalid input',
  nowMs = 1_000,
) {
  const id = await admit(sessionId);
  const db = fixture.db!;
  const owner = db.claimCaptureWorker();
  try {
    const attempt = db.claimCaptureAttempt(owner, id, nowMs)!;
    expect(attempt).toBeDefined();
    db.failCaptureJob(owner, attempt, diagnostic, retryEligible, nowMs);
  } finally {
    owner.release();
  }
  return id;
}

it('parses only exact capture commands and completes actions, not job prefixes', () => {
  for (const action of ['now', 'status', 'pause', 'resume']) {
    expect(parseRemembrancerCommandArgs(`capture ${action}`)).toEqual({
      ok: true,
      mode: 'capture',
      action,
    });
  }
  expect(parseRemembrancerCommandArgs('capture status details')).toMatchObject({
    ok: true,
    mode: 'capture',
  });
  expect(parseRemembrancerCommandArgs('capture retry exact-id')).toEqual({
    ok: true,
    mode: 'capture',
    action: 'retry',
    jobId: 'exact-id',
  });
  for (const args of [
    'capture',
    'capture now extra',
    'capture status extra',
    'capture status detail',
    'capture status --details',
    'capture status details extra',
    'capture details',
    'capture pause details',
    'capture resume details',
    'capture now details',
    'capture pause extra',
    'capture resume extra',
    'capture retry',
    'capture retry one two',
    'capture retry-all',
  ]) {
    expect(parseRemembrancerCommandArgs(args).ok).toBe(false);
  }
  expect(getRemembrancerArgumentCompletions('capture ')).toEqual([
    { value: 'capture now', label: 'now' },
    { value: 'capture status', label: 'status' },
    { value: 'capture pause', label: 'pause' },
    { value: 'capture resume', label: 'resume' },
    { value: 'capture retry ', label: 'retry' },
  ]);
  expect(getRemembrancerArgumentCompletions('capture re')).toHaveLength(2);
  expect(getRemembrancerArgumentCompletions('capture retry ')).toBeNull();
  for (const prefix of ['capture status ', 'capture status d', 'capture status det']) {
    expect(getRemembrancerArgumentCompletions(prefix)).toEqual([
      { value: 'capture status details', label: 'details' },
    ]);
  }
  for (const prefix of [
    'capture status --',
    'capture status extra',
    'capture status details ',
    'capture status details extra',
    'capture pause ',
    'capture resume ',
    'capture now ',
  ]) {
    expect(getRemembrancerArgumentCompletions(prefix)).toBeNull();
  }
});

it('capture now preserves the current session before waking the worker without a model turn', async () => {
  fixture.settings({ autoCapture: true });
  fixture.db!.setCapturePaused(true);
  const before = readFileSync(fixture.file, 'utf8');
  launch.mockImplementationOnce(async (database, acceptedInbox, host) => {
    expect(database).toBe(fixture.db!.file);
    expect(acceptedInbox).toBe(inbox());
    expect(ready()).toHaveLength(1);
    const manifest = JSON.parse(readFileSync(join(inbox(), ready()[0]!), 'utf8'));
    expect(manifest.source).toMatchObject({ file: fixture.file, sessionId: 'outgoing' });
    expect(manifest.execution).toEqual(captureExecution(fixture.ctx));
    expect(host).toEqual(manifest.execution.host);
    writeFileSync(fixture.file, before + '\n');
    expect(readFileSync(manifest.snapshot, 'utf8')).toBe(before);
    return 123;
  });
  await command('capture now');
  expect(launch).toHaveBeenCalledOnce();
  const manifest = JSON.parse(readFileSync(join(inbox(), ready()[0]!), 'utf8'));
  expect(fixture.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining(
      `Capture accepted: ${manifest.id}. Worker wake requested; review may wait.`,
    ),
    'info',
  );
  expect(fixture.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining('/remembrancer capture status and /remembrancer proposals'),
    'info',
  );
  expect(fixture.db!.captureStatus()).toEqual({ paused: true, jobs: [] });
  expect(fixture.send).not.toHaveBeenCalled();
});

it.each([
  ['print', 'interactive Pi terminal'],
  ['json', 'interactive Pi terminal'],
  ['rpc', 'interactive Pi terminal'],
  ['no-ui', 'interactive Pi terminal'],
  ['busy', 'Pi is busy'],
  ['unsaved', 'saved Pi session'],
  ['disabled', 'autoCapture true'],
  ['not-authorized', 'autoCapture true'],
  ['no-model', 'requires the outgoing model'],
  ['missing-transcript', 'preservation-failed'],
])('capture now refuses %s without queuing or waking', async (scenario, message) => {
  fixture.settings({ autoCapture: true, disabled: scenario === 'disabled' });
  if (scenario === 'not-authorized') fixture.settings({ autoCapture: false });
  if (scenario === 'missing-transcript') unlinkSync(fixture.file);
  const ctx = {
    ...fixture.ctx,
    isIdle: () => scenario !== 'busy',
    ...(scenario === 'print' || scenario === 'json' || scenario === 'rpc'
      ? { mode: scenario }
      : {}),
    ...(scenario === 'no-ui' ? { hasUI: false } : {}),
    ...(scenario === 'no-model' ? { model: undefined } : {}),
    ...(scenario === 'unsaved'
      ? { sessionManager: { ...fixture.ctx.sessionManager, getSessionFile: () => undefined } }
      : {}),
  } as typeof fixture.ctx;
  await fixture.commands.get('remembrancer')!.handler('capture now', ctx);
  expect(ready()).toEqual([]);
  expect(launch).not.toHaveBeenCalled();
  expect(fixture.db!.captureStatus().jobs).toEqual([]);
  expect(fixture.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining(message), 'error');
  expect(fixture.send).not.toHaveBeenCalled();
});

it('capture now keeps the accepted job recoverable when launch fails', async () => {
  fixture.settings({ autoCapture: true });
  launch.mockRejectedValueOnce(new Error('offline launcher'));
  await command('capture now');
  expect(ready()).toHaveLength(1);
  const manifest = JSON.parse(readFileSync(join(inbox(), ready()[0]!), 'utf8'));
  expect(readFileSync(manifest.snapshot, 'utf8')).toBe(readFileSync(fixture.file, 'utf8'));
  expect(fixture.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining('state saved; worker launch failed'),
    'warning',
  );
  expect(fixture.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining(`Capture accepted: ${manifest.id}`),
    'info',
  );
  expect(vi.mocked(fixture.ctx.ui.notify).mock.calls.some(([, level]) => level === 'error')).toBe(
    false,
  );
});

it('status, pause and resume remain available while disabled without a model turn', async () => {
  await command('capture pause');
  expect(fixture.db!.captureStatus().paused).toBe(true);
  await command('capture status');
  expect(fixture.ctx.ui.notify).toHaveBeenCalledWith(
    'Capture: paused; no unresolved jobs\nDetails: /remembrancer capture status details',
    'info',
  );
  await command('capture status details');
  expect(fixture.ctx.ui.notify).toHaveBeenLastCalledWith(
    'Capture: paused\n\nNo unresolved jobs.',
    'info',
  );
  expect(fixture.db!.captureStatus()).toEqual({ paused: true, jobs: [] });
  expect(launch).not.toHaveBeenCalled();
  await command('capture resume');
  expect(fixture.db!.captureStatus().paused).toBe(false);
  expect(launch).toHaveBeenCalledOnce();
  expect(fixture.send).not.toHaveBeenCalled();
  expect(fixture.tools).toEqual([]);
});

it('empty status describes stored jobs, not unimported inbox signals', async () => {
  const accepted = await preserveHandoff({
    id: randomUUID(),
    inbox: inbox(),
    source: { file: fixture.file, sessionId: 'outgoing' },
    execution: captureExecution(fixture.ctx),
  });
  await command('capture status');
  expect(fixture.ctx.ui.notify).toHaveBeenLastCalledWith(
    'Capture: no unresolved jobs\nDetails: /remembrancer capture status details',
    'info',
  );
  expect(ready()).toContain(`${accepted.manifest.id}.ready.json`);
  expect(fixture.db!.captureStatus()).toEqual({ paused: false, jobs: [] });
  await command('capture status details');
  expect(fixture.ctx.ui.notify).toHaveBeenLastCalledWith(
    'Capture: running permitted\n\nNo unresolved jobs.',
    'info',
  );
  expect(launch).not.toHaveBeenCalled();
  expect(fixture.send).not.toHaveBeenCalled();
});

it('summary counts disjoint states with stopped and non-stopped session predecessors', async () => {
  const now = 100_000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const stopped = await fail(false, 'stopped', 'Review rejected: invalid input', now);
  const waitingOnStopped = await admit('stopped');
  const delayed = await fail(true, 'delayed', 'Temporary private failure', now);
  const waitingOnEarlier = await admit('delayed');
  const due = await fail(true, 'due', 'Temporary private failure', now - 60_000);
  const queued = await admit('ordinary');
  const active = await admit('active');
  const owner = fixture.db!.claimCaptureWorker();
  try {
    expect(fixture.db!.claimCaptureAttempt(owner, active, now)).toBeDefined();
    const before = fixture.db!.captureStatus();
    expect(before.jobs.find((job) => job.manifest.id === waitingOnStopped)?.blockedBy).toBe(
      stopped,
    );
    expect(before.jobs.find((job) => job.manifest.id === waitingOnEarlier)?.blockedBy).toBe(
      delayed,
    );
    const setPaused = vi.spyOn(CheckpointStore.prototype, 'setCapturePaused');
    const retry = vi.spyOn(CheckpointStore.prototype, 'retryCaptureJob');
    const claim = vi.spyOn(CheckpointStore.prototype, 'claimCaptureWorker');
    for (const args of ['capture status', 'capture status details']) {
      await command(args);
      const message = vi.mocked(fixture.ctx.ui.notify).mock.calls.at(-1)![0];
      if (args === 'capture status') {
        expect(message).toMatch(/^Capture: /);
        // Category ordering is presentation, not part of the count contract.
        for (const phrase of [
          '1 active',
          '1 stopped',
          '1 waiting on a stopped job',
          '1 waiting on another job',
          '1 retry scheduled',
          '2 queued',
        ]) {
          expect(message).toContain(phrase);
        }
        expect(message).toContain('Details: /remembrancer capture status details');
        for (const hidden of [
          stopped,
          waitingOnStopped,
          waitingOnEarlier,
          delayed,
          due,
          queued,
          active,
          'Temporary private failure',
          'Review rejected',
          '1970-',
          'attempts',
          'ready',
          'paused',
          'Task proposals:',
          'session reader unavailable',
        ]) {
          expect(message).not.toContain(hidden);
        }
      } else {
        for (const id of [
          stopped,
          waitingOnStopped,
          waitingOnEarlier,
          delayed,
          due,
          queued,
          active,
        ]) {
          expect(message).toContain(id);
        }
        expect(message).toContain('Temporary private failure');
        expect(message).toContain('Next attempt due: 1970-01-01T00:02:40.000Z');
      }
    }
    expect(fixture.db!.captureStatus()).toEqual(before);
    expect(setPaused).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(fixture.ctx.ui.confirm).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(fixture.send).not.toHaveBeenCalled();
  } finally {
    owner.release();
  }
});

it.each([false, true])(
  'summary recognizes only the exact reader diagnostic (with other stopped: %s)',
  async (withOther) => {
    await fail(false, 'reader', NATIVE_READER_UNAVAILABLE_DIAGNOSTIC);
    if (withOther) {
      await fail(
        false,
        'unknown',
        `${NATIVE_READER_UNAVAILABLE_DIAGNOSTIC} Additional private context`,
      );
      await fail(false, 'unrelated', 'Unknown private storage failure');
    }
    await command('capture status');
    const summary = vi.mocked(fixture.ctx.ui.notify).mock.calls.at(-1)![0];
    expect(summary).toContain(`${withOther ? 3 : 1} stopped`);
    expect(summary).toContain('1 session reader unavailable');
    if (withOther) expect(summary).toContain('2 other stopped jobs');
    else expect(summary).not.toContain('other stopped');
    for (const text of [
      NATIVE_READER_UNAVAILABLE_DIAGNOSTIC,
      'Additional private context',
      'Unknown private storage failure',
      'reviewer failure',
    ]) {
      expect(summary).not.toContain(text);
    }
    await command('capture status details');
    const details = vi.mocked(fixture.ctx.ui.notify).mock.calls.at(-1)![0];
    expect(details).toContain(NATIVE_READER_UNAVAILABLE_DIAGNOSTIC);
    if (withOther) {
      expect(details).toContain('Additional private context');
      expect(details).toContain('Unknown private storage failure');
    }
  },
);

it('summary separates unsupported saved rows from queued work and preserves their blockers', async () => {
  const earlier = await admit();
  const unsupported = await admit();
  const sql = new DatabaseSync(fixture.db!.file);
  try {
    sql
      .prepare("UPDATE capture_jobs SET body = json_set(body, '$.version', 99) WHERE id = ?")
      .run(unsupported);
  } finally {
    sql.close();
  }
  await admit('ordinary');
  expect(
    fixture.db!.captureStatus().jobs.find((job) => job.manifest.id === earlier)?.blockedBy,
  ).toBe(unsupported);
  await command('capture status');
  const message = vi.mocked(fixture.ctx.ui.notify).mock.calls.at(-1)![0];
  expect(message).toContain('1 unsupported saved job');
  expect(message).toContain('1 waiting on another job');
  expect(message).toContain('1 queued');
  expect(message).not.toContain('2 queued');
  expect(message).not.toContain(unsupported);
  expect(fixture.db!.captureJob(unsupported)?.manifest.version).toBe(99);
  expect(launch).not.toHaveBeenCalled();
});

it('counts pending task proposals independently of unresolved jobs', async () => {
  const id = await admit();
  const owner = fixture.db!.claimCaptureWorker();
  try {
    const attempt = fixture.db!.claimCaptureAttempt(owner, id)!;
    const review = fixture.db!.prepareCaptureJob(owner, attempt);
    while (review.page()['hasMore']) {
      /* deliver every continuation */
    }
    const submission = {
      change: {
        operation: 'add' as const,
        fields: { description: 'Send comparison' },
        annotations: [],
      },
      expected: null,
      question: null,
      explanation: 'User promised the comparison.',
      references: [
        {
          sessionId: 'outgoing',
          branchId: 'promise',
          entryId: 'promise',
          editId: null,
          offset: 0,
          quote: 'Send Maya',
        },
      ],
    };
    const saved = fixture.db!.finishCaptureJob(owner, attempt, [
      submission,
      submission,
      submission,
    ]);
    fixture.db!.dismissProposal(saved[0]!.id, saved[0]!.revision);
  } finally {
    owner.release();
  }
  expect(fixture.db!.captureStatus().jobs).toEqual([]);
  expect(fixture.db!.proposalCount()).toBe(2);
  await command('capture status');
  expect(fixture.ctx.ui.notify).toHaveBeenLastCalledWith(
    'Capture: no unresolved jobs\nTask proposals: 2 pending approval\nDetails: /remembrancer capture status details',
    'info',
  );
  await fail();
  await command('capture status');
  const message = vi.mocked(fixture.ctx.ui.notify).mock.calls.at(-1)![0];
  expect(message).toContain('1 stopped');
  expect(message).toContain('Task proposals: 2 pending approval');
  expect(message).not.toContain('/remembrancer proposals');
  expect(fixture.db!.proposalCount()).toBe(2);
  expect(launch).not.toHaveBeenCalled();
  expect(fixture.send).not.toHaveBeenCalled();
});

it('status details shows current allowance, stopped diagnostic and actual predecessor IDs', async () => {
  const stopped = await fail();
  const blocked = await admit();
  await command('capture status details');
  const message = vi.mocked(fixture.ctx.ui.notify).mock.calls.at(-1)![0];
  expect(message).toContain(stopped);
  expect(message).toContain(blocked);
  expect(message).toContain(
    'Current allowance: 1/2 attempts used, 1 remaining (not lifetime history)',
  );
  expect(message).toContain('Stopped reason: Review rejected: invalid input');
  expect(message).toContain(`Blocked by predecessor: ${stopped}`);
  expect(message).toContain('Next attempt due: none');
  expect(launch).not.toHaveBeenCalled();
});

it('status details displays persisted retry due time without launching work', async () => {
  await fail(true);
  await command('capture status details');
  expect(fixture.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining('Next attempt due: 1970-01-01T00:01:01.000Z'),
    'info',
  );
  expect(launch).not.toHaveBeenCalled();
});

it('confirmed exact retry passes the displayed revision and preserves pause and predecessors', async () => {
  const predecessor = await fail();
  const id = await admit();
  await command('capture pause');
  const before = fixture.db!.captureJob(predecessor)!;
  const retry = vi.spyOn(CheckpointStore.prototype, 'retryCaptureJob');
  vi.mocked(fixture.ctx.ui.confirm).mockResolvedValue(true);
  await command(`capture retry ${predecessor}`);
  expect(fixture.ctx.ui.confirm).toHaveBeenCalledWith(
    'Retry capture job?',
    expect.stringContaining('Stopped reason: Review rejected: invalid input'),
  );
  const prompt = vi.mocked(fixture.ctx.ui.confirm).mock.calls[0]![1];
  expect(prompt).toContain('Current allowance: 1/2 attempts used, 1 remaining');
  expect(prompt).toContain('2 fresh whole-review attempts');
  expect(prompt).toContain('is paused and stays paused');
  expect(retry).toHaveBeenCalledExactlyOnceWith(predecessor, before.revision);
  expect(fixture.db!.captureJob(predecessor)).toMatchObject({
    attemptCount: 0,
    revision: before.revision + 1,
    nextAttemptAt: null,
  });
  expect(fixture.db!.captureStatus()).toMatchObject({
    paused: true,
    jobs: expect.arrayContaining([
      expect.objectContaining({
        manifest: expect.objectContaining({ id }),
        blockedBy: predecessor,
      }),
    ]),
  });
  expect(launch).toHaveBeenCalledOnce();
  await command(`capture retry ${predecessor}`);
  expect(fixture.ctx.ui.confirm).toHaveBeenCalledOnce();
  expect(launch).toHaveBeenCalledOnce();
});

it.each([false, undefined])(
  'cancelled confirmation (%s) never changes allowance or wakes work',
  async (confirmed) => {
    const id = await fail();
    const before = fixture.db!.captureJob(id);
    vi.mocked(fixture.ctx.ui.confirm).mockResolvedValue(confirmed as boolean);
    await command(`capture retry ${id}`);
    expect(fixture.db!.captureJob(id)).toEqual(before);
    expect(launch).not.toHaveBeenCalled();
  },
);

it.each([
  { mode: 'print', hasUI: false },
  { mode: 'json', hasUI: false },
  { mode: 'rpc', hasUI: true },
] as const)(
  'rejects $mode retry even if a confirm implementation would approve',
  async ({ mode, hasUI }) => {
    const id = await fail();
    const before = fixture.db!.captureJob(id);
    vi.mocked(fixture.ctx.ui.confirm).mockResolvedValue(true);
    await fixture.commands
      .get('remembrancer')!
      .handler(`capture retry ${id}`, { ...fixture.ctx, hasUI, mode });
    expect(fixture.ctx.ui.confirm).not.toHaveBeenCalled();
    expect(fixture.db!.captureJob(id)).toEqual(before);
    expect(launch).not.toHaveBeenCalled();
    expect(fixture.ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining('explicit UI confirmation'),
      'error',
    );
  },
);

it('rejects prefixes and batch requests without confirmation', async () => {
  const id = await fail();
  const before = fixture.db!.captureJob(id);
  await command(`capture retry ${id.slice(0, 8)}`);
  await command(`capture retry ${id} ${id}`);
  expect(fixture.ctx.ui.confirm).not.toHaveBeenCalled();
  expect(fixture.db!.captureJob(id)).toEqual(before);
  expect(launch).not.toHaveBeenCalled();
});

it('rejects stale confirmation after another connection deliberately retries', async () => {
  const id = await fail();
  vi.mocked(fixture.ctx.ui.confirm).mockImplementation(async () => {
    fixture.db!.retryCaptureJob(id, fixture.db!.captureJob(id)!.revision);
    return true;
  });
  await command(`capture retry ${id}`);
  expect(fixture.db!.captureJob(id)).toMatchObject({ attemptCount: 0 });
  expect(fixture.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining('Capture control failed:'),
    'error',
  );
  expect(launch).not.toHaveBeenCalled();
});

it('only one of two pending confirmations grants a fresh allowance', async () => {
  const id = await fail();
  const revision = fixture.db!.captureJob(id)!.revision;
  const confirmations: Array<(approved: boolean) => void> = [];
  vi.mocked(fixture.ctx.ui.confirm).mockImplementation(
    () => new Promise<boolean>((resolve) => confirmations.push(resolve)),
  );
  const first = command(`capture retry ${id}`);
  const second = command(`capture retry ${id}`);
  expect(confirmations).toHaveLength(2);
  confirmations[0]!(true);
  await first;
  confirmations[1]!(true);
  await second;
  expect(fixture.db!.captureJob(id)).toMatchObject({ revision: revision + 1, attemptCount: 0 });
  expect(launch).toHaveBeenCalledOnce();
  expect(fixture.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining('Capture control failed:'),
    'error',
  );
});

it('resume does not replenish stopped allowance and launch failure leaves state saved', async () => {
  const id = await fail();
  const before = fixture.db!.captureJob(id);
  await command('capture pause');
  launch.mockRejectedValueOnce(new Error('offline launcher'));
  await command('capture resume');
  expect(fixture.db!.captureStatus().paused).toBe(false);
  expect(fixture.db!.captureJob(id)).toEqual(before);
  expect(fixture.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining('state saved; worker launch failed'),
    'warning',
  );
});
