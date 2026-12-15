/* global setTimeout, clearTimeout */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import {
  failed,
  isCount,
  isRecord,
  isThinkingLevel,
  sessionReadout,
  supportsSessionSettings,
  THINKING_LEVELS,
} from './control-protocol.mjs';

/** @typedef {import('./control-protocol.mjs').Control} Control */
/** @typedef {import('./control-protocol.mjs').ControlResult} ControlResult */
/** @typedef {Extract<import('@earendil-works/pi-coding-agent').RpcCommand, {type: 'new_session'|'abort'|'prompt'|'get_commands'|'clear_queue'|'get_state'|'set_session_name'|'set_thinking_level'|'get_available_thinking_levels'|'set_model'|'compact'|'get_session_stats'}>} WorkerCommand */

// Kept on the exact worker or attachment object, never on a reusable channel name.
export function waitForReply(target, expected, signal, write) {
  const timeout = expected === 'compact' ? 120_000 : 4_000;
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(failed('disconnected'));
    const id = `troutline-control-${randomUUID()}`;
    function finish(result) {
      target.replies.delete(id);
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolve(result);
    }
    const abort = () => finish(failed('disconnected'));
    const timer = setTimeout(() => finish(failed('timeout')), timeout);
    target.replies.set(id, { expected, finish });
    signal.addEventListener('abort', abort, { once: true });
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

/** @param {WorkerCommand} command */
export async function rpc(worker, command, signal = worker.lifetime.signal) {
  const reply = await waitForReply(worker, command.type, signal, (id) => {
    worker.proc.stdin.write(JSON.stringify({ ...command, id }) + '\n');
  });
  if (!command.type.startsWith('get_') && ['timeout', 'disconnected'].includes(reply.error)) {
    // A late mutation can still run after a later get_state reported idle.
    worker.unconfirmedMutation = true;
  }
  return reply;
}

function unconfirmedReply(worker) {
  worker.unconfirmedMutation = true;
  return failed('failed');
}

export function workerReadout(data) {
  return sessionReadout(data?.model?.provider, data?.model?.id, data?.thinkingLevel);
}

export async function readWorkerState(worker, signal = worker.lifetime.signal) {
  const request = ++worker.readoutRequest;
  const reply = await rpc(worker, { type: 'get_state' }, signal);
  if (request === worker.readoutRequest && !signal.aborted) {
    worker.updateReadout(reply.ok ? workerReadout(reply.data) : null);
  }
  return reply;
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
    ownChild(
      execFile(
        executable,
        [...entryArgs, '--version'],
        { cwd, signal, timeout: 2_500, killSignal: 'SIGKILL', maxBuffer: 4096 },
        (err, stdout) => {
          // This version floor also covers prompt replies with a disposition.
          if (!err) {
            const version = stdout.trim();
            if (/^1\.9\.\d+$/.test(version)) return resolve('native-new');
            return resolve(supportsSessionSettings(version) ? 'supported' : 'unsupported');
          }
          if (err.killed && err.signal === 'SIGKILL') return resolve('timeout');
          // EAGAIN is a temporary spawn failure; 75 is EX_TEMPFAIL.
          if (err.code === 'EAGAIN' || err.code === 75) return resolve('temporary failure');
          resolve('failed');
        },
      ),
    );
  });
}

/** @param {Control} control @returns {Promise<ControlResult>} */
export async function runWorkerControl(worker, control, signal) {
  const { action } = control;
  if (action === 'steer' || action === 'followUp') {
    // Dedicated RPC steer/follow_up can leave an idle queue stranded. Prompt
    // with a delivery mode atomically lets Pi queue or start an idle turn.
    const reply = await rpc(
      worker,
      { type: 'prompt', message: control.text, streamingBehavior: action },
      signal,
    );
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
  if (action === 'thinking') {
    const reply = await rpc(worker, { type: 'set_thinking_level', level: control.level }, signal);
    if (!reply.ok) return reply;
  }
  const current = await readWorkerState(worker, signal);
  if (!current.ok) return current;
  const snapshot = workerState(current.data);
  if (!snapshot) return failed('failed');
  if (action === 'thinking') return { ok: true, level: snapshot.level };
  if (action === 'model' || action === 'compact') {
    // Pi's manual compact starts by aborting. Don't dispatch it during a run,
    // maintenance, queued work, or while a normal prompt is awaiting preflight.
    if (snapshot.busy || snapshot.compacting || snapshot.pending || worker.prompting)
      return failed('busy');
    if (action === 'compact') {
      const reply = await rpc(worker, { type: 'compact' }, signal);
      if (!reply.ok) return reply;
      return isCount(reply.data?.tokensBefore) ? { ok: true } : unconfirmedReply(worker);
    }
    const reply = await rpc(
      worker,
      { type: 'set_model', provider: control.provider, modelId: control.modelId },
      signal,
    );
    if (!reply.ok) return reply;
    if (reply.data?.provider !== control.provider || reply.data.id !== control.modelId)
      return unconfirmedReply(worker);
    // set_model returns a model, not the effective thinking level after switching.
    void readWorkerState(worker);
    return { ok: true };
  }
  const stats = await rpc(worker, { type: 'get_session_stats' }, signal);
  if (!stats.ok) return stats;
  const { totalMessages: messages, toolCalls, tokens } = stats.data ?? {};
  if (!isCount(messages) || !isCount(toolCalls) || !isCount(tokens?.total)) return failed('failed');
  const available = await rpc(worker, { type: 'get_available_thinking_levels' }, signal);
  if (!available.ok && available.error !== 'failed') return available;
  const levels = available.data?.levels;
  if (
    available.ok &&
    (!Array.isArray(levels) ||
      !levels.length ||
      levels.length > THINKING_LEVELS.length ||
      !levels.every(isThinkingLevel))
  )
    return failed('failed');
  return {
    ok: true,
    ...snapshot,
    messages,
    toolCalls,
    tokens: tokens.total,
    levels: available.ok ? [...new Set(levels)] : null,
  };
}

export function acceptWorkerReply(worker, record, heldEventCount) {
  const pending = worker.replies.get(record.id);
  if (!pending || pending.expected !== record.command) return;
  if (
    record.command === 'new_session' &&
    (record.success !== true ||
      !isRecord(record.data) ||
      Object.keys(record.data).length !== 1 ||
      typeof record.data.cancelled !== 'boolean' ||
      Object.keys(record).length !== 5)
  ) {
    pending.finish(failed('failed'));
    return;
  }
  if (typeof record.success !== 'boolean') return;
  // Raw data is for local projection only. Provider errors never leave this adapter.
  if (!record.success) return pending.finish(failed('failed'));
  const reply = { ok: true, data: isRecord(record.data) ? record.data : undefined };
  if (heldEventCount !== undefined) reply.heldEventCount = heldEventCount;
  pending.finish(reply);
}
