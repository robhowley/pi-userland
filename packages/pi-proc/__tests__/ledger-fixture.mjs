import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RunLedger } from '../extensions/proc/ledger.ts';

export async function openTestLedger(home) {
  const ledger = new RunLedger(home);
  try {
    await ledger.initialize();
    return ledger;
  } catch (error) {
    ledger.close();
    throw error;
  }
}

// Open a separate connection to inject storage changes as another process would.
export function withRunDb(home, query, { readOnly = false } = {}) {
  const db = new DatabaseSync(join(home, 'ledger.sqlite'), { readOnly });
  try {
    return query(db);
  } finally {
    db.close();
  }
}

export function seedRun(home, state, { ownsSession = false } = {}) {
  const {
    runId,
    parentRunId = null,
    launcherSessionId = 'fixture',
    sessionId,
    cwd,
    mode,
    status,
    agent = null,
    pid = null,
    processIdentity = null,
    startedAt,
    finishedAt = null,
    exitCode = null,
    error = null,
  } = state;
  withRunDb(home, (db) =>
    db
      .prepare(
        `
    INSERT INTO runs (
      run_id, parent_run_id, launcher_session_id, session_id, cwd, mode, status,
      agent, pid, process_identity, started_at, finished_at, exit_code, error, owns_session
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
      )
      .run(
        runId,
        parentRunId,
        launcherSessionId,
        sessionId,
        cwd,
        mode,
        status,
        agent,
        pid,
        processIdentity,
        startedAt,
        finishedAt,
        exitCode,
        error,
        Number(ownsSession),
      ),
  );
}
