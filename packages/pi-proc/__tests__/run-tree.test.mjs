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
  writeFileSync,
} from 'node:fs';
import { opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeEach, test, vi } from 'vitest';
import { scanRunTree } from '../extensions/proc/run-tree.ts';

const session = 'launcher-session';
const otherSession = 'other-conversation';
const childSession = 'child-session';
const home = mkdtempSync(join(import.meta.dirname, '../.run-tree-test-'));
const runs = join(home, 'runs');
process.env.PI_PROC_HOME = home;
const { readRunTree } = await import('../extensions/proc/index.ts');

beforeEach(() => {
  rmSync(runs, { recursive: true, force: true });
  mkdirSync(runs);
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

function run(fields = {}, trackingReady = true) {
  const record = {
    runId: randomUUID(),
    parentRunId: null,
    launcherSessionId: session,
    sessionId: childSession,
    cwd: home,
    startedAt: '2026-12-10T12:00:00.000Z',
    mode: 'async',
    status: 'completed',
    ...fields,
  };
  const dir = join(runs, record.runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'status.json'), JSON.stringify(record));
  if (record.parentRunId !== undefined && trackingReady)
    writeFileSync(join(dir, 'tracking-ready'), '');
  return record.runId;
}

function readFixtureState(id) {
  const record = JSON.parse(readFileSync(join(runs, id, 'status.json'), 'utf8'));
  assert.equal(record.runId, id);
  return record;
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
  const tree = await scanRunTree(runs, session, readFixtureState, verifyLive);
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
    run({ finishedAt: 2026 }),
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

  // The shared reader rejects malformed starts. Even a reader that accepts them
  // must not make an apparent duration out of one.
  const badStart = run({ startedAt: 'invalid', finishedAt: start });
  const missingStart = run({ startedAt: undefined, finishedAt: start });
  const raw = await scanRunTree(runs, session, readFixtureState, () => false);
  assert.deepEqual(
    raw.rows.slice(-2).map(({ runId, durationMs }) => [runId, durationMs]),
    [badStart, missingStart].sort().map((id) => [id, undefined]),
  );
});

test('does not infer ownership but follows known edges through unattributed runs', async () => {
  run({ launcherSessionId: undefined, parentRunId: undefined, sessionId: session });
  assert.deepEqual(await readRunTree(session), { rows: [], partial: false });

  const root = run();
  const child = run({ parentRunId: root, launcherSessionId: undefined });
  const grandchild = run({ parentRunId: child, launcherSessionId: otherSession });
  const tree = await readRunTree(session);
  assert.deepEqual(
    tree.rows.map(({ runId, depth }) => [runId, depth]),
    [
      [root, 0],
      [child, 1],
      [grandchild, 2],
    ],
  );
  assert.equal(tree.partial, false);
});

test.each([null, '', ' \t', 42])(
  'malformed launcher %j makes discovery partial without losing known edges',
  async (launcherSessionId) => {
    const root = run({ launcherSessionId: otherSession });
    const child = run({ parentRunId: root, launcherSessionId, sessionId: session });

    assert.deepEqual(await readRunTree(session), {
      rows: [],
      partial: true,
    });
    assert.deepEqual(
      (await readRunTree(otherSession)).rows.map(({ runId, depth }) => [runId, depth]),
      [
        [root, 0],
        [child, 1],
      ],
    );
  },
);

test('distinguishes a complete empty lookup from a directory failure', async () => {
  run({ launcherSessionId: otherSession });
  const empty = { rows: [], partial: false };
  assert.deepEqual(await readRunTree(session), empty);
  rmSync(runs, { recursive: true });
  assert.deepEqual(await readRunTree(session), empty);
  writeFileSync(runs, 'not a directory');
  assert.deepEqual(await readRunTree(session), { ...empty, partial: true });
});

test('a reachable run without a startup acknowledgement leaves coverage partial, not its status', async () => {
  const root = run();
  const child = run({ parentRunId: root }, false);
  const grandchild = run({ parentRunId: child });
  run({ launcherSessionId: otherSession }, false);

  const tree = await readRunTree(session);
  assert.equal(tree.partial, true);
  assert.deepEqual(
    tree.rows.map((row) => [row.runId, row.depth, row.status]),
    [
      [root, 0, 'finished'],
      [child, 1, 'finished'],
      [grandchild, 2, 'finished'],
    ],
  );
  writeFileSync(join(runs, child, 'tracking-ready'), '');
  assert.equal((await readRunTree(session)).partial, false);
  assert.equal((await readRunTree(otherSession)).partial, true);
  run({ parentRunId: undefined });
  assert.equal((await readRunTree(session)).partial, true);
});

test('projects valid exit evidence without reading outputs or changing any run files', async () => {
  const root = run({ status: 'failed', exitCode: 17 });
  marker(root, '0');
  const child = run({ parentRunId: root, status: 'running', pid: process.pid });
  const dir = join(runs, child);
  mkdirSync(join(dir, 'stdout.log'));
  mkdirSync(join(dir, 'stderr.log'));
  writeFileSync(join(dir, 'exit.tmp'), '0');
  const state = readFileSync(join(dir, 'status.json'), 'utf8');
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
  assert.equal(readFileSync(join(dir, 'status.json'), 'utf8'), state);
  assert.deepEqual(readdirSync(dir), files);
  assert.equal(readFileSync(join(dir, 'exit'), 'utf8'), '31');
  marker(child, '0');
  assert.equal((await readRunTree(session)).rows[1].status, 'finished');
});

test('keeps cycle members and descendants visible, without lifting an earlier matching descendant', async () => {
  const a = randomUUID();
  const b = run({
    parentRunId: a,
    startedAt: '2026-12-10T13:00:00.000Z',
    finishedAt: '2026-12-10T15:00:00.000Z',
  });
  run({ runId: a, parentRunId: b, finishedAt: '2026-12-10T14:00:00.000Z' });
  const found = run({ parentRunId: b, startedAt: '2026-12-10T11:00:00.000Z' });
  const tree = await readRunTree(session);
  assert.equal(tree.partial, true);
  assert.deepEqual(
    tree.rows.map(({ runId, depth }) => [runId, depth]),
    [
      [a, 0],
      [b, 1],
      [found, 2],
    ],
  );
});

test('an unreadable record makes discovery partial', async () => {
  const root = run();
  const broken = run({ parentRunId: root, launcherSessionId: undefined });
  const statusPath = join(runs, broken, 'status.json');
  const partial = {
    rows: [{ runId: root, depth: 0, mode: 'async', status: 'finished', exitCode: null }],
    partial: true,
  };
  writeFileSync(statusPath, '{');
  assert.deepEqual(await readRunTree(session), partial);
  rmSync(statusPath);
  execFileSync('mkfifo', [statusPath]);
  assert.deepEqual(await readRunTree(session), partial);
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

test('repeated scans find launches and descendants past the first 2,048 archived entries', async () => {
  for (let i = 0; i < 2051; i++) run({ launcherSessionId: otherSession });

  // Use the actual scan order, not filename or creation order. Updating the fixture
  // records below changes no entries in the runs directory.
  const lateIds = [];
  let entries = 0;
  for await (const { name } of await opendir(runs)) {
    if (++entries > 2048) lateIds.push(name);
  }
  assert.ok(lateIds.length >= 3);
  const [root, child, grandchild] = lateIds;
  run({ runId: root });
  run({ runId: child, parentRunId: root, launcherSessionId: otherSession });

  const first = await readRunTree(session);
  assert.deepEqual(
    first.rows.map(({ runId, depth }) => [runId, depth]),
    [
      [root, 0],
      [child, 1],
    ],
  );
  assert.equal(first.partial, false);

  run({ runId: grandchild, parentRunId: child, mode: 'detached', status: 'failed', exitCode: 31 });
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

test('reads each status once and probes only the selected trees', async () => {
  const live = { status: 'running', pid: process.pid, processIdentity: 'probe-fixture' };
  const root = run(live);
  const secondRoot = run();
  const child = run({ ...live, parentRunId: root, launcherSessionId: otherSession });
  const unrelated = Array.from({ length: 65 }, () =>
    run({ ...live, launcherSessionId: otherSession }),
  );
  marker(unrelated[0], 'invalid exit');

  const readState = vi.fn(readFixtureState);
  const verifyLive = vi.fn(({ runId }) => runId === root);
  const tree = await scanRunTree(runs, session, readState, verifyLive);

  assert.deepEqual(
    readState.mock.calls.flat().sort(),
    [root, child, secondRoot, ...unrelated].sort(),
  );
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
      const tree = await scanRunTree(runs, session, readFixtureState, verifyLive);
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
  const children = Array.from({ length: 513 }, (_, i) => {
    const runId = `${i.toString(16).padStart(8, '0')}-0000-0000-0000-000000000000`;
    const group = i % 4;
    const startedAt = `2026-12-10T${group === 0 ? '12' : '13'}:00:00.000Z`;
    const finishedAt =
      group === 1 || group === 2 ? `2026-12-10T${13 + group}:00:00.000Z` : undefined;
    [untimedEarly, olderFinish, newerFinish, untimedLate][group].push(runId);
    return run({ runId, parentRunId: root, startedAt, finishedAt });
  });
  // Feed descending IDs with interleaved groups regardless of directory order.
  const tree = await scanRunTree(
    runs,
    session,
    (id) => readFixtureState(id === root ? root : children.pop()),
    () => false,
  );
  assert.equal(children.length, 0);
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
        run({ ...fields, runId: id, processIdentity: mismatch });
        assert.equal(statusOf(await readRunTree(session), id), 'unknown');
        run({ ...fields, runId: id });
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
