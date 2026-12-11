import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { RunLedger } from '../extensions/proc/ledger.ts';

const fixture = join(import.meta.dirname, 'ledger-concurrency-child.mjs');
const run = (sessionId) => ({ action: 'run', mode: 'detached', prompt: 'test worker', sessionId });
const wait = (runIds, timeoutMs = 0) => ({ action: 'wait', runIds, timeoutMs });
const decode = (response) => {
  assert.notEqual(response.isError, true, response.content[0].text);
  return response.structuredContent;
};

async function wrappersExited(rows) {
  const pids = new Set(rows.filter(({ pid }) => pid !== null).map(({ pid }) => String(pid)));
  if (!pids.size) return;
  await expect
    .poll(
      () => {
        const table = execFileSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' });
        return table
          .trim()
          .split('\n')
          .filter((line) => {
            const [pgid, stat] = line.trim().split(/\s+/);
            return pids.has(pgid) && !/^[ZX]/.test(stat);
          });
      },
      { timeout: 10000 },
    )
    .toEqual([]);
}

async function setup(onTestFinished) {
  const root = mkdtempSync(join(tmpdir(), 'proc-ledger-'));
  const home = join(root, 'store');
  const ledgerDir = join(home, 'ledger');
  const socketPath = join(root, 'gate');
  const binary = join(root, 'pi');
  const children = new Set();
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  let db;
  onTestFinished(async () => {
    for (const { child } of children) child.kill('SIGKILL');
    // Released wrappers lose their worker gate. A wrapper still waiting for start
    // has its own timeout, even if the controller died before recording its PID.
    for (const socket of sockets) socket.destroy();
    await Promise.all([
      new Promise((resolve) => server.close(resolve)),
      ...[...children].map(({ closed }) => closed),
    ]);
    try {
      if (db) await wrappersExited(db.prepare('SELECT pid FROM runs').all());
    } finally {
      db?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
  server.listen(socketPath);
  await once(server, 'listening');
  writeFileSync(binary, '#!/bin/sh\nexec "$PI_PROC_TEST_NODE" "$PI_PROC_TEST_FIXTURE" worker\n', {
    mode: 0o700,
  });
  const ledger = new RunLedger(ledgerDir);
  try {
    await ledger.initialize();
  } finally {
    ledger.close();
  }
  db = new DatabaseSync(join(ledgerDir, 'ledger.sqlite'));

  function controller(phase) {
    const child = fork(fixture, phase ? [phase] : [], {
      cwd: root,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: join(root, 'profile'),
        PI_PROC_HOME: home,
        PI_PROC_BIN: binary,
        PI_PROC_MANAGED_RUN: '',
        PI_PROC_TEST_NODE: process.execPath,
        PI_PROC_TEST_FIXTURE: fixture,
        PI_PROC_TEST_SOCKET: socketPath,
      },
      execArgv: ['--experimental-strip-types'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const closed = new Promise((resolve) => {
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    const entry = { child, closed };
    children.add(entry);
    void closed.then(() => children.delete(entry));
    const inbox = on(child, 'message', { close: ['close'], signal: AbortSignal.timeout(60000) });
    async function next(event) {
      const { value } = await inbox.next();
      assert.equal(value?.[0].event, event, JSON.stringify(value) ?? stderr);
      return value[0];
    }
    return {
      ready: next('ready'),
      next,
      send: (params) => child.send(params),
      async response() {
        const { response } = await next('response');
        assert.deepEqual(await closed, { code: 0, signal: null }, stderr);
        return response;
      },
      async crash() {
        assert.equal(child.kill('SIGKILL'), true);
        assert.deepEqual(await closed, { code: null, signal: 'SIGKILL' }, stderr);
      },
    };
  }

  return {
    db,
    controller,
    rows: () => db.prepare('SELECT * FROM runs ORDER BY run_id').all(),
    row: (id) => db.prepare('SELECT * FROM runs WHERE run_id = ?').get(id),
    artifact: (id, name) => join(ledgerDir, 'runs', id, name),
    expireStartupGrace(id) {
      // Exercise recovery without sleeping through the startup grace window.
      db.prepare('UPDATE runs SET started_at = ?, revision = revision + 1 WHERE run_id = ?').run(
        new Date(0).toISOString(),
        id,
      );
    },
    async call(params) {
      const child = controller();
      await child.ready;
      child.send(params);
      return child.response();
    },
    async releaseWorkers(count) {
      await expect.poll(() => sockets.size, { timeout: 15000 }).toBe(count);
      for (const socket of sockets) socket.end('release');
    },
  };
}

// Opt in: this starts 65 Node launchers and 64 detached worker groups.
test.skipIf(process.env.PI_PROC_TEST_CAPACITY !== '1')(
  '65 independent launchers leave exactly 64 real owners, then release all 64 on completion',
  async ({ onTestFinished }) => {
    const h = await setup(onTestFinished);
    const launchers = Array.from({ length: 65 }, () => h.controller());
    await Promise.all(launchers.map(({ ready }) => ready));
    for (const child of launchers) child.send(run());
    const responses = await Promise.all(launchers.map((child) => child.response()));
    const rejected = responses.filter((response) => response.isError);
    assert.equal(rejected.length, 1, rejected.map((r) => r.content[0].text).join('\n'));
    assert.match(rejected[0].content[0].text, /limit reached \(64 active runs\)/);
    const admitted = responses.filter((response) => !response.isError).map(decode);
    const ids = admitted.map(({ runId }) => runId).sort();
    const owners = h.rows();
    assert.deepEqual(
      owners.map(({ run_id }) => run_id),
      ids,
    );
    assert.equal(new Set(owners.map(({ session_id }) => session_id)).size, 64);
    assert.equal(new Set(owners.map(({ pid }) => pid)).size, 64);
    for (const row of owners) {
      assert.equal(row.status, 'running');
      assert.equal(row.mode, 'detached');
      assert.ok(row.pid > 0);
      assert.equal(row.owns_session, 1);
    }

    await h.releaseWorkers(64);
    const completed = decode(await h.call(wait(ids, 15000)));
    assert.equal(completed.timedOut, false);
    assert.equal(completed.runs.length, 64);
    for (const row of completed.runs) {
      assert.equal(row.status, 'completed');
      assert.equal(row.exitCode, 0);
      assert.match(row.result, /worker ran/);
    }
    // Wait publishes completion, but admission reaps owners once their groups are gone.
    await wrappersExited(owners);
    const { runId: replacement } = decode(await h.call(run(admitted[0].sessionId)));
    assert.deepEqual(
      h
        .rows()
        .filter((row) => row.owns_session)
        .map((row) => row.run_id),
      [replacement],
    );
    for (const id of ids) assert.equal(h.row(id).status, 'completed');
    await h.releaseWorkers(1);
    assert.equal(decode(await h.call(wait([replacement], 5000))).runs[0].status, 'completed');
  },
  90000,
);

test('a write lock exhausts pre-start retries without blocking the launcher or starting Pi', async ({
  onTestFinished,
}) => {
  const h = await setup(onTestFinished);
  const params = run(randomUUID());
  const child = h.controller('markRunning');
  await child.ready;
  child.send(params);
  await child.next('markRunning');
  const [starting] = h.rows();
  assert.equal(starting.status, 'starting');
  assert.equal(starting.owns_session, 1);
  assert.ok(starting.pid > 0, 'the wrapper was spawned and its PID is durable');
  h.db.exec('BEGIN IMMEDIATE');
  try {
    child.send('release');
    assert.equal((await child.next('loop-turn')).pending, true);
    const response = await child.response();
    assert.equal(response.isError, true);
    assert.match(response.content[0].text.split(';', 1)[0], /busy|locked/i);
    assert.ok(response.content[0].text.includes(starting.run_id));
    assert.equal(existsSync(h.artifact(starting.run_id, 'start')), false);
    assert.equal(existsSync(h.artifact(starting.run_id, 'stdout.log')), false);
    assert.deepEqual(h.rows(), [starting], 'no partial write escaped the lock');
  } finally {
    h.db.exec('ROLLBACK');
  }
  await wrappersExited([starting]);
  h.expireStartupGrace(starting.run_id);
  const { runId: replacement } = decode(await h.call(params));
  assert.equal(h.row(starting.run_id).status, 'failed');
  assert.equal(h.row(starting.run_id).owns_session, 0);
  await h.releaseWorkers(1);
  assert.equal(decode(await h.call(wait([replacement], 5000))).runs[0].status, 'completed');
}, 20000);

test('a stale waiter returns the committed finish and cannot change a replacement owner', async ({
  onTestFinished,
}) => {
  const h = await setup(onTestFinished);
  const params = run(randomUUID());
  const { runId } = decode(await h.call(params));
  const running = h.row(runId);
  await h.releaseWorkers(1);
  await expect.poll(() => existsSync(h.artifact(runId, 'exit'))).toBe(true);
  const winner = h.controller('finish');
  const loser = h.controller('finish');
  await Promise.all([winner.ready, loser.ready]);
  winner.send(wait([runId]));
  loser.send(wait([runId]));
  await Promise.all([winner.next('finish'), loser.next('finish')]);
  assert.deepEqual(h.row(runId), running, 'both waiters reached finish before either could write');

  winner.send('release');
  const actual = decode(await winner.response());
  assert.equal(actual.runs[0].status, 'completed');
  assert.equal(actual.runs[0].exitCode, 0);
  const committed = h.row(runId);
  assert.equal(committed.status, 'completed');
  assert.equal(committed.revision, running.revision + 1);

  await wrappersExited([running]);
  const { runId: replacementId } = decode(await h.call(params));
  const released = h.row(runId);
  assert.deepEqual(
    { ...released },
    { ...committed, owns_session: 0, revision: committed.revision + 1 },
  );
  const replacement = h.row(replacementId);
  assert.equal(replacement.owns_session, 1);
  loser.send('release');
  assert.deepEqual(decode(await loser.response()), actual);
  assert.deepEqual(h.row(runId), released);
  assert.deepEqual(h.row(replacementId), replacement);
  await h.releaseWorkers(1);
  assert.equal(decode(await h.call(wait([replacementId], 5000))).runs[0].status, 'completed');
}, 15000);

test('a controller killed after reservation keeps its session until startup grace expires', async ({
  onTestFinished,
}) => {
  const h = await setup(onTestFinished);
  const params = run(randomUUID());
  const child = h.controller('reserve');
  const earlyContender = h.controller();
  await Promise.all([child.ready, earlyContender.ready]);
  child.send(params);
  await child.next('reserve');
  const [reservation] = h.rows();
  assert.equal(reservation.status, 'starting');
  assert.equal(reservation.pid, null);
  assert.equal(reservation.owns_session, 1);
  assert.equal(existsSync(h.artifact(reservation.run_id, 'prompt.txt')), false);
  await child.crash();

  earlyContender.send(params);
  const early = await earlyContender.response();
  assert.equal(early.isError, true);
  assert.match(early.content[0].text, /already running/);
  assert.deepEqual(h.rows(), [reservation]);

  h.expireStartupGrace(reservation.run_id);
  const { runId } = decode(await h.call(params));
  assert.notEqual(runId, reservation.run_id);
  const recovered = h.row(reservation.run_id);
  assert.equal(recovered.status, 'failed');
  assert.equal(recovered.owns_session, 0);
  assert.equal(h.row(runId).owns_session, 1);
  await h.releaseWorkers(1);
  assert.equal(decode(await h.call(wait([runId], 5000))).runs[0].status, 'completed');
}, 15000);
