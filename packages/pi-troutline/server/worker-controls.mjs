/* global setTimeout, clearTimeout, AbortController */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { URL } from 'node:url';
import { UI_WAIT_LIMIT } from './worker-ui.mjs';
import {
  failed,
  isCount,
  isRecord,
  isThinkingLevel,
  parseControl,
  sessionReadout,
  supportsWorkerSessionCommands,
  THINKING_LEVELS,
} from './control-protocol.mjs';

/** @typedef {import('./control-protocol.mjs').Control} Control */
/** @typedef {import('./control-protocol.mjs').ControlResult} ControlResult */
/** @typedef {Extract<import('@earendil-works/pi-coding-agent').RpcCommand, {type: 'new_session'|'switch_session'|'fork'|'clone'|'get_entries'|'get_last_assistant_text'|'export_html'|'abort'|'prompt'|'get_commands'|'clear_queue'|'get_state'|'set_session_name'|'set_thinking_level'|'get_available_thinking_levels'|'get_available_models'|'set_model'|'compact'|'get_session_stats'}>} WorkerCommand */

const switches = new Set(['new_session', 'switch_session', 'fork', 'clone']);
const interactiveCommands = new Set([
  'prompt',
  'steer',
  'follow_up',
  'reload',
  ...switches,
  'compact',
  'set_model',
  'set_thinking_level',
]);

export const COMPACT_RPC_TIMEOUT = 180_000;
const EXPORT_BYTE_LIMIT = 32 * 1024 * 1024;

// Kept on the exact worker or attachment object, never on a reusable channel name.
/**
 * @param {number} [timeout]
 * @param {(data: Record<string, unknown> | undefined) => void} [onSuccess]
 * @param {() => void} [onTimeout] Report a browser deadline without retiring this command.
 */
export function waitForReply(target, expected, signal, write, timeout, onSuccess, onTimeout) {
  timeout ??=
    expected === 'new_session'
      ? 20_000
      : expected === 'compact'
        ? 120_000
        : expected === 'prompt'
          ? 11_000
          : 4_000;
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(failed('disconnected'));
    const id = `troutline-control-${randomUUID()}`;
    const interactive = !!target.ui && interactiveCommands.has(expected);
    const hardDeadline = performance.now() + UI_WAIT_LIMIT + timeout;
    let timer,
      held,
      expired = false;
    let reportWait = expected === 'new_session' && !!target.updateNewSessionWait;
    const noticeTimers = [];
    let noticeShown = false;
    function clearNotices() {
      for (const notice of noticeTimers.splice(0)) clearTimeout(notice);
      if (noticeShown) target.updateNewSessionWait(undefined);
      noticeShown = false;
    }
    function silenceWait() {
      reportWait = false;
      clearNotices();
    }
    function finish(result) {
      target.replies.delete(id);
      clearTimeout(timer);
      clearNotices();
      signal.removeEventListener('abort', abort);
      if (interactive) target.updateDialogScope();
      resolve(result);
      // Run before the parser consumes another record from the same chunk.
      if (result.ok) onSuccess?.(result.data);
    }
    function updateDeadline() {
      const waiting = interactive && target.ui.waiting;
      if (!Number.isFinite(timeout) || held === waiting || expired) return;
      held = waiting;
      clearTimeout(timer);
      clearNotices();
      // Pausing for a worker dialog does not establish which RPC caused it.
      const now = performance.now();
      const left = hardDeadline - now;
      const duration = held ? left : Math.min(left, timeout);
      timer = setTimeout(() => {
        expired = true;
        if (onTimeout) onTimeout();
        else finish(failed('timeout'));
      }, duration);
      if (held || !reportWait) return;
      for (const seconds of [5, 10, 15]) {
        if (seconds * 1000 >= duration) break;
        noticeTimers.push(
          setTimeout(() => {
            if (performance.now() - now >= duration) return;
            noticeShown = true;
            target.updateNewSessionWait(seconds);
          }, seconds * 1000),
        );
      }
    }
    const abort = () => finish(failed('disconnected'));
    target.replies.set(id, { expected, signal, finish, interactive, updateDeadline, silenceWait });
    signal.addEventListener('abort', abort, { once: true });
    if (interactive) target.updateDialogScope();
    updateDeadline();
    try {
      write(id);
    } catch {
      finish(failed('disconnected'));
    }
  });
}

export function disconnectControls(target) {
  target?.control?.abort();
}

/**
 * @param {WorkerCommand} command
 * @param {{onSuccess?: (data: Record<string, unknown> | undefined) => void, timeout?: number, jsonlExport?: boolean, onTimeout?: () => void}} [options]
 */
export async function rpc(
  worker,
  command,
  signal = worker.lifetime.signal,
  { onSuccess, timeout, jsonlExport, onTimeout } = {},
) {
  // Compact replies follow completion. Image prompts can take longer to acknowledge.
  if (command.type === 'compact') timeout ??= COMPACT_RPC_TIMEOUT;
  if (command.type === 'prompt' && command.images?.length) timeout ??= 20_000;
  const { type } = command;
  const reply = await waitForReply(
    worker,
    type,
    signal,
    (id) => {
      if (jsonlExport && type === 'get_entries') worker.replies.get(id).jsonlExport = true;
      worker.proc.stdin.write(JSON.stringify({ ...command, id }) + '\n');
    },
    timeout,
    onSuccess,
    onTimeout,
  );
  if (!type.startsWith('get_') && ['timeout', 'disconnected'].includes(reply.error)) {
    // A late mutation can still run after a later get_state reported idle.
    worker.unconfirmedMutation = true;
    worker.updateDialogScope();
  }
  return reply;
}

// Only overflow recovery queues into the imminent retry without starting a new turn.
export function writeWorkerText(
  worker,
  message,
  mode,
  { retry = false, rowId, timeout, onSuccess, onTimeout } = {},
) {
  const type = retry ? (mode === 'followUp' ? 'follow_up' : 'steer') : 'prompt';
  return waitForReply(
    worker,
    type,
    worker.lifetime.signal,
    (id) => {
      Object.assign(worker.replies.get(id), { textWrite: true, rowId });
      worker.activityEpoch++;
      const failedWrite = (err) => {
        if (err)
          worker.stopWorker('prompt write failed: ' + (err.code || 'unknown error code'), {
            promptWriteFailed: true,
          });
      };
      try {
        worker.proc.stdin.write(
          JSON.stringify({ type, id, message, ...(!retry && { streamingBehavior: mode }) }) + '\n',
          failedWrite,
        );
      } catch (err) {
        failedWrite(err);
      }
    },
    timeout,
    onSuccess,
    onTimeout,
  );
}

function unconfirmedReply(worker) {
  worker.unconfirmedMutation = true;
  return failed('failed');
}

export function workerReadout(data) {
  return sessionReadout(data?.model?.provider, data?.model?.id, data?.thinkingLevel);
}

function matchesWorkerSession(worker, data) {
  return data?.sessionId === worker.sessionId && data?.sessionFile === worker.sessionFile;
}

async function confirmsWorkerModel(worker, readout) {
  const state = await rpc(worker, { type: 'get_state' });
  if (!state.ok || !matchesWorkerSession(worker, state.data)) return false;
  const live = workerReadout(state.data);
  return !!live && live.provider === readout.provider && live.modelId === readout.modelId;
}

async function readWorkerState(
  worker,
  signal = worker.lifetime.signal,
  request = ++worker.readoutRequest,
) {
  const reply = await rpc(worker, { type: 'get_state' }, signal);
  if (request === worker.readoutRequest && !signal.aborted) {
    const next = reply.ok ? workerReadout(reply.data) : null;
    const prior = worker.readout;
    if (
      next &&
      prior?.contextUsage &&
      next.provider === prior.provider &&
      next.modelId === prior.modelId &&
      matchesWorkerSession(worker, reply.data)
    )
      next.contextUsage = prior.contextUsage;
    worker.updateReadout(next);
  }
  return reply;
}

export async function refreshWorkerReadout(worker, refresh = 'state') {
  if (refresh !== 'turn') {
    worker.pendingTurnReadout = false;
    return sampleWorkerReadout(worker, refresh);
  }
  worker.pendingTurnReadout = true;
  if (worker.samplingTurnReadout) return;
  worker.samplingTurnReadout = true;
  try {
    // Coalesce in-run observations only; a model or session refresh must not wait for them.
    while (worker.pendingTurnReadout && !worker.lifetime.signal.aborted) {
      worker.pendingTurnReadout = false;
      await sampleWorkerReadout(worker, 'turn');
    }
  } finally {
    worker.samplingTurnReadout = false;
  }
}

async function sampleWorkerReadout(worker, refresh) {
  const {
    view,
    lifetime: { signal },
  } = worker;
  if (signal.aborted) return;
  const inTurn = refresh === 'turn';
  // An in-run sample can use the current request fence, but must not advance it.
  const request = inTurn ? worker.readoutRequest : ++worker.readoutRequest;
  if (worker.control) {
    // Pi can emit events while a control still needs to send another RPC.
    if (refresh === 'state' || !worker.pendingReadout || worker.pendingReadout === 'turn')
      worker.pendingReadout = refresh;
    return;
  }
  const current = () =>
    !signal.aborted && worker.view === view && worker.readoutRequest === request;
  if (refresh === 'state') {
    const state = await readWorkerState(worker, signal, request);
    if (!state.ok || !matchesWorkerSession(worker, state.data)) return;
  } else if (inTurn) {
    const known = worker.readout;
    if (!known || !(await confirmsWorkerModel(worker, known)) || worker.readout !== known) return;
  }
  const readout = worker.readout;
  if (!current() || !readout) return;
  if (worker.control) {
    if (!worker.pendingReadout || worker.pendingReadout === 'turn')
      worker.pendingReadout = inTurn ? 'turn' : 'context';
    return;
  }
  function canPublish() {
    if (!current() || worker.readout !== readout) return false;
    if (inTurn && worker.control) {
      worker.pendingReadout ??= 'turn';
      return false;
    }
    return true;
  }
  const stats = await rpc(worker, { type: 'get_session_stats' });
  if (!canPublish()) return;
  if (inTurn) {
    // Stats don't identify the model, and Pi can switch it without a wire event.
    const modelMatches = await confirmsWorkerModel(worker, readout);
    if (!canPublish() || !modelMatches) return;
  }
  const { provider, modelId, level } = readout;
  const contextUsage =
    stats.ok && matchesWorkerSession(worker, stats.data) ? stats.data.contextUsage : undefined;
  worker.updateReadout(sessionReadout(provider, modelId, level, contextUsage));
}

const SIMPLE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CONFLICT_SUFFIX = /:[1-9][0-9]*$/;

export async function discoverWorkerCommands(worker, reserved) {
  const commands = new Map();
  const reply = await rpc(worker, { type: 'get_commands' }, worker.lifetime.signal);
  if (!reply.ok || !Array.isArray(reply.data?.commands)) return commands;
  const entries = reply.data.commands.slice(0, 1024);
  // An extension wins even if the board cannot offer it. A prompt template
  // with a colon is not eligible and must not hide a valid skill invocation.
  const registered = new Set(entries.filter((c) => c?.source === 'extension').map((c) => c.name));
  const seen = new Set();
  for (const command of entries) {
    const { name, source: kind, sourceInfo } = command ?? {};
    if (typeof name !== 'string' || name.length > 70 || seen.has(name)) continue;
    if (kind === 'extension') {
      if (!SIMPLE_NAME.test(name.replace(CONFLICT_SUFFIX, ''))) continue;
    } else if (kind === 'prompt') {
      if (registered.has(name) || !SIMPLE_NAME.test(name)) continue;
    } else if (kind === 'skill') {
      if (registered.has(name) || !name.startsWith('skill:') || !SIMPLE_NAME.test(name.slice(6)))
        continue;
    } else continue;
    seen.add(name);
    if (
      sourceInfo?.source === 'builtin' ||
      reserved.has(name.toLowerCase().replace(CONFLICT_SUFFIX, ''))
    )
      continue;
    const path = sourceInfo?.path;
    if (kind === 'skill' && (typeof path !== 'string' || !isAbsolute(path))) continue;
    commands.set(name, kind === 'skill' ? { kind, path } : { kind });
    if (commands.size === 128) break;
  }
  return commands;
}

export async function checkWorkerSlashIdle(worker) {
  const reply = await readWorkerState(worker);
  if (!reply.ok) return reply;
  const snapshot = workerState(reply.data);
  if (!snapshot) return failed('failed');
  return snapshot.busy || snapshot.compacting || snapshot.pending ? failed('busy') : { ok: true };
}

export async function runWorkerSlash(worker, command, message) {
  if (command.kind === 'skill') {
    // Pi otherwise submits literal input when its cached skill file cannot be read.
    // The file can still change after this check; Pi offers no atomic command-only RPC.
    try {
      if (!statSync(command.path).isFile()) return { ok: false, error: 'slash-skill' };
      accessSync(command.path, constants.R_OK);
    } catch {
      return { ok: false, error: 'slash-skill' };
    }
  }
  // Never give Pi permission to queue unhandled slash text as a message.
  const reply = await rpc(worker, { type: 'prompt', message });
  if (!reply.ok) return reply;
  if (reply.data?.disposition === 'handled') return { ok: true };
  if (command.kind !== 'extension' && reply.data?.disposition === 'started') {
    return { ok: true, disposition: 'started' };
  }
  return unconfirmedReply(worker);
}

export function workerState(data) {
  if (
    typeof data?.isStreaming !== 'boolean' ||
    typeof data.isCompacting !== 'boolean' ||
    !isThinkingLevel(data.thinkingLevel) ||
    !isCount(data.pendingMessageCount)
  )
    return;
  return {
    busy: data.isStreaming,
    compacting: data.isCompacting,
    level: data.thinkingLevel,
    pending: data.pendingMessageCount,
  };
}

export function probeWorkerRpcSupport(executable, entryArgs, cwd, signal, ownChild) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve('failed');
    const cancellation = new AbortController();
    const probe = ownChild(
      execFile(
        executable,
        [...entryArgs, '--version'],
        {
          cwd,
          signal: cancellation.signal,
          timeout: 2_500,
          killSignal: 'SIGKILL',
          maxBuffer: 4096,
        },
        (err, stdout) => {
          // This version floor also covers prompt replies with a disposition.
          if (!err) {
            const version = stdout.trim();
            return resolve(supportsWorkerSessionCommands(version) ? 'supported' : 'unsupported');
          }
          if (err.killed && err.signal === 'SIGKILL') return resolve('timeout');
          // EAGAIN is a temporary spawn failure; 75 is EX_TEMPFAIL.
          if (err.code === 'EAGAIN' || err.code === 75) return resolve('temporary failure');
          resolve(['ENOENT', 'EACCES', 'ENOEXEC'].includes(err.code) ? err.code : 'failed');
        },
      ),
    );
    // Aborting a failed spawn before its error event can signal the entire process group.
    if (probe.pid !== undefined) {
      const abort = () => cancellation.abort();
      signal.addEventListener('abort', abort, { once: true });
      probe.once('close', () => signal.removeEventListener('abort', abort));
    }
  });
}

function idleControlConflict(worker, snapshot) {
  if (worker.ui.waiting) return failed('needs-reply');
  if (snapshot.busy || snapshot.compacting || snapshot.pending || worker.prompting)
    return failed('busy');
}

async function setWorkerModel(worker, { provider, modelId }, signal) {
  // Don't let a stats reply for the previous model publish during the switch.
  worker.readoutRequest++;
  if (worker.readout?.contextUsage) {
    const prior = worker.readout;
    worker.updateReadout(sessionReadout(prior.provider, prior.modelId, prior.level));
  }
  const reply = await rpc(worker, { type: 'set_model', provider, modelId }, signal);
  // set_model returns a model, not the effective thinking level after switching.
  void refreshWorkerReadout(worker);
  if (!reply.ok) return reply;
  if (reply.data?.provider !== provider || reply.data.id !== modelId)
    return unconfirmedReply(worker);
  // Returning to the same model must not revive offers from before the switch.
  worker.sessionChoices?.delete('model');
  worker.sessionChoices?.delete('thinking');
  return { ok: true };
}

async function setWorkerThinking(worker, level, signal, verifySession) {
  const reply = await rpc(worker, { type: 'set_thinking_level', level }, signal);
  if (!reply.ok) return reply;
  const state = await readWorkerState(worker, signal);
  const snapshot = state.ok && workerState(state.data);
  if (verifySession && (!snapshot || !matchesWorkerSession(worker, state.data)))
    return failed('unknown');
  return snapshot ? { ok: true, level: snapshot.level } : state.ok ? failed('failed') : state;
}

export async function runWorkerSettingsPicker(worker, { action, picker }, signal, stillCurrent) {
  const { choice, generation } = picker;
  const model = action === 'model';
  if (!worker.sessionSettings) return failed('unsupported');
  if (!stillCurrent()) return failed('stale');
  if (worker.unconfirmedMutation) return failed('settings-unconfirmed');
  if (worker.ui.waiting) return failed('needs-reply');

  worker.sessionChoices ??= new Map();
  const offer = worker.sessionChoices.get(action);
  const offeredChoice = offer?.choices.get(choice);
  const validOffer = () =>
    offeredChoice &&
    offer.view === worker.view &&
    offer.generation === generation &&
    offer.sessionId === worker.sessionId &&
    offer.sessionFile === worker.sessionFile &&
    performance.now() < offer.expires;
  if (choice !== undefined && !validOffer()) return failed('stale');
  if (choice === undefined) worker.sessionChoices.delete(action);

  const epoch = worker.activityEpoch;
  const before = await rpc(worker, { type: 'get_state' }, signal);
  if (!stillCurrent()) return failed('stale');
  const snapshot = before.ok && workerState(before.data);
  const readout = snapshot && workerReadout(before.data);
  if (!readout) return failed('settings-read');
  if (!worker.sessionId || !worker.sessionFile || !matchesWorkerSession(worker, before.data))
    return failed(offeredChoice ? 'stale' : 'settings-read');
  const modelKey = ({ provider, modelId }) => `${provider}/${modelId}`;
  const currentModel = modelKey(readout);
  if (offeredChoice && offer.model !== currentModel) return failed('stale');
  const conflict = () => {
    if (worker.unconfirmedMutation) return failed('settings-unconfirmed');
    if (worker.ui.waiting) return failed('needs-reply');
    if (model) {
      if (
        worker.activityEpoch !== epoch ||
        worker.activity !== 'idle' ||
        worker.compacting ||
        worker.reservation ||
        worker.deferred?.inFlight ||
        worker.deferred?.messages.length
      )
        return failed('busy');
      return idleControlConflict(worker, snapshot);
    }
  };
  const blocked = conflict();
  if (blocked) return blocked;

  if (offeredChoice) {
    if (!model) {
      const allowed = await rpc(worker, { type: 'get_available_thinking_levels' }, signal);
      if (!stillCurrent()) return failed('stale');
      const levels = thinkingLevels(allowed.data?.levels);
      if (!allowed.ok || !levels) return failed('settings-read');
      if (!levels.includes(offeredChoice.control.level)) return failed('stale');
      const latest = await rpc(worker, { type: 'get_state' }, signal);
      if (!stillCurrent()) return failed('stale');
      const live = latest.ok && workerState(latest.data) && workerReadout(latest.data);
      if (!live) return failed('settings-read');
      if (!matchesWorkerSession(worker, latest.data) || modelKey(live) !== currentModel)
        return failed('stale');
    }
    const blocked = conflict();
    if (blocked) return blocked;
    if (!validOffer() || !stillCurrent()) return failed('stale');
    worker.sessionChoices.delete(action);
    // Pi checks the exact provider/model ID against its available snapshot on set_model.
    const control = offeredChoice.control;
    const result = model
      ? await setWorkerModel(worker, control, signal)
      : await setWorkerThinking(worker, control.level, signal, true);
    return !stillCurrent() || worker.unconfirmedMutation ? failed('unknown') : result;
  }

  const available = await rpc(
    worker,
    {
      type: model ? 'get_available_models' : 'get_available_thinking_levels',
    },
    signal,
  );
  if (!stillCurrent()) return failed('stale');
  const blockedAfterRead = conflict();
  if (blockedAfterRead) return blockedAfterRead;
  const entries = model ? available.data?.models : thinkingLevels(available.data?.levels);
  if (!available.ok || !Array.isArray(entries)) return failed('settings-read');
  const choices = new Map();
  const labels = new Set();
  for (const entry of entries) {
    const control = parseControl(
      model ? { action, provider: entry?.provider, modelId: entry?.id } : { action, level: entry },
    );
    if (!control) continue;
    const label = model ? modelKey(control) : control.level;
    if (labels.has(label)) continue;
    labels.add(label);
    choices.set(randomUUID(), {
      control,
      label,
      current: label === (model ? currentModel : readout.level),
    });
  }
  if (!choices.size) return failed('settings-empty');
  worker.sessionChoices.set(action, {
    choices,
    view: worker.view,
    generation,
    sessionId: worker.sessionId,
    sessionFile: worker.sessionFile,
    model: currentModel,
    expires: performance.now() + 120_000,
  });
  return {
    ok: true,
    choices: Array.from(choices, ([value, { label, current }]) => ({ value, label, current })),
  };
}

function thinkingLevels(levels) {
  if (
    Array.isArray(levels) &&
    levels.length <= THINKING_LEVELS.length &&
    levels.every(isThinkingLevel)
  )
    return [...new Set(levels)];
}

/** @param {Control} control @returns {Promise<ControlResult>} */
export async function runWorkerControl(worker, control, signal, admitCompact, onTimeout) {
  const { action } = control;
  if (action === 'steer' || action === 'followUp') {
    // Dedicated RPC steer/follow_up can leave an idle queue stranded. Prompt
    // with a delivery mode atomically lets Pi queue or start an idle turn.
    const reply = await writeWorkerText(worker, control.text, action, { onTimeout });
    if (!reply.ok) return reply;
    const disposition = reply.data?.disposition;
    return disposition === 'queued' || disposition === 'started' || disposition === 'handled'
      ? { ok: true, disposition }
      : unconfirmedReply(worker);
  }
  if (action === 'clearQueue') {
    const reply = await rpc(worker, { type: 'clear_queue' }, signal);
    if (!reply.ok) return reply;
    const { steering, followUp } = reply.data ?? {};
    return Array.isArray(steering) && Array.isArray(followUp)
      ? { ok: true, steering: steering.length, followUp: followUp.length }
      : unconfirmedReply(worker);
  }
  if (action === 'rename') {
    const reply = await rpc(worker, { type: 'set_session_name', name: control.name }, signal);
    return reply.ok ? { ok: true } : reply;
  }
  if ((action === 'model' || action === 'thinking') && !worker.sessionSettings)
    return failed('unsupported');
  if (action === 'thinking') return setWorkerThinking(worker, control.level, signal);
  const epoch = worker.activityEpoch;
  const current = admitCompact
    ? await rpc(worker, { type: 'get_state' }, signal)
    : await readWorkerState(worker, signal);
  const snapshot = workerState(current.data);
  if (action === 'compact' && current.ok && !matchesWorkerSession(worker, current.data))
    return failed('unverified');
  if (action === 'compact' && current.ok && epoch !== worker.activityEpoch) return failed('busy');
  if (admitCompact) {
    // The shared owner rechecks its reservation and exact session after the live read.
    const blocked = admitCompact(current, snapshot);
    if (blocked) return failed(blocked);
  } else {
    if (!current.ok) return current;
    if (!snapshot) return failed('failed');
    if (action === 'model' || action === 'compact') {
      const blocked = idleControlConflict(worker, snapshot);
      if (blocked) return blocked;
    }
  }
  if (action === 'model') return setWorkerModel(worker, control, signal);
  if (action === 'compact') {
    // Pi starts manual compact by aborting. There is no atomic idle-only RPC.
    const reply = await rpc(worker, { type: 'compact' }, signal, { onTimeout });
    if (reply.ok) {
      if (isCount(reply.data?.tokensBefore)) return { ok: true };
      const malformed = unconfirmedReply(worker);
      return admitCompact ? failed('unknown') : malformed;
    }
    return admitCompact && reply.error !== 'failed' ? failed('unknown') : reply;
  }
  const counts = await readWorkerCounts(worker, { signal });
  if (!counts.ok) return counts;
  const available = await rpc(worker, { type: 'get_available_thinking_levels' }, signal);
  if (!available.ok && available.error !== 'failed') return available;
  const levels = thinkingLevels(available.data?.levels);
  if (available.ok && !levels?.length) return failed('failed');
  return {
    ...snapshot,
    ...counts,
    levels: available.ok ? levels : null,
  };
}

export async function readWorkerCounts(worker, { signal, expectedSession } = {}) {
  const stats = await rpc(worker, { type: 'get_session_stats' }, signal);
  if (!stats.ok) return stats;
  if (expectedSession && !matchesWorkerSession(expectedSession, stats.data))
    return failed('failed');
  const { totalMessages: messages, toolCalls, tokens } = stats.data ?? {};
  if (!isCount(messages) || !isCount(toolCalls) || !isCount(tokens?.total)) return failed('failed');
  return { ok: true, messages, toolCalls, tokens: tokens.total };
}

// Pi's get_entries includes abandoned branches. Follow only the active leaf's parents.
async function readActiveBranch(worker, signal, { since, jsonlExport } = {}) {
  const reply = await rpc(worker, { type: 'get_entries', ...(since && { since }) }, signal, {
    jsonlExport,
  });
  if (!reply.ok) return reply;
  const { entries, leafId } = reply.data ?? {};
  if (!Array.isArray(entries) || !(leafId === null || typeof leafId === 'string'))
    return failed('failed');
  if (since) return { ok: true, leafId };
  const byId = new Map();
  for (const entry of entries) {
    if (typeof entry?.id !== 'string' || byId.has(entry.id)) return failed('failed');
    byId.set(entry.id, entry);
  }
  const branch = [];
  for (let id = leafId; id !== null; ) {
    const entry = byId.get(id);
    if (!entry) return failed('failed');
    byId.delete(id);
    branch.push(entry);
    id = entry.parentId;
  }
  return { ok: true, leafId, branch };
}

export async function readForkPoints(worker, signal, since) {
  const result = await readActiveBranch(worker, signal, { since });
  if (!result.ok || since) return result;
  const { leafId, branch } = result;
  const points = [];
  for (const entry of branch) {
    if (entry.type === 'message' && entry.message?.role === 'user') {
      const { content } = entry.message;
      const text =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content
                .filter((part) => part?.type === 'text' && typeof part.text === 'string')
                .map((part) => part.text)
                .join('')
            : '';
      points.push({
        entryId: entry.id,
        label: text.trim().slice(0, 180) || '(No text in this user message)',
      });
      if (points.length === 64) break;
    }
  }
  return { ok: true, leafId, points };
}

// Pin the exact bundled code before passing anything to Pi's loader. Pi
// reopens the staged file on reload and on session replacement, not the repo.
export function stageWorkerReloader() {
  const sha256 = 'eba6dc114eb8e0bb22116de167ad131b74eaec29a81a776702e3b1c8ee601018';
  let dir;
  const cleanup = () => {
    if (!dir) return;
    try {
      rmSync(dir, { force: true, recursive: true });
    } catch {
      // A private temporary directory that cannot be removed does not stop the board.
    }
  };
  try {
    const source = readFileSync(new URL('./reload-worker.mjs', import.meta.url));
    if (createHash('sha256').update(source).digest('hex') !== sha256) return;
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'troutline-reload-'));
    const extension = join(dir, 'worker.mjs');
    writeFileSync(extension, source, { mode: 0o600, flag: 'wx' });
    return {
      extension,
      token: randomUUID(),
      matches: () => {
        try {
          const stat = lstatSync(extension);
          return (
            realpathSync(dir) === dir &&
            stat.isFile() &&
            stat.nlink === 1 &&
            stat.size === source.length &&
            readFileSync(extension).equals(source)
          );
        } catch {
          return false;
        }
      },
      cleanup,
    };
  } catch {
    cleanup();
  }
}

export function bindWorkerReloader(worker, token, changed) {
  const pipe = worker.proc.stdio[4];
  const ready = (next) => {
    if (worker.reloadReady === next) return;
    worker.reloadReady = next;
    changed();
  };
  pipe.on('error', () => pipe.destroy());
  pipe.on('close', () => ready(false));
  createInterface({ input: pipe }).on('line', (line) => {
    let record;
    try {
      if (line.length > 256) return;
      record = JSON.parse(line);
    } catch {
      return;
    }
    if (record?.token !== token) return;
    if (typeof record.ready === 'boolean') ready(record.ready);
    const pending = worker.replies.get(record.id);
    if (pending?.expected !== 'reload') return;
    switch (record.outcome) {
      case 'done':
        pending.finish({ ok: true });
        break;
      case 'busy':
      case 'unavailable':
      case 'failed':
        pending.finish(failed(record.outcome));
        break;
    }
  });
}

export async function runWorkerReload(worker, signal) {
  if (!worker.reloadReady || !worker.reloader?.matches() || !worker.proc.stdio[4]?.writable)
    return failed('unavailable');
  return waitForReply(worker, 'reload', signal, (id) => worker.proc.stdio[4].write(id + '\n'));
}

export async function readAssistantText(worker, signal) {
  const reply = await rpc(worker, { type: 'get_last_assistant_text' }, signal);
  if (!reply.ok) return reply;
  const { text } = reply.data ?? {};
  if (text === null || (typeof text === 'string' && !text.trim()))
    return failed('No assistant text in this Pi conversation.');
  if (typeof text !== 'string') return failed('failed');
  if (Buffer.byteLength(text) > 512 * 1024)
    return failed('The assistant text is too large to copy here.');
  return { ok: true, copyText: text };
}

export async function readJsonlExport(worker, signal) {
  const { sessionId, sessionCwd } = worker;
  const result = await readActiveBranch(worker, signal, { jsonlExport: true });
  if (!result.ok) return result;

  // Match Pi's native v3 export: a fresh header, then every active entry in path order.
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd: sessionCwd,
    }),
  ];
  let bytes = Buffer.byteLength(lines[0]) + 1;
  let parentId = null;
  for (const entry of result.branch.reverse()) {
    const line = JSON.stringify({ ...entry, parentId });
    bytes += Buffer.byteLength(line) + 1;
    if (bytes > EXPORT_BYTE_LIMIT) return failed('The JSONL export is larger than 32 MiB.');
    lines.push(line);
    parentId = entry.id;
  }
  return { ok: true, download: Buffer.from(lines.join('\n') + '\n') };
}

export async function readHtmlExport(worker, signal) {
  const dir = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'troutline-export-'));
  const outputPath = join(dir, 'session.html');
  try {
    const initial = await fs.open(outputPath, 'wx', 0o600);
    const identity = await initial.stat().finally(() => initial.close());
    const reply = await rpc(worker, { type: 'export_html', outputPath }, signal);
    if (!reply.ok) return reply;
    if (reply.data?.path !== outputPath || (await fs.realpath(dir)) !== dir)
      return failed('failed');
    const file = await fs.open(
      outputPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.dev !== identity.dev ||
        stat.ino !== identity.ino ||
        !stat.size
      )
        return failed('failed');
      if (stat.size > EXPORT_BYTE_LIMIT) return failed('The HTML export is larger than 32 MiB.');
      const download = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(download, 0, download.length, 0);
      if (bytesRead !== download.length || (await file.stat()).size !== stat.size)
        return failed('failed');
      return { ok: true, download };
    } finally {
      await file.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function acceptWorkerReply(worker, record, heldEventCount) {
  const pending = worker.replies.get(record.id);
  if (!pending || pending.expected !== record.command) return;
  if (
    switches.has(record.command) &&
    (record.success !== true ||
      !isRecord(record.data) ||
      (record.command === 'fork' && record.data.cancelled === false
        ? Object.keys(record.data).length !== 2 || typeof record.data.text !== 'string'
        : Object.keys(record.data).length !== 1) ||
      typeof record.data.cancelled !== 'boolean' ||
      Object.keys(record).length !== 5)
  ) {
    pending.finish(failed('failed'));
    return;
  }
  if (typeof record.success !== 'boolean') return;
  if (
    pending.textWrite &&
    record.success &&
    !['started', 'queued', 'handled'].includes(record.data?.disposition)
  )
    return;
  // Raw data is for local projection only. Provider errors never leave this adapter.
  if (!record.success) return pending.finish(failed('failed'));
  const reply = { ok: true, data: isRecord(record.data) ? record.data : undefined };
  if (heldEventCount !== undefined) reply.heldEventCount = heldEventCount;
  pending.finish(reply);
}
