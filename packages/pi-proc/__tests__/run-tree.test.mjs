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
    legacyLaunches: false,
  });
  assert.deepEqual(
    (await readRunTree(otherSession)).rows.map(({ runId, depth }) => [runId, depth]),
    [
      [unrelated, 0],
      [unrelatedChild, 1],
    ],
  );
});

test('reports legacy launches without inferring ownership or losing known edges', async () => {
  run({ launcherSessionId: undefined, parentRunId: undefined, sessionId: session });
  assert.deepEqual(await readRunTree(session), { rows: [], partial: false, legacyLaunches: true });

  const root = run();
  const child = run({ parentRunId: root, launcherSessionId: undefined });
  const tree = await readRunTree(session);
  assert.deepEqual(
    tree.rows.map(({ runId, depth }) => [runId, depth]),
    [
      [root, 0],
      [child, 1],
    ],
  );
  assert.equal(tree.legacyLaunches, true);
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
      legacyLaunches: false,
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
  const empty = { rows: [], partial: false, legacyLaunches: false };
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
  const b = run({ parentRunId: a, startedAt: '2026-12-10T13:00:00.000Z' });
  run({ runId: a, parentRunId: b });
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

test('an unreadable record makes discovery partial without counting as a legacy launch', async () => {
  const root = run();
  const broken = run({ parentRunId: root, launcherSessionId: undefined });
  const statusPath = join(runs, broken, 'status.json');
  const partial = {
    rows: [{ runId: root, depth: 0, mode: 'async', status: 'finished', exitCode: null }],
    partial: true,
    legacyLaunches: false,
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

  const readState = vi.fn((id) => {
    const record = JSON.parse(readFileSync(join(runs, id, 'status.json'), 'utf8'));
    assert.equal(record.runId, id);
    return record;
  });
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

test('orders wide sibling lists by start time, then run ID', async () => {
  const root = run();
  const early = [];
  const late = [];
  for (let i = 0; i < 513; i++) {
    const runId = `${i.toString(16).padStart(8, '0')}-0000-0000-0000-000000000000`;
    const startedAt = i % 2 ? '2026-12-10T12:00:00.000Z' : '2026-12-10T13:00:00.000Z';
    run({ runId, parentRunId: root, startedAt });
    (i % 2 ? early : late).push(runId);
  }
  const tree = await readRunTree(session);
  assert.equal(tree.partial, false);
  assert.deepEqual(
    tree.rows.map((row) => row.runId),
    [root, ...early, ...late],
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
