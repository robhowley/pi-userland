import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, test } from 'vitest';
import { RunLedger } from '../extensions/proc/ledger.ts';

let root, home, path, ledger;
const clients = [];
function client() {
  const value = new RunLedger(home);
  clients.push(value);
  return value;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-proc-ledger-'));
  home = join(root, 'store #%?'); // Exercise SQLite URI escaping.
  path = join(home, 'ledger.sqlite');
  ledger = client();
});
afterEach(() => {
  for (const value of clients.splice(0)) value.close();
  rmSync(root, { recursive: true, force: true });
});

const start = (fields = {}) => ({
  runId: randomUUID(),
  sessionId: randomUUID(),
  launcherSessionId: 'launcher',
  parentRunId: null,
  mode: 'async',
  cwd: '/project',
  status: 'starting',
  startedAt: new Date().toISOString(),
  ...fields,
});
const keep = async () => true;
const never = () => false;
const reserve = (state = start()) => ledger.reserve(state, keep, never);
const success = { status: 'completed', finishedAt: '2026-12-10T00:00:00.000Z', exitCode: 0 };

function sql(work) {
  const db = new DatabaseSync(path);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

test('reads do not initialize storage; bootstrap publishes a private versioned WAL database', async () => {
  assert.equal(ledger.read(randomUUID()), undefined);
  assert.deepEqual(await ledger.discover('launcher'), { runs: [], partial: false });
  assert.equal(existsSync(home), false);
  const state = start({ agent: 'research', mode: 'detached' });
  const row = await reserve(state);
  assert.deepEqual(row, { ...state, ownsSession: true, revision: 0 });
  for (const file of [home, join(home, 'runs'), path, `${path}-wal`, `${path}-shm`]) {
    const stat = statSync(file);
    assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o700 : 0o600, file);
  }
  sql((db) => {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(
      db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'runs'").get().strict,
      1,
    );
  });
  const reader = client();
  assert.deepEqual(reader.read(row.runId), row);
  assert.deepEqual(await reader.discover(state.launcherSessionId), { runs: [row], partial: false });
  assert.deepEqual(ledger.read(row.runId), row);
  assert.deepEqual(readdirSync(join(home, 'runs')), []);
});

test.each(['locks', 'admission.sqlite', 'runs', 'ledger.sqlite-wal', 'ledger.sqlite-shm'])(
  'a missing DB with %s present is not fresh',
  async (witness) => {
    mkdirSync(home, { mode: 0o700 });
    if (witness === 'locks' || witness === 'runs') mkdirSync(join(home, witness), { mode: 0o700 });
    else writeFileSync(join(home, witness), '', { mode: 0o600 });
    await assert.rejects(ledger.initialize(), /fresh PI_PROC_HOME/);
    assert.throws(() => ledger.read(randomUUID()), /fresh PI_PROC_HOME/);
    await assert.rejects(ledger.discover('launcher'), /fresh PI_PROC_HOME/);
    assert.deepEqual(readdirSync(home), [witness]);
  },
);

test('a cached writer cannot continue on a missing file; a fresh client cannot bootstrap over runs/', async () => {
  const row = await reserve();
  unlinkSync(path);
  assert.throws(() => ledger.read(row.runId), /missing/i);
  await assert.rejects(ledger.recordPid(row, 123), /missing/i);
  await assert.rejects(reserve(), /missing/i);
  await assert.rejects(client().initialize(), /missing/i);
  assert.equal(existsSync(path), false);
});

test('damaged, nonempty unversioned, and unsupported databases are never reinitialized', async () => {
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(path, 'not a SQLite database', { mode: 0o600 });
  await assert.rejects(ledger.initialize(), /database/);
  assert.equal(readFileSync(path, 'utf8'), 'not a SQLite database');
  unlinkSync(path);
  writeFileSync(path, '', { mode: 0o600 });
  sql((db) => db.exec('CREATE TABLE unrelated(x)'));
  await assert.rejects(ledger.initialize(), /version: 0/);
  sql((db) => db.exec('PRAGMA user_version = 2'));
  await assert.rejects(ledger.initialize(), /version: 2/);
  sql((db) => assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete'));
  assert.equal(existsSync(join(home, 'runs')), false);
});

test('an unsafe SQLite runtime cannot bootstrap or open an existing WAL, even for a panel read', async () => {
  const original = Object.getOwnPropertyDescriptor(process.versions, 'sqlite');
  try {
    Object.defineProperty(process.versions, 'sqlite', { value: '3.51.2' });
    await assert.rejects(ledger.initialize(), /SQLite 3\.51\.3/);
    assert.equal(existsSync(home), false);
    Object.defineProperty(process.versions, 'sqlite', original);
    const row = await reserve();
    Object.defineProperty(process.versions, 'sqlite', { value: '3.50.99' });
    const reader = client();
    assert.throws(() => reader.read(row.runId), /SQLite 3\.51\.3/);
    await assert.rejects(ledger.discover('launcher'), /SQLite 3\.51\.3/);
  } finally {
    Object.defineProperty(process.versions, 'sqlite', original);
  }
});

test.each(['', '-wal', '-shm'])(
  'physical opens refuse unsafe ledger.sqlite%s permissions',
  async (suffix) => {
    const row = await reserve();
    chmodSync(path + suffix, 0o644);
    try {
      assert.throws(() => client().read(row.runId), /private 600/);
    } finally {
      chmodSync(path + suffix, 0o600);
    }
  },
);

test('the schema rejects unsafe IDs, invalid launch metadata, ownership and lifecycle values', async () => {
  const row = await reserve();
  sql((db) => {
    for (const [column, value] of [
      ['run_id', '../escape'],
      ['parent_run_id', '../escape'],
      ['parent_run_id', row.runId],
      ['launcher_session_id', '  '],
      ['launcher_session_id', null],
      ['session_id', ''],
      ['cwd', 'relative'],
      ['mode', 'oops'],
      ['status', 'oops'],
      ['status', 'running'],
      ['started_at', 'bad'],
      ['pid', 0],
      ['pid', 1.5],
      ['agent', ' '],
      ['process_identity', ''],
      ['owns_session', -1],
      ['owns_session', null],
      ['revision', -1],
      ['exit_code', 'oops'],
    ]) {
      assert.throws(
        () => db.prepare(`UPDATE runs SET ${column} = ?`).run(value),
        (error) => (error.errcode & 255) === 19,
        `${column}: ${value}`,
      );
    }
  });
  assert.deepEqual(ledger.read(row.runId), row);
});

test('PID, readiness, parent exit and finish cannot overwrite a newer revision or regress terminal state', async () => {
  const other = client();
  const starting = await reserve();
  assert.equal(await other.markRunning(starting), undefined);
  const spawned = await ledger.recordPid(starting, 123);
  assert.equal(spawned.revision, 1);
  assert.equal(await other.recordPid(starting, 456), undefined);
  assert.equal(await other.recordPid(spawned, 456), undefined);
  const running = await other.markRunning(spawned, 'identity');
  assert.deepEqual(running, {
    ...spawned,
    status: 'running',
    processIdentity: 'identity',
    revision: 2,
  });
  ledger.noteParentExit(running.runId);
  ledger.noteParentExit(running.runId);
  const annotated = ledger.read(running.runId);
  assert.deepEqual(annotated, { ...running, error: 'Parent Pi process exited', revision: 3 });
  assert.equal(await other.finish(running, success), undefined);
  const terminal = await other.finish(annotated, success);
  assert.deepEqual(terminal, { ...annotated, ...success, revision: 4 });
  assert.equal(await ledger.finish(terminal, { ...success, status: 'failed' }), undefined);
  assert.equal(await ledger.markRunning(terminal), undefined);
  ledger.noteParentExit(terminal.runId);
  assert.deepEqual(
    ledger.read(terminal.runId),
    terminal,
    'finishing does not release session ownership',
  );
});

test('stale owner probes are discarded after either a revision change or an owner insert', async () => {
  const first = await reserve();
  const other = client();
  const inserted = start({ sessionId: 'resumed-session' });
  const probes = [];
  await assert.rejects(
    ledger.reserve(
      start(),
      async (owner) => {
        probes.push([owner.runId, owner.revision]);
        if (probes.length === 1) {
          await other.recordPid(owner, 456);
          return false; // This evidence is stale by commit time.
        }
        if (probes.length === 2) await other.reserve(inserted, keep, never);
        return true;
      },
      (owner) => {
        sql((db) => db.exec('BEGIN IMMEDIATE; COMMIT')); // No conflict callback holds the writer lock.
        return owner.runId === inserted.runId;
      },
    ),
    new RegExp(`Session resumed-session is already running \\(${inserted.runId}\\)`),
  );
  assert.deepEqual(probes.slice(0, 2), [
    [first.runId, 0],
    [first.runId, 1],
  ]);
  assert.ok(probes.some(([id]) => id === inserted.runId));
  assert.equal(ledger.read(first.runId).ownsSession, true);
});

test('capacity counts terminal survivors and detached/fresh owners; alias denial wins and commits stale releases', async () => {
  const survivor = await ledger.finish(
    await reserve(start({ mode: 'detached', sessionId: 'long-selector' })),
    success,
  );
  let stale;
  for (let i = 1; i < 64; i++) stale = await reserve();
  await assert.rejects(reserve(), /limit reached \(64 active runs\)/);
  const alias = start({ sessionId: 'long-sel' });
  const matches = (r) => r.sessionId.startsWith(alias.sessionId);
  const message = `Session ${survivor.sessionId} is already running (${survivor.runId})`;
  await assert.rejects(ledger.reserve(alias, keep, matches), { message });
  await assert.rejects(
    ledger.reserve(alias, async (r) => r.runId !== stale.runId, matches),
    { message },
  );
  assert.equal(ledger.read(alias.runId), undefined);
  assert.deepEqual(ledger.read(stale.runId), { ...stale, ownsSession: false, revision: 1 });
  assert.deepEqual(ledger.read(survivor.runId), survivor);
  const replacement = await ledger.reserve(alias, async (r) => r.runId !== survivor.runId, matches);
  assert.equal(replacement.ownsSession, true);
  assert.deepEqual(ledger.read(survivor.runId), {
    ...survivor,
    ownsSession: false,
    revision: survivor.revision + 1,
  });
});

test('BUSY retries yield to timers, then succeed or exhaust without partial writes', async () => {
  const row = await reserve();
  const blocker = new DatabaseSync(path);
  try {
    blocker.exec('BEGIN IMMEDIATE');
    assert.throws(() => ledger.noteParentExit(row.runId), /locked|busy/i);
    setTimeout(() => blocker.exec('ROLLBACK'), 30);
    const spawned = await ledger.recordPid(row, 456);
    blocker.exec('BEGIN IMMEDIATE');
    let turns = 0;
    const timer = setInterval(() => turns++, 10);
    try {
      await assert.rejects(ledger.markRunning(spawned), /busy/i);
    } finally {
      clearInterval(timer);
    }
    assert.ok(turns > 1, 'a synchronous SQLite busy timeout would block the timer');
    assert.deepEqual(ledger.read(row.runId), spawned);
  } finally {
    blocker.close();
  }
});

test('independent processes racing on a fresh root all see one schema and keep every reservation', async () => {
  const url = new URL('../extensions/proc/ledger.ts', import.meta.url).href;
  const code = `import { RunLedger } from ${JSON.stringify(url)};
    const ledger = new RunLedger(process.argv[1]);
    process.send('ready');
    process.once('message', async state => { try {
      await ledger.reserve(state, async () => true, () => false);
    } finally { ledger.close(); process.disconnect(); } });`;
  const processes = Array.from({ length: 8 }, () => {
    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '-e', code, home],
      {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      },
    );
    let error = '';
    child.stderr.on('data', (chunk) => (error += chunk));
    return {
      child,
      ready: once(child, 'message'),
      done: once(child, 'close'),
      error: () => error,
      state: start(),
    };
  });
  try {
    await Promise.all(processes.map((p) => p.ready));
    for (const p of processes) p.child.send(p.state);
    await Promise.all(
      processes.map(async (p) => assert.deepEqual(await p.done, [0, null], p.error())),
    );
    const found = await ledger.discover('launcher');
    assert.equal(found.partial, false);
    assert.deepEqual(
      new Set(found.runs.map((r) => r.runId)),
      new Set(processes.map((p) => p.state.runId)),
    );
  } finally {
    for (const { child } of processes) child.kill();
  }
}, 15000);

test('discovery pages wide launches and descendants in one snapshot, ignores unrelated orphans and deduplicates cycles', async () => {
  await ledger.initialize();
  const external = randomUUID(),
    rootId = randomUUID(),
    cycle = randomUUID();
  const wide = Array.from({ length: 400 }, () => randomUUID());
  const deep = Array.from({ length: 400 }, () => randomUUID());
  sql((db) => {
    const insert = db.prepare(`INSERT INTO runs
      (run_id, parent_run_id, launcher_session_id, session_id, cwd, mode, started_at, status, owns_session)
      VALUES (?, ?, ?, 's', '/cwd', 'async', '2026-12-10', 'starting', 0)`);
    db.exec('BEGIN');
    insert.run(external, null, 'other');
    insert.run(rootId, external, 'mine');
    insert.run(cycle, wide[0], 'mine');
    insert.run(randomUUID(), randomUUID(), 'other');
    for (let i = 0; i < wide.length; i++) {
      insert.run(wide[i], i === 0 ? cycle : rootId, i % 2 ? 'other' : 'mine');
      insert.run(deep[i], i === 0 ? rootId : deep[i - 1], 'other');
    }
    db.exec('COMMIT');
  });
  const late = start({ launcherSessionId: 'mine', parentRunId: rootId });
  const snapshot = ledger.discover('mine');
  // The first page starts in a microtask. Interleave an independent write at its next I/O yield.
  const write = new Promise((resolve, reject) =>
    setImmediate(() => reserve(late).then(resolve, reject)),
  );
  const [found] = await Promise.all([snapshot, write]);
  const expected = [rootId, cycle, ...wide, ...deep];
  assert.equal(found.partial, false, 'an existing parent outside the selection is not a gap');
  assert.equal(found.runs.length, expected.length);
  assert.deepEqual(new Set(found.runs.map((r) => r.runId)), new Set(expected));
  sql((db) => db.prepare('DELETE FROM runs WHERE run_id = ?').run(external));
  const next = await ledger.discover('mine');
  assert.equal(next.partial, true, 'a selected root now has a dangling parent');
  assert.equal(next.runs.length, expected.length + 1);
});
