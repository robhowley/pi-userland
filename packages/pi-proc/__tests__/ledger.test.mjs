import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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
  root = mkdtempSync(join(tmpdir(), 'pi-proc-ledger #%?-')); // Exercise SQLite URI escaping.
  home = join(root, 'ledger');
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
  resumeRequested: false,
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

// The v1 schema before launch intent was recorded. Keep this independent of RunLedger.
function createPreColumnLedger() {
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(home, 'runs'), { mode: 0o700 });
  writeFileSync(path, '', { mode: 0o600 });
  sql((db) =>
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE runs (
        run_id TEXT PRIMARY KEY CHECK (length(run_id) = 36 AND run_id NOT GLOB '*[^0-9a-f-]*'),
        parent_run_id TEXT CHECK (length(parent_run_id) = 36 AND parent_run_id NOT GLOB '*[^0-9a-f-]*' AND parent_run_id <> run_id),
        launcher_session_id TEXT NOT NULL CHECK (length(trim(launcher_session_id)) > 0),
        session_id TEXT NOT NULL CHECK (length(session_id) > 0),
        cwd TEXT NOT NULL CHECK (substr(cwd, 1, 1) = '/'),
        mode TEXT NOT NULL CHECK (mode IN ('sync', 'async', 'detached')),
        status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'completed', 'failed')),
        started_at TEXT NOT NULL CHECK (julianday(started_at) IS NOT NULL),
        agent TEXT CHECK (length(trim(agent)) > 0),
        pid INTEGER CHECK (pid BETWEEN 1 AND 9007199254740991),
        process_identity TEXT CHECK (length(process_identity) > 0),
        finished_at TEXT,
        exit_code INTEGER,
        error TEXT,
        owns_session INTEGER NOT NULL CHECK (owns_session IN (0, 1)),
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        CHECK (status <> 'running' OR pid IS NOT NULL)
      ) STRICT;
      CREATE INDEX runs_launcher ON runs(launcher_session_id, run_id);
      CREATE INDEX runs_parent ON runs(parent_run_id, run_id);
      CREATE INDEX runs_owner ON runs(session_id, run_id) WHERE owns_session = 1;
      PRAGMA user_version = 1;`),
  );
}

const legacyInsert = `INSERT INTO runs
  (run_id, launcher_session_id, session_id, cwd, mode, status, started_at, owns_session)
  VALUES (?, 'launcher', ?, '/project', 'sync', 'completed', '2026-12-10', 0)`;

function startPi() {
  const cli = join(
    dirname(findPackageJSON('@earendil-works/pi-coding-agent', import.meta.url)),
    'dist/cli.js',
  );
  const extension = fileURLToPath(new URL('../extensions/proc/index.ts', import.meta.url));
  const run = promisify(execFile)(
    process.execPath,
    [cli, '-p', '-ne', '-e', extension, '--no-session', '--offline', '--model', 'openai/gpt-4o'],
    {
      cwd: root,
      timeout: 10000,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: root,
        TMPDIR: root,
        JITI_FS_CACHE: '0',
        PI_CODING_AGENT_DIR: join(root, 'profile'),
        PI_PROC_HOME: root,
        PI_TELEMETRY: '0',
        OPENAI_API_KEY: 'fixture-only',
      },
    },
  );
  run.child.stdin.end();
  return run;
}

test('Pi session startup upgrades an existing ledger without launching a run or creating a fresh store', async () => {
  assert.doesNotMatch((await startPi()).stderr, /Extension error/);
  assert.equal(existsSync(home), false);

  createPreColumnLedger();
  sql((db) => db.prepare(legacyInsert).run(randomUUID(), 'history'));
  const history = sql((db) => db.prepare('SELECT * FROM runs').get());
  for (const { stderr } of await Promise.all([startPi(), startPi()])) {
    assert.doesNotMatch(stderr, /Extension error/);
  }
  sql((db) => {
    assert.deepEqual(
      db
        .prepare('SELECT * FROM runs')
        .all()
        .map((row) => ({ ...row })),
      [{ ...history, resume_requested: null, stopped_at: null }],
    );
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  });
  assert.deepEqual(readdirSync(join(home, 'runs')), []);
}, 15000);

test('Pi reports invalid ledger storage without failing session startup', async () => {
  createPreColumnLedger();
  sql((db) => db.exec('PRAGMA user_version = 99'));
  const { stderr } = await startPi();
  assert.match(
    stderr,
    /Extension error .*: Uninitialized or unsupported pi-proc ledger version: 99/,
  );
  sql((db) => {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 99);
    assert.equal(
      db.prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name = 'resume_requested'").get(),
      undefined,
    );
  });
}, 15000);

test('startup upgrade retries a busy writer, reports exhaustion, and needs no writer lock after upgrade', async () => {
  createPreColumnLedger();
  const blocker = new DatabaseSync(path);
  try {
    blocker.exec('BEGIN IMMEDIATE');
    await assert.rejects(ledger.upgradeExisting(), /pi-proc ledger is busy/);
    await Promise.all([ledger.upgradeExisting(), nextTurn().then(() => blocker.exec('ROLLBACK'))]);
    assert.equal(blocker.prepare('SELECT resume_requested, stopped_at FROM runs').all().length, 0);
    blocker.exec('BEGIN IMMEDIATE');
    await ledger.upgradeExisting();
  } finally {
    blocker.close();
  }
});

test.each([false, true])(
  'pre-column reads do not write and old prepared statements survive upgrade (has resume column: %s)',
  async (hasResume) => {
    createPreColumnLedger();
    if (hasResume)
      sql((db) =>
        db.exec(
          'ALTER TABLE runs ADD COLUMN resume_requested INTEGER CHECK (resume_requested IN (0, 1))',
        ),
      );
    const old = new DatabaseSync(path);
    const history = randomUUID();
    const oldLaunch = randomUUID();
    const reader = client();
    try {
      const insert = old.prepare(legacyInsert);
      const read = old.prepare('SELECT session_id, status, revision FROM runs WHERE run_id = ?');
      const finish =
        old.prepare(`UPDATE runs SET status = 'failed', exit_code = 17, revision = revision + 1
      WHERE run_id = ? AND revision = ?`);
      const schema = () =>
        old.prepare("SELECT sql FROM sqlite_schema WHERE name = 'runs'").get().sql;
      const before = schema();
      insert.run(history, 'history');
      old.exec('BEGIN IMMEDIATE');
      const saved = reader.read(history);
      assert.equal(saved.resumeRequested, null);
      assert.equal(saved.stoppedAt, undefined);
      assert.deepEqual(await reader.discover('launcher'), { runs: [saved], partial: false });
      assert.equal(schema(), before);
      old.exec('ROLLBACK');

      const resumed = await reserve(start({ resumeRequested: true }));
      assert.equal(old.prepare('PRAGMA user_version').get().user_version, 1);
      assert.equal(read.get(resumed.runId).session_id, resumed.sessionId);
      insert.run(oldLaunch, 'old client');
      assert.equal(ledger.read(oldLaunch).resumeRequested, null);
      assert.equal(ledger.read(oldLaunch).stoppedAt, undefined);
      assert.deepEqual(reader.read(history), saved);
      assert.deepEqual(reader.read(resumed.runId), resumed);
      assert.equal(resumed.resumeRequested, true);
      assert.throws(() => old.exec('UPDATE runs SET resume_requested = 2'), /CHECK constraint/);

      const spawned = await ledger.recordPid(resumed, 123);
      const running = await ledger.markRunning(spawned, 'identity');
      await ledger.noteStopped(running);
      const stopped = reader.read(resumed.runId);
      assert.ok(stopped.stoppedAt);
      assert.equal(stopped.revision, running.revision);
      assert.equal(finish.run(resumed.runId, running.revision).changes, 1);
      const finished = reader.read(resumed.runId);
      assert.deepEqual(finished, {
        ...stopped,
        status: 'failed',
        exitCode: 17,
        revision: stopped.revision + 1,
      });
      await ledger.noteStopped(running);
      assert.deepEqual(
        reader.read(resumed.runId),
        finished,
        'repeat evidence does not change the finish or revision',
      );
    } finally {
      old.close();
    }
  },
);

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

test('startup upgrade and discovery wait for a first writer to publish the schema', async () => {
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(path, '', { mode: 0o600 });
  const reader = client();
  assert.throws(() => reader.read(randomUUID()), /initialization is not complete/);
  const discovery = reader.discover('launcher');
  const startup = client().upgradeExisting();
  assert.deepEqual(readdirSync(home), ['ledger.sqlite']);
  assert.equal(statSync(path).size, 0);
  const [found, , row] = await Promise.all([discovery, startup, reserve()]);
  assert.deepEqual(found, { runs: [row], partial: false });
});

test('discovery does not keep retrying an empty version-0 ledger indefinitely', async () => {
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(path, '', { mode: 0o600 });
  await assert.rejects(ledger.discover('launcher'), /initialization is not complete/);
  assert.deepEqual(readdirSync(home), ['ledger.sqlite']);
  assert.equal(statSync(path).size, 0);
});

test.each(['locks', 'admission.sqlite', 'runs', 'ledger.sqlite-wal', 'ledger.sqlite-shm'])(
  'a missing DB with %s present is not fresh',
  async (witness) => {
    mkdirSync(home, { mode: 0o700 });
    if (witness === 'locks' || witness === 'runs') mkdirSync(join(home, witness), { mode: 0o700 });
    else writeFileSync(join(home, witness), '', { mode: 0o600 });
    const error =
      witness === 'locks' || witness === 'admission.sqlite'
        ? { message: `Legacy pi-proc store: ${home}. Unexpected ${witness} in the SQLite store.` }
        : /Missing pi-proc ledger/;
    await assert.rejects(ledger.initialize(), error);
    assert.throws(() => ledger.read(randomUUID()), error);
    await assert.rejects(ledger.discover('launcher'), error);
    assert.deepEqual(readdirSync(home), [witness]);
  },
);

test('archiving the old store lets launches use the same path without importing old runs', async () => {
  const oldRun = start();
  const oldRunDir = join('runs', oldRun.runId);
  const archive = join(root, 'archive');
  mkdirSync(join(home, oldRunDir), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, oldRunDir, 'status.json'), JSON.stringify(oldRun));
  writeFileSync(join(home, oldRunDir, 'stdout.log'), 'legacy output');

  await assert.rejects(reserve(), /Missing pi-proc ledger/);
  renameSync(home, archive);
  const row = await reserve();
  assert.deepEqual(ledger.read(row.runId), row);
  assert.equal(ledger.read(oldRun.runId), undefined);
  assert.equal(readFileSync(join(archive, oldRunDir, 'stdout.log'), 'utf8'), 'legacy output');
});

test('a cached writer cannot continue on a missing file; a fresh client cannot bootstrap over runs/', async () => {
  const row = await reserve();
  unlinkSync(path);
  assert.throws(() => ledger.read(row.runId), /missing/i);
  await assert.rejects(ledger.recordPid(row, 123), /missing/i);
  await assert.rejects(reserve(), /missing/i);
  await assert.rejects(client().initialize(), /missing/i);
  assert.equal(existsSync(path), false);
});

test('damaged, nonempty unversioned, unsupported, and known initialized databases do not get bootstrap retries', async () => {
  async function refuses(message) {
    assert.throws(() => ledger.read(randomUUID()), message);
    await Promise.race([
      assert.rejects(ledger.discover('launcher'), message),
      new Promise((_, reject) =>
        setImmediate(() => reject(new Error('Discovery retried a permanent ledger error'))),
      ),
    ]);
    await assert.rejects(ledger.initialize(), message);
  }

  mkdirSync(home, { mode: 0o700 });
  writeFileSync(path, 'not a SQLite database', { mode: 0o600 });
  await refuses(/database/);
  assert.equal(readFileSync(path, 'utf8'), 'not a SQLite database');
  unlinkSync(path);
  writeFileSync(path, '', { mode: 0o600 });
  sql((db) => db.exec('CREATE TABLE unrelated(x)'));
  await refuses(/version: 0/);
  sql((db) => db.exec('PRAGMA user_version = 2'));
  await refuses(/version: 2/);
  sql((db) => assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete'));
  assert.equal(existsSync(join(home, 'runs')), false);

  sql((db) => db.exec('DROP TABLE unrelated; PRAGMA user_version = 0'));
  mkdirSync(join(home, 'runs'), { mode: 0o700 });
  await refuses(/version: 0/);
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
      ['resume_requested', 2],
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

test('repeated owner changes exhaust a single reservation budget without releasing the unverified owner', async () => {
  const owner = await reserve();
  const next = start();
  let probes = 0;
  await assert.rejects(
    ledger.reserve(
      next,
      async () => {
        assert.ok(++probes < 500, 'reservation did not stop retrying');
        sql((db) => db.exec('UPDATE runs SET revision = revision + 1'));
        return false;
      },
      never,
    ),
    /session owners kept changing/i,
  );
  assert.ok(probes > 1);
  assert.deepEqual(ledger.read(owner.runId), { ...owner, revision: probes });
  assert.equal(ledger.read(next.runId), undefined);
});

test('aborting an owner probe does not reserve a run or release the owner', async () => {
  const owner = await reserve();
  const next = start();
  const controller = new AbortController();
  await assert.rejects(
    ledger.reserve(
      next,
      async () => {
        await new Promise((resolve) => setImmediate(resolve));
        controller.abort();
        return false;
      },
      never,
      controller.signal,
    ),
    { name: 'AbortError' },
  );
  assert.deepEqual(ledger.read(owner.runId), owner);
  assert.equal(ledger.read(next.runId), undefined);
});

test('aborting a busy reservation prevents the write retry even after the lock is released', async () => {
  await reserve();
  const next = start();
  const controller = new AbortController();
  const blocker = new DatabaseSync(path);
  let release;
  try {
    await assert.rejects(
      ledger.reserve(
        next,
        keep,
        () => {
          blocker.exec('BEGIN IMMEDIATE');
          release = setImmediate(() => {
            controller.abort();
            blocker.exec('ROLLBACK');
          });
          return false;
        },
        controller.signal,
      ),
      { name: 'AbortError' },
    );
    assert.equal(ledger.read(next.runId), undefined);
  } finally {
    clearImmediate(release);
    blocker.close();
  }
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

test.each(['fresh', 'pre-column'])(
  'independent first writers to a %s ledger keep every row',
  async (store) => {
    const history = randomUUID();
    if (store === 'pre-column') {
      createPreColumnLedger();
      sql((db) => db.prepare(legacyInsert).run(history, 'history'));
    }
    const url = new URL('../extensions/proc/ledger.ts', import.meta.url).href;
    const code = `import { RunLedger } from ${JSON.stringify(url)};
    const ledger = new RunLedger(process.argv[1]);
    process.send('ready');
    process.once('message', async state => { try {
      await ledger.reserve(state, async () => true, () => false);
    } finally { ledger.close(); process.disconnect(); } });`;
    const processes = Array.from({ length: 8 }, (_, i) => {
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
        state: start({ resumeRequested: i % 2 === 0 }),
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
      const expected = new Map(processes.map(({ state }) => [state.runId, state.resumeRequested]));
      if (store === 'pre-column') expected.set(history, null);
      assert.deepEqual(new Map(found.runs.map((r) => [r.runId, r.resumeRequested])), expected);
    } finally {
      for (const { child } of processes) child.kill();
    }
  },
  15000,
);

test('discovery pages wide launches and descendants in one snapshot, ignores unrelated orphans and deduplicates cycles', async () => {
  createPreColumnLedger();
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
  const late = start({ launcherSessionId: 'mine', parentRunId: rootId, resumeRequested: true });
  const snapshot = ledger.discover('mine');
  // The first page starts in a microtask. Add the column and a row at its next I/O yield.
  const write = new Promise((resolve, reject) =>
    setImmediate(() => reserve(late).then(resolve, reject)),
  );
  const [found] = await Promise.all([snapshot, write]);
  const expected = [rootId, cycle, ...wide, ...deep];
  assert.equal(found.partial, false, 'an existing parent outside the selection is not a gap');
  assert.equal(found.runs.length, expected.length);
  assert.ok(found.runs.every((r) => r.resumeRequested === null));
  assert.deepEqual(new Set(found.runs.map((r) => r.runId)), new Set(expected));
  sql((db) => db.prepare('DELETE FROM runs WHERE run_id = ?').run(external));
  const next = await ledger.discover('mine');
  assert.equal(next.partial, true, 'a selected root now has a dangling parent');
  assert.equal(next.runs.length, expected.length + 1);
  assert.equal(next.runs.find((r) => r.runId === late.runId).resumeRequested, true);
});
