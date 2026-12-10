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
    sessionId: 'same-session',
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

test('reads actual edges across modes and worktrees, through terminal parents', async () => {
  const root = run({ agent: 'director' });
  const sibling = run({ parentRunId: root, startedAt: '2026-12-10T13:00:00.000Z' });
  const child = run({ parentRunId: root, mode: 'sync', status: 'failed', exitCode: 31 });
  const grandchild = run({
    parentRunId: child,
    cwd: join(home, 'another-worktree'),
    mode: 'detached',
  });
  const resumed = run();
  const resumedChild = run({ parentRunId: resumed });
  assert.deepEqual(await readRunTree(root), {
    root: { runId: root, agent: 'director', mode: 'async', status: 'finished', exitCode: null },
    rows: [
      { runId: child, depth: 0, mode: 'sync', status: 'failed', exitCode: 31 },
      { runId: grandchild, depth: 1, mode: 'detached', status: 'finished', exitCode: null },
      { runId: sibling, depth: 0, mode: 'async', status: 'finished', exitCode: null },
    ],
    partial: false,
    trackingAvailable: true,
  });
  assert.deepEqual(
    (await readRunTree(resumed)).rows.map((row) => row.runId),
    [resumedChild],
  );
});

test('distinguishes no tracked descendants, legacy metadata, and a missing root', async () => {
  const tracked = await readRunTree(run());
  const legacy = await readRunTree(run({ parentRunId: undefined }));
  const absent = await readRunTree(randomUUID());
  assert.deepEqual([tracked.rows, legacy.rows, absent.rows], [[], [], []]);
  assert.deepEqual([tracked.trackingAvailable, legacy.trackingAvailable], [true, false]);
  assert.deepEqual([tracked.partial, legacy.partial, absent.partial], [false, false, false]);
  assert.ok(legacy.root);
  assert.equal(absent.root, undefined);
});

test('a reachable run without a startup acknowledgement leaves coverage partial, not its status', async () => {
  const root = run();
  const child = run({ parentRunId: root }, false);
  const grandchild = run({ parentRunId: child });
  const unrelated = run({}, false);

  const tree = await readRunTree(root);
  assert.equal(tree.partial, true);
  assert.deepEqual(
    tree.rows.map((row) => [row.runId, row.depth, row.status]),
    [
      [child, 0, 'finished'],
      [grandchild, 1, 'finished'],
    ],
  );
  writeFileSync(join(runs, child, 'tracking-ready'), '');
  assert.equal((await readRunTree(root)).partial, false);
  assert.equal((await readRunTree(unrelated)).partial, true);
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
  assert.equal((await readRunTree(root)).rows[0].status, 'unknown');
  marker(child, '31');
  const files = readdirSync(dir);
  const snapshot = await readRunTree(root);
  assert.equal(snapshot.root.status, 'failed');
  assert.equal(snapshot.root.exitCode, 17);
  assert.deepEqual(snapshot.rows[0], {
    runId: child,
    mode: 'async',
    status: 'failed',
    exitCode: 31,
    depth: 0,
  });
  assert.equal(snapshot.partial, false);
  assert.equal(readFileSync(join(dir, 'status.json'), 'utf8'), state);
  assert.deepEqual(readdirSync(dir), files);
  assert.equal(readFileSync(join(dir, 'exit'), 'utf8'), '31');
  marker(child, '0');
  assert.equal((await readRunTree(root)).rows[0].status, 'finished');
});

test('keeps reachable rows but marks malformed, dangling and cyclic data partial', async () => {
  const a = randomUUID();
  const b = run({ parentRunId: a });
  run({ runId: a, parentRunId: b });
  const found = run({ parentRunId: b });
  const broken = run({ parentRunId: a });
  writeFileSync(join(runs, broken, 'status.json'), '{');
  const blocked = run({ parentRunId: a });
  const statusPath = join(runs, blocked, 'status.json');
  rmSync(statusPath);
  execFileSync('mkfifo', [statusPath]);
  run({ parentRunId: broken });
  run({ parentRunId: randomUUID() });
  const tree = await readRunTree(a);
  assert.equal(tree.partial, true);
  assert.deepEqual(
    tree.rows.map((row) => [row.runId, row.depth]),
    [
      [b, 0],
      [found, 1],
    ],
  );
  assert.equal((await readRunTree(broken)).partial, true);
});

test('malformed atomic markers are not terminal evidence', async () => {
  const root = run({ status: 'running', pid: process.pid });
  for (const value of ['', ' ', '1e0', '256', '0000']) {
    marker(root, value);
    const tree = await readRunTree(root);
    assert.equal(tree.root.status, 'unknown', JSON.stringify(value));
    assert.equal(tree.partial, true);
  }
});

test('repeated scans find descendants past the first 2,048 archived entries', async () => {
  const root = run();
  for (let i = 0; i < 2050; i++) run();

  // Use the actual scan order, not filename or creation order. Updating the fixture
  // records below changes no entries in the runs directory.
  const lateIds = [];
  let entries = 0;
  for await (const { name } of await opendir(runs)) {
    if (++entries > 2048 && name !== root) lateIds.push(name);
  }
  assert.ok(lateIds.length >= 2);
  const [child, grandchild] = lateIds;
  run({ runId: child, parentRunId: root });

  const first = await readRunTree(root);
  assert.equal(first.root.runId, root);
  assert.deepEqual(
    first.rows.map(({ runId, depth }) => [runId, depth]),
    [[child, 0]],
  );
  assert.equal(first.partial, false);

  run({ runId: grandchild, parentRunId: child, mode: 'detached', status: 'failed', exitCode: 31 });
  const next = await readRunTree(root);
  assert.deepEqual(
    next.rows.map(({ runId, depth, status }) => [runId, depth, status]),
    [
      [child, 0, 'finished'],
      [grandchild, 1, 'failed'],
    ],
  );
  assert.equal(next.partial, false);
}, 15_000);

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
  const tree = await readRunTree(root);
  assert.equal(tree.partial, false);
  assert.deepEqual(
    tree.rows.map((row) => row.runId),
    [...early, ...late],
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
        const projection = await readRunTree(root);
        assert.equal(projection.rows.find((row) => row.runId === id).status, 'running');
        assert.equal(projection.rows.find((row) => row.runId === otherMarker).status, 'unknown');
        run({ ...fields, runId: id, processIdentity: mismatch });
        assert.equal((await readRunTree(id)).root.status, 'unknown');
        run({ ...fields, runId: id });
        worker.stdin.end('quit\n');
        await exited;
        const dead = await readRunTree(id);
        assert.equal(dead.root.status, 'unknown');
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
