/* global setTimeout, clearTimeout */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  failed,
  isCount,
  isRecord,
  isThinkingLevel,
  supportsSessionSettings,
  THINKING_LEVELS,
} from './control-protocol.mjs';

/** @typedef {import('./control-protocol.mjs').Control} Control */
/** @typedef {import('./control-protocol.mjs').ControlResult} ControlResult */
/** @typedef {Extract<import('@earendil-works/pi-coding-agent').RpcCommand, {type: 'prompt'|'get_commands'|'clear_queue'|'get_state'|'set_session_name'|'set_thinking_level'|'get_available_thinking_levels'|'set_model'|'compact'|'get_session_stats'}>} WorkerCommand */

// Kept on the exact worker or attachment object, never on a reusable channel name.
export function waitForReply(target, expected, signal, write) {
  const timeout = expected === 'compact' ? 120_000 : 4_000;
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(failed('disconnected'));
    const id = `mirc-control-${randomUUID()}`;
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
function rpc(worker, command, signal) {
  return waitForReply(worker, command.type, signal, (id) => {
    worker.proc.stdin.write(JSON.stringify({ ...command, id }) + '\n');
  });
}

export async function discoverWorkerCommands(worker, reserved) {
  const names = new Set();
  if (!(await worker.verifiedRpc)) return names;
  const reply = await rpc(worker, { type: 'get_commands' }, worker.lifetime.signal);
  if (!reply.ok || !Array.isArray(reply.data?.commands)) return names;
  for (const command of reply.data.commands.slice(0, 1024)) {
    if (
      command?.source !== 'extension' ||
      command.sourceInfo?.source === 'builtin' ||
      typeof command.name !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(command.name) ||
      reserved.has(command.name.toLowerCase())
    )
      continue;
    names.add(command.name);
    if (names.size === 128) break;
  }
  return names;
}

export async function runWorkerSlash(worker, message) {
  worker.prompting++;
  try {
    // Never give Pi permission to queue unhandled slash text as a message.
    const reply = await rpc(worker, { type: 'prompt', message }, worker.lifetime.signal);
    if (!reply.ok) return reply;
    return reply.data?.disposition === 'handled' ? { ok: true } : failed('failed');
  } finally {
    worker.prompting--;
  }
}

function state(data) {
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

export function probeWorkerRpcSupport(executable, args, cwd, signal) {
  // Check alongside spawn, not later against a possibly upgraded executable.
  // The session settings floor also covers prompt replies with a disposition.
  return new Promise((resolve) => {
    execFile(
      executable,
      [...args, '--version'],
      { cwd, signal, timeout: 2_500, killSignal: 'SIGKILL', maxBuffer: 4096 },
      (err, stdout) => resolve(!err && supportsSessionSettings(stdout.trim())),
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
      : failed('failed');
  }
  if (action === 'clearQueue') {
    const reply = await rpc(worker, { type: 'clear_queue' }, signal);
    if (!reply.ok) return reply;
    const { steering, followUp } = reply.data ?? {};
    return Array.isArray(steering) && Array.isArray(followUp)
      ? { ok: true, steering: steering.length, followUp: followUp.length }
      : failed('failed');
  }
  if (action === 'rename') {
    const reply = await rpc(worker, { type: 'set_session_name', name: control.name }, signal);
    return reply.ok ? { ok: true } : reply;
  }
  if (action === 'model' || action === 'thinking') {
    if (!(await worker.verifiedRpc)) return failed('unsupported');
  }
  if (action === 'thinking') {
    const reply = await rpc(worker, { type: 'set_thinking_level', level: control.level }, signal);
    if (!reply.ok) return reply;
  }
  const current = await rpc(worker, { type: 'get_state' }, signal);
  if (!current.ok) return current;
  const snapshot = state(current.data);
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
      return isCount(reply.data?.tokensBefore) ? { ok: true } : failed('failed');
    }
    const reply = await rpc(
      worker,
      { type: 'set_model', provider: control.provider, modelId: control.modelId },
      signal,
    );
    if (!reply.ok) return reply;
    return reply.data?.provider === control.provider && reply.data.id === control.modelId
      ? { ok: true }
      : failed('failed');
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

export function acceptWorkerReply(worker, record) {
  const pending = worker.replies.get(record.id);
  if (!pending || pending.expected !== record.command || typeof record.success !== 'boolean')
    return;
  // Raw data is for local projection only. Provider errors never leave this adapter.
  pending.finish(
    record.success
      ? { ok: true, data: isRecord(record.data) ? record.data : undefined }
      : failed('failed'),
  );
}
