import { closeSync, lstatSync, mkdirSync, openSync, type Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export interface State {
  runId: string;
  parentRunId: string | null;
  launcherSessionId: string;
  sessionId: string;
  cwd: string;
  mode: 'sync' | 'async' | 'detached';
  status: 'starting' | 'running' | 'completed' | 'failed';
  startedAt: string;
  agent?: string;
  pid?: number;
  processIdentity?: string;
  finishedAt?: string;
  exitCode?: number | null;
  error?: string;
}
export type RunRecord = State & {
  revision: number;
  ownsSession: boolean;
  resumeRequested: boolean | null;
  stoppedAt?: string;
};

type Completion = {
  status: 'completed' | 'failed';
  finishedAt: string;
  exitCode?: number | null;
  error?: string;
  pid?: number;
  processIdentity?: string;
};

export const deadlineErrorPrefix = 'Pi run timed out after ';
export const parentExitError = 'Parent Pi process exited';

const capacity = 64;
// A full wave of launches can each reserve, record a PID, and mark running.
const reservationAttempts = capacity * 3 + 1;
const batch = 128;
const optionalColumns = [
  ['resume_requested', 'INTEGER CHECK (resume_requested IN (0, 1))', 'resumeRequested'],
  ['stopped_at', 'TEXT', 'stoppedAt'],
] as const;
const schema = `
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
    ${optionalColumns.map(([name, type]) => `${name} ${type}`).join(',\n    ')},
    CHECK (status <> 'running' OR pid IS NOT NULL)
  ) STRICT;
  CREATE INDEX runs_launcher ON runs(launcher_session_id, run_id);
  CREATE INDEX runs_parent ON runs(parent_run_id, run_id);
  CREATE INDEX runs_owner ON runs(session_id, run_id) WHERE owns_session = 1;
  PRAGMA user_version = 1;`;

const baseColumns = `run_id AS runId, parent_run_id AS parentRunId, launcher_session_id AS launcherSessionId,
  session_id AS sessionId, cwd, mode, status, started_at AS startedAt, agent, pid,
  process_identity AS processIdentity, finished_at AS finishedAt, exit_code AS exitCode, error,
  owns_session AS ownsSession, revision`;
const columns = `${baseColumns}, ${optionalColumns.map(([name, , key]) => `${name} AS ${key}`).join(', ')}`;

function runColumns(db: DatabaseSync) {
  return new Set(
    db
      .prepare("SELECT name FROM pragma_table_info('runs')")
      .all()
      .map((row) => row['name']),
  );
}

function readColumns(db: DatabaseSync): string {
  const present = runColumns(db);
  return `${baseColumns}, ${optionalColumns.map(([name, , key]) => `${present.has(name) ? name : 'NULL'} AS ${key}`).join(', ')}`;
}

function record(row: Record<string, SQLOutputValue>): RunRecord {
  for (const key of ['agent', 'pid', 'processIdentity', 'finishedAt', 'error', 'stoppedAt']) {
    if (row[key] === null) delete row[key];
  }
  if (row['exitCode'] === null && (row['status'] === 'starting' || row['status'] === 'running')) {
    delete row['exitCode'];
  }
  return {
    ...row,
    ownsSession: row['ownsSession'] === 1,
    resumeRequested: row['resumeRequested'] === null ? null : row['resumeRequested'] === 1,
  } as RunRecord;
}

// Older SQLite builds can lose committed data during concurrent WAL resets. Refuse
// before opening a file, including for read-only discovery and managed-parent checks.
function requireSafeSQLite(): void {
  const version = process.versions['sqlite'];
  const [major = 0, minor = 0, patch = 0] = (version ?? '').split('.').map(Number);
  if (!(major > 3 || (major === 3 && (minor > 51 || (minor === 51 && patch >= 3))))) {
    throw new Error(`pi-proc requires SQLite 3.51.3 or later (found ${version ?? 'unknown'})`);
  }
}

// A writer creates the private file before it commits the schema.
class BootstrapPending extends Error {}

async function retryLedger<T>(work: () => T, signal?: AbortSignal, ref = true): Promise<T> {
  const deadline = performance.now() + 2000;
  for (let delay = 4; ; delay = Math.min(delay * 2, 64)) {
    signal?.throwIfAborted();
    try {
      return work();
    } catch (error) {
      const bootstrap = error instanceof BootstrapPending;
      const code = (error as { errcode?: number }).errcode;
      const busy = code !== undefined && (code & 255) === 5; // SQLITE_BUSY and extended variants
      if (!bootstrap && !busy) throw error;
      const remaining = deadline - performance.now();
      if (remaining > 0) {
        await setTimeout(Math.min(remaining, delay + Math.random() * delay), undefined, {
          signal,
          ref,
        });
        if (performance.now() < deadline) continue;
      }
      if (bootstrap) throw error;
      throw new Error('pi-proc ledger is busy', { cause: error });
    }
  }
}

function immediate<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function privateEntry(path: string, directory = false): Stats | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  const mode = directory ? 0o700 : 0o600;
  if (!(directory ? stat.isDirectory() : stat.isFile()) || (stat.mode & 0o777) !== mode) {
    throw new Error(
      `Expected a private ${mode.toString(8)} ${directory ? 'directory' : 'file'}: ${path}`,
    );
  }
  return stat;
}

function sessionKey({ cwd, sessionId }: State): string {
  return sessionId.includes('/') ? resolve(cwd, sessionId) : `${cwd}\0${sessionId}`;
}

export class RunLedger {
  private readonly home: string;
  private readonly path: string;
  private readonly runs: string;
  private writer: DatabaseSync | undefined;
  private file: Stats | undefined;

  constructor(home: string) {
    this.home = resolve(home);
    this.path = join(this.home, 'ledger.sqlite');
    this.runs = join(this.home, 'runs');
  }

  // Never continue on an unlinked handle, or reopen a different database at its old path.
  private checkFile(): Stats | undefined {
    const stat = privateEntry(this.path);
    if (this.file && (!stat || this.file.ino !== stat.ino || this.file.dev !== stat.dev)) {
      throw new Error(
        `Initialized ledger missing or replaced: ${this.path}. Restore the store before restarting Pi.`,
      );
    }
    return stat;
  }

  private open(mode: 'read' | 'write' | 'initialize'): DatabaseSync | undefined {
    requireSafeSQLite();
    const readOnly = mode === 'read';
    const initialize = mode === 'initialize';
    if (initialize) mkdirSync(this.home, { recursive: true, mode: 0o700 });
    privateEntry(this.home, true);
    for (const name of ['admission.sqlite', 'locks']) {
      if (lstatSync(join(this.home, name), { throwIfNoEntry: false })) {
        throw new Error(
          `Legacy pi-proc store: ${this.home}. Unexpected ${name} in the SQLite store.`,
        );
      }
    }
    // runs/ is published only after schema initialization. Neither run artifacts nor
    // SQLite sidecars may seed a replacement DB.
    const runs = privateEntry(this.runs, true);
    const wal = privateEntry(`${this.path}-wal`);
    const shm = privateEntry(`${this.path}-shm`);
    let file = this.checkFile();
    if (!file) {
      if (runs || wal || shm || lstatSync(`${this.path}-journal`, { throwIfNoEntry: false })) {
        throw new Error(`Missing pi-proc ledger: ${this.path}. Restore it from backup.`);
      }
      if (!initialize) return undefined;
      try {
        closeSync(openSync(this.path, 'wx', 0o600));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      file = this.checkFile();
      if (!file) throw new Error(`Ledger disappeared: ${this.path}`);
    }

    const uri = pathToFileURL(this.path);
    uri.searchParams.set('mode', readOnly ? 'ro' : 'rw'); // Neither open may create a file.
    const db = new DatabaseSync(uri.href, { readOnly, timeout: 0 });
    try {
      const info = db
        .prepare(
          `SELECT user_version, EXISTS (SELECT 1 FROM sqlite_schema) AS occupied
        FROM pragma_user_version`,
        )
        .get()!;
      const bootstrap = info['user_version'] === 0 && !runs && !this.file && !info['occupied'];
      if (bootstrap && initialize) {
        if (db.prepare('PRAGMA journal_mode = WAL').get()?.['journal_mode'] !== 'wal') {
          throw new Error('Cannot enable WAL for pi-proc ledger');
        }
        immediate(db, () => {
          const version = db.prepare('PRAGMA user_version').get()?.['user_version'];
          if (version === 0) db.exec(schema);
          else if (version !== 1) throw new Error(`Unsupported pi-proc ledger version: ${version}`);
        });
      } else if (bootstrap) {
        throw new BootstrapPending(
          `pi-proc ledger initialization is not complete: ${this.path}. Retry after initialization`,
        );
      } else if (info['user_version'] !== 1) {
        throw new Error(
          `Uninitialized or unsupported pi-proc ledger version: ${info['user_version']}`,
        );
      } else if (db.prepare('PRAGMA journal_mode').get()?.['journal_mode'] !== 'wal') {
        throw new Error('Expected WAL for initialized pi-proc ledger');
      }
      db.prepare(`SELECT ${baseColumns} FROM runs LIMIT 0`).all();
      if (!readOnly) {
        const present = runColumns(db);
        if (optionalColumns.some(([name]) => !present.has(name))) {
          // Keep v1 so older binaries can still read and write their explicit columns.
          immediate(db, () => {
            const current = runColumns(db);
            for (const [name, type] of optionalColumns) {
              if (!current.has(name)) db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${type}`);
            }
          });
        }
      }
      privateEntry(`${this.path}-wal`);
      privateEntry(`${this.path}-shm`);
      this.file = file;
      this.checkFile();
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private db(): DatabaseSync {
    if (this.writer) this.checkFile();
    else this.writer = this.open('write');
    if (!this.writer) throw new Error(`Missing pi-proc ledger: ${this.path}`);
    return this.writer;
  }

  async upgradeExisting(): Promise<void> {
    await retryLedger(() => {
      if (this.writer) this.checkFile();
      else this.open('write')?.close();
    });
  }

  async initialize(signal?: AbortSignal): Promise<void> {
    await retryLedger(() => {
      if (this.writer) this.checkFile();
      else this.writer = this.open('initialize');
      mkdirSync(this.runs, { recursive: true, mode: 0o700 });
      privateEntry(this.runs, true);
    }, signal);
  }

  close(): void {
    this.writer?.close();
    this.writer = undefined;
  }

  read(runId: string): RunRecord | undefined {
    if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error(`Invalid run ID: ${runId}`);
    const cached = this.writer !== undefined;
    const db = cached ? this.db() : this.open('read');
    if (!db) return undefined;
    try {
      if (!cached) db.exec('BEGIN'); // Read the schema and row in the same snapshot.
      const projection = cached ? columns : readColumns(db);
      const row = db.prepare(`SELECT ${projection} FROM runs WHERE run_id = ?`).get(runId);
      return row && record(row);
    } finally {
      if (!cached) db.close();
    }
  }

  async reserve(
    state: State & { resumeRequested: boolean },
    keepOwner: (candidate: RunRecord) => Promise<boolean>,
    conflicts: (candidate: RunRecord) => boolean,
    signal?: AbortSignal,
  ): Promise<RunRecord> {
    if (state.status !== 'starting') throw new Error('Expected a starting run');
    await this.initialize(signal);
    const key = sessionKey(state);
    const owners = `FROM runs WHERE owns_session = 1 ORDER BY session_id, run_id LIMIT ${capacity + 1}`;
    for (let attempt = 1; attempt <= reservationAttempts; attempt++) {
      const candidates = await retryLedger(
        () => this.db().prepare(`SELECT ${columns} ${owners}`).all().map(record),
        signal,
      );
      if (candidates.length > capacity)
        throw new Error('Invalid ledger: more than 64 session owners');
      signal?.throwIfAborted();
      const kept = [];
      const stale: string[] = [];
      for (const owner of candidates) {
        const keep = await keepOwner({ ...owner });
        signal?.throwIfAborted();
        if (keep) kept.push(owner);
        else stale.push(owner.runId);
      }
      // Session references can require filesystem reads. Do not call either callback
      // under the writer lock, even if it happens to return synchronously.
      const conflict = kept.find((owner) => conflicts({ ...owner }));
      const exact = kept.find((owner) => key === sessionKey(owner));
      let denial: string | undefined;
      if (conflict) denial = `Session ${conflict.sessionId} is already running (${conflict.runId})`;
      else if (kept.length >= capacity) denial = 'Pi process limit reached (64 active runs)';
      else if (exact) denial = `Session ${state.sessionId} is already running (${exact.runId})`;

      const reserveIfUnchanged = () => {
        const db = this.db();
        return immediate(db, () => {
          const current = db.prepare(`SELECT run_id, revision ${owners}`).all();
          if (
            current.length !== candidates.length ||
            current.some(
              (row, i) =>
                row['run_id'] !== candidates[i]!.runId ||
                row['revision'] !== candidates[i]!.revision,
            )
          )
            return undefined;
          if (stale.length) {
            const release = db.prepare(
              'UPDATE runs SET owns_session = 0, revision = revision + 1 WHERE run_id = ?',
            );
            for (const id of stale) release.run(id);
          }
          if (denial) return denial; // Commit proven stale releases even on expected denial.
          return record(
            db
              .prepare(
                `INSERT INTO runs
            (run_id, parent_run_id, launcher_session_id, session_id, cwd, mode, status, started_at, agent, owns_session, resume_requested)
            VALUES (?, ?, ?, ?, ?, ?, 'starting', ?, ?, 1, ?) RETURNING ${columns}`,
              )
              .get(
                state.runId,
                state.parentRunId,
                state.launcherSessionId,
                state.sessionId,
                state.cwd,
                state.mode,
                state.startedAt,
                state.agent ?? null,
                Number(state.resumeRequested),
              )!,
          );
        });
      };
      const result = await retryLedger(reserveIfUnchanged, signal);
      if (typeof result === 'string') throw new Error(result);
      if (result) return result;
      if (attempt < reservationAttempts) await setImmediate();
    }
    throw new Error('pi-proc session owners kept changing; retry the launch');
  }

  private update(
    expected: RunRecord,
    set: string,
    where: string,
    values: SQLInputValue[],
    shouldUpdate?: () => boolean,
    backgroundSignal?: AbortSignal,
  ): Promise<RunRecord | undefined> {
    return retryLedger(
      () => {
        const statement = this.db().prepare(
          `UPDATE runs SET ${set}, revision = revision + 1
        WHERE run_id = ? AND revision = ? AND ${where} RETURNING ${columns}`,
        );
        if (shouldUpdate && !shouldUpdate()) return undefined;
        const row = statement.get(...values, expected.runId, expected.revision);
        return row && record(row);
      },
      backgroundSignal,
      !backgroundSignal,
    );
  }

  recordPid(expected: RunRecord, pid: number): Promise<RunRecord | undefined> {
    return this.update(expected, 'pid = ?', "status = 'starting' AND pid IS NULL", [pid]);
  }

  markRunning(expected: RunRecord, processIdentity?: string): Promise<RunRecord | undefined> {
    return this.update(
      expected,
      "status = 'running', process_identity = ?",
      "status = 'starting' AND pid IS NOT NULL",
      [processIdentity ?? null],
    );
  }

  finish(
    expected: RunRecord,
    observation: Completion,
    backgroundSignal?: AbortSignal,
  ): Promise<RunRecord | undefined> {
    return this.update(
      expected,
      `status = ?, finished_at = ?, exit_code = ?, error = coalesce(?, error),
      pid = coalesce(pid, ?), process_identity = coalesce(process_identity, ?)`,
      "status IN ('starting', 'running')",
      [
        observation.status,
        observation.finishedAt,
        observation.exitCode ?? null,
        observation.error ?? null,
        observation.pid ?? null,
        observation.processIdentity ?? null,
      ],
      undefined,
      backgroundSignal,
    );
  }

  noteStopped({ runId, pid, processIdentity }: RunRecord): Promise<void> {
    const stoppedAt = new Date().toISOString();
    // Attach evidence even if a finish won after TERM. Leave the lifecycle revision
    // unchanged so pending finish and deadline writes can still use their snapshots.
    return retryLedger(() => {
      const { changes } = this.db()
        .prepare(
          `UPDATE runs SET stopped_at = ?
          WHERE run_id = ? AND pid = ? AND process_identity = ? AND stopped_at IS NULL`,
        )
        .run(stoppedAt, runId, pid ?? null, processIdentity ?? null);
      if (changes) return;
      const current = this.read(runId);
      if (current?.stoppedAt && current.pid === pid && current.processIdentity === processIdentity)
        return;
      throw new Error('Run changed before the explicit stop could be recorded');
    });
  }

  noteDeadline(expected: RunRecord, error: string, stillRunning?: () => boolean) {
    // Record the decision before TERM. A concurrent finish using the old revision
    // must re-read, and a failed write cannot send a signal or leave a false success.
    return this.update(expected, 'error = ?', "status = 'running'", [error], stillRunning);
  }

  noteParentExit(runId: string): void {
    this.db()
      .prepare(
        `UPDATE runs SET error = ?, revision = revision + 1
      WHERE run_id = ? AND status IN ('starting', 'running') AND error IS NOT ?
        AND coalesce(error, '') NOT LIKE ?`,
      )
      .run(parentExitError, runId, parentExitError, `${deadlineErrorPrefix}%`);
  }

  async discover(launcherSessionId: string): Promise<{ runs: RunRecord[]; partial: boolean }> {
    const db = await retryLedger(() => this.open('read'));
    const runs: RunRecord[] = [];
    let partial = false;
    if (!db) return { runs, partial };
    try {
      // A private connection keeps this snapshot stable across yields without capturing
      // reentrant writes on our normal connection. Closing it ends the read transaction.
      db.exec('BEGIN');
      const projection = readColumns(db);
      const seen = new Set<string>();
      const parentExists = db.prepare('SELECT 1 FROM runs WHERE run_id = ?');
      const page = (key: string) =>
        db.prepare(`SELECT ${projection} FROM runs
        WHERE ${key} = ? AND run_id > ? ORDER BY run_id LIMIT ${batch}`);
      const launches = page('launcher_session_id');
      const children = page('parent_run_id');
      let work = 0;
      const append = async (query: typeof launches, id: string) => {
        let after = '';
        for (;;) {
          const rows = query.all(id, after);
          for (const row of rows) {
            const run = record(row);
            after = run.runId;
            if (seen.has(after)) continue;
            seen.add(after);
            runs.push(run);
            if (query === launches && run.parentRunId && !parentExists.get(run.parentRunId))
              partial = true;
          }
          work += Math.max(rows.length, 1);
          if (work >= batch) {
            await setImmediate();
            work = 0;
          }
          if (rows.length < batch) break;
        }
      };
      await append(launches, launcherSessionId);
      for (let i = 0; i < runs.length; i++) {
        await append(children, runs[i]!.runId);
      }
      return { runs, partial };
    } finally {
      db.close();
    }
  }
}
