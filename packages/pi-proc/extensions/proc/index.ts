import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  renameSync,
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
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { stripVTControlCharacters } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import { Container, Text, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { Type } from '@sinclair/typebox';
import {
  getAgentDir,
  parseFrontmatter,
  parseSessionEntries,
  SessionManager,
  SettingsManager,
  type SessionInfo,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';

const home = resolve(process.env['PI_PROC_HOME'] || join(getAgentDir(), 'pi-proc'));
const runsDir = join(home, 'runs');
const locksDir = join(home, 'locks');
// Execute through POSIX sh: almost no overhead, and a detached process can record its exit after Pi exits.
const shellScript = [
  'dir=$1; shift',
  '"$@" <"$dir/prompt.txt" >"$dir/stdout.log" 2>"$dir/stderr.log"',
  'code=$?',
  'printf "%s" "$code" >"$dir/exit.tmp" && mv "$dir/exit.tmp" "$dir/exit"',
  'exit "$code"',
].join('\n');
const terminal = new Set(['completed', 'failed']);
const children = new Map<string, ChildProcess>();
// Normal runs belong to this Pi process; detached runs do not.
// A private process group lets cleanup signal Pi and its ordinary tool subprocesses.
const ownedChildren = new Map<ChildProcess, string>();
function stopOwnedChildren(): void {
  for (const [child, runId] of ownedChildren) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
    try {
      const state = inspect(runId);
      state.error = 'Parent Pi process exited';
      saveState(state);
    } catch {
      /* Cleanup must not prevent parent exit. */
    }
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
    // A found project entry is authoritative, even if invalid. No symlink escapes.
    if (!file.isFile()) throw new Error(`Invalid agent file ${path}: expected a regular file`);
    try {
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
function hasFlag(args: string[], ...names: string[]): boolean {
  return args.some((arg) => names.includes(arg));
}
function flagValue(args: string[], name: string): string | undefined {
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i] === name) return args[i + 1];
  }
  return undefined;
}
function hasThinkingSuffix(model?: string): boolean {
  return /:(?:off|minimal|low|medium|high|xhigh|max)$/.test(model ?? '');
}
const fallbackMs = 5000;
const reserved = new Set([
  '--',
  '--print',
  '-p',
  '--mode',
  '--session',
  '--session-id',
  '--no-session',
  '--continue',
  '-c',
  '--resume',
  '-r',
  '--fork',
]);

interface State {
  runId: string;
  sessionId: string;
  cwd: string;
  mode: 'sync' | 'async' | 'detached';
  status: 'starting' | 'running' | 'completed' | 'failed';
  startedAt: string;
  pid?: number;
  finishedAt?: string;
  exitCode?: number | null;
  error?: string;
}

function readState(id: string): State {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`Invalid run ID: ${id}`);
  const state = JSON.parse(readFileSync(join(runsDir, id, 'status.json'), 'utf8')) as State;
  if (
    !state ||
    state.runId !== id ||
    typeof state.sessionId !== 'string' ||
    !state.sessionId ||
    typeof state.cwd !== 'string' ||
    !isAbsolute(state.cwd) ||
    !['sync', 'async', 'detached'].includes(state.mode) ||
    !['starting', 'running', 'completed', 'failed'].includes(state.status) ||
    !Number.isFinite(Date.parse(state.startedAt)) ||
    (state.pid !== undefined && (!Number.isSafeInteger(state.pid) || state.pid <= 0)) ||
    (state.status === 'running' && state.pid === undefined)
  )
    throw new Error(`Invalid run state: ${id}`);
  return state;
}

function saveState(state: State): void {
  const dir = join(runsDir, state.runId);
  const temp = join(dir, `status.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
    renameSync(temp, join(dir, 'status.json'));
  } finally {
    rmSync(temp, { force: true });
  }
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

function inspect(id: string): State {
  const state = readState(id);
  if (!terminal.has(state.status)) {
    const exitPath = join(runsDir, id, 'exit');
    let exit: string | undefined;
    try {
      exit = readFileSync(exitPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (exit !== undefined) {
      const code = Number(exit);
      state.exitCode = Number.isInteger(code) ? code : null;
      state.status = code === 0 ? 'completed' : 'failed';
      state.finishedAt = new Date().toISOString();
      saveState(state);
      return state;
    }
    const starting =
      state.status === 'starting' && Date.now() - Date.parse(state.startedAt) < 10000;
    if (!starting && !alive(state.pid) && !(state.pid && alive(-state.pid))) {
      state.status = 'failed';
      state.error ||= 'Pi process exited without reporting completion';
      state.finishedAt = new Date().toISOString();
      saveState(state);
    }
  }
  return state;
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

function result(state: State) {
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
      : {}),
  };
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
async function resumeReferences(cwd: string, sessionId: string, args: string[]) {
  const configured =
    flagValue(args, '--session-dir') ||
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
  // A recorded exit means Pi stopped, even if an unrelated background tool remains.
  // Failed launches/shutdowns without completion still own any surviving group.
  return (
    state.status === 'failed' && state.exitCode === undefined && !!(state.pid && alive(-state.pid))
  );
}
function lockedRun(path: string): State | undefined {
  let runId: string;
  try {
    runId = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return inspect(runId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A removed run is stale. A missing file inside an existing run is uncertain.
    try {
      statSync(join(runsDir, runId));
    } catch (missing) {
      if ((missing as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw missing;
    }
    throw error;
  }
}

// Serialize admission across Pi processes. No awaited work may hold this transaction.
function admit(
  cwd: string,
  sessionId: string,
  runId: string,
  conflicts?: (run: Pick<State, 'cwd' | 'sessionId'>) => boolean,
): void {
  const path = join(home, 'admission.sqlite');
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    if (activeCount(conflicts) >= 64) throw new Error('Pi process limit reached (64 active runs)');
    ensureLock(cwd, sessionId, runId);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

// Keep pointer filenames and state unchanged. Admission compares normalized references
// across existing pointers; completion and wait never replace them.
function ensureLock(cwd: string, sessionId: string, runId: string): void {
  const identity =
    isAbsolute(sessionId) || sessionId.includes('/')
      ? resolve(cwd, sessionId)
      : `${cwd}\0${sessionId}`;
  const path = join(locksDir, createHash('sha256').update(identity).digest('hex') + '.lock');
  const previous = lockedRun(path);
  if (previous && ownsSession(previous))
    throw new Error(`Session ${sessionId} is already running (${previous.runId})`);
  writeFileSync(path, runId, { mode: 0o600 });
}

async function wait(ids: string[], timeoutMs?: number, signal?: AbortSignal) {
  const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
  const states = new Map(ids.map((id) => [id, inspect(id)]));
  const pending = new Set(ids.filter((id) => !terminal.has(states.get(id)!.status)));
  if (pending.size && timeoutMs !== 0 && !signal?.aborted) {
    await new Promise<void>((resolve, reject) => {
      const watchers: FSWatcher[] = [];
      const listeners: Array<[ChildProcess, () => void]> = [];
      let done = false;
      const fallback = setInterval(() => refreshAll(), fallbackMs);
      let timeout: NodeJS.Timeout | undefined;
      const onAbort = () => finish();
      const finish = (error?: unknown) => {
        if (done) return;
        done = true;
        if (fallback) clearInterval(fallback);
        if (timeout) clearTimeout(timeout);
        for (const watcher of watchers) watcher.close();
        for (const [child, listener] of listeners) child.off('close', listener);
        signal?.removeEventListener('abort', onAbort);
        if (error !== undefined) reject(error);
        else resolve();
      };
      const refresh = (id: string) => {
        if (!pending.has(id) || done) return;
        try {
          const state = inspect(id);
          states.set(id, state);
          if (terminal.has(state.status)) pending.delete(id);
          if (!pending.size) finish();
        } catch (error) {
          finish(error);
        }
      };
      const refreshAll = () => {
        for (const id of pending) refresh(id);
      };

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
            watchers.push(watcher);
          } catch {
            /* Fallback handles platforms where file watching is unavailable. */
          }
        }
      }
      // Close the gap between initial inspection and event subscription.
      refreshAll();
      if (done) return;
      if (timeoutMs !== undefined)
        timeout = setTimeout(() => finish(), Math.max(0, deadline - Date.now()));
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) finish();
    });
  }
  // An exit may race a timeout or a dropped filesystem notification.
  for (const id of pending) {
    const state = inspect(id);
    states.set(id, state);
    if (terminal.has(state.status)) pending.delete(id);
  }
  return {
    runs: ids.map((id) => result(states.get(id)!)),
    timedOut: pending.size > 0,
  };
}

function activeCount(conflicts?: (run: Pick<State, 'cwd' | 'sessionId'>) => boolean): number {
  let active = 0;
  for (const file of readdirSync(locksDir)) {
    const state = lockedRun(join(locksDir, file));
    if (!state || !ownsSession(state)) continue;
    if (conflicts?.(state))
      throw new Error(`Session ${state.sessionId} is already running (${state.runId})`);
    active++;
  }
  return active;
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

type RunResult = ReturnType<typeof result>;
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

function expandedRun(run: RunResult): string {
  return [
    `Run: ${run.runId}`,
    `Session: ${run.sessionId}`,
    `Status: ${run.status}`,
    ...(typeof run.exitCode === 'number' ? [`Exit code: ${run.exitCode}`] : []),
    ...(run.result !== undefined ? [`Output:\n${run.result || 'No output'}`] : []),
    ...(run.error !== undefined ? [`Error:\n${run.error}`] : []),
    ...(run.logPath !== undefined ? [`Log: ${run.logPath}`] : []),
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
  let session: { id: string; manager: ExtensionContext['sessionManager'] } | undefined;
  const unreportedRuns = new Set<string>();
  const activeWaits = new Set<Set<string>>();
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
    if (completionTimer) clearTimeout(completionTimer);
    completionTimer = undefined;
    completions.clear();
    unreportedRuns.clear();
    activeWaits.clear();
  };
  const scheduleCompletions = (origin: typeof session) => {
    if (completionTimer || !completions.size || !isCurrent(origin)) return;
    // Batch nearby exits and let wait continuations consume their terminal results first.
    completionTimer = setTimeout(() => {
      completionTimer = undefined;
      if (!isCurrent(origin)) return;
      // A multi-run wait may still return this result. Its finally block releases the batch.
      const runs = [...completions.values()].filter(
        (run) => ![...activeWaits].some((ids) => ids.has(run.runId)),
      );
      if (!runs.length) return;
      // Claim before sending: even a reentrant or failed send must not send twice.
      for (const run of runs) {
        completions.delete(run.runId);
        unreportedRuns.delete(run.runId);
      }
      try {
        pi.sendMessage(
          {
            customType: 'pi-proc-completion',
            content: `Pi process completion:\n${JSON.stringify({ runs })}\nUse pi_process wait for full results.`,
            display: true,
            details: { runs },
          },
          { deliverAs: 'followUp', triggerTurn: true },
        );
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

  pi.on('session_start', async (_event, ctx) => {
    clearCompletions();
    session = { id: ctx.sessionManager.getSessionId(), manager: ctx.sessionManager };
    currentSessionId = session.id;
    statusUi = ctx.hasUI ? ctx.ui : undefined;
    updateStatus();
  });
  pi.on('session_shutdown', async (_event, ctx) => {
    session = undefined;
    clearCompletions();
    if (ctx.hasUI) ctx.ui.setStatus('pi-proc', undefined);
    statusUi = undefined;
    currentSessionId = undefined;
  });

  pi.registerTool({
    name: 'pi_process',
    label: 'Pi Process',
    description: [
      'Run an isolated Pi process or wait for existing runs.',
      'Use for delegation, parallel work, and background execution.',
      'sync blocks until completion.',
      'async returns immediately and notifies the caller when finished.',
      'detached survives caller exit without notification.',
      'Resume prior context with sessionId.',
      'Use wait to synchronize runs; timeout never kills processes.',
      'You own orchestration decisions.',
    ].join(' '),
    parameters: Type.Object({
      action: Type.Union([Type.Literal('run'), Type.Literal('wait')], {
        description: 'run starts or resumes a process; wait synchronizes existing runs.',
      }),
      prompt: Type.Optional(Type.String()),
      mode: Type.Optional(
        Type.Union([Type.Literal('sync'), Type.Literal('async'), Type.Literal('detached')], {
          description:
            'Default: sync. async notifies on completion; detached survives parent exit.',
        }),
      ),
      sessionId: Type.Optional(
        Type.String({ description: 'Resume saved context; distinct from a run ID.' }),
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
          description: 'Native Pi CLI flags; wrapper-owned flags are excluded.',
        }),
      ),
      runIds: Type.Optional(
        Type.Array(Type.String(), {
          description: 'Execution IDs returned by run, not session IDs.',
        }),
      ),
      timeoutMs: Type.Optional(
        Type.Number({
          minimum: 0,
          description: 'Wait timeout: 0 polls; omitted waits indefinitely; never kills processes.',
        }),
      ),
    }),
    renderCall(args, theme, context) {
      const input = args ?? {};
      let header = 'pi_process';
      if (input.action === 'wait') {
        header += ' · wait';
        if (Array.isArray(input.runIds)) {
          header += ` · ${input.runIds.length} run${input.runIds.length === 1 ? '' : 's'}`;
        }
        if (input.timeoutMs === 0) header += ' · poll';
        else if (typeof input.timeoutMs === 'number') header += ` · timeout ${input.timeoutMs} ms`;
        else if (context.argsComplete) header += ' · indefinite wait';
      } else if (input.action === 'run') {
        header += ' · run';
        if (typeof input.mode === 'string') header += ` ${excerpt(input.mode)}`;
        else if (context.argsComplete) header += ' sync';
        const label = typeof input.agent === 'string' ? input.agent : input.model;
        if (typeof label === 'string' && label.trim()) header += ` · ${excerpt(label)}`;
      }
      if (!context.argsComplete) header += ' · Preparing…';
      else if (context.executionStarted && context.isPartial) {
        header += input.action === 'wait' ? ' · Waiting…' : ' · Running…';
      }
      const prompt = typeof input.prompt === 'string' ? excerpt(input.prompt, 80) : '';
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
        typeof data['timedOut'] === 'boolean'
          ? (data['runs'] as RunResult[])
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
        } else if (running) summary += '\nWait ended with pending runs';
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
        }
      } else {
        summary = excerpt(raw) || 'No result text';
      }
      if (expanded) {
        const details =
          !isPartial && (run || runs) ? (runs ?? [run!]).map(expandedRun).join('\n\n') : raw;
        const result = new Container();
        result.addChild(processText(plainText(summary), true, (line) => theme.fg(color, line)));
        result.addChild(processText(plainText(details), true));
        return result;
      }
      return processText(plainText(summary), false, (line) => theme.fg(color, line));
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const origin = session;
      let retainedRun: State | undefined;
      try {
        if (params.action === 'wait') {
          if (params.agent !== undefined) throw new Error('agent is only supported for run');
          if (!params.runIds?.length) throw new Error('wait requires runIds');
          const waiting = new Set(params.runIds);
          activeWaits.add(waiting);
          try {
            const output = await wait(params.runIds, params.timeoutMs, signal);
            if (isCurrent(origin)) {
              for (const run of output.runs) {
                if (!terminal.has(run.status)) continue;
                unreportedRuns.delete(run.runId);
                completions.delete(run.runId);
              }
            }
            return {
              content: [{ type: 'text', text: JSON.stringify(output) }],
              details: undefined,
            };
          } finally {
            activeWaits.delete(waiting);
            scheduleCompletions(origin);
          }
        }

        if (signal?.aborted) throw new Error('Run aborted before launch');
        if (!params.prompt?.trim()) throw new Error('run requires a prompt');
        if (params.sessionId !== undefined && !params.sessionId.trim())
          throw new Error('sessionId cannot be empty');
        // Pi's native parser accepts separate values, not --key=value for built-in flags.
        const args = (params.args ?? []).flatMap((arg) => {
          const match = /^(--[^=]+)=(.*)$/s.exec(arg);
          return match ? [match[1]!, match[2]!] : [arg];
        });
        if (params.model !== undefined) {
          if (!params.model.trim()) throw new Error('model cannot be empty');
          if (hasFlag(args, '--model')) {
            throw new Error('Specify model or --model in args, not both');
          }
        }
        for (const arg of args) {
          if (reserved.has(arg)) {
            throw new Error(`Pi manages ${arg}; remove it from args`);
          }
        }
        const cwd = resolve(ctx.cwd ?? process.cwd(), params.cwd ?? '.');
        if (!statSync(cwd).isDirectory()) throw new Error(`Not a directory: ${cwd}`);
        const agent = params.agent === undefined ? undefined : loadAgent(params.agent, cwd);
        const cliModel = hasFlag(args, '--model');
        const model = cliModel ? undefined : (params.model ?? agent?.model);
        const tools =
          agent?.tools &&
          !hasFlag(args, '--tools', '-t', '--no-tools', '-nt', '--no-builtin-tools', '-nbt')
            ? agent.tools
            : undefined;
        // An explicit model:thinking overrides a file's default thinking.
        // The native --thinking argument takes precedence over both.
        const thinking =
          agent?.thinking &&
          !hasFlag(args, '--thinking') &&
          !hasThinkingSuffix(params.model ?? (cliModel ? flagValue(args, '--model') : undefined))
            ? agent.thinking
            : undefined;
        const instructions =
          agent?.instructions && !hasFlag(args, '--system-prompt', '--append-system-prompt')
            ? agent.instructions
            : undefined;
        const sessionId = params.sessionId ?? randomUUID();
        const conflicts =
          params.sessionId === undefined ? undefined : await resumeReferences(cwd, sessionId, args);
        if (signal?.aborted) throw new Error('Run aborted before launch');
        const runId = randomUUID();
        const mode = params.mode ?? 'sync';
        mkdirSync(runsDir, { recursive: true, mode: 0o700 });
        mkdirSync(locksDir, { recursive: true, mode: 0o700 });
        const dir = join(runsDir, runId);
        mkdirSync(dir, { mode: 0o700 });
        const state: State = {
          runId,
          sessionId,
          cwd,
          mode,
          status: 'starting',
          startedAt: new Date().toISOString(),
        };
        saveState(state);
        try {
          admit(cwd, sessionId, runId, conflicts);
        } catch (error) {
          rmSync(dir, { force: true, recursive: true });
          throw error;
        }
        retainedRun = state;
        let spawned: ChildProcess | undefined;
        try {
          writeFileSync(join(dir, 'prompt.txt'), params.prompt, { mode: 0o600 });
          if (instructions)
            writeFileSync(join(dir, 'agent-instructions.md'), instructions, { mode: 0o600 });
          const cli = [
            ...(model ? ['--model', model] : []),
            ...(tools ? ['--tools', tools] : []),
            ...(thinking ? ['--thinking', thinking] : []),
            ...(instructions ? ['--append-system-prompt', join(dir, 'agent-instructions.md')] : []),
            ...args,
            '--print',
            ...(params.sessionId !== undefined
              ? ['--session', sessionId]
              : ['--session-id', sessionId]),
          ];
          const child = spawn(
            '/bin/sh',
            ['-c', shellScript, 'pi-proc', dir, process.env['PI_PROC_BIN'] || 'pi', ...cli],
            { cwd, detached: true, stdio: 'ignore' },
          );
          spawned = child;
          // A private process group lets a parent's exit stop Pi and its tool children.
          // POSIX detached process groups are distinct from pi-proc's detached *mode*.
          if (mode !== 'detached') trackOwnedChild(child, runId);
          children.set(runId, child);
          child.once('close', () => {
            children.delete(runId);
            releaseOwnedChild(child);
            if (visibleRuns.delete(runId)) updateStatus();
            if (mode === 'async') {
              try {
                const completed = inspect(runId); // Persist terminal state before notification.
                queueCompletion(completed, origin);
              } catch (error) {
                console.error(`pi-proc: Could not record completion for ${runId}:`, error);
              }
            }
          });
          if (mode !== 'sync') child.unref();
          await new Promise<void>((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
          });
          if (child.pid === undefined) throw new Error('Pi process started without a PID');
          state.pid = child.pid;
          state.status = 'running';
          saveState(state);
          if (mode === 'async' && isCurrent(origin)) unreportedRuns.add(runId);
          if (mode !== 'sync' && ctx.hasUI && isCurrent(origin)) {
            currentSessionId = ctx.sessionManager.getSessionId();
            statusUi = ctx.ui;
            visibleRuns.set(runId, { sessionId: currentSessionId, detached: mode === 'detached' });
            updateStatus();
          }
        } catch (error) {
          children.delete(runId);
          if (spawned) {
            releaseOwnedChild(spawned);
            if (spawned.pid) {
              try {
                process.kill(-spawned.pid, 'SIGTERM');
              } catch {
                /* Already exited. */
              }
            }
          }
          state.status = 'failed';
          state.error = error instanceof Error ? error.message : String(error);
          state.finishedAt = new Date().toISOString();
          saveState(state);
          throw error;
        }
        const output =
          mode === 'sync'
            ? { action: 'run', ...(await wait([runId], undefined, signal)).runs[0] }
            : { action: 'run', runId, sessionId, status: 'running', mode };
        return { content: [{ type: 'text', text: JSON.stringify(output) }], details: undefined };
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
      }
    },
  });
}
