import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, test, vi } from 'vitest';
import { deadlineErrorPrefix, RunLedger } from '../extensions/proc/ledger.ts';
import { projectRunTree } from '../extensions/proc/run-tree.ts';

const session = 'launcher-session';
const otherSession = 'other-conversation';
const childSession = 'child-session';
const home = mkdtempSync(join(import.meta.dirname, '../.run-tree-test-'));
const ledgerDir = join(home, 'ledger');
const runs = join(ledgerDir, 'runs');
process.env.PI_PROC_HOME = home;
const { readRunTree } = await import('../extensions/proc/index.ts');
const ledger = new RunLedger(ledgerDir);
let db;
let insert;

beforeAll(async () => {
  await ledger.initialize();
  db = new DatabaseSync(join(ledgerDir, 'ledger.sqlite'));
  insert = db.prepare(`
    INSERT INTO runs (run_id, parent_run_id, launcher_session_id, session_id, cwd, started_at,
      mode, status, agent, pid, process_identity, finished_at, exit_code, owns_session, revision)
    VALUES (:runId, :parentRunId, :launcherSessionId, :sessionId, :cwd, :startedAt,
      :mode, :status, :agent, :pid, :processIdentity, :finishedAt, :exitCode, 0, 0)
  `);
});
beforeEach(() => {
  db.exec('DELETE FROM runs');
  rmSync(runs, { recursive: true, force: true });
  mkdirSync(runs, { mode: 0o700 });
});
afterAll(() => {
  db?.close();
  ledger.close();
  rmSync(home, { recursive: true, force: true });
});

function insertRun(fields) {
  const record = {
    runId: randomUUID(),
    parentRunId: null,
    launcherSessionId: session,
    sessionId: childSession,
    cwd: home,
    startedAt: '2026-12-10T12:00:00.000Z',
    mode: 'async',
    status: 'completed',
    agent: null,
    pid: null,
    processIdentity: null,
    finishedAt: null,
    exitCode: null,
    ...fields,
  };
  insert.run(record);
  return record.runId;
}

function run(fields, trackingReady = true) {
  const id = insertRun(fields);
  const dir = join(runs, id);
  mkdirSync(dir);
  if (trackingReady) writeFileSync(join(dir, 'tracking-ready'), '');
  return id;
}

function marker(id, value) {
  const dir = join(runs, id);
  writeFileSync(join(dir, 'exit.tmp'), value);
  renameSync(join(dir, 'exit.tmp'), join(dir, 'exit'));
}

test('scopes by launcher, keeps attempts separate, and follows edges across modes and worktrees', async () => {
  const resumed = run({ startedAt: '2026-12-10T14:00:00.000Z' });
  const resumedChild = run({ parentRunId: resumed, launcherSessionId: childSession });
  const root = run({ agent: 'director' });
  const sibling = run({ parentRunId: root, startedAt: '2026-12-10T13:00:00.000Z' });
  const child = run({
    parentRunId: root,
    launcherSessionId: childSession,
    mode: 'sync',
    status: 'failed',
    exitCode: 31,
  });
  const grandchild = run({
    parentRunId: child,
    startedAt: '2026-12-10T11:00:00.000Z',
    cwd: join(home, 'another-worktree'),
    mode: 'detached',
  });
  const unrelated = run({ launcherSessionId: otherSession, sessionId: session });
  const unrelatedChild = run({ parentRunId: unrelated, launcherSessionId: childSession });
  assert.deepEqual(await readRunTree(session), {
    rows: [
      {
        runId: root,
        depth: 0,
        agent: 'director',
        mode: 'async',
        status: 'finished',
        exitCode: null,
      },
      { runId: child, depth: 1, mode: 'sync', status: 'failed', exitCode: 31 },
      { runId: grandchild, depth: 2, mode: 'detached', status: 'finished', exitCode: null },
      { runId: sibling, depth: 1, mode: 'async', status: 'finished', exitCode: null },
      { runId: resumed, depth: 0, mode: 'async', status: 'finished', exitCode: null },
      { runId: resumedChild, depth: 1, mode: 'async', status: 'finished', exitCode: null },
    ],
    partial: false,
  });
  assert.deepEqual(
    (await readRunTree(otherSession)).rows.map(({ runId, depth }) => [runId, depth]),
    [
      [unrelated, 0],
      [unrelatedChild, 1],
    ],
  );
});

test('orders timed siblings by newest recorded finish without moving a subtree or changing ownership', async () => {
  const at = (time) => `2026-12-10T${time}:00.000Z`;
  const older = run({ startedAt: at('11:00'), finishedAt: at('12:00') });
  const untimed = run({ startedAt: at('10:00') });
  const newer = run({ startedAt: at('12:00'), finishedAt: at('13:00') });
  const olderChild = run({ parentRunId: newer, startedAt: at('12:01'), finishedAt: at('12:30') });
  const newerChild = run({
    parentRunId: newer,
    startedAt: at('12:02'),
    finishedAt: at('13:10'),
    status: 'failed',
  });
  const grandchild = run({ parentRunId: newerChild, launcherSessionId: otherSession });
  const tiedChild = {
    parentRunId: newer,
    startedAt: at('12:03'),
    finishedAt: at('13:10'),
    launcherSessionId: childSession,
  };
  const high = run({ ...tiedChild, runId: 'ffffffff-0000-0000-0000-000000000000' });
  const low = run({ ...tiedChild, runId: '00000000-0000-0000-0000-000000000000' });
  const tree = await readRunTree(session);
  assert.deepEqual(
    tree.rows.map(({ runId, depth, durationMs }) => [runId, depth, durationMs]),
    [
      [newer, 0, 60 * 60_000],
      [newerChild, 1, 68 * 60_000],
      [grandchild, 2, undefined],
      [low, 1, 67 * 60_000],
      [high, 1, 67 * 60_000],
      [olderChild, 1, 29 * 60_000],
      [older, 0, 60 * 60_000],
      [untimed, 0, undefined],
    ],
  );
  assert.equal(tree.partial, false);
});

test('puts intact root branches with verified live runs on the first page ahead of history', async () => {
  const at = (minutes) => new Date(Date.UTC(2026, 11, 10, 12, minutes)).toISOString();
  const live = { status: 'running', pid: process.pid, processIdentity: 'probe-fixture' };
  const liveRoot = run({ ...live, startedAt: at(3) });
  const director = run({ finishedAt: at(10) });
  const detached = run({
    ...live,
    parentRunId: director,
    launcherSessionId: childSession,
    mode: 'detached',
  });
  const finishedChild = run({ parentRunId: director, finishedAt: at(8) });
  const grandchild = run({ parentRunId: finishedChild });
  const history = Array.from({ length: 26 }, (_, i) => run({ finishedAt: at(20 + i) }));
  const exitOnly = run({ ...live, startedAt: at(1) });
  marker(exitOnly, '0');
  const unknown = run({ ...live, startedAt: at(2) });

  const verifyLive = vi.fn(({ runId }) => runId === detached || runId === liveRoot);
  const tree = await projectRunTree(runs, session, await ledger.discover(session), verifyLive);
  assert.equal(tree.partial, false);
  // The 24-row first page starts with every active branch, even with a full page of history.
  assert.deepEqual(
    tree.rows.map(({ runId, status, depth }) => [runId, status, depth]),
    [
      [director, 'finished', 0],
      [finishedChild, 'finished', 1],
      [grandchild, 'finished', 2],
      [detached, 'running', 1],
      [liveRoot, 'running', 0],
      ...history.reverse().map((id) => [id, 'finished', 0]),
      [exitOnly, 'finished', 0],
      [unknown, 'unknown', 0],
    ],
  );
  assert.deepEqual(
    verifyLive.mock.calls.map(([record]) => record.runId),
    [detached, unknown, liveRoot],
  );
});

test('only projects valid recorded terminal timing, including zero elapsed', async () => {
  const start = '2026-12-10T12:00:00.000Z';
  const running = run({ status: 'running', pid: process.pid, finishedAt: start });
  marker(running, '0');
  const untimed = [
    running,
    run(),
    run({ finishedAt: 'invalid' }),
    run({ finishedAt: '2026-12-10T11:59:00.000Z' }),
  ];
  const zero = run({ finishedAt: start });
  const { rows, partial } = await readRunTree(session);
  assert.equal(partial, false);
  assert.equal(rows[0].runId, zero);
  assert.equal(rows[0].durationMs, 0);
  assert.deepEqual(
    rows.slice(1).map(({ runId }) => runId),
    untimed.sort(),
  );
  assert.ok(
    rows
      .slice(1)
      .every(({ status, durationMs }) => status === 'finished' && durationMs === undefined),
  );
});

test('an unrelated dangling edge does not affect an empty lookup or a launch below it', async () => {
  const parent = insertRun({ launcherSessionId: otherSession, parentRunId: randomUUID() });
  assert.deepEqual(await readRunTree(session), { rows: [], partial: false });

  const child = run({ parentRunId: parent });
  assert.deepEqual(await readRunTree(session), {
    rows: [{ runId: child, depth: 0, mode: 'async', status: 'finished', exitCode: null }],
    partial: false,
  });
});

test('marks only the run with unconfirmed child tracking, independently of status', async () => {
  const root = run();
  const child = run({ parentRunId: root, status: 'failed' }, false);
  const grandchild = run({ parentRunId: child });
  const unrelated = run({ launcherSessionId: otherSession }, false);

  const tree = await readRunTree(session);
  assert.equal(tree.partial, false);
  assert.deepEqual(
    tree.rows.map(({ runId, depth, status, trackingUnconfirmed }) => [
      runId,
      depth,
      status,
      trackingUnconfirmed,
    ]),
    [
      [root, 0, 'finished', undefined],
      [child, 1, 'failed', true],
      [grandchild, 2, 'finished', undefined],
    ],
  );
  writeFileSync(join(runs, child, 'tracking-ready'), '');
  assert.ok((await readRunTree(session)).rows.every((row) => !row.trackingUnconfirmed));
  const other = await readRunTree(otherSession);
  assert.equal(other.rows[0].runId, unrelated);
  assert.equal(other.rows[0].trackingUnconfirmed, true);
});

test('an intentional omission only suppresses missing acknowledgements for running or successful runs', async () => {
  const running = { status: 'running', pid: process.pid };
  const stopped = run({ status: 'failed', exitCode: 143 }, false);
  db.prepare('UPDATE runs SET stopped_at = ? WHERE run_id = ?').run(
    '2026-12-10T12:01:00.000Z',
    stopped,
  );
  const cases = [
    [stopped, 'stopped', true],
    [run({ ...running, processIdentity: 'live' }, false), 'running', undefined],
    [run({}, false), 'finished', undefined],
    [run(running, false), 'finished', undefined, '0'],
    [run(running, false), 'failed', true, '31'],
    [run(running, false), 'unknown', true],
    [run({ status: 'starting' }, false), 'unknown', true],
    [run({ status: 'failed' }, false), 'failed', true],
    [run({ status: 'failed' }), 'failed', undefined],
  ];
  for (const [id, , , exit] of cases) {
    writeFileSync(join(runs, id, 'tracking-disabled'), '');
    if (exit !== undefined) marker(id, exit);
  }
  const tree = await projectRunTree(runs, session, await ledger.discover(session), () => true);
  assert.equal(tree.partial, false);
  const rows = new Map(tree.rows.map((row) => [row.runId, row]));
  for (const [id, status, unconfirmed] of cases) {
    const row = rows.get(id);
    assert.equal(row.status, status);
    assert.equal(row.trackingUnconfirmed, unconfirmed);
  }
});

test('an unusable tracking marker is not evidence of intentional omission', async () => {
  const broken = run({}, false);
  const disabled = run({}, false);
  writeFileSync(join(runs, broken, 'tracking-disabled'), '');
  symlinkSync('missing-target', join(runs, broken, 'tracking-ready'));
  mkdirSync(join(runs, disabled, 'tracking-disabled'));

  const { rows, partial } = await readRunTree(session);
  assert.equal(partial, false);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.status === 'finished' && row.trackingUnconfirmed));
});

test('projects valid exit evidence without changing ledger rows or run files', async () => {
  const root = run({ status: 'failed', exitCode: 17 });
  marker(root, '0');
  const child = run({ parentRunId: root, status: 'running', pid: process.pid });
  const dir = join(runs, child);
  mkdirSync(join(dir, 'stdout.log'));
  mkdirSync(join(dir, 'stderr.log'));
  writeFileSync(join(dir, 'exit.tmp'), '0');
  const readStates = db.prepare('SELECT * FROM runs ORDER BY run_id');
  const states = readStates.all();
  assert.equal((await readRunTree(session)).rows[1].status, 'unknown');
  marker(child, '31');
  const files = readdirSync(dir);
  const snapshot = await readRunTree(session);
  assert.equal(snapshot.rows[0].status, 'failed');
  assert.equal(snapshot.rows[0].exitCode, 17);
  assert.deepEqual(snapshot.rows[1], {
    runId: child,
    mode: 'async',
    status: 'failed',
    exitCode: 31,
    depth: 1,
  });
  assert.equal(snapshot.partial, false);
  assert.deepEqual(readStates.all(), states);
  assert.deepEqual(readdirSync(dir), files);
  assert.equal(readFileSync(join(dir, 'exit'), 'utf8'), '31');
  marker(child, '0');
  assert.equal((await readRunTree(session)).rows[1].status, 'finished');
});

test('roots a cycle at its earliest matching launch, not an earlier descendant or other launch', async () => {
  const a = randomUUID();
  const b = run({
    parentRunId: a,
    startedAt: '2026-12-10T13:00:00.000Z',
    finishedAt: '2026-12-10T15:00:00.000Z',
  });
  const other = run({
    parentRunId: b,
    launcherSessionId: otherSession,
    startedAt: '2026-12-10T10:00:00.000Z',
    finishedAt: '2026-12-10T16:00:00.000Z',
  });
  run({ runId: a, parentRunId: other, finishedAt: '2026-12-10T14:00:00.000Z' });
  const found = run({ parentRunId: b, startedAt: '2026-12-10T11:00:00.000Z' });
  const tree = await readRunTree(session);
  assert.equal(tree.partial, true);
  assert.deepEqual(
    tree.rows.map(({ runId, depth }) => [runId, depth]),
    [
      [a, 0],
      [b, 1],
      [other, 2],
      [found, 2],
    ],
  );
});

test('keeps a matching launch with a dangling parent edge', async () => {
  const child = run({ parentRunId: randomUUID() });
  const tree = await readRunTree(session);
  assert.equal(tree.partial, true);
  assert.deepEqual(
    tree.rows.map(({ runId, depth }) => [runId, depth]),
    [[child, 0]],
  );
});

test('malformed atomic markers are not terminal evidence', async () => {
  const root = run({ status: 'running', pid: process.pid });
  for (const value of ['', ' ', '1e0', '256', '0000']) {
    marker(root, value);
    const tree = await readRunTree(session);
    assert.equal(tree.rows[0].status, 'unknown', JSON.stringify(value));
    assert.equal(tree.partial, true);
  }
});

test('repeated lookups find new descendants among unrelated ledger rows without run directories', async () => {
  db.exec('BEGIN');
  for (let i = 0; i < 2051; i++) insertRun({ launcherSessionId: otherSession });
  db.exec('COMMIT');
  const root = run();
  const child = run({ parentRunId: root, launcherSessionId: otherSession });

  const first = await readRunTree(session);
  assert.deepEqual(
    first.rows.map(({ runId, depth }) => [runId, depth]),
    [
      [root, 0],
      [child, 1],
    ],
  );
  assert.equal(first.partial, false);

  const grandchild = run({ parentRunId: child, mode: 'detached', status: 'failed', exitCode: 31 });
  const next = await readRunTree(session);
  assert.deepEqual(
    next.rows.map(({ runId, depth, status }) => [runId, depth, status]),
    [
      [root, 0, 'finished'],
      [child, 1, 'finished'],
      [grandchild, 2, 'failed'],
    ],
  );
  assert.equal(next.partial, false);
}, 15_000);

test('discovers each selected run once and probes only the selected trees', async () => {
  const live = { status: 'running', pid: process.pid, processIdentity: 'probe-fixture' };
  const root = run(live);
  const secondRoot = run();
  const child = run({ ...live, parentRunId: root, launcherSessionId: otherSession });
  const unrelated = Array.from({ length: 65 }, () =>
    run({ ...live, launcherSessionId: otherSession }),
  );
  marker(unrelated[0], 'invalid exit');

  const discovery = await ledger.discover(session);
  assert.deepEqual(
    discovery.runs.map(({ runId }) => runId).sort(),
    [root, child, secondRoot].sort(),
  );
  const verifyLive = vi.fn(({ runId }) => runId === root);
  // Discovery orders direct launches first. Projection must not depend on that order.
  discovery.runs.reverse();
  const tree = await projectRunTree(runs, session, discovery, verifyLive);
  assert.deepEqual(
    verifyLive.mock.calls.map(([record]) => record.runId),
    [root, child],
  );
  assert.equal(tree.rows.find((row) => row.runId === root).status, 'running');
  assert.equal(tree.rows.find((row) => row.runId === child).status, 'unknown');
  assert.equal(tree.partial, false);
});

test.each([
  { budget: 'count', liveRuns: 65, probeDurationMs: 0, expectedProbes: 64 },
  { budget: 'cumulative time', liveRuns: 3, probeDurationMs: 50, expectedProbes: 2 },
])(
  'keeps unprobed reachable rows unknown when the probe $budget budget is exhausted',
  async ({ liveRuns, probeDurationMs, expectedProbes }) => {
    const root = run();
    const children = Array.from({ length: liveRuns }, () =>
      run({
        parentRunId: root,
        launcherSessionId: otherSession,
        status: 'running',
        pid: process.pid,
        processIdentity: 'probe-fixture',
      }),
    ).sort();
    let now = 0;
    const verifyLive = vi.fn(() => {
      now += probeDurationMs;
      return true;
    });
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const tree = await projectRunTree(runs, session, await ledger.discover(session), verifyLive);
      assert.deepEqual(
        verifyLive.mock.calls.map(([record]) => record.runId),
        children.slice(0, expectedProbes),
      );
      assert.equal(tree.partial, true);
      assert.deepEqual(
        tree.rows.map(({ runId, depth, status }) => [runId, depth, status]),
        [
          [root, 0, 'finished'],
          ...children.map((id, i) => [id, 1, i < expectedProbes ? 'running' : 'unknown']),
        ],
      );
    } finally {
      clock.mockRestore();
    }
  },
);

test('merges wide sibling lists in finish order with deterministic start and ID fallback', async () => {
  const root = run();
  const [untimedEarly, olderFinish, newerFinish, untimedLate] = [[], [], [], []];
  for (let i = 0; i < 513; i++) {
    const runId = `${i.toString(16).padStart(8, '0')}-0000-0000-0000-000000000000`;
    const group = i % 4;
    const startedAt = `2026-12-10T${group === 0 ? '12' : '13'}:00:00.000Z`;
    const finishedAt = group === 1 || group === 2 ? `2026-12-10T${13 + group}:00:00.000Z` : null;
    const launcherSessionId = i % 2 === 0 ? session : otherSession;
    [untimedEarly, olderFinish, newerFinish, untimedLate][group].push(runId);
    run({ runId, parentRunId: root, launcherSessionId, startedAt, finishedAt });
  }
  const tree = await readRunTree(session);
  assert.equal(tree.partial, false);
  assert.deepEqual(
    tree.rows.map((row) => row.runId),
    [root, ...newerFinish, ...olderFinish, ...untimedEarly, ...untimedLate],
  );
});

test.skipIf(!['darwin', 'linux'].includes(process.platform))(
  'requires a live private wrapper, the recorded start identity, and this run marker',
  async () => {
    const root = run();
    const id = randomUUID();
    const worker = spawn('/bin/sh', ['-c', 'read _', `pi-proc:${id}`, home], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const exited = once(worker, 'exit');
    try {
      await once(worker, 'spawn');
      const pid = worker.pid;
      let processIdentity;
      let mismatch;
      if (process.platform === 'darwin') {
        const started = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
          encoding: 'utf8',
          env: { ...process.env, LC_ALL: 'C' },
        }).trim();
        processIdentity = `darwin:${started}`;
        mismatch = `darwin:${started.slice(0, -4)}2000`;
      } else {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        processIdentity = `linux:${
          stat
            .slice(stat.lastIndexOf(')') + 2)
            .trim()
            .split(/\s+/)[19]
        }`;
        mismatch = 'linux:0';
      }
      const fields = {
        parentRunId: root,
        mode: 'detached',
        status: 'running',
        pid,
        processIdentity,
      };
      run({ ...fields, runId: id });
      const otherMarker = run(fields);
      const signals = vi.spyOn(process, 'kill');
      try {
        const projection = await readRunTree(session);
        const statusOf = (tree, runId) => tree.rows.find((row) => row.runId === runId).status;
        assert.equal(statusOf(projection, id), 'running');
        assert.equal(statusOf(projection, otherMarker), 'unknown');
        const setIdentity = db.prepare('UPDATE runs SET process_identity = ? WHERE run_id = ?');
        setIdentity.run(mismatch, id);
        assert.equal(statusOf(await readRunTree(session), id), 'unknown');
        setIdentity.run(processIdentity, id);
        assert.ok(await ledger.noteDeadline(ledger.read(id), `${deadlineErrorPrefix}100 ms`));
        marker(id, '0');
        assert.equal(statusOf(await readRunTree(session), id), 'running');
        worker.stdin.end('quit\n');
        await exited;
        const dead = await readRunTree(session);
        assert.equal(statusOf(dead, id), 'unknown');
        assert.equal(dead.partial, false);
        assert.equal(signals.mock.calls.length, 0);
      } finally {
        signals.mockRestore();
      }
    } finally {
      worker.stdin.end();
      await exited;
    }
  },
);
