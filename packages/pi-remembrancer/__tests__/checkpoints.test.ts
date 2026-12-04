import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { CheckpointStore } from '../extensions/remembrancer/checkpoints.js';
import type {
  Proposal,
  ProposalSource,
  ProposalState,
} from '../extensions/remembrancer/proposals.js';

const a = { file: '/custom/a.jsonl', sessionId: 'a', entryId: 'first' };

const legacySource: ProposalSource = {
  file: '/missing/transcript.jsonl',
  sessionId: 'a',
  branchId: 'branch',
  entryId: 'entry',
  editId: null,
  offset: 4,
  quote: 'A promise',
  locator: 'a/branch/entry',
  role: 'user',
  timestamp: '2026-01-01',
};
function legacyProposal(id: string, state: ProposalState): Proposal {
  const change = {
    operation: 'add' as const,
    fields: { description: 'Current promise' },
    annotations: ['Keep this'],
  };
  const snapshot = {
    uuid: '00000000-0000-0000-0000-000000000001',
    status: 'pending' as const,
    fields: { description: 'Current promise' },
    annotations: [],
  };
  const active = state !== 'pending' && state !== 'dismissed';
  return {
    id,
    revision: 7,
    state,
    change,
    expected: null,
    question: 'Current question',
    explanation: 'Current explanation',
    draft: {
      change: { ...change, fields: { description: 'Edited promise' } },
      expected: null,
      question: 'Edited question',
    },
    sources: [legacySource],
    claim: active ? 'preserved-claim' : null,
    ...(active ? { applicationBefore: snapshot } : {}),
    result:
      state === 'pending' || state === 'dismissed' || state === 'applying'
        ? null
        : state === 'uncertain'
          ? { state, verified: snapshot, error: 'Unknown write', actual: { exact: ['write', 42] } }
          : { state, verified: snapshot, error: null, actual: { exact: ['write', 42] } },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-02-01T00:00:00.000Z',
  };
}

it('checks scalar revisions without parsing bodies and observes concurrent edits and deletion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-revision-'));
  const store = new CheckpointStore(join(dir, 'index.sqlite'));
  const sql = new DatabaseSync(store.file);
  try {
    sql
      .prepare('INSERT INTO proposals VALUES (?, ?, ?, ?)')
      .run('candidate', 7, 'pending', 'invalid JSON');
    expect(() => store.assertProposalRevision('candidate', 7)).not.toThrow();
    expect(() => store.assertProposalRevision('candidate', 6)).toThrow('Stale proposal');
    sql.prepare('UPDATE proposals SET revision = 8 WHERE id = ?').run('candidate');
    expect(() => store.assertProposalRevision('candidate', 7)).toThrow('Stale proposal');
    expect(() => store.assertProposalRevision('candidate', 8)).not.toThrow();
    sql.prepare('DELETE FROM proposals WHERE id = ?').run('candidate');
    expect(() => store.assertProposalRevision('candidate', 8)).toThrow('Missing proposal');
  } finally {
    sql.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function restoreLegacyCaptureSchema(sql: DatabaseSync) {
  sql.exec(`DROP TABLE capture_jobs; DROP TABLE capture_control;
    CREATE TABLE capture_jobs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, snapshot TEXT NOT NULL,
      accepted_at TEXT NOT NULL, admission_order TEXT NOT NULL, body TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued', 'completed', 'failed')),
      retry_eligible INTEGER NOT NULL CHECK(retry_eligible IN (0, 1)), diagnostic TEXT,
      CHECK ((state = 'queued' AND retry_eligible = 1 AND diagnostic IS NULL)
        OR (state = 'completed' AND retry_eligible = 0 AND diagnostic IS NULL)
        OR (state = 'failed' AND diagnostic IS NOT NULL AND length(trim(diagnostic)) > 0))
    );`);
}

it('repairs only changed legacy proposals once in every state, preserving all other current fields and evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-current-only-'));
  const path = join(dir, 'index.sqlite');
  let store = new CheckpointStore(path);
  store.finish({ sources: [{ ...a, seedSince: '2026-01-01' }], checkpoints: [a] });
  store.close();
  const sql = new DatabaseSync(path);
  restoreLegacyCaptureSchema(sql);
  const rows: { value: Proposal; body: string; changed: boolean }[] = [];
  const states: ProposalState[] = [
    'pending',
    'dismissed',
    'applying',
    'applied',
    'already_satisfied',
    'uncertain',
  ];
  for (const state of states) {
    for (const repair of ['none', 'history', 'duplicates', 'both']) {
      const value = {
        ...legacyProposal(`${state}-${repair}`, state),
        customCurrentField: { preserve: true },
        ...(repair === 'history' || repair === 'both'
          ? { history: [{ obsolete: 'large snapshot' }] }
          : {}),
      };
      if (repair === 'duplicates' || repair === 'both')
        value.sources = [
          legacySource,
          { ...legacySource, file: '/new-path', locator: 'new-metadata' },
        ];
      const body = JSON.stringify(value, null, 2);
      sql
        .prepare('INSERT INTO proposals VALUES (?, ?, ?, ?)')
        .run(value.id, value.revision, state, body);
      rows.push({ value, body, changed: repair !== 'none' });
    }
  }
  sql.exec(`CREATE TABLE unrelated_tasks (body TEXT); INSERT INTO unrelated_tasks VALUES ('untouched');
    INSERT INTO capture_jobs VALUES ('stopped', 'a', '/retained/snapshot', '2026-01-01', '0001',
      '{"version":3,"attempts":4,"attemptLimit":4}', 'failed', 0, 'exhausted');
    UPDATE review_context SET generation = 100, notice_generation = 200;
    PRAGMA user_version = 0;`);
  const untouched = () =>
    ['sources', 'reviewed_boundaries', 'unrelated_tasks'].map((table) =>
      sql.prepare(`SELECT * FROM ${table}`).all(),
    );
  const before = untouched();
  const changed = rows.filter((row) => row.changed).length;
  try {
    store = new CheckpointStore(path);
    for (const row of rows) {
      const current = store.proposal(row.value.id)!;
      const expected: Proposal & { history?: unknown } = { ...row.value };
      delete expected.history;
      expect(current).toEqual({
        ...expected,
        sources: [legacySource],
        revision: row.value.revision + Number(row.changed),
      });
      expect(
        sql.prepare('SELECT revision FROM proposals WHERE id = ?').get(current.id)!['revision'],
      ).toBe(current.revision);
      if (!row.changed)
        expect(
          sql.prepare('SELECT body FROM proposals WHERE id = ?').get(current.id)!['body'],
        ).toBe(row.body);
      expect(current).not.toHaveProperty('history');
    }
    expect(untouched()).toEqual(before);
    expect(store.captureJob('stopped')).toMatchObject({
      manifest: { version: 3, attempts: 4, attemptLimit: 4 },
      state: 'failed',
      retryEligible: false,
      attemptCount: 0,
      diagnostic: 'exhausted; Historical attempts unknown; explicit retry required',
    });
    expect(store.contextGeneration()).toBe(100 + changed);
    expect(store.proposalNotice()).toEqual({ generation: 200 + changed, pending: 4 });
    expect(sql.prepare('PRAGMA user_version').get()!['user_version']).toBe(5);
    const repaired = sql.prepare('SELECT * FROM proposals ORDER BY rowid').all();
    store.close();
    store = new CheckpointStore(path);
    expect(sql.prepare('SELECT * FROM proposals ORDER BY rowid').all()).toEqual(repaired);
    expect(store.contextGeneration()).toBe(100 + changed);
    expect(store.proposalNotice()).toEqual({ generation: 200 + changed, pending: 4 });
    expect(untouched()).toEqual(before);
    // Migrated triggers continue to invalidate previews and prepared captures.
    const clean = store.proposal('pending-none')!;
    store.dismissProposal(clean.id, clean.revision);
    expect(store.contextGeneration()).toBe(101 + changed);
    expect(store.proposalNotice()).toEqual({ generation: 201 + changed, pending: 3 });
  } finally {
    store.close();
    sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('rolls back repairs, generations, trigger replacement and migration marker on failure, then reopens safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-repair-rollback-'));
  const path = join(dir, 'index.sqlite');
  const store = new CheckpointStore(path);
  store.close();
  const sql = new DatabaseSync(path);
  restoreLegacyCaptureSchema(sql);
  for (const id of ['first', 'second']) {
    const value = {
      ...legacyProposal(id, 'pending'),
      history: [],
      sources: [legacySource, legacySource],
    };
    sql
      .prepare('INSERT INTO proposals VALUES (?, ?, ?, ?)')
      .run(id, value.revision, value.state, JSON.stringify(value));
  }
  sql.exec(`PRAGMA user_version = 0;
    DROP TRIGGER context_proposals_UPDATE;
    CREATE TRIGGER context_proposals_UPDATE AFTER UPDATE ON proposals BEGIN
      UPDATE review_context SET generation = generation + 50 WHERE singleton = 1;
    END;
    CREATE TRIGGER fail_repair BEFORE UPDATE ON proposals WHEN NEW.id = 'second' BEGIN
      SELECT RAISE(ABORT, 'injected repair failure');
    END;`);
  const before = sql.prepare('SELECT * FROM proposals ORDER BY rowid').all();
  const context = sql.prepare('SELECT * FROM review_context').all();
  const triggers = () =>
    sql.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all();
  const oldTriggers = triggers();
  try {
    expect(() => new CheckpointStore(path)).toThrow('injected repair failure');
    expect(sql.prepare('SELECT * FROM proposals ORDER BY rowid').all()).toEqual(before);
    expect(sql.prepare('SELECT * FROM review_context').all()).toEqual(context);
    expect(sql.prepare('PRAGMA user_version').get()!['user_version']).toBe(0);
    expect(triggers()).toEqual(oldTriggers);
    sql.exec('DROP TRIGGER fail_repair');
    const repaired = new CheckpointStore(path);
    expect(repaired.proposals().map((value) => value.revision)).toEqual([8, 8]);
    expect(repaired.contextGeneration()).toBe(Number(context[0]!['generation']) + 2);
    expect(sql.prepare('PRAGMA user_version').get()!['user_version']).toBe(5);
    const finalRows = sql.prepare('SELECT * FROM proposals ORDER BY rowid').all();
    repaired.close();
    const reopened = new CheckpointStore(path);
    expect(sql.prepare('SELECT * FROM proposals ORDER BY rowid').all()).toEqual(finalRows);
    reopened.close();
  } finally {
    sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('opens a current database without schema statements or a write lock, still repairing permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-current-schema-'));
  const path = join(dir, 'index.sqlite');
  const first = new CheckpointStore(path);
  first.finish({ sources: [{ ...a, seedSince: '2026-01-01' }], checkpoints: [a] });
  first.close();
  const sql = new DatabaseSync(path);
  const schema = sql.prepare('PRAGMA schema_version').get();
  const context = sql.prepare('SELECT * FROM review_context').all();
  chmodSync(path, 0o644);
  sql.exec('BEGIN IMMEDIATE');
  const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
  let reopened: CheckpointStore | undefined;
  try {
    reopened = new CheckpointStore(path);
    expect(exec.mock.calls).toEqual([['PRAGMA busy_timeout = 5000']]);
    expect(prepare.mock.calls).toEqual([['PRAGMA user_version']]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  } finally {
    exec.mockRestore();
    prepare.mockRestore();
    sql.exec('ROLLBACK');
    reopened?.close();
  }
  try {
    expect(sql.prepare('PRAGMA user_version').get()!['user_version']).toBe(5);
    expect(sql.prepare('PRAGMA schema_version').get()).toEqual(schema);
    expect(sql.prepare('SELECT * FROM review_context').all()).toEqual(context);
    const store = new CheckpointStore(path);
    try {
      expect(store.reviewed()).toEqual([{ ...a, since: null }]);
    } finally {
      store.close();
    }
  } finally {
    sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('upgrades version 3 with queue indexes and cleanup debt, preserving rows, triggers and generations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-queue-migration-'));
  const path = join(dir, 'index.sqlite');
  const original = new CheckpointStore(path);
  original.finish({ sources: [{ ...a, seedSince: '2026-01-01' }], checkpoints: [a] });
  original.close();
  let sql = new DatabaseSync(path);
  sql.exec(`DROP INDEX capture_jobs_runnable_order;
    DROP INDEX capture_jobs_unresolved_session_order;
    DROP INDEX capture_jobs_snapshot_cleanup;
    ALTER TABLE capture_jobs DROP COLUMN snapshot_cleanup_pending;
    PRAGMA user_version = 3;`);
  sql.exec(`INSERT INTO capture_jobs
    (id, session_id, snapshot, accepted_at, admission_order, body, state, retry_eligible,
     attempt_count, next_attempt_at)
    VALUES ('retained', 'session', '/snapshot', 'accepted', 'order', '{"version":99}',
      'queued', 1, 2, 1000);`);
  const jobs = sql.prepare('SELECT * FROM capture_jobs').all();
  const schema = Number(sql.prepare('PRAGMA schema_version').get()!['schema_version']);
  const context = sql.prepare('SELECT * FROM review_context').all();
  const triggers = sql.prepare("SELECT * FROM sqlite_master WHERE type = 'trigger'").all();
  let upgraded: CheckpointStore | undefined;
  try {
    upgraded = new CheckpointStore(path);
    // Node 22 can retain stale SELECT * columns after another connection's ALTER TABLE.
    sql.close();
    sql = new DatabaseSync(path);
    expect(sql.prepare('PRAGMA user_version').get()!['user_version']).toBe(5);
    expect(sql.prepare('PRAGMA schema_version').get()!['schema_version']).toBe(schema + 4);
    expect(sql.prepare('SELECT * FROM capture_jobs').all()).toEqual(
      jobs.map((job) => ({ ...job, snapshot_cleanup_pending: 1 })),
    );
    expect(sql.prepare('SELECT * FROM review_context').all()).toEqual(context);
    expect(sql.prepare("SELECT * FROM sqlite_master WHERE type = 'trigger'").all()).toEqual(
      triggers,
    );
    expect(upgraded.reviewed()).toEqual([{ ...a, since: null }]);
    expect(
      sql
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'capture_jobs_%' ORDER BY name",
        )
        .all(),
    ).toEqual([
      { name: 'capture_jobs_runnable_order' },
      { name: 'capture_jobs_snapshot_cleanup' },
      { name: 'capture_jobs_unresolved_session_order' },
    ]);
  } finally {
    upgraded?.close();
    sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('rejects a newer schema without changing its schema or data and still repairs permissions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-newer-schema-'));
  const path = join(dir, 'index.sqlite');
  const sql = new DatabaseSync(path);
  sql.exec(`CREATE TABLE future_data (body TEXT);
    INSERT INTO future_data VALUES ('preserved'); PRAGMA user_version = 99;`);
  const schema = sql.prepare('PRAGMA schema_version').get();
  chmodSync(path, 0o644);
  try {
    expect(() => new CheckpointStore(path)).toThrow('Unsupported remembrancer schema version 99');
    expect(sql.prepare('PRAGMA user_version').get()!['user_version']).toBe(99);
    expect(sql.prepare('PRAGMA schema_version').get()).toEqual(schema);
    expect(sql.prepare('SELECT * FROM future_data').all()).toEqual([{ body: 'preserved' }]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    sql.exec('BEGIN IMMEDIATE; ROLLBACK');
  } finally {
    sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['fresh', 'legacy'] as const)(
  'migrates concurrent %s openers exactly once',
  async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'remembrancer-concurrent-migration-'));
    const path = join(dir, 'index.sqlite');
    const sql = new DatabaseSync(path);
    if (kind === 'legacy') {
      sql.exec(`CREATE TABLE sources (session_id TEXT PRIMARY KEY, session_file TEXT NOT NULL);
      CREATE TABLE reviewed_boundaries (session_id TEXT NOT NULL, tip_id TEXT NOT NULL,
        PRIMARY KEY (session_id, tip_id));`);
      sql.prepare('INSERT INTO sources VALUES (?, ?)').run(a.sessionId, a.file);
      sql.prepare('INSERT INTO reviewed_boundaries VALUES (?, ?)').run(a.sessionId, a.entryId);
    }
    sql.exec('BEGIN IMMEDIATE');
    const children = Array.from({ length: 2 }, () => {
      const child = fork(
        fileURLToPath(new URL('./fixtures/checkpoint-migration-child.mjs', import.meta.url)),
        [path],
        { execArgv: ['--experimental-strip-types'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
      );
      let stderr = '';
      child.stderr!.on('data', (chunk) => {
        stderr += String(chunk);
      });
      const exited = once(child, 'exit');
      const waiting = once(child, 'message').then(([message]) => expect(message).toBe('waiting'));
      const result = new Promise<unknown>((resolve, reject) => {
        child.on('message', (message) => {
          if (message !== 'waiting') resolve(message);
        });
        exited.then(([code]) => {
          if (code !== 0) reject(new Error(stderr));
        });
      });
      return { child, exited, waiting, result };
    });
    try {
      await Promise.all(
        children.map(({ waiting, exited }) =>
          Promise.race([
            waiting,
            exited.then(() => {
              throw new Error('Migration child exited before waiting');
            }),
          ]),
        ),
      );
      sql.exec('ROLLBACK');
      const results = await Promise.all(children.map(({ result }) => result));
      expect(results[0]).toEqual(results[1]);
      expect(results[0]).toEqual({
        version: 5,
        schema: sql.prepare('PRAGMA schema_version').get()!['schema_version'],
        sources: kind === 'legacy' ? [{ sessionId: 'a', file: a.file, seedSince: null }] : [],
        reviewed: kind === 'legacy' ? [{ ...a, since: null }] : [],
      });
      expect(
        sql.prepare("SELECT count(*) AS count FROM sqlite_master WHERE type = 'trigger'").get()![
          'count'
        ],
      ).toBe(9);
      for (const { exited } of children) expect(await exited).toEqual([0, null]);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      for (const { child } of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      await Promise.all(children.map(({ exited }) => exited));
      sql.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it('persists enrollment separately from finished boundaries and updates source paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-store-'));
  const path = join(dir, 'state', 'index.sqlite');
  let store = new CheckpointStore(path);
  try {
    store.enroll(a.sessionId, a.file);
    expect(store.reviewed()).toEqual([]);
    store.finish([a]);
    store.close();
    chmodSync(path, 0o644);
    store = new CheckpointStore(path);
    expect(store.sources()).toEqual([{ sessionId: 'a', file: a.file, seedSince: null }]);
    expect(store.reviewed()).toEqual([{ ...a, since: null }]);
    store.enroll('a', '/moved/a.jsonl');
    expect(store.reviewed()).toEqual([{ ...a, file: '/moved/a.jsonl', since: null }]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'state')).mode & 0o777).toBe(0o700);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('replaces persisted enrollment triggers without resetting rows or generation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-triggers-'));
  const path = join(dir, 'index.sqlite');
  let store = new CheckpointStore(path);
  store.enroll('a', a.file);
  store.close();
  const old = new DatabaseSync(path);
  for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
    old.exec(`DROP TRIGGER context_sources_${operation};
      CREATE TRIGGER context_sources_${operation} AFTER ${operation} ON sources BEGIN
        UPDATE review_context SET generation = generation + 1 WHERE singleton = 1;
      END`);
  }
  old.exec(`DROP INDEX capture_jobs_snapshot_cleanup;
    ALTER TABLE capture_jobs DROP COLUMN snapshot_cleanup_pending;
    UPDATE review_context SET generation = 42 WHERE singleton = 1;
    PRAGMA user_version = 2;`);
  old.close();
  store = new CheckpointStore(path);
  try {
    expect(store.contextGeneration()).toBe(42);
    expect(store.sources()).toEqual([{ sessionId: 'a', file: a.file, seedSince: null }]);
    store.enroll('a', a.file);
    store.enroll('a', '/moved/a.jsonl');
    store.enroll('unrelated', '/elsewhere.jsonl');
    expect(store.contextGeneration()).toBe(42);
    store.finish({ sourceDefaults: [{ sessionId: 'a', since: '2026-01-01' }] });
    expect(store.contextGeneration()).toBe(43);
    store.claimReview();
    store.releaseReview();
    expect(store.contextGeneration()).toBe(44);
    store.finish([{ ...a, file: '/moved/a.jsonl' }]);
    expect(store.contextGeneration()).toBe(45);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('migrates legacy rows to unrestricted checkpoints and keeps the migration idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-migration-'));
  const path = join(dir, 'index.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE sources (session_id TEXT PRIMARY KEY, session_file TEXT NOT NULL);
    CREATE TABLE reviewed_boundaries (
      session_id TEXT NOT NULL,
      tip_id TEXT NOT NULL CHECK(tip_id <> ''),
      PRIMARY KEY (session_id, tip_id)
    );
  `);
  legacy.prepare('INSERT INTO sources VALUES (?, ?)').run('a', a.file);
  legacy.prepare('INSERT INTO reviewed_boundaries VALUES (?, ?)').run('a', a.entryId);
  legacy.close();

  let store = new CheckpointStore(path);
  try {
    expect(store.sources()).toEqual([{ sessionId: 'a', file: a.file, seedSince: null }]);
    expect(store.reviewed()).toEqual([{ ...a, since: null }]);
    store.close();
    store = new CheckpointStore(path);
    expect(store.reviewed()).toEqual([{ ...a, since: null }]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('persists earlier checkpoint and session-default dates atomically and idempotently', () => {
  const store = new CheckpointStore(':memory:');
  const first = '2026-01-16T00:00:00.000Z';
  const earlier = '2026-01-01T00:00:00.000Z';
  try {
    store.enroll(a.sessionId, a.file);
    store.finish({
      sourceDefaults: [{ sessionId: a.sessionId, since: first }],
      checkpoints: [{ ...a, since: first }],
    });
    expect(store.sources()).toEqual([{ sessionId: 'a', file: a.file, seedSince: first }]);
    expect(store.reviewed()).toEqual([{ ...a, since: first }]);

    store.enroll(a.sessionId, '/moved/a.jsonl');
    expect(store.sources()).toEqual([{ sessionId: 'a', file: '/moved/a.jsonl', seedSince: first }]);
    store.finish({
      sourceDefaults: [{ sessionId: a.sessionId, since: earlier }],
      checkpoints: [{ ...a, since: earlier }],
    });
    store.finish({
      sourceDefaults: [{ sessionId: a.sessionId, since: earlier }],
      checkpoints: [{ ...a, since: earlier }],
    });
    expect(store.sources()).toEqual([
      { sessionId: 'a', file: '/moved/a.jsonl', seedSince: earlier },
    ]);
    expect(store.reviewed()).toEqual([{ ...a, file: '/moved/a.jsonl', since: earlier }]);
  } finally {
    store.close();
  }
});

it('rolls back staged enrollment, defaults, and checkpoints together', () => {
  const store = new CheckpointStore(':memory:');
  try {
    expect(() =>
      store.finish({
        sources: [{ file: '/custom/new.jsonl', sessionId: 'new', seedSince: '2026-01-01' }],
        sourceDefaults: [{ sessionId: 'missing', since: '2026-01-01' }],
        checkpoints: [
          { file: '/custom/new.jsonl', sessionId: 'new', entryId: 'leaf', since: null },
        ],
      }),
    ).toThrow();
    expect(store.sources()).toEqual([]);
    expect(store.reviewed()).toEqual([]);
  } finally {
    store.close();
  }
});

it('rolls back the whole finish on an invalid boundary', () => {
  const store = new CheckpointStore(':memory:');
  try {
    store.enroll(a.sessionId, a.file);
    expect(() => store.finish([a, { ...a, entryId: '' }])).toThrow();
    expect(store.reviewed()).toEqual([]);
    expect(() => store.finish([a, { ...a, sessionId: 'unknown' }])).toThrow();
    expect(store.reviewed()).toEqual([]);
  } finally {
    store.close();
  }
});

it.each(['release', 'SIGKILL'] as const)(
  'excludes a manual claimant while a separate process owns the capture-compatible lock, then permits it after %s',
  async (ending) => {
    const dir = mkdtempSync(join(tmpdir(), 'remembrancer-process-owner-'));
    const path = join(dir, 'index.sqlite');
    const peer = new CheckpointStore(path);
    const owner = fork(
      fileURLToPath(new URL('./fixtures/review-lock-child.mjs', import.meta.url)),
      [path, 'hold'],
      {
        execArgv: ['--experimental-strip-types'],
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    let stderr = '';
    owner.stderr!.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const exited = once(owner, 'exit');
    try {
      const [message] = await Promise.race([
        once(owner, 'message'),
        exited.then(() => {
          throw new Error(`Lock owner exited before readiness: ${stderr}`);
        }),
      ]);
      expect(message, stderr).toBe('owned');
      expect(() => peer.claimReview()).toThrow('already open in another Pi process');
      peer.enroll(a.sessionId, a.file);
      expect(peer.sources()).toEqual([{ sessionId: a.sessionId, file: a.file, seedSince: null }]);
      expect(peer.reviewed()).toEqual([]);
      // Enrollment on the data database must not drop ownership of the .lock database.
      expect(() => peer.claimReview()).toThrow('already open in another Pi process');
      if (ending === 'release') owner.send('release');
      else owner.kill(ending);
      expect(await exited, stderr).toEqual(ending === 'release' ? [0, null] : [null, 'SIGKILL']);
      peer.claimReview();
      peer.finish([a]);
      peer.releaseReview();
      expect(peer.reviewed()).toEqual([{ ...a, since: null }]);
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
      await exited;
      peer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it('excludes other processes while allowing enrollment, and releases on close', () => {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-lock-'));
  const path = join(dir, 'index.sqlite');
  const owner = new CheckpointStore(path);
  const peer = new CheckpointStore(path);
  try {
    owner.claimReview();
    expect(statSync(path + '.lock').mode & 0o777).toBe(0o600);
    chmodSync(path + '.lock', 0o644);
    expect(() => peer.claimReview()).toThrow(/already open/);
    expect(statSync(path + '.lock').mode & 0o777).toBe(0o600);
    peer.enroll(a.sessionId, a.file);
    expect(owner.sources()).toHaveLength(1);
    const claim = `import { DatabaseSync } from 'node:sqlite';
      const probe = new DatabaseSync(process.argv[1]);
      try { probe.exec('BEGIN IMMEDIATE'); console.log('acquired'); }
      catch (error) { if (error?.errcode !== 5) throw error; console.log('busy'); }
      finally { probe.close(); }`;
    const probe = () => {
      const result = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', claim, `${path}.lock`],
        { encoding: 'utf8' },
      );
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    expect(probe()).toBe('busy');
    owner.releaseReview();
    expect(probe()).toBe('acquired');
    peer.claimReview();
    peer.close();
    expect(probe()).toBe('acquired');
  } finally {
    owner.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
