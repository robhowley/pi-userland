import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  openSync,
  readSync,
  closeSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Container,
  hyperlink,
  sliceByColumn,
  Text,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui';
import { Type } from '@sinclair/typebox';
import {
  getAgentDir,
  parseArgs,
  parseFrontmatter,
  parseSessionEntries,
  SessionManager,
  SettingsManager,
  type SessionInfo,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { deadlineErrorPrefix, RunLedger, type RunRecord, type State } from './ledger.ts';
import {
  projectRunTree,
  readExit,
  trackingDisabledFile,
  trackingReadyFile,
  type RunTree,
} from './run-tree.ts';
import { registerRunsCommand } from './runs-panel.ts';

const managedRunEnv = 'PI_PROC_MANAGED_RUN';
const runIdPattern = /^[0-9a-f-]{36}$/;
const profile = resolve(getAgentDir());
const homeSetting = process.env['PI_PROC_HOME'] || join(profile, 'pi-proc');
const managedParent = findManagedParent();
// Only the verified invocation inherits the original base of a relative override.
const homeBase = managedParent?.homeBase ?? process.cwd();
const store = resolve(homeBase, homeSetting, 'ledger');
const runsDir = join(store, 'runs');
const ledger = new RunLedger(store);
// Execute through POSIX sh: almost no overhead, and a detached process can record its exit after Pi exits.
const shellScript = readFileSync(new URL('./runner.sh', import.meta.url), 'utf8');
const terminal = new Set(['completed', 'failed']);
const children = new Map<string, ChildProcess>();
// Session shutdown can overlap a launch, discovery, wait, or child completion.
let ledgerUsers = 0;
let closeRequested = false;
function closeIdleLedger(): void {
  if (closeRequested && !ledgerUsers && !children.size) {
    ledger.close();
    closeRequested = false;
  }
}
// Normal runs belong to this Pi process; detached runs do not.
// A private process group lets cleanup signal Pi and its ordinary tool subprocesses.
const ownedChildren = new Map<ChildProcess, string>();
function stopOwnedChildren(): void {
  for (const [child, runId] of ownedChildren) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        try {
          child.kill('SIGTERM');
        } catch {
          /* Already gone. */
        }
      }
    }
    // Node exit handlers cannot await a write. Signaling never depends on storage.
    try {
      ledger.noteParentExit(runId);
    } catch {
      /* Best effort, including when a different process holds the write lock. */
    }
  }
}
function trackOwnedChild(child: ChildProcess, runId: string): void {
  if (!ownedChildren.size) process.on('exit', stopOwnedChildren);
  ownedChildren.set(child, runId);
}
function releaseOwnedChild(child: ChildProcess): void {
  if (!ownedChildren.delete(child)) return;
  if (!ownedChildren.size) process.off('exit', stopOwnedChildren);
}

// Ephemeral, session-local UI state. No job history, timers, or additional persistence.
const visibleRuns = new Map<string, { sessionId: string; detached: boolean }>();
let currentSessionId: string | undefined;
let statusUi: { setStatus(key: string, text: string | undefined): void } | undefined;

function updateStatus(): void {
  if (!statusUi || !currentSessionId) return;
  let running = 0;
  let detached = 0;
  for (const run of visibleRuns.values()) {
    if (run.sessionId !== currentSessionId) continue;
    running++;
    if (run.detached) detached++;
  }
  statusUi.setStatus(
    'pi-proc',
    running
      ? `pi-proc · ${running} running${detached ? ` · ${detached} detached` : ''}`
      : undefined,
  );
}
// Opt-in agent files are launch configuration, not an orchestration runtime.
// Reuse Pi's own YAML parser instead of shipping another parser/dependency.
interface AgentConfig {
  model: string | undefined;
  tools: string | undefined;
  thinking: string | undefined;
  instructions: string;
}
function loadAgent(name: string, cwd: string): AgentConfig {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) {
    throw new Error(`Invalid agent name: ${JSON.stringify(name)} (use letters, numbers, _ or -)`);
  }
  const project = join(cwd, '.pi', 'agents', `${name}.md`);
  const user = join(getAgentDir(), 'agents', `${name}.md`);
  for (const path of [project, user]) {
    let file;
    try {
      file = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error(`Cannot inspect agent file ${path}: ${String(error)}`);
    }
    // A found project entry is authoritative, even if its symlink target is invalid.
    try {
      if (file.isSymbolicLink()) file = statSync(path);
      if (!file.isFile()) throw new Error('expected a regular file');
      const source = readFileSync(path, 'utf8');
      const normalized = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
      if (!/^---[ \t]*\n/.test(normalized) || !/\n---[ \t]*(?:\n|$)/.test(normalized.slice(4))) {
        throw new Error('missing or unterminated YAML frontmatter');
      }
      const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(source);
      if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
        throw new Error('YAML frontmatter must be a mapping');
      }
      const stringField = (key: 'model' | 'thinking'): string | undefined => {
        const value = frontmatter[key];
        if (!Object.hasOwn(frontmatter, key)) return undefined;
        if (typeof value !== 'string' || !value.trim())
          throw new Error(`${key} must be a nonempty string`);
        return value.trim();
      };
      let tools: string | undefined;
      if (Object.hasOwn(frontmatter, 'tools')) {
        const value = frontmatter['tools'];
        const entries = typeof value === 'string' ? value.split(',') : value;
        if (
          !Array.isArray(entries) ||
          !entries.length ||
          entries.some((t) => typeof t !== 'string' || !t.trim())
        ) {
          throw new Error('tools must be a nonempty comma-separated string or list of strings');
        }
        tools = entries.map((t) => (t as string).trim()).join(',');
      }
      return {
        model: stringField('model'),
        tools,
        thinking: stringField('thinking'),
        instructions: body,
      };
    } catch (error) {
      throw new Error(
        `Invalid agent file ${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new Error(`Agent ${JSON.stringify(name)} not found. Checked:\n  ${project}\n  ${user}`);
}
function hasThinkingSuffix(model?: string): boolean {
  return /:(?:off|minimal|low|medium|high|xhigh|max)$/.test(model ?? '');
}
const fallbackMs = 5000;
const reserved = {
  print: '--print',
  mode: '--mode',
  session: '--session',
  sessionId: '--session-id',
  noSession: '--no-session',
  continue: '--continue',
  resume: '--resume',
  fork: '--fork',
} as const;

function requireRun(id: string): RunRecord {
  if (!runIdPattern.test(id)) throw new Error(`Invalid run ID: ${id}`);
  const record = ledger.read(id);
  if (!record) throw new Error(`ENOENT: Unknown run: ${id}`);
  return record;
}

function alive(pid?: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM') return true;
    if (code === 'ESRCH') return false;
    throw error;
  }
}

function validProcessIdentity(identity: string): boolean {
  if (process.platform === 'linux') return /^linux:\d+$/.test(identity);
  return (
    process.platform === 'darwin' &&
    /^darwin:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/.test(
      identity,
    ) &&
    Number.isFinite(Date.parse(identity.slice('darwin:'.length)))
  );
}

function processEvidence(state: State): { identity: string; matches: boolean } {
  const pid = state.pid;
  if (!pid) throw new Error('No process group leader PID recorded');
  const marker = `pi-proc:${state.runId}`;
  if (process.platform === 'linux') {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat
      .slice(stat.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/);
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    const identity = `linux:${fields[19]}`;
    if (Number(fields[2]) !== pid || !validProcessIdentity(identity))
      throw new Error('Cannot read process group leader start identity');
    return {
      identity,
      matches: argv[0] === '/bin/sh' && argv[1] === '-c' && argv[3] === marker,
    };
  }
  if (process.platform === 'darwin') {
    const evidence = execFileSync(
      '/bin/ps',
      ['-ww', '-p', String(pid), '-o', 'pgid=', '-o', 'lstart=', '-o', 'command='],
      {
        encoding: 'utf8',
        timeout: 250,
        env: { ...process.env, LC_ALL: 'C' },
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).trim();
    const match = /^(\d+)\s+(.{24})\s+([\s\S]+)$/.exec(evidence);
    const identity = `darwin:${match?.[2]}`;
    if (!match || Number(match[1]) !== pid || !validProcessIdentity(identity))
      throw new Error('Cannot read process group leader start identity');
    // The marker is sh's $0, not a substring in the script or a child argument.
    return {
      identity,
      matches: match[3]!.startsWith('/bin/sh -c ') && match[3]!.includes(` ${marker} `),
    };
  }
  throw new Error(`Process identity is unsupported on ${process.platform}`);
}

// OS evidence is read again immediately before each signal. POSIX offers no atomic
// verify-and-signal operation, so a small PID-reuse race still exists.
function processIdentity(state: State): string {
  const evidence = processEvidence(state);
  if (!evidence.matches) throw new Error('Process is not the recorded private shell group leader');
  return evidence.identity;
}

function findManagedParent(): { runId: string; homeBase: string } | null {
  const handoff = process.env[managedRunEnv];
  if (!handoff) return null;
  let value;
  try {
    value = JSON.parse(handoff);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const { runId, store, agentDir, homeBase } = value;
  if (
    typeof runId !== 'string' ||
    !runIdPattern.test(runId) ||
    agentDir !== profile ||
    typeof homeBase !== 'string' ||
    !isAbsolute(homeBase) ||
    resolve(homeBase, homeSetting, 'ledger') !== store
  )
    return null;
  // A handoff is not permission to initialize a store. A failed read from a known
  // ledger must surface, not redirect a managed child to a fresh relative root.
  const candidate = new RunLedger(store);
  try {
    const parent = candidate.read(runId);
    // The runner starts one direct child with this handoff, after saving its PID
    // and running state. A live parent holds its PID; if it exits, the OS reparents
    // its child to a reaper, not to the next process to use that PID. Inheriting
    // the handoff through another Pi or shell does not make it a direct child.
    // Probing a PID to establish liveness or signal a group still requires stronger evidence.
    return parent?.status === 'running' && parent.pid === process.ppid ? { runId, homeBase } : null;
  } finally {
    candidate.close();
  }
}

function processAlive(pid?: number): boolean {
  if (!pid || !alive(pid)) return false;
  try {
    const stat = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], {
      encoding: 'utf8',
      timeout: 250,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!stat) throw new Error('Cannot read process status');
    return !/^[ZX]/.test(stat);
  } catch (error) {
    if (!alive(pid)) return false;
    throw error;
  }
}

function groupAlive(pid?: number): boolean {
  if (!pid || !alive(-pid)) return false;
  // Zombies cannot do work and cannot be killed. kill(0) alone counts them as live.
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,pgid=,stat='], {
    encoding: 'utf8',
    timeout: 250,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (!rows.trim()) throw new Error('Cannot read process group status');
  return rows.split('\n').some((row) => {
    const fields = row.trim().split(/\s+/);
    return Number(fields[1]) === pid && !!fields[2] && !/^[ZX]/.test(fields[2]);
  });
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export type StopOutcome = 'stopped' | 'already_exited' | 'refused' | 'failed';
type RunExpiry = { reason: string; stillRunning: () => boolean };

async function claimDeadline(initial: RunRecord, { reason, stillRunning }: RunExpiry) {
  if (await ledger.noteDeadline(initial, reason, stillRunning)) return true;
  if (!stillRunning() || terminal.has(requireRun(initial.runId).status)) return false;
  throw new Error('Run changed before its deadline could be recorded');
}

async function terminateGroup(
  initial: RunRecord,
  expiry?: RunExpiry,
): Promise<{ outcome: StopOutcome; error?: string | undefined; stopRecordError?: string }> {
  const dir = join(runsDir, initial.runId);
  let outcome: StopOutcome = 'already_exited';
  let error: string | undefined;
  let signaled = false;
  let recordStop = false;
  let stopRecordError: string | undefined;
  const verify = () => {
    if (!initial.processIdentity) throw new Error('No process identity recorded for this run');
    try {
      if (processIdentity(initial) !== initial.processIdentity)
        throw new Error('Process start identity does not match the recorded run');
    } catch (cause) {
      throw new Error(`Cannot verify process group leader: ${String(cause)}`);
    }
  };
  const signalGroup = (signal: 'SIGTERM' | 'SIGKILL') => {
    verify();
    if (signal === 'SIGTERM' && expiry && !expiry.stillRunning()) return false;
    process.kill(-initial.pid!, signal);
    signaled = true;
    return true;
  };
  const waitForExit = async (ms: number) => {
    const deadline = Date.now() + ms;
    while (groupAlive(initial.pid)) {
      if (Date.now() >= deadline) return false;
      await pause(Math.min(25, deadline - Date.now()));
    }
    return true;
  };
  if (expiry && !(await claimDeadline(initial, expiry))) return { outcome };
  try {
    if (!initial.pid && !terminal.has(initial.status))
      throw new Error('Run has not recorded a process group leader yet');
    if (groupAlive(initial.pid)) {
      if (!expiry) {
        // Stop can still clean a verified group whose wrapper already reported an exit.
        // Check eligibility before verifying identity so no new I/O delays TERM.
        try {
          const current = requireRun(initial.runId);
          recordStop =
            !terminal.has(current.status) &&
            current.pid === initial.pid &&
            current.processIdentity === initial.processIdentity &&
            !lstatSync(join(dir, 'exit'), { throwIfNoEntry: false });
        } catch (cause) {
          stopRecordError = String(cause);
        }
      }
      if (!signalGroup('SIGTERM')) return { outcome };
      // Cancellation cannot abandon cleanup once signaling has begun.
      if (!(await waitForExit(1000))) {
        try {
          signalGroup('SIGKILL');
        } catch (cause) {
          // Another stopper may kill the leader before the rest of the group exits.
          // Use the same KILL confirmation budget, but send no unverified signal.
          await waitForExit(1000);
          throw cause;
        }
        if (!(await waitForExit(1000)))
          throw new Error('Process group survived SIGKILL confirmation');
      }
      outcome = 'stopped';
    } else if (processAlive(initial.pid)) {
      // A live PID outside this group is not evidence that the original run exited.
      verify();
    }
  } catch (cause) {
    // A concurrent stop or normal exit may remove the group between verification
    // and signaling. Only a fully gone group is an idempotent success.
    try {
      if (initial.pid && !groupAlive(initial.pid) && !processAlive(initial.pid)) {
        outcome = signaled ? 'stopped' : 'already_exited';
      } else {
        outcome = signaled ? 'failed' : 'refused';
        error = cause instanceof Error ? cause.message : String(cause);
      }
    } catch (confirmation) {
      outcome = signaled ? 'failed' : 'refused';
      error = `Cannot verify process group: ${String(confirmation)}`;
    }
  }
  if (outcome !== 'stopped') return { outcome, error };
  if (recordStop) {
    try {
      // The wrapper can publish a normal exit during verification. After group exit,
      // a numeric marker is attributable to TERM only if the wrapper says it handled TERM.
      if (
        !lstatSync(join(dir, 'exit'), { throwIfNoEntry: false }) ||
        lstatSync(join(dir, 'exit-term'), { throwIfNoEntry: false })?.isFile()
      )
        await ledger.noteStopped(initial);
    } catch (cause) {
      stopRecordError = String(cause);
    }
  }
  return {
    outcome,
    error,
    ...(stopRecordError && {
      stopRecordError: `Process group stopped; could not record explicit stop: ${stopRecordError}`,
    }),
  };
}

const stoppingGroups = new Map<string, ReturnType<typeof terminateGroup>>();
function stopGroup(initial: RunRecord, expiry?: RunExpiry) {
  const { runId } = initial;
  const existing = stoppingGroups.get(runId);
  if (existing) return existing;
  const stopping = terminateGroup(initial, expiry).finally(() => stoppingGroups.delete(runId));
  stoppingGroups.set(runId, stopping);
  return stopping;
}

async function stopRun(initial: RunRecord, runningOnly?: true) {
  if (runningOnly) {
    const { runId, revision } = initial;
    let exitCode: number | undefined;
    // A normal exit marker makes a run ineligible before the ledger records the finish.
    if (initial.status === 'running') {
      try {
        exitCode = await readExit(join(runsDir, runId));
      } catch (error) {
        return {
          runId,
          status: initial.status,
          outcome: 'refused' as const,
          error: `Cannot read exit marker: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      // Completion or a deadline could have been recorded during the marker read.
      initial = requireRun(runId);
    }
    const { status } = initial;
    if (
      terminal.has(status) ||
      (exitCode !== undefined && !initial.error?.startsWith(deadlineErrorPrefix))
    )
      return { runId, status, outcome: 'already_exited' as const };
    if (status !== 'running')
      return { runId, status, outcome: 'refused' as const, error: 'Run is not running' };
    if (initial.revision !== revision)
      return {
        runId,
        status,
        outcome: 'refused' as const,
        error: 'Run changed while checking its exit marker',
      };
  }
  // If a deadline could not even claim the row, this explicit stop can still try.
  const { outcome, error, stopRecordError } = await stopGroup(initial).catch(() =>
    stopGroup(initial),
  );
  // inspect reads the latest state. Never write an awaited/stale launch snapshot.
  try {
    const snapshot = result(await inspect(initial.runId));
    if (stopRecordError) return { ...snapshot, outcome: 'failed' as const, error: stopRecordError };
    return { ...snapshot, outcome, ...(error ? { error } : {}) };
  } catch (cause) {
    // A broken snapshot must not discard the other runs' stop results.
    const diagnostic =
      outcome === 'stopped'
        ? `Process group stopped; using pre-stop status because the updated run snapshot could not be read: ${String(cause)}`
        : `Cannot read run snapshot after stop: ${String(cause)}`;
    return {
      runId: initial.runId,
      sessionId: initial.sessionId,
      status: initial.status,
      ...(terminal.has(initial.status)
        ? {
            exitCode: initial.exitCode ?? null,
            result: '',
            logPath: join(runsDir, initial.runId, 'stdout.log'),
          }
        : {}),
      outcome: 'failed' as const,
      error: stopRecordError ? `${diagnostic}; ${stopRecordError}` : diagnostic,
    };
  }
}

export async function readRunTree(launcherSessionId: string): Promise<RunTree> {
  ledgerUsers++;
  try {
    const discovery = await ledger.discover(launcherSessionId);
    return projectRunTree(
      runsDir,
      launcherSessionId,
      discovery,
      (state) => processIdentity(state) === state.processIdentity,
    );
  } finally {
    ledgerUsers--;
    closeIdleLedger();
  }
}

function readRunExit(id: string): string | undefined {
  try {
    return readFileSync(join(runsDir, id, 'exit'), 'utf8');
  } catch (error) {
    // Reservation precedes artifact creation, so even the directory can be absent.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function expireRun(runId: string, timeoutMs: number, wrapperExited: () => boolean) {
  const stillRunning = () => !wrapperExited() && readRunExit(runId) === undefined;
  const state = requireRun(runId);
  if (terminal.has(state.status) || !stillRunning()) return;
  const reason = `${deadlineErrorPrefix}${timeoutMs} ms`;
  const expiry = { reason, stillRunning };
  const stopping = stoppingGroups.get(runId);
  // Claim the deadline now, but let an existing stop finish its own grace period.
  if (stopping && !(await claimDeadline(state, expiry))) return;
  const { outcome, error } = await (stopping ?? stopGroup(state, expiry));
  if (error) {
    await ledger.noteDeadline(requireRun(runId), `${reason}; cleanup ${outcome}: ${error}`);
  }
}

async function inspect(
  id: string,
  state?: RunRecord,
  backgroundSignal?: AbortSignal,
): Promise<RunRecord> {
  backgroundSignal?.throwIfAborted();
  state ??= requireRun(id);
  for (let attempt = 0; !terminal.has(state.status); attempt++) {
    if (attempt === 8) throw new Error(`Run kept changing during inspection: ${id}`);
    let exit = readRunExit(id);
    let gone = false;
    const timedOut = state.error?.startsWith(deadlineErrorPrefix);
    if (exit === undefined || timedOut) {
      const starting =
        state.status === 'starting' && Date.now() - Date.parse(state.startedAt) < 10000;
      try {
        gone = !starting && !processAlive(state.pid) && !groupAlive(state.pid);
      } catch {
        // Unavailable liveness evidence is not proof of exit. Keep observation
        // pending without weakening the strict probes used before signaling.
      }
      // Completion may have been recorded while the OS liveness probes ran.
      // Once the group is gone, its wrapper cannot still publish a later exit.
      if (gone && exit === undefined) exit = readRunExit(id);
      // A deadline concerns the whole group, not just the direct child's exit code.
      if (timedOut && !gone) return state;
    }
    if (exit === undefined && !gone) return state;
    const code = Number(exit);
    const finished = await ledger.finish(
      state,
      {
        status: code === 0 && !timedOut ? 'completed' : 'failed',
        finishedAt: new Date().toISOString(),
        ...(exit === undefined
          ? { error: state.error || 'Pi process exited without reporting completion' }
          : { exitCode: Number.isInteger(code) ? code : null }),
      },
      backgroundSignal,
    );
    if (finished) return finished;
    backgroundSignal?.throwIfAborted();
    state = requireRun(id); // Re-observe only if the winner is still nonterminal.
  }
  return state;
}

async function inspectAfterClose(
  runId: string,
  backgroundSignal?: AbortSignal,
): Promise<RunRecord> {
  try {
    return await inspect(runId, undefined, backgroundSignal);
  } catch (error) {
    // Reads may throw SQLite's error directly; writes wrap it after their busy budget.
    const sqlite = error instanceof Error ? (error.cause ?? error) : error;
    const code = (sqlite as { errcode?: number } | undefined)?.errcode;
    if (code === undefined || (code & 255) !== 5) throw error;
  }
  // Re-read once so a concurrent wait or stop can publish the terminal snapshot first.
  if (backgroundSignal) await delay(50, undefined, { signal: backgroundSignal, ref: false });
  else await pause(50);
  return inspect(runId, undefined, backgroundSignal);
}

function wrapperReady(child: ChildProcess): Promise<Error | undefined> | undefined {
  const pipe = child.stdio?.[3];
  if (!pipe || !('on' in pipe)) return undefined;
  return new Promise((resolve) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      pipe.off('data', onReady);
      pipe.off('end', onEnd);
      pipe.off('error', finish);
      child.off('close', onEnd);
      resolve(error);
    };
    const onReady = () => finish();
    const onEnd = () => finish(new Error('Pi wrapper exited before ready'));
    const timer = setTimeout(() => finish(new Error('Pi wrapper ready timeout')), 1000);
    pipe.once('data', onReady);
    pipe.once('end', onEnd);
    pipe.once('error', finish);
    child.once('close', onEnd);
  });
}

function tail(path: string, maxBytes: number): string | undefined {
  if (!existsSync(path)) return undefined;
  const size = statSync(path).size;
  const length = Math.min(size, maxBytes);
  const buf = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  return `${size > length ? '[truncated; see log]\n' : ''}${buf.toString('utf8').trim()}`;
}

type RunResult = Pick<State, 'runId' | 'sessionId' | 'status' | 'exitCode' | 'error'> & {
  result?: string;
  logPath?: string;
};

function result(state: State): RunResult {
  const dir = join(runsDir, state.runId);
  return {
    runId: state.runId,
    sessionId: state.sessionId,
    status: state.status,
    ...(terminal.has(state.status)
      ? {
          exitCode: state.exitCode ?? null,
          result: tail(join(dir, 'stdout.log'), 24 * 1024) ?? '',
          ...(state.status === 'failed'
            ? {
                error:
                  state.error || tail(join(dir, 'stderr.log'), 4096) || 'Pi exited unsuccessfully',
              }
            : {}),
          logPath: join(dir, 'stdout.log'),
        }
      : { ...(state.error?.startsWith(deadlineErrorPrefix) ? { error: state.error } : {}) }),
  };
}

const maxRunTimeoutMs = 2_147_483_647;
const managedMode = Type.Union([Type.Literal('sync'), Type.Literal('async')]);
const detachedMode = Type.Literal('detached');
const runFields = {
  prompt: Type.Optional(Type.String()),
  sessionId: Type.Optional(
    Type.String({ description: 'Resume saved context; distinct from a run ID.' }),
  ),
  forkFrom: Type.Optional(
    Type.String({
      description: 'Fork by session file path or full/partial ID. Cannot combine with sessionId.',
    }),
  ),
  cwd: Type.Optional(Type.String()),
  agent: Type.Optional(
    Type.String({
      description: 'Named Markdown configuration for run; project first, then user.',
    }),
  ),
  model: Type.Optional(
    Type.String({ description: 'Pi model identifier, optionally with :thinking.' }),
  ),
  args: Type.Optional(
    Type.Array(Type.String(), {
      description:
        'Native Pi CLI tokens, forwarded unchanged. Use separate option/value tokens for built-ins; wrapper-owned flags are excluded.',
    }),
  ),
};
const runIdsField = Type.Optional(
  Type.Array(Type.String(), { description: 'Execution IDs returned by run, not session IDs.' }),
);
const runTimeoutField = Type.Optional(
  Type.Integer({
    minimum: 1,
    maximum: maxRunTimeoutMs,
    description: 'Managed run deadline in ms from wrapper release. Stops the group on expiry.',
  }),
);
const waitTimeoutField = Type.Optional(
  Type.Number({ minimum: 0, description: 'Wait timeout: 0 polls; never stops processes.' }),
);
const processParameters = Type.Union(
  [
    Type.Object({
      action: Type.Literal('run'),
      ...runFields,
      mode: Type.Optional(managedMode),
      timeoutMs: runTimeoutField,
    }),
    Type.Object(
      { action: Type.Literal('run'), ...runFields, mode: detachedMode, runIds: runIdsField },
      { additionalProperties: false },
    ),
    Type.Object({
      action: Type.Literal('wait'),
      runIds: runIdsField,
      timeoutMs: waitTimeoutField,
      agent: runFields.agent,
    }),
    Type.Object({ action: Type.Literal('stop'), runIds: runIdsField, agent: runFields.agent }),
  ],
  {
    // Providers that strip root combinators still require an object with named properties.
    type: 'object',
    required: ['action'],
    properties: {
      action: Type.Union([Type.Literal('run'), Type.Literal('wait'), Type.Literal('stop')]),
      ...runFields,
      mode: Type.Optional(Type.Union([Type.Literal('sync'), Type.Literal('async'), detachedMode])),
      runIds: runIdsField,
      timeoutMs: Type.Number({
        minimum: 0,
        description:
          'run: integer 1 to 2147483647, sync or async only. wait: 0 polls; never kills.',
      }),
    },
  },
);

const runIdentity = { runId: Type.String(), sessionId: Type.String() };
const terminalOutput = {
  exitCode: Type.Unknown({
    description: 'Normally a number or null; persisted values pass through.',
  }),
  result: Type.String(),
  logPath: Type.String(),
};
const runSnapshots = [
  {
    ...runIdentity,
    status: Type.Union([Type.Literal('starting'), Type.Literal('running')]),
    error: Type.Optional(Type.String({ description: 'Deadline diagnostic for a live run.' })),
  },
  { ...runIdentity, status: Type.Literal('completed'), ...terminalOutput },
  {
    ...runIdentity,
    status: Type.Literal('failed'),
    ...terminalOutput,
    error: Type.Unknown({
      description: 'Normally a string; persisted worker errors may be other JSON values.',
    }),
  },
];
const successfulStop = Type.Union([Type.Literal('stopped'), Type.Literal('already_exited')]);
const unsuccessfulStop = Type.Union([Type.Literal('refused'), Type.Literal('failed')]);
const processOutputSchema = Type.Union([
  // Sync saves running before waiting, but wait can reread a replaced starting record.
  ...runSnapshots.map((snapshot) =>
    Type.Object({ action: Type.Literal('run'), ...snapshot }, { additionalProperties: false }),
  ),
  Type.Object(
    {
      action: Type.Literal('run'),
      ...runIdentity,
      status: Type.Literal('running'),
      mode: Type.Union([Type.Literal('async'), Type.Literal('detached')]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      runs: Type.Array(
        Type.Union(
          runSnapshots.map((snapshot) => Type.Object(snapshot, { additionalProperties: false })),
        ),
        { minItems: 1 },
      ),
      timedOut: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      action: Type.Literal('stop'),
      runs: Type.Array(
        Type.Union([
          ...runSnapshots.map((snapshot) =>
            Type.Object({ ...snapshot, outcome: successfulStop }, { additionalProperties: false }),
          ),
          // A stop diagnostic overrides any persisted worker error, including on snapshot failure.
          ...runSnapshots.map((snapshot) =>
            Type.Object(
              { ...snapshot, outcome: unsuccessfulStop, error: Type.String({ minLength: 1 }) },
              { additionalProperties: false },
            ),
          ),
        ]),
        { minItems: 1 },
      ),
    },
    { additionalProperties: false },
  ),
]);

function encodeOutput(output: object) {
  const text = JSON.stringify(output);
  // Use the legacy JSON representation for both channels (including nonfinite persisted numbers).
  return { content: [{ type: 'text' as const, text }], structuredContent: JSON.parse(text) };
}

function nativePath(path: string, cwd: string): string {
  if (path.startsWith('file://')) return fileURLToPath(path);
  return resolve(
    cwd,
    path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path,
  );
}
function sessionPath(sessionId: string): boolean {
  return sessionId.includes('/') || sessionId.includes('\\') || sessionId.endsWith('.jsonl');
}
function sessionReference(cwd: string, sessionId: string, sessions: SessionInfo[]): string {
  if (sessionPath(sessionId)) {
    const path = nativePath(sessionId, cwd);
    let fd: number;
    try {
      fd = openSync(path, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path;
      throw error;
    }
    try {
      // Pi 1.2 has no public header-only reader. Match its bounded discovery scan,
      // using the native parser to skip blank/malformed lines before the header.
      const limit = 1024 * 1024;
      const buffer = Buffer.allocUnsafe(4096);
      const decoder = new StringDecoder('utf8');
      let scanned = 0;
      let pending = '';
      for (;;) {
        const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, limit - scanned) || 1, null);
        scanned += bytes;
        if (scanned > limit)
          throw new Error(`Session header exceeds ${limit}-byte scan limit: ${path}`);
        if (!scanned) return path; // Native Pi initializes an empty explicit file.
        pending += bytes ? decoder.write(buffer.subarray(0, bytes)) : `${decoder.end()}\n`;
        let newline: number;
        while ((newline = pending.indexOf('\n')) !== -1) {
          const header = parseSessionEntries(pending.slice(0, newline))[0];
          pending = pending.slice(newline + 1);
          if (!header) continue;
          if (header?.type !== 'session' || typeof header.id !== 'string')
            throw new Error(`Invalid session file: ${path}`);
          return `${resolve(cwd, header.cwd || cwd)}\0${header.id}`;
        }
        if (!bytes) throw new Error(`Invalid session file: ${path}`);
      }
    } finally {
      closeSync(fd);
    }
  }
  const local = sessions.filter((session) => resolve(session.cwd) === cwd);
  const match =
    local.find((session) => session.id === sessionId) ??
    local.find((session) => session.id.startsWith(sessionId));
  return `${cwd}\0${match?.id ?? sessionId}`;
}
async function resumeReferences(cwd: string, sessionId: string, sessionDirArg?: string) {
  const configured =
    sessionDirArg ||
    process.env['PI_CODING_AGENT_SESSION_DIR'] ||
    SettingsManager.create(cwd).getSessionDir();
  const sessionDir = configured ? nativePath(configured, cwd) : undefined;
  const exact = sessionPath(sessionId)
    ? undefined
    : SessionManager.findById(cwd, sessionId, sessionDir);
  const sessions =
    sessionPath(sessionId) || exact ? [] : await SessionManager.list(cwd, sessionDir);
  return (run: Pick<State, 'cwd' | 'sessionId'>) => {
    const requested = sessionReference(cwd, exact ?? sessionId, sessions);
    const previous = sessionReference(run.cwd, run.sessionId, []);
    // State stores the original selector, not its storage flags. A live prefix could
    // name this session even when the caller's current storage resolves it elsewhere.
    return (
      previous === requested ||
      (!sessionPath(run.sessionId) && requested.startsWith(previous)) ||
      (!sessionPath(sessionId) &&
        requested === `${cwd}\0${sessionId}` &&
        previous.startsWith(requested))
    );
  };
}
function ownsSession(state: State): boolean {
  if (!terminal.has(state.status)) return true;
  // Completion of the direct child does not release a surviving process group.
  try {
    if (!groupAlive(state.pid)) return false;
    if (!state.processIdentity || !validProcessIdentity(state.processIdentity)) return true;
    // Only a different leader start proves reuse. Marker mismatch alone does not.
    return processEvidence(state).identity === state.processIdentity;
  } catch {
    // Unavailable group or leader evidence is uncertain. Keep ownership.
    return true;
  }
}

async function wait(
  ids: string[],
  timeoutMs?: number,
  signal?: AbortSignal,
  onProgress?: (states: State[]) => void,
  onSettled?: (states: State[]) => void,
  background = false,
) {
  const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
  const backgroundSignal = background ? signal : undefined;
  const observe = (id: string) => inspect(id, undefined, backgroundSignal);
  const states = new Map<string, RunRecord>();
  for (const id of new Set(ids)) states.set(id, await observe(id));
  const pending = new Set(ids.filter((id) => !terminal.has(states.get(id)!.status)));
  if (pending.size && timeoutMs !== 0 && !signal?.aborted) {
    onProgress?.([...states.values()]);
    // Callbacks wake the waiter; only its loop reconciles and publishes snapshots.
    // Seed every pending ID to close the gap between inspection and subscription.
    const changed = new Set(pending);
    const watchers: FSWatcher[] = [];
    const listeners: Array<[ChildProcess, () => void]> = [];
    let wake: (() => void) | undefined;
    const onWake = () => wake?.();
    const refresh = (id: string) => {
      if (pending.has(id)) changed.add(id);
      onWake();
    };
    const fallback = setInterval(() => {
      for (const id of pending) refresh(id);
    }, fallbackMs);
    if (background) fallback.unref();
    let expired = false;
    const timeout =
      timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => {
              expired = true;
              onWake();
            },
            Math.max(0, deadline - Date.now()),
          );
    signal?.addEventListener('abort', onWake, { once: true });
    try {
      for (const id of pending) {
        const child = children.get(id);
        if (child && child.exitCode === null && child.signalCode === null) {
          const listener = () => refresh(id);
          child.once('close', listener);
          listeners.push([child, listener]);
        } else {
          // The run may belong to another Pi process, or have outlived its caller.
          // The shell wrapper writes an 'exit' file before exiting.
          try {
            const watcher = watch(join(runsDir, id), (_event, file) => {
              if (file === null || file === 'exit') refresh(id);
            });
            watcher.on('error', () => {
              watcher.close();
              refresh(id);
            });
            if (background) watcher.unref();
            watchers.push(watcher);
          } catch {
            /* Fallback handles platforms where file watching is unavailable. */
          }
        }
      }
      while (pending.size && !signal?.aborted && !expired) {
        if (!changed.size) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          wake = undefined;
          continue;
        }
        const id = changed.values().next().value!;
        changed.delete(id);
        if (!pending.has(id)) continue;
        const state = await observe(id);
        states.set(id, state);
        if (terminal.has(state.status)) {
          pending.delete(id);
          if (pending.size) onProgress?.([...states.values()]);
        }
      }
    } finally {
      clearInterval(fallback);
      if (timeout) clearTimeout(timeout);
      for (const watcher of watchers) watcher.close();
      for (const [child, listener] of listeners) child.off('close', listener);
      signal?.removeEventListener('abort', onWake);
    }
  }
  // Public waits still snapshot on abort; a background observer cannot write after shutdown.
  backgroundSignal?.throwIfAborted();
  // An exit may race a timeout or a dropped filesystem notification.
  for (const id of pending) {
    const state = await observe(id);
    states.set(id, state);
    if (terminal.has(state.status)) pending.delete(id);
  }
  onSettled?.([...states.values()]);
  return {
    runs: ids.map((id) => result(states.get(id)!)),
    timedOut: pending.size > 0,
  };
}

type WaitPreview = {
  runId: string;
  agent?: string | undefined;
  status: State['status'];
  elapsedMs?: number | undefined;
  prompt?: string | undefined;
  tail?: string | undefined;
  error?: string | undefined;
  stdout?: string | undefined;
  stderr?: string | undefined;
  promptPath?: string | undefined;
};

function readWaitPreview(path: string, fromEnd = false): string | undefined {
  let fd: number | undefined;
  try {
    // Nonblocking avoids FIFO hangs; no-follow rejects symlink targets.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const info = fstatSync(fd);
    if (!info.isFile()) return undefined;
    const buffer = Buffer.alloc(4096);
    const position = fromEnd ? Math.max(0, info.size - buffer.length) : 0;
    const bytes = readSync(fd, buffer, 0, buffer.length, position);
    // Drop a partial leading UTF-8 code point when starting inside a tail.
    let start = 0;
    if (position) while (start < bytes && (buffer[start]! & 0xc0) === 0x80) start++;
    // Streaming decode drops a split trailing code point; invalid bytes are optional failures.
    const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      buffer.subarray(start, bytes),
      { stream: true },
    );
    if (fromEnd) return outputPreview(decoded);
    const text = plainText(decoded).replace(/\s+/g, ' ').trim();
    if (!text) return undefined;
    const shortened = info.size > bytes || Buffer.byteLength(decoded, 'utf8') < bytes;
    return stripVTControlCharacters(truncateToWidth(text + (shortened ? '…' : ''), 80, '…'));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* Optional enrichment must not fail waiting. */
      }
    }
  }
}

function isWaitPreview(value: unknown): value is WaitPreview {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row['runId'] === 'string' &&
    !!row['runId'].trim() &&
    typeof row['status'] === 'string' &&
    ['starting', 'running', 'completed', 'failed'].includes(row['status']) &&
    (row['agent'] === undefined || typeof row['agent'] === 'string') &&
    (row['elapsedMs'] === undefined ||
      (typeof row['elapsedMs'] === 'number' &&
        Number.isFinite(row['elapsedMs']) &&
        row['elapsedMs'] >= 0)) &&
    ['stdout', 'stderr'].every(
      (key) => row[key] === undefined || (typeof row[key] === 'string' && isAbsolute(row[key])),
    ) &&
    ['prompt', 'tail', 'error'].every(
      (key) => row[key] === undefined || typeof row[key] === 'string',
    )
  );
}

function outputPreview(text: string, width = 80): string {
  if (width <= 0) return '';
  const clean = plainText(text).replace(/\s+/g, ' ').trim();
  return visibleWidth(clean) <= width
    ? clean
    : `…${sliceByColumn(clean, visibleWidth(clean) - width + 1, width - 1)}`;
}

function waitSnapshot(state: State, promptPath: string | undefined): WaitPreview {
  const end = terminal.has(state.status)
    ? typeof state.finishedAt === 'string'
      ? Date.parse(state.finishedAt)
      : NaN
    : Date.now();
  const elapsed = end - Date.parse(state.startedAt);
  return {
    runId: state.runId,
    agent: state.agent,
    status: state.status,
    elapsedMs: Number.isFinite(elapsed) ? Math.max(0, elapsed) : undefined,
    promptPath,
    stdout: join(runsDir, state.runId, 'stdout.log'),
    stderr: join(runsDir, state.runId, 'stderr.log'),
    error: state.error,
  };
}

function waitProgress(rows: WaitPreview[]) {
  const ordered = [...rows].sort(
    (a, b) => Number(terminal.has(a.status)) - Number(terminal.has(b.status)),
  );
  const progress = ordered.map((row) => {
    const seconds = row.elapsedMs === undefined ? undefined : Math.floor(row.elapsedMs / 1000);
    return {
      terminal: terminal.has(row.status),
      status: row.status === 'completed' ? '✓' : row.status === 'failed' ? '✕' : '◷',
      color: row.status === 'completed' ? 32 : row.status === 'failed' ? 31 : 34,
      name:
        plainText(row.agent ?? '')
          .replace(/\s+/g, ' ')
          .trim() ||
        plainText(`${row.runId.slice(0, 8)}...`)
          .replace(/\s+/g, ' ')
          .trim(),
      duration:
        seconds === undefined
          ? '--:--'
          : `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`,
      links: fileLinks(row, row.promptPath),
      prompt: plainText((terminal.has(row.status) ? row.tail || row.error : row.prompt) ?? '')
        .replace(/\s+/g, ' ')
        .trim(),
    };
  });
  const statusWidth = Math.max(...['✓', '✕', '◷'].map(visibleWidth));
  const durationWidth = Math.max(...progress.map((row) => visibleWidth(row.duration)));
  const linkWidth = Math.max(
    0,
    ...progress.map((row) => row.links.reduce((width, link) => width + link.width + 2, 0)),
  );
  const fullNameWidth = Math.max(...progress.map((row) => visibleWidth(row.name)));
  const pad = (text: string, width: number) =>
    text + ' '.repeat(Math.max(0, width - visibleWidth(text)));
  return {
    render(available: number) {
      const width = Math.min(80, available);
      if (width <= 0) return [];
      const nameWidth = Math.min(
        fullNameWidth,
        Math.max(1, width - statusWidth - durationWidth - linkWidth - 7),
      );
      const lines = progress.map((row) => {
        const name = stripVTControlCharacters(truncateToWidth(row.name, nameWidth, '…'));
        const prefix = `${row.status}  ${pad(name, nameWidth)}  ${pad(row.duration, durationWidth)}  `;
        let used = visibleWidth(prefix);
        if (used > width)
          return stripVTControlCharacters(truncateToWidth(prefix, width, '…')).trimEnd();
        let line = prefix;
        for (const link of row.links) {
          if (used + link.width > width) return line.trimEnd();
          line += link.text;
          used += link.width;
          if (used + 2 > width) return line;
          line += '  ';
          used += 2;
        }
        // Only trusted, complete link labels receive escapes, after plain-text clipping.
        const prompt = row.terminal
          ? outputPreview(row.prompt, width - used)
          : stripVTControlCharacters(truncateToWidth(row.prompt, width - used, '…'));
        return (line + prompt).trimEnd();
      });
      return lines.map((line, index) => {
        const row = progress[index]!;
        // Color only complete marks after clipping, without resetting the shell background.
        return line.startsWith(row.status)
          ? `\x1b[${row.color}m${row.status}\x1b[39m${line.slice(row.status.length)}`
          : line;
      });
    },
    invalidate() {},
  };
}

// Render only returned snapshots. In particular, never inspect run files here.
function plainText(text: string): string {
  return stripVTControlCharacters(text.replace(/\r\n?/g, '\n')).replace(/\p{Cc}/gu, (char) =>
    char === '\n' || char === '\t' ? char : '',
  );
}

function excerpt(text: string, width = 160): string {
  return stripVTControlCharacters(
    truncateToWidth(plainText(text).replace(/\s+/g, ' ').trim(), width),
  );
}

function processText(text: string, expanded = false, style = (line: string) => line) {
  const component = new Text(text, 0, 0);
  return {
    render(width: number) {
      if (width <= 0) return [];
      const lines = expanded ? component.render(width) : text.split('\n');
      // Clip plain text before styling so truncation resets cannot clear the tool shell background.
      return lines.map((line) => style(stripVTControlCharacters(truncateToWidth(line, width))));
    },
    invalidate() {
      component.invalidate();
    },
  };
}

function fileLinks(logs: unknown, promptPath: unknown) {
  const paths = logs && typeof logs === 'object' ? (logs as Record<string, unknown>) : {};
  return [
    { label: 'prompt', path: promptPath },
    { label: 'stdout', path: paths['stdout'] },
    { label: 'stderr', path: paths['stderr'] },
  ].flatMap(({ label, path }) =>
    typeof path === 'string' && isAbsolute(path) && !path.includes('\0')
      ? [
          {
            width: visibleWidth(label),
            text: hyperlink(`\x1b[4m${label}\x1b[24m`, pathToFileURL(path).href),
          },
        ]
      : [],
  );
}

function runFiles(logs: unknown, promptPath: unknown, padding: number) {
  const links = fileLinks(logs, promptPath);
  return {
    render(width: number) {
      const prefix = `  ${'Files:'.padEnd(padding)}`;
      const indent = ' '.repeat(visibleWidth(prefix));
      const lines: string[] = [];
      let line = prefix;
      let used = visibleWidth(prefix);
      for (const link of links) {
        if (indent.length + link.width > width) continue;
        const gap = used > indent.length ? '  ' : '';
        if (used + gap.length + link.width > width) {
          lines.push(line);
          line = indent;
          used = indent.length;
        } else {
          line += gap;
          used += gap.length;
        }
        line += link.text;
        used += link.width;
      }
      if (used > indent.length) lines.push(line);
      return lines;
    },
    invalidate() {},
  };
}

type RunningPreview = Pick<RunResult, 'runId' | 'sessionId'> & { status: 'running' };

function runDetails(
  run: Pick<RunResult, 'runId' | 'sessionId' | 'status' | 'exitCode'>,
  logs: unknown,
  promptPath: unknown,
  padding: number,
) {
  const details = new Container();
  details.addChild(
    processText(
      plainText(
        [
          `${'Run:'.padEnd(padding)}${run.runId}`,
          `${'Session:'.padEnd(padding)}${run.sessionId}`,
          `${'Status:'.padEnd(padding)}${run.status}`,
          ...(typeof run.exitCode === 'number'
            ? [`${'Exit code:'.padEnd(padding)}${run.exitCode}`]
            : []),
        ]
          .map((line) => `  ${line}`)
          .join('\n'),
      ),
      true,
    ),
  );
  details.addChild(runFiles(logs, promptPath, padding));
  return details;
}
function isRunResult(value: unknown): value is RunResult {
  if (!value || typeof value !== 'object') return false;
  const run = value as Record<string, unknown>;
  if (
    typeof run['runId'] !== 'string' ||
    !run['runId'] ||
    typeof run['sessionId'] !== 'string' ||
    !run['sessionId'] ||
    typeof run['status'] !== 'string' ||
    !['starting', 'running', 'completed', 'failed'].includes(run['status']) ||
    ['result', 'error', 'logPath'].some(
      (key) => run[key] !== undefined && typeof run[key] !== 'string',
    )
  )
    return false;
  if (!terminal.has(String(run['status']))) return true;
  return (
    typeof run['result'] === 'string' &&
    typeof run['logPath'] === 'string' &&
    (run['exitCode'] === undefined ||
      run['exitCode'] === null ||
      (typeof run['exitCode'] === 'number' && Number.isFinite(run['exitCode']))) &&
    (run['status'] !== 'completed' ||
      typeof run['exitCode'] !== 'number' ||
      run['exitCode'] === 0) &&
    (run['status'] !== 'failed' || typeof run['error'] === 'string')
  );
}

function runDiagnostics(run: RunResult, includeLog = true): string[] {
  return [
    ...(run.result !== undefined ? [`Output:\n${run.result || 'No output'}`] : []),
    ...(run.error !== undefined ? [`Error:\n${run.error}`] : []),
    ...(includeLog && run.logPath !== undefined ? [`Log: ${run.logPath}`] : []),
  ];
}

function expandedRun(run: RunResult): string {
  return [
    `Run: ${run.runId}`,
    `Session: ${run.sessionId}`,
    `Status: ${run.status}`,
    ...('outcome' in run ? [`Stop: ${String(run.outcome)}`] : []),
    ...(typeof run.exitCode === 'number' ? [`Exit code: ${run.exitCode}`] : []),
    ...runDiagnostics(run),
  ].join('\n');
}

type CompletionRun = {
  runId: string;
  status: 'completed' | 'failed';
  summary: string;
  exitCode?: number | null;
  logPath: string;
};

function isCompletionRun(value: unknown): value is CompletionRun {
  if (!value || typeof value !== 'object') return false;
  const run = value as Record<string, unknown>;
  return (
    typeof run['runId'] === 'string' &&
    !!run['runId'].trim() &&
    (run['status'] === 'completed' || run['status'] === 'failed') &&
    typeof run['summary'] === 'string' &&
    typeof run['logPath'] === 'string' &&
    (run['exitCode'] === undefined ||
      run['exitCode'] === null ||
      (typeof run['exitCode'] === 'number' && Number.isFinite(run['exitCode']))) &&
    (run['status'] !== 'completed' || typeof run['exitCode'] !== 'number' || run['exitCode'] === 0)
  );
}

export default function piProc(pi: ExtensionAPI) {
  registerRunsCommand(
    pi,
    readRunTree,
    (runId) => {
      const dir = join(runsDir, runId);
      return fileLinks(
        { stdout: join(dir, 'stdout.log'), stderr: join(dir, 'stderr.log') },
        join(dir, 'prompt.txt'),
      )
        .map(({ text }) => text)
        .join('  ');
    },
    async (runId) => (await stopRuns([runId], { runningOnly: true }))[0]!,
  );
  pi.registerMessageRenderer('pi-proc-completion', (message, { expanded, outputPad }, theme) => {
    const details = message.details;
    const supplied =
      details && typeof details === 'object' && 'runs' in details ? details.runs : undefined;
    const runs =
      Array.isArray(supplied) && supplied.length > 0 && supplied.every(isCompletionRun)
        ? [...supplied].sort(
            (a, b) => Number(b.status === 'failed') - Number(a.status === 'failed'),
          )
        : undefined;
    const muted = (text: string) => theme.fg('muted', text);
    const status = (run: CompletionRun) =>
      theme.fg(run.status === 'failed' ? 'error' : 'success', run.status === 'failed' ? '✕' : '✓');
    const exit = (run: CompletionRun) =>
      run.status === 'failed' && typeof run.exitCode === 'number' ? ` · exit ${run.exitCode}` : '';
    const singleLine = (text: string) => plainText(text).replace(/\s+/g, ' ').trim();
    const failed = runs?.filter((run) => run.status === 'failed').length ?? 0;
    const batchHeader = muted(
      `pi_process · ${(runs?.length ?? 0) - failed} completed · ${failed} failed`,
    );
    let text: string;
    if (!runs) {
      const content =
        typeof message.content === 'string'
          ? message.content
          : (Array.isArray(message.content) ? message.content : [])
              .filter((block) => block?.type === 'text' && typeof block.text === 'string')
              .map((block) => (block.type === 'text' ? block.text : ''))
              .join('\n');
      text = muted(
        expanded ? plainText(content) : truncateToWidth(singleLine(content), 160, muted('...')),
      );
    } else if (expanded) {
      text = runs
        .map((run) =>
          [
            `${status(run)} ${muted((run.status === 'failed' ? 'Failed' : 'Completed') + (runs.length === 1 ? ' · pi_process · ' : ' · ') + singleLine(run.runId) + (typeof run.exitCode === 'number' ? ` · exit ${run.exitCode}` : ''))}`,
            muted(plainText(run.summary)),
            muted(`Log: ${plainText(run.logPath)}`),
          ].join('\n'),
        )
        .join('\n\n');
      if (runs.length > 1) text = `${batchHeader}\n${text}`;
    } else if (runs.length === 1) {
      const run = runs[0]!;
      text = `${status(run)} ${muted((run.status === 'failed' ? 'Failed' : 'Completed') + ' · pi_process · ' + singleLine(run.runId).slice(0, 8) + exit(run))}\n${muted('  ' + singleLine(run.summary))}`;
    } else {
      text = batchHeader;
    }
    const component = new Text(text, 0, 0);
    return {
      render(width: number) {
        if (width <= 0) return [];
        const pad = Math.min(Math.max(0, outputPad), Math.max(0, Math.floor((width - 1) / 2)));
        const gutter = width - pad * 2 > 2 ? muted('│ ') : '';
        const available = width - pad * 2 - visibleWidth(gutter);
        const lines = expanded ? [...component.render(available)] : text.split('\n');
        if (!expanded && runs && runs.length > 1) {
          for (const run of runs.slice(0, 3)) {
            const prefix = `  ${status(run)} ${muted(singleLine(run.runId).slice(0, 8))}  `;
            const suffix = muted(exit(run));
            const budget = Math.max(0, available - visibleWidth(prefix) - visibleWidth(suffix));
            lines.push(
              prefix +
                muted(truncateToWidth(singleLine(run.summary), budget, muted('...'))) +
                suffix,
            );
          }
          if (runs.length > 3) lines.push(muted(`  +${runs.length - 3} more`));
        }
        return lines.map(
          (line) =>
            ' '.repeat(pad) +
            gutter +
            truncateToWidth(line, available, muted('...')) +
            ' '.repeat(pad),
        );
      },
      invalidate() {
        component.invalidate();
      },
    };
  });

  // A lifecycle token also distinguishes reloads or replacements with the same session ID.
  let session:
    | {
        id: string;
        manager: ExtensionContext['sessionManager'];
        isIdle: ExtensionContext['isIdle'];
        completionObserver: AbortController;
      }
    | undefined;
  const unreportedRuns = new Set<string>();
  const activeWaits = new Set<Set<string>>();
  const attemptedCompletions = new Set<string>();
  let observedActivity = false;
  let stagedCompletion: { content: string; runIds: string[] } | undefined;
  const completions = new Map<
    string,
    {
      runId: string;
      status: 'completed' | 'failed';
      summary: string;
      exitCode: number | null;
      logPath: string;
    }
  >();
  let completionTimer: NodeJS.Timeout | undefined;
  const isCurrent = (origin: typeof session) =>
    origin !== undefined && session === origin && origin.manager.getSessionId() === origin.id;
  const clearCompletions = () => {
    session?.completionObserver.abort();
    if (completionTimer) clearTimeout(completionTimer);
    completionTimer = undefined;
    completions.clear();
    unreportedRuns.clear();
    activeWaits.clear();
    attemptedCompletions.clear();
    stagedCompletion = undefined;
    observedActivity = false;
  };
  const pendingCompletions = () =>
    [...completions.values()].filter(
      (run) =>
        !attemptedCompletions.has(run.runId) && ![...activeWaits].some((ids) => ids.has(run.runId)),
    );
  const completionMessage = (runs: ReturnType<typeof pendingCompletions>) => ({
    customType: 'pi-proc-completion',
    content: `Pi process completion:\n${JSON.stringify({ runs })}\nUse pi_process wait for full results.`,
    display: true,
    details: { runs },
  });
  const reconcileCompletion = () => {
    const batch = stagedCompletion;
    if (!batch || !session || !isCurrent(session)) return;
    // Later boundary handlers can replace or invalidate our proposal before it is committed.
    if (
      session.manager
        .getBranch()
        .some(
          (entry) =>
            entry.type === 'custom_message' &&
            entry.customType === 'pi-proc-completion' &&
            entry.content === batch.content,
        )
    ) {
      for (const runId of batch.runIds) {
        completions.delete(runId);
        unreportedRuns.delete(runId);
      }
    }
    stagedCompletion = undefined;
  };
  const scheduleCompletions = (origin: typeof session) => {
    if (!origin || completionTimer || !isCurrent(origin) || !pendingCompletions().length) return;
    // One-shot batching only. Busy results remain suppressible until the final boundary.
    completionTimer = setTimeout(() => {
      completionTimer = undefined;
      if (!isCurrent(origin) || (observedActivity && !origin.isIdle())) return;
      const runs = pendingCompletions();
      if (!runs.length) return;
      // Claim before sending: even a reentrant or failed send must not send twice.
      for (const run of runs) {
        completions.delete(run.runId);
        unreportedRuns.delete(run.runId);
      }
      try {
        pi.sendMessage(completionMessage(runs), { deliverAs: 'followUp', triggerTurn: true });
      } catch (error) {
        console.error('pi-proc: Could not send completion notification:', error);
      }
    }, 25);
    completionTimer.unref();
  };
  const queueCompletion = (state: State, origin: typeof session) => {
    if (state.status !== 'completed' && state.status !== 'failed') return;
    if (!isCurrent(origin) || !unreportedRuns.has(state.runId)) return;
    const output = result(state);
    const summary = (output.error || output.result || 'No output').replace(/\s+/g, ' ').trim();
    completions.set(state.runId, {
      runId: state.runId,
      status: state.status,
      summary: summary.length > 300 ? `${summary.slice(0, 299)}…` : summary,
      exitCode: output.exitCode ?? null,
      logPath: output.logPath!,
    });
    scheduleCompletions(origin);
  };

  const reportDeadlineError = (runId: string, error: string, origin: typeof session) => {
    const content = `pi-proc: ${runId}: ${error}`;
    console.error(content);
    if (!isCurrent(origin) || !unreportedRuns.has(runId)) return;
    try {
      pi.sendMessage(
        {
          customType: 'pi-proc-deadline-error',
          content: `${content}\nGroup cleanup or the stored result could not be confirmed. Use pi_process wait to check the run.`,
          display: true,
        },
        { deliverAs: 'followUp', triggerTurn: true },
      );
    } catch (cause) {
      console.error('pi-proc: Could not send deadline diagnostic:', cause);
    }
  };

  pi.on('session_start', async (_event, ctx) => {
    if (managedParent && resolve(getAgentDir()) === profile) {
      try {
        writeFileSync(join(runsDir, managedParent.runId, trackingReadyFile), '', {
          flag: 'wx',
          mode: 0o600,
        });
      } catch {
        // An existing acknowledgement is enough; if the write failed, lookup stays partial.
      }
    }
    clearCompletions();
    session = {
      id: ctx.sessionManager.getSessionId(),
      manager: ctx.sessionManager,
      isIdle: ctx.isIdle,
      completionObserver: new AbortController(),
    };
    closeRequested = false;
    currentSessionId = session.id;
    statusUi = ctx.hasUI ? ctx.ui : undefined;
    updateStatus();
    // Pi reports session hook errors without stopping the rest of startup.
    await ledger.upgradeExisting();
  });
  pi.on('session_shutdown', async (_event, ctx) => {
    clearCompletions();
    session = undefined;
    if (ctx.hasUI) ctx.ui.setStatus('pi-proc', undefined);
    statusUi = undefined;
    currentSessionId = undefined;
    closeRequested = true;
    closeIdleLedger();
  });

  pi.on('before_agent_start', () => {
    if (!isCurrent(session)) return;
    reconcileCompletion();
    attemptedCompletions.clear();
  });
  pi.on('agent_start', () => {
    // Preparation can fail without settlement. Hold only after the agent loop starts.
    if (isCurrent(session)) observedActivity = true;
  });
  pi.on('turn_start', reconcileCompletion);
  pi.on('agent_before_settle', (event) => {
    if (!isCurrent(session) || event.outcome !== 'completed') return;
    const runs = pendingCompletions();
    if (!runs.length) return;
    const message = completionMessage(runs);
    const runIds = runs.map((run) => run.runId);
    for (const runId of runIds) attemptedCompletions.add(runId);
    stagedCompletion = { content: message.content, runIds };
    return {
      entries: [...event.entries, { type: 'custom_message', ...message }],
      continue: true,
    };
  });
  pi.on('agent_settled', () => {
    reconcileCompletion();
    observedActivity = false;
    if (completionTimer) clearTimeout(completionTimer);
    completionTimer = undefined;
    scheduleCompletions(session);
  });

  async function stopRuns(
    runIds: string[],
    { signal, runningOnly }: { signal?: AbortSignal | undefined; runningOnly?: true } = {},
  ) {
    const origin = session;
    ledgerUsers++;
    try {
      // Validate the whole request before any signals, including nonexistent records.
      const states = [...new Set(runIds)].map(requireRun);
      if (signal?.aborted) throw new Error('Stop aborted before signaling');
      const stopping = new Set(states.map((state) => state.runId));
      activeWaits.add(stopping);
      try {
        const runs = await Promise.all(states.map((state) => stopRun(state, runningOnly)));
        if (isCurrent(origin)) {
          for (const run of runs) {
            if (!terminal.has(run.status)) continue;
            unreportedRuns.delete(run.runId);
            completions.delete(run.runId);
          }
        }
        return runs;
      } finally {
        activeWaits.delete(stopping);
        scheduleCompletions(origin);
      }
    } finally {
      ledgerUsers--;
      closeIdleLedger();
    }
  }

  pi.registerTool({
    name: 'pi_process',
    label: 'Pi Process',
    outputSchema: processOutputSchema,
    description: [
      'Run an isolated Pi process, wait for existing runs, or stop their process groups.',
      'Use for delegation, parallel work, and background execution.',
      'sync blocks until completion.',
      'async returns immediately and notifies the caller when finished.',
      'detached survives caller exit without notification.',
      'Resume prior context with sessionId or start a new session from saved context with forkFrom.',
      'Set timeoutMs on sync or async runs to stop the group on expiry.',
      'Use wait to synchronize runs; wait timeout and abort only stop waiting.',
      'Use stop with runIds to send TERM, then KILL after a fixed 1 second grace if needed.',
      'Stop refuses live groups whose recorded shell identity cannot be verified.',
      'You own orchestration decisions.',
    ].join(' '),
    parameters: processParameters,
    renderCall(args, theme, context) {
      const input = args ?? {};
      let header = 'pi_process';
      if (input.action === 'wait' || input.action === 'stop') {
        header += ` · ${input.action}`;
        if (Array.isArray(input.runIds)) {
          header += ` · ${input.runIds.length} run${input.runIds.length === 1 ? '' : 's'}`;
        }
        if (input.action === 'wait') {
          if (input.timeoutMs === 0) header += ' · poll';
          else if (typeof input.timeoutMs === 'number')
            header += ` · timeout ${input.timeoutMs} ms`;
          else if (context.argsComplete) header += ' · indefinite wait';
        }
      } else if (input.action === 'run') {
        header += ' · run';
        if (typeof input.mode === 'string') header += ` ${excerpt(input.mode)}`;
        else if (context.argsComplete) header += ' sync';
        const label = typeof input.agent === 'string' ? input.agent : input.model;
        if (typeof label === 'string' && label.trim()) header += ` · ${excerpt(label)}`;
        if ('timeoutMs' in input && typeof input.timeoutMs === 'number') {
          header += ` · deadline ${input.timeoutMs} ms`;
        }
      }
      if (!context.argsComplete) header += ' · Preparing…';
      else if (context.executionStarted && context.isPartial) {
        header +=
          input.action === 'stop'
            ? ' · Stopping…'
            : input.action === 'wait'
              ? ' · Waiting…'
              : ' · Running…';
      }
      const prompt =
        'prompt' in input && typeof input.prompt === 'string' ? excerpt(input.prompt, 80) : '';
      const call = new Container();
      call.addChild(processText(header, false, (line) => theme.fg('toolTitle', line)));
      if (prompt) call.addChild(processText(prompt, false, (line) => theme.fg('dim', line)));
      return call;
    },
    renderResult(response, { expanded, isPartial }, theme, context) {
      const raw = (Array.isArray(response?.content) ? response.content : [])
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n');
      if (
        isPartial &&
        !context.isError &&
        !raw &&
        context.executionStarted &&
        context.args?.action === 'run' &&
        (context.args.mode === undefined || context.args.mode === 'sync')
      ) {
        const details = response?.details;
        const preview =
          details && typeof details === 'object' && 'runningPreview' in details
            ? details.runningPreview
            : undefined;
        if (isRunResult(preview) && preview.status === 'running') {
          if (!expanded) return new Container();
          const logs =
            details && typeof details === 'object' && 'logs' in details ? details.logs : undefined;
          const promptPath =
            details && typeof details === 'object' && 'promptPath' in details
              ? details.promptPath
              : undefined;
          return runDetails(preview, logs, promptPath, 9);
        }
      }
      if (isPartial && !context.isError && !raw && context.args?.action === 'wait') {
        if (!expanded) return new Container();
        const details = response?.details;
        const preview =
          details && typeof details === 'object' && 'waitPreview' in details
            ? details.waitPreview
            : undefined;
        const candidates = Array.isArray(preview) ? [...preview] : [];
        const progress =
          candidates.length > 0 && candidates.every(isWaitPreview) ? candidates : undefined;
        const rows =
          progress ??
          (Array.isArray(context.args.runIds) ? context.args.runIds : [])
            .filter((id): id is string => typeof id === 'string' && !!id.trim())
            .map((runId): WaitPreview => ({ runId, status: 'running' }));
        return waitProgress(rows);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        // Invocation errors and streaming JSON are plain-text fallback results.
      }
      const data =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined;
      const run =
        data?.['action'] === 'run' &&
        (data['mode'] === undefined ||
          ['sync', 'async', 'detached'].includes(String(data['mode']))) &&
        isRunResult(data)
          ? data
          : undefined;
      const runs =
        Array.isArray(data?.['runs']) &&
        data['runs'].length > 0 &&
        data['runs'].every(isRunResult) &&
        (typeof data['timedOut'] === 'boolean' ||
          (data['action'] === 'stop' &&
            data['runs'].every((item: Record<string, unknown>) =>
              ['stopped', 'already_exited', 'refused', 'failed'].includes(String(item['outcome'])),
            )))
          ? (data['runs'] as (RunResult & { outcome?: StopOutcome })[])
          : undefined;
      let summary: string;
      let color: 'error' | 'success' | 'muted' = 'muted';
      const failure =
        run?.status === 'failed' ? run : runs?.find((item) => item.status === 'failed');
      if (context.isError) {
        summary = '✕ Failed';
        const errorRun = failure ?? run;
        if (typeof errorRun?.exitCode === 'number') summary += ` · exit ${errorRun.exitCode}`;
        summary += `\n${excerpt(errorRun?.error || errorRun?.result || raw) || 'No error details'}`;
        color = 'error';
      } else if (isPartial) {
        summary = `Partial result${raw ? `\n${excerpt(raw)}` : ''}`;
      } else if (runs && data?.['action'] === 'stop') {
        const counts = (outcome: StopOutcome) =>
          runs.filter((item) => item.outcome === outcome).length;
        const failed = runs.find((item) => item.outcome === 'refused' || item.outcome === 'failed');
        summary = `${counts('stopped')} stopped · ${counts('already_exited')} already exited · ${counts('refused')} refused · ${counts('failed')} failed`;
        color = failed ? 'error' : 'success';
        if (failed) summary += `\n${excerpt(failed.error || 'Could not stop process group')}`;
      } else if (runs) {
        const completed = runs.filter((item) => item.status === 'completed').length;
        const failed = runs.filter((item) => item.status === 'failed').length;
        const running = runs.length - completed - failed;
        const allSucceeded = completed === runs.length && data?.['timedOut'] === false;
        summary = `${allSucceeded ? '✓ ' : failed ? '✕ Failed · ' : ''}${completed} completed · ${failed} failed · ${running} running`;
        color = failed ? 'error' : allSucceeded ? 'success' : 'muted';
        if (failure) {
          if (typeof failure.exitCode === 'number') summary += ` · exit ${failure.exitCode}`;
          summary += `\n${excerpt(failure.error || failure.result || 'No error details')}`;
        } else if (running) {
          const diagnostic = runs.find((item) => item.error)?.error;
          summary += `\n${diagnostic ? excerpt(diagnostic) : 'Wait ended with pending runs'}`;
        }
      } else if (run) {
        if (run.status === 'failed') {
          summary = `✕ Failed${typeof run.exitCode === 'number' ? ` · exit ${run.exitCode}` : ''}\n${excerpt(run.error || run.result || 'No error details')}`;
          color = 'error';
        } else if (data?.['mode'] === 'async' || data?.['mode'] === 'detached') {
          summary = `↗ ${data['mode'] === 'async' ? 'Launched' : 'Detached'} · ${excerpt(run.runId.slice(0, 8))}`;
        } else if (run.status === 'completed') {
          summary = `✓ Completed\n${excerpt(run.result || '') || 'No output'}`;
          color = 'success';
        } else {
          summary = `${run.status === 'starting' ? 'Starting' : 'Still running'} · ${excerpt(run.runId.slice(0, 8))}`;
          if (run.error) summary += `\n${excerpt(run.error)}`;
        }
      } else {
        summary = excerpt(raw) || 'No result text';
      }
      if (expanded) {
        const result = new Container();
        result.addChild(processText(plainText(summary), true, (line) => theme.fg(color, line)));
        if (!isPartial && runs && data?.['action'] !== 'stop') {
          const supplied = response?.details;
          const previews =
            supplied &&
            typeof supplied === 'object' &&
            'waitPreview' in supplied &&
            Array.isArray(supplied.waitPreview)
              ? supplied.waitPreview.filter(isWaitPreview)
              : [];
          result.addChild(
            waitProgress(
              runs.map((run) => {
                const preview = previews.find((row) => row.runId === run.runId);
                return {
                  ...preview,
                  ...run,
                  promptPath: preview?.promptPath,
                  stdout: run.logPath ?? preview?.stdout,
                  elapsedMs: preview?.status === run.status ? preview.elapsedMs : undefined,
                  error: run.error,
                  // Final content owns status, diagnostics and output, even with stale UI metadata.
                  tail: terminal.has(run.status)
                    ? outputPreview(run.result ?? '') || outputPreview(run.error ?? '')
                    : undefined,
                };
              }),
            ),
          );
        } else if (
          !isPartial &&
          run &&
          ((!context.isError && run.status !== 'failed' && data?.['mode'] === 'async') ||
            ((terminal.has(run.status) ||
              (!context.isError &&
                run.status === 'running' &&
                response?.details &&
                typeof response.details === 'object' &&
                'logs' in response.details)) &&
              (data?.['mode'] === undefined || data['mode'] === 'sync')))
        ) {
          const sync = data?.['mode'] !== 'async';
          const padding = sync ? 11 : 9;
          const supplied = response?.details;
          const logs =
            supplied && typeof supplied === 'object' && 'logs' in supplied
              ? supplied.logs
              : undefined;
          result.addChild(
            runDetails(
              sync ? run : { runId: run.runId, sessionId: run.sessionId, status: run.status },
              logs,
              supplied && typeof supplied === 'object' && 'promptPath' in supplied
                ? supplied.promptPath
                : undefined,
              padding,
            ),
          );
          if (!sync) result.addChild(processText('  /proc ls', true));
          if (sync) {
            result.addChild(
              processText(
                plainText(
                  runDiagnostics(
                    run,
                    !(
                      run.logPath !== undefined &&
                      logs &&
                      typeof logs === 'object' &&
                      'stdout' in logs &&
                      logs.stdout === run.logPath &&
                      isAbsolute(run.logPath)
                    ),
                  ).join('\n'),
                ),
                true,
              ),
            );
          }
        } else {
          const details =
            !isPartial && (run || runs) ? (runs ?? [run!]).map(expandedRun).join('\n\n') : raw;
          result.addChild(processText(plainText(details), true));
        }
        return result;
      }
      return processText(plainText(summary), false, (line) => theme.fg(color, line));
    },
    async execute(_id, params, signal, onUpdate, ctx) {
      const origin = session;
      ledgerUsers++;
      let retainedRun: State | undefined;
      try {
        if (params.action === 'stop') {
          if (params.agent !== undefined) throw new Error('agent is only supported for run');
          if (!params.runIds?.length) throw new Error('stop requires runIds');
          const runs = await stopRuns(params.runIds, { signal });
          return { ...encodeOutput({ action: 'stop', runs }), details: undefined };
        }
        if (params.action === 'wait') {
          if (params.agent !== undefined) throw new Error('agent is only supported for run');
          if (!params.runIds?.length) throw new Error('wait requires runIds');
          const waiting = new Set(params.runIds);
          activeWaits.add(waiting);
          // Only validated wait states reach artifact discovery. Cache missing/unsafe files too.
          const promptPaths = new Map<string, string | undefined>();
          const promptPathFor = (id: string) => {
            if (!promptPaths.has(id)) {
              const path = join(runsDir, id, 'prompt.txt');
              let regular = false;
              try {
                regular = lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
              } catch {
                // Optional link metadata must not fail waiting.
              }
              promptPaths.set(id, regular ? path : undefined);
            }
            return promptPaths.get(id);
          };
          // Optional previews are bounded and cached per unique run, never read by rendering.
          const prompts = new Map<string, string | undefined>();
          const promptFor = (id: string) => {
            if (!prompts.has(id)) prompts.set(id, readWaitPreview(join(runsDir, id, 'prompt.txt')));
            return prompts.get(id);
          };
          const tails = new Map<string, string | undefined>();
          let settled: WaitPreview[] = [];
          try {
            const output = await wait(
              params.runIds,
              params.timeoutMs,
              signal,
              onUpdate
                ? (states) => {
                    const snapshots = new Map(
                      states.map((state) => {
                        const row = waitSnapshot(state, promptPathFor(state.runId));
                        if (terminal.has(row.status)) {
                          if (!tails.has(row.runId)) {
                            const output = readWaitPreview(row.stdout!, true);
                            tails.set(
                              row.runId,
                              output ||
                                row.error ||
                                (row.status === 'failed'
                                  ? readWaitPreview(row.stderr!, true)
                                  : undefined),
                            );
                          }
                          row.tail = tails.get(row.runId);
                        } else {
                          row.prompt = promptFor(row.runId);
                        }
                        return [row.runId, row];
                      }),
                    );
                    try {
                      onUpdate({
                        content: [],
                        details: { waitPreview: params.runIds!.map((id) => snapshots.get(id)!) },
                      });
                    } catch {
                      // Optional preview publication must not interrupt waiting or cleanup.
                    }
                  }
                : undefined,
              (states) => {
                const snapshots = new Map(
                  states.map((state) => {
                    const row = waitSnapshot(state, promptPathFor(state.runId));
                    if (onUpdate && !terminal.has(row.status)) row.prompt = promptFor(row.runId);
                    return [row.runId, row];
                  }),
                );
                settled = params.runIds!.map((id) => snapshots.get(id)!);
              },
            );
            if (isCurrent(origin)) {
              for (const run of output.runs) {
                if (!terminal.has(run.status)) continue;
                unreportedRuns.delete(run.runId);
                completions.delete(run.runId);
              }
            }
            return {
              ...encodeOutput(output),
              details: { waitPreview: settled },
            };
          } finally {
            activeWaits.delete(waiting);
            scheduleCompletions(origin);
          }
        }

        if (signal?.aborted) throw new Error('Run aborted before launch');
        const mode = params.mode ?? 'sync';
        const timeoutMs = 'timeoutMs' in params ? params.timeoutMs : undefined;
        if (timeoutMs !== undefined) {
          if (mode === 'detached') throw new Error('Detached runs do not support timeoutMs');
          if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxRunTimeoutMs) {
            throw new Error(`Run timeoutMs must be an integer between 1 and ${maxRunTimeoutMs}`);
          }
        }
        if (!params.prompt?.trim()) throw new Error('run requires a prompt');
        const { sessionId: requestedSessionId, forkFrom } = params;
        const resumeRequested = requestedSessionId !== undefined;
        if (forkFrom !== undefined) {
          if (resumeRequested) throw new Error('Specify forkFrom or sessionId, not both');
          if (!forkFrom.trim()) throw new Error('forkFrom cannot be empty');
        }
        if (resumeRequested && !requestedSessionId.trim())
          throw new Error('sessionId cannot be empty');
        const args = params.args ?? [];
        const parsed = parseArgs(args);
        if (params.model !== undefined) {
          if (!params.model.trim()) throw new Error('model cannot be empty');
          if (parsed.model !== undefined) {
            throw new Error('Specify model or --model in args, not both');
          }
        }
        for (const key of Object.keys(reserved) as (keyof typeof reserved)[]) {
          if (parsed[key] !== undefined) {
            throw new Error(`Pi manages ${reserved[key]}; remove it from args`);
          }
        }
        const cwd = resolve(ctx.cwd ?? process.cwd(), params.cwd ?? '.');
        if (!statSync(cwd).isDirectory()) throw new Error(`Not a directory: ${cwd}`);
        const agent = params.agent === undefined ? undefined : loadAgent(params.agent, cwd);
        const cliModel = parsed.model !== undefined;
        const model = cliModel ? undefined : (params.model ?? agent?.model);
        const tools =
          agent?.tools && parsed.tools === undefined && !parsed.noTools && !parsed.noBuiltinTools
            ? agent.tools
            : undefined;
        // An explicit model:thinking overrides a file's default thinking.
        // The native --thinking argument takes precedence over both.
        const thinking =
          agent?.thinking &&
          parsed.thinking === undefined &&
          !hasThinkingSuffix(params.model ?? parsed.model)
            ? agent.thinking
            : undefined;
        const instructions =
          agent?.instructions &&
          parsed.systemPrompt === undefined &&
          parsed.appendSystemPrompt === undefined
            ? agent.instructions
            : undefined;
        const sessionId = requestedSessionId ?? randomUUID();
        const launcherSessionId = ctx.sessionManager.getSessionId();
        const conflicts = resumeRequested
          ? await resumeReferences(cwd, sessionId, parsed.sessionDir)
          : undefined;
        if (signal?.aborted) throw new Error('Run aborted before launch');
        const runId = randomUUID();
        const dir = join(runsDir, runId);
        let record: RunRecord | undefined = await ledger.reserve(
          {
            runId,
            parentRunId: resolve(getAgentDir()) === profile ? (managedParent?.runId ?? null) : null,
            launcherSessionId,
            sessionId,
            resumeRequested,
            cwd,
            mode,
            status: 'starting',
            startedAt: new Date().toISOString(),
            ...(params.agent === undefined ? {} : { agent: params.agent }),
          },
          async (owner) => ownsSession(await inspect(owner.runId, owner)),
          conflicts ?? (() => false), // Exact ownership (including fresh UUIDs) is checked by reserve.
          signal,
        );
        retainedRun = record;
        let spawned: ChildProcess | undefined;
        let identity: string | undefined;
        let started = false;
        let closed = false;
        const wrapperExited = () =>
          closed ||
          (spawned !== undefined && (spawned.exitCode !== null || spawned.signalCode !== null));
        let deadlineTimer: NodeJS.Timeout | undefined;
        let deadlineCleanup: Promise<void> | undefined;
        let deadlineFailure: string | undefined;
        const deadlineWake =
          timeoutMs !== undefined && mode === 'sync' ? new AbortController() : undefined;
        try {
          if (signal?.aborted) throw new Error('Run aborted before launch');
          mkdirSync(dir, { mode: 0o700 });
          writeFileSync(join(dir, 'prompt.txt'), params.prompt, { mode: 0o600 });
          if (instructions)
            writeFileSync(join(dir, 'agent-instructions.md'), instructions, { mode: 0o600 });
          const cli = [
            ...(model ? ['--model', model] : []),
            ...(tools ? ['--tools', tools] : []),
            ...(thinking ? ['--thinking', thinking] : []),
            ...(instructions ? ['--append-system-prompt', join(dir, 'agent-instructions.md')] : []),
            // Keep owned controls before caller tokens: -- and dangling options cannot swallow them.
            // Put a session option directly after --print so it cannot consume a caller message.
            '--print',
            ...(forkFrom === undefined ? [] : ['--fork', forkFrom]),
            resumeRequested ? '--session' : '--session-id',
            sessionId,
            ...args,
          ];
          const binary = process.env['PI_PROC_BIN'];
          // Pi can strip --agent-dir and its value before native argument parsing.
          if (binary === undefined && !cli.includes('--agent-dir')) {
            try {
              const { noExtensions, extensions, diagnostics, unknownFlags } = parseArgs(cli);
              if (noExtensions && !extensions?.length && !diagnostics.length && !unknownFlags.size)
                writeFileSync(join(dir, trackingDisabledFile), '', { mode: 0o600, flag: 'wx' });
            } catch {
              // This is display evidence only. Launch even if it cannot be recorded.
            }
          }
          const child = spawn(
            '/bin/sh',
            ['-c', shellScript, `pi-proc:${runId}`, dir, binary || 'pi', ...cli],
            {
              cwd,
              detached: true,
              stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
              env: {
                ...process.env,
                [managedRunEnv]: JSON.stringify({
                  runId,
                  store,
                  agentDir: profile,
                  homeBase,
                }),
              },
            },
          );
          spawned = child;
          // A private process group lets a parent's exit stop Pi and its tool children.
          // POSIX detached process groups are distinct from pi-proc's detached *mode*.
          if (mode !== 'detached') trackOwnedChild(child, runId);
          children.set(runId, child);
          const checkWrapper = () => {
            if (wrapperExited()) throw new Error('Pi wrapper exited before start');
          };
          child.once('close', () => {
            closed = true;
            clearTimeout(deadlineTimer);
            releaseOwnedChild(child);
            children.delete(runId);
            const backgroundSignal =
              mode === 'async' && deadlineCleanup ? origin?.completionObserver.signal : undefined;
            // The child is gone, but reconciliation still needs the ledger across retries.
            ledgerUsers++;
            void (async () => {
              try {
                if (visibleRuns.delete(runId)) updateStatus();
              } finally {
                if (started && (mode === 'async' || deadlineCleanup)) {
                  if (deadlineCleanup) await deadlineCleanup;
                  const state = await inspectAfterClose(runId, backgroundSignal);
                  if (mode === 'async') {
                    if (
                      !terminal.has(state.status) &&
                      state.error?.startsWith(deadlineErrorPrefix) &&
                      backgroundSignal &&
                      isCurrent(origin) &&
                      unreportedRuns.has(runId)
                    ) {
                      // A wrapper can close while a descendant is still alive. Observe it
                      // like wait does, but never keep the launcher or session alive for it.
                      await wait(
                        [runId],
                        undefined,
                        backgroundSignal,
                        undefined,
                        ([observed]) => queueCompletion(observed!, origin),
                        true,
                      );
                    } else queueCompletion(state, origin);
                  }
                }
              }
            })()
              .finally(() => {
                ledgerUsers--;
                closeIdleLedger();
              })
              .catch((error: unknown) => {
                if (
                  backgroundSignal?.aborted &&
                  (error === backgroundSignal.reason ||
                    (error instanceof Error && error.cause === backgroundSignal.reason))
                )
                  return;
                if (mode === 'async' && deadlineCleanup && !deadlineFailure) {
                  reportDeadlineError(
                    runId,
                    `Could not read the deadline result: ${String(error)}`,
                    origin,
                  );
                } else console.error(`pi-proc: Could not handle completion for ${runId}:`, error);
              });
          });
          if (mode !== 'sync') child.unref();
          // Arm the pipe before yielding. A failed readiness result must remain observable
          // even when spawn or PID persistence fails and we never await it.
          const ready = wrapperReady(child);
          await new Promise<void>((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
          });
          if (child.pid === undefined) throw new Error('Pi process started without a PID');
          record = await ledger.recordPid(record, child.pid);
          if (!record) throw new Error('Run changed before its wrapper PID could be recorded');
          if (ready) {
            const error = await ready;
            if (error) throw error;
            try {
              identity = processIdentity(record);
            } catch {
              // Runs remain usable where OS identity evidence is unavailable. Stop refuses them.
            }
          }
          checkWrapper();
          record = await ledger.markRunning(record, identity);
          if (!record) throw new Error('Run changed before its wrapper could be released');
          checkWrapper();
          if (signal?.aborted) throw new Error('Run aborted before launch');
          writeFileSync(join(dir, 'start'), '', { mode: 0o600 });
          started = true;
        } catch (error) {
          // We never released this wrapper. Kill the actual child handle, not a PID
          // recovered from storage. Its only possible subprocess is the handshake sleep.
          if (spawned?.pid && spawned.exitCode === null && spawned.signalCode === null) {
            try {
              spawned.kill('SIGKILL');
            } catch {
              // No start file: even on signal failure runner.sh times out without launching Pi.
            }
          }
          const message = error instanceof Error ? error.message : String(error);
          try {
            const saved =
              record &&
              (await ledger.finish(record, {
                status: 'failed',
                error: message,
                finishedAt: new Date().toISOString(),
                ...(spawned?.pid ? { pid: spawned.pid } : {}),
                ...(identity ? { processIdentity: identity } : {}),
              }));
            retainedRun = saved ?? requireRun(runId); // Do not overwrite a concurrent winner.
          } catch (failure) {
            throw new Error(`${message}; could not record launch failure: ${String(failure)}`);
          }
          throw error;
        }
        if (timeoutMs !== undefined) {
          deadlineTimer = setTimeout(() => {
            ledgerUsers++;
            deadlineCleanup = expireRun(runId, timeoutMs, wrapperExited)
              .catch((error: unknown) => {
                deadlineFailure = `Could not enforce run timeout: ${String(error)}`;
                if (mode === 'async') reportDeadlineError(runId, deadlineFailure, origin);
              })
              .finally(() => {
                deadlineWake?.abort(); // Wake sync even if cleanup could not prove group exit.
                ledgerUsers--;
                closeIdleLedger();
              });
          }, timeoutMs).unref();
        }
        if (mode === 'async' && isCurrent(origin)) unreportedRuns.add(runId);
        if (mode !== 'sync' && ctx.hasUI && isCurrent(origin)) {
          currentSessionId = launcherSessionId;
          statusUi = ctx.ui;
          visibleRuns.set(runId, { sessionId: currentSessionId, detached: mode === 'detached' });
          updateStatus();
        }
        const details =
          mode !== 'detached'
            ? {
                promptPath: join(dir, 'prompt.txt'),
                logs: { stdout: join(dir, 'stdout.log'), stderr: join(dir, 'stderr.log') },
              }
            : undefined;
        const runningPreview: RunningPreview = { runId, sessionId, status: 'running' };
        const publishRunning = onUpdate
          ? () => {
              try {
                onUpdate({ content: [], details: { runningPreview, ...details } });
              } catch {
                // Display-only updates must not interrupt waiting or change the result.
              }
            }
          : undefined;
        if (mode !== 'sync') {
          return {
            ...encodeOutput({ action: 'run', runId, sessionId, status: 'running', mode }),
            details,
          };
        }
        const waitSignal =
          deadlineWake && signal
            ? AbortSignal.any([signal, deadlineWake.signal])
            : (deadlineWake?.signal ?? signal);
        const { runs } = await wait([runId], undefined, waitSignal, publishRunning);
        if (deadlineCleanup && !signal?.aborted) {
          await deadlineCleanup;
          if (deadlineFailure && !signal?.aborted) throw new Error(deadlineFailure);
        }
        return { ...encodeOutput({ action: 'run', ...runs[0] }), details };
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: `pi_process: ${error instanceof Error ? error.message : String(error)}${retainedRun ? `\nrunId: ${retainedRun.runId}\nsessionId: ${retainedRun.sessionId}` : ''}`,
            },
          ],
          details: undefined,
          isError: true,
        };
      } finally {
        ledgerUsers--;
        closeIdleLedger();
      }
    },
  });
}
