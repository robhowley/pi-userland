/* global process, console, setTimeout, clearTimeout, setInterval, clearInterval, URL, AbortController */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  CONTROL_PROTOCOL,
  isCount,
  isPlainPrompt,
  parseAttachedResult,
  parseControl,
  sessionReadout,
  THINKING_LEVELS,
} from './control-protocol.mjs';
import {
  acceptWorkerReply,
  checkWorkerSlashIdle,
  disconnectControls,
  discoverWorkerCommands,
  probeWorkerRpcSupport,
  readWorkerState,
  runWorkerControl,
  runWorkerSlash,
  waitForReply,
  workerReadout,
} from './worker-controls.mjs';

const PORT = Number(process.env.PI_MIRC_PORT || 8787);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error('PI_MIRC_PORT must be an integer from 1 to 65535');
}
const DATA_DIR = path.resolve(process.env.PI_MIRC_DIR || './.pi-irc-board');
const CHANNELS_DIR = path.join(DATA_DIR, 'channels');
const META_FILE = path.join(DATA_DIR, 'meta.json');
const WORKER_CLI = process.env.PI_MIRC_PI;
const HOST_CLI = process.env.PI_MIRC_HOST_CLI;
const WORKER_START_NOTICE = 10_000;
const WORKER_START_TIMEOUT = 30_000;
const HANDSHAKE_ID = 'mirc-ready';
const ATTACH_STREAM_TIMEOUT = 3000;
const SSE_HEARTBEAT_INTERVAL = 15_000; // Below Pi's shortest HTTP idle timeout preset (30 s).
const BOARD_COMMANDS = {
  '/new': '<channel> [prompt]',
  '/theme': '<name>',
  '/topic': '<text>',
  '/stop': '',
  '/abort': '',
  '/kill': '',
};
const BOARD_NAMES = Object.keys(BOARD_COMMANDS);
const SESSION_ALIASES = { '/model': '<provider/model-id>', '/thinking': '<level>' };
const LOBBY_TOPIC =
  'Commands: ' +
  Object.entries(BOARD_COMMANDS)
    .map(([name, args]) => (args ? `${name} ${args}` : name))
    .join(' | ');
const RESERVED_WORKER_NAMES = new Set([
  ...BOARD_NAMES.map((name) => name.slice(1)),
  'mirc',
  // Pi 1.8/1.9 dist/core/slash-commands.js (new is already reserved by the board).
  'settings',
  'model',
  'tree',
  'thinking',
  'scoped-models',
  'export',
  'import',
  'share',
  'bug',
  'copy',
  'name',
  'session',
  'changelog',
  'hotkeys',
  'fork',
  'clone',
  'trust',
  'login',
  'logout',
  'llama',
  'mcp',
  'compact',
  'resume',
  'reload',
  'quit',
]);

fs.mkdirSync(CHANNELS_DIR, { recursive: true });

function getLanAddress() {
  for (const [name, ifaces] of Object.entries(os.networkInterfaces())) {
    for (const iface of ifaces || []) {
      if (iface.family === 'IPv4' && !iface.internal) return { name, address: iface.address };
    }
  }
}

function sanitizeChannel(name) {
  return (
    name
      .toLowerCase()
      .replace(/^#/, '')
      .replace(/[^a-z0-9-_]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '') || 'general'
  );
}

function loadMeta() {
  if (!fs.existsSync(META_FILE)) {
    return {
      channels: {
        lobby: {
          name: 'lobby',
          type: 'lobby',
          topic: LOBBY_TOPIC,
          cwd: process.cwd(),
        },
      },
    };
  }
  try {
    return JSON.parse(fs.readFileSync(META_FILE, 'utf8'));
  } catch {
    return { channels: {} };
  }
}

function saveMeta(meta) {
  fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 2), 'utf8');
}

const meta = loadMeta();
if (!meta.channels.lobby) {
  meta.channels.lobby = {
    name: 'lobby',
    type: 'lobby',
    topic: LOBBY_TOPIC,
    cwd: process.cwd(),
  };
  saveMeta(meta);
}

for (const channel of Object.values(meta.channels)) {
  if (channel.type === 'rpc' || channel.type === 'attached') {
    const status = channel.type === 'rpc' ? 'offline' : 'detached';
    Object.assign(channel, { status, busy: false, turnStart: null });
  }
}

const rpcWorkers = new Map();
const attachments = new Map();
const sseClients = new Set();
const ownedChildren = new Map();

function ownChild(child) {
  const closed = new Promise((resolve) => child.once('close', resolve));
  ownedChildren.set(child, closed);
  void closed.then(() => ownedChildren.delete(child));
  return child;
}

function eventFrame(event, payload) {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function broadcast(event, payload) {
  const data = eventFrame(event, payload);
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

function channelLogPath(ch) {
  return path.join(CHANNELS_DIR, `${ch}.jsonl`);
}

function channelSessionPath(ch) {
  return path.join(CHANNELS_DIR, `${ch}.pi.jsonl`);
}

function appendMessage(ch, msg) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const requestId = msg.browserRequest ? id : msg.requestId;
  const entry = {
    id,
    ts: new Date().toISOString(),
    channel: ch,
    kind: msg.kind || 'chat',
    author: msg.author || 'system',
    text: msg.text || '',
    ...(msg.fromTerminal ? { fromTerminal: true } : {}),
    ...(requestId ? { requestId } : {}),
  };
  fs.appendFileSync(channelLogPath(ch), JSON.stringify(entry) + '\n', 'utf8');
  broadcast('message', entry);
  return entry;
}

function readMessages(ch, limit = 120) {
  const file = channelLogPath(ch);
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  return lines.slice(-limit).map((l) => JSON.parse(l));
}

function setChannelStatus(ch, statusText, busy = false, turnStart = null) {
  const worker = rpcWorkers.get(ch);
  if (worker) {
    if (turnStart !== undefined && turnStart !== null) worker.turnStart = turnStart;
    if (!busy) worker.turnStart = null;
  }
  if (meta.channels[ch]) {
    meta.channels[ch].status = statusText;
    meta.channels[ch].busy = busy;
    meta.channels[ch].turnStart = busy ? worker?.turnStart || Date.now() : null;
  }
  broadcast('status', {
    channel: ch,
    status: statusText,
    busy,
    ...channelConnection(meta.channels[ch]),
    turnStart: meta.channels[ch]?.turnStart || null,
  });
}

function updateReadout(target, next) {
  const prior = target.readout;
  if (
    prior?.provider === next?.provider &&
    prior?.modelId === next?.modelId &&
    prior?.level === next?.level
  )
    return;
  target.readout = next;
  broadcast('channels', getChannelList());
}

function releaseAttachment(ch, owner, finalFrame) {
  if (attachments.get(ch) !== owner) return false;
  attachments.delete(ch);
  disconnectControls(owner);
  clearTimeout(owner.pendingTimeout);
  owner.stream?.end(finalFrame);
  return true;
}

function detachChannel(ch, owner, text = `Terminal session detached from #${ch}`) {
  if (!releaseAttachment(ch, owner)) return;
  appendMessage(ch, { kind: 'system', text });
  setChannelStatus(ch, 'detached', false);
}

function clearStartupTimers(worker) {
  clearTimeout(worker.startupNotice);
  clearTimeout(worker.startupDeadline);
}

function releaseWorker(ch, worker) {
  if (rpcWorkers.get(ch) !== worker) return false;
  rpcWorkers.delete(ch);
  clearStartupTimers(worker);
  disconnectControls(worker);
  worker.lifetime.abort();
  return true;
}

function canUseDirectory(cwd) {
  try {
    if (!fs.statSync(cwd).isDirectory()) return false;
    fs.accessSync(cwd, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function boundRpcCwd(ch) {
  const cwd = meta.rpcCwds?.[ch];
  return typeof cwd === 'string' ? cwd : undefined;
}

function ensureRpcWorker(ch) {
  const info = meta.channels[ch];
  if (!info || info.type !== 'rpc') return null;
  if (rpcWorkers.has(ch)) return rpcWorkers.get(ch);

  const boundCwd = boundRpcCwd(ch);
  if (boundCwd && !canUseDirectory(boundCwd)) {
    setChannelStatus(ch, 'startup failed', false);
    appendMessage(ch, {
      kind: 'system',
      text: `pi-${ch} failed to start: cannot use host directory ${boundCwd}. Restore access to that directory and retry with /new ${ch} without a prompt, or create a channel with a different name and directory.`,
    });
    return null;
  }
  const cwd = boundCwd ?? (info.cwd && fs.existsSync(info.cwd) ? info.cwd : process.cwd());
  const hostEntry = !WORKER_CLI && HOST_CLI;
  const executable = WORKER_CLI || (hostEntry ? process.execPath : 'pi');
  const sessionFile = channelSessionPath(ch);
  const existingSession = fs.existsSync(sessionFile);
  const rpcArgs = [...(hostEntry ? [hostEntry] : []), '--mode', 'rpc', '--session', sessionFile];
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const stages = {};
  const proc = ownChild(spawn(executable, rpcArgs, { cwd, stdio: ['pipe', 'pipe', 'pipe'] }));
  const lifetime = new AbortController();
  const worker = {
    proc,
    lifetime,
    verifiedRpc: probeWorkerRpcSupport(executable, rpcArgs, cwd, lifetime.signal),
    sessionSettings: false,
    readout: null,
    readoutRequest: 0,
    updateReadout: (next) => {
      if (rpcWorkers.get(ch) === worker) updateReadout(worker, next);
    },
    slashCommands: new Map(),
    slashLookup: 0,
    ready: false,
    pending: [],
    sendPrompt,
    prompting: 0,
    textAccum: '',
    turnStart: null,
    view: randomUUID(),
    replies: new Map(),
  };
  rpcWorkers.set(ch, worker);
  setChannelStatus(ch, 'starting...', false);

  let stderr = '';
  let writeError;
  let buffer = '';
  const awaitingReady = () => rpcWorkers.get(ch) === worker && !worker.ready;
  worker.startupNotice = setTimeout(() => {
    if (!awaitingReady()) return;
    setChannelStatus(ch, 'still starting', false);
    appendMessage(ch, {
      kind: 'system',
      text: `pi-${ch} is still starting. Waiting for RPC readiness.`,
    });
  }, WORKER_START_NOTICE);
  worker.startupDeadline = setTimeout(() => {
    if (!awaitingReady()) return;
    const output =
      stages['first stdout'] === undefined
        ? 'no stdout observed'
        : 'stdout observed, but no matching get_state reply';
    stopWorker(`timed out after ${WORKER_START_TIMEOUT / 1000} seconds: ${output}`);
  }, WORKER_START_TIMEOUT);

  function stopWorker(reason, { help = '', promptWriteFailed = false } = {}) {
    if (!releaseWorker(ch, worker)) return;
    // Do not leave a failed startup or an unusable pipe alive for the retry.
    proc.kill(worker.ready && !promptWriteFailed ? 'SIGTERM' : 'SIGKILL');
    if (worker.ready) {
      setChannelStatus(ch, 'offline', false);
      const recovery = promptWriteFailed
        ? 'Prompt delivery could not be confirmed. Nothing will be replayed. Check the session before resending.'
        : 'Send a message to restart it.';
      appendMessage(ch, {
        kind: 'system',
        text: `pi-${ch} disconnected (${reason}). ${recovery}`,
      });
    } else {
      setChannelStatus(ch, 'startup failed', false);
      const route = WORKER_CLI ? 'override' : hostEntry ? 'host Node + entry' : 'PATH fallback';
      const entry = hostEntry ? `, host entry ${JSON.stringify(hostEntry)}` : '';
      const diagnostic = [
        `${route}: executable ${JSON.stringify(executable)}${entry}`,
        `session file ${existingSession ? 'existed' : 'absent'} at launch`,
        `stderr ${stderr.length ? 'present' : 'absent'}`,
        ...Object.entries(stages).map(([stage, ms]) => `${stage} +${ms}ms`),
        `failure +${elapsed()}ms`,
      ];
      if (writeError) diagnostic.push(`get_state write failed (${writeError})`);
      const unsent = worker.pending.length;
      const retry = `Use /new ${ch} without a prompt to check startup.`;
      const resend = unsent
        ? ` ${unsent} queued ${unsent === 1 ? 'prompt was' : 'prompts were'} not sent. Resend ${unsent === 1 ? 'it' : 'them'} explicitly if still needed.`
        : '';
      appendMessage(ch, {
        kind: 'system',
        text: `pi-${ch} failed to start: ${reason}. (${diagnostic.join('; ')}) ${help}${retry}${resend}`,
      });
    }
  }

  proc.on('error', (err) => {
    if (worker.ready) return stopWorker(err.message);
    let help = '';
    if (['ENOENT', 'EACCES', 'ENOTDIR', 'ENOEXEC'].includes(err.code)) {
      help = WORKER_CLI
        ? 'Check that PI_MIRC_PI points to an executable. '
        : hostEntry
          ? 'Check the host Node executable. '
          : "Check that pi is executable on the board's PATH. ";
    }
    stopWorker(`could not spawn worker (${err.code || 'unknown error code'})`, { help });
  });
  proc.stdin.on('error', (err) => {
    if (!worker.ready) writeError = err.code || 'unknown error code';
    // Normal prompt write callbacks handle their errors before this event.
    // Otherwise let close report a broken pipe's exit status.
    if (err.code !== 'EPIPE') {
      stopWorker(worker.ready ? err.message : 'could not write to worker stdin');
    }
  });
  proc.once('exit', () => {
    if (!worker.ready) stages.exit = elapsed();
  });
  proc.on('close', (code, signal) => {
    if (rpcWorkers.get(ch) !== worker) return;
    if (worker.ready) return stopWorker(signal || `exit ${code}`);
    const status = signal ? `signal ${signal}` : `exit ${code}`;
    const help =
      code === 1 && hostEntry && !fs.existsSync(path.resolve(cwd, hostEntry))
        ? 'Check the host Pi entry path or restart the board from Pi. '
        : '';
    stopWorker(`worker exited before RPC ready (${status})`, { help });
  });
  proc.stderr.setEncoding('utf8').on('data', (chunk) => {
    // Preserve the startup stderr notice on success; a failure only reports presence.
    if (!worker.ready) stderr = (stderr + chunk).slice(-2000);
  });
  proc.stdout.setEncoding('utf8').on('data', (chunk) => {
    if (!worker.ready) stages['first stdout'] ??= elapsed();
    buffer += chunk;
    let newline;
    while (rpcWorkers.get(ch) === worker && (newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (!event || typeof event !== 'object') continue;
      if (worker.ready) {
        handleRpcEvent(ch, worker, event);
      } else if (
        event.type === 'response' &&
        event.id === HANDSHAKE_ID &&
        event.command === 'get_state'
      ) {
        stages['matching get_state reply'] = elapsed();
        if (event.success !== true || typeof event.data?.sessionId !== 'string') {
          stopWorker(
            event.success === false ? 'get_state was rejected' : 'malformed get_state reply',
          );
          continue;
        }
        clearStartupTimers(worker);
        worker.ready = true;
        worker.readout = workerReadout(event.data);
        setChannelStatus(ch, 'idle', false);
        appendMessage(ch, {
          kind: 'system',
          text: `pi-${ch} [pi@local] has joined #${ch} (RPC ready, cwd: ${cwd})`,
        });
        if (stderr.trim())
          appendMessage(ch, { kind: 'system', author: 'stderr', text: stderr.trim() });
        void worker.verifiedRpc.then(async (supported) => {
          if (rpcWorkers.get(ch) !== worker || !supported) return;
          worker.sessionSettings = true;
          broadcast('channels', getChannelList());
          const commands = await discoverWorkerCommands(worker, RESERVED_WORKER_NAMES);
          if (rpcWorkers.get(ch) !== worker || !commands.size) return;
          worker.slashCommands = commands;
          broadcast('channels', getChannelList());
        });
        for (const message of worker.pending.splice(0)) worker.sendPrompt(message);
      }
    }
  });
  proc.once('spawn', () => {
    stages.spawn = elapsed();
    stages['get_state write attempted'] = elapsed();
    proc.stdin.write(JSON.stringify({ type: 'get_state', id: HANDSHAKE_ID }) + '\n', (err) => {
      if (worker.ready) return;
      if (err) writeError ??= err.code || 'unknown error code';
      else stages['get_state write completed locally'] = elapsed();
    });
  });
  return worker;

  function sendPrompt(message) {
    worker.prompting++;
    proc.stdin.write(
      JSON.stringify({
        type: 'prompt',
        id: `mirc-send-${randomUUID()}`,
        message,
        streamingBehavior: 'steer',
      }) + '\n',
      (err) => {
        if (err) {
          stopWorker(`prompt write failed: ${err.code || 'unknown error code'}`, {
            promptWriteFailed: true,
          });
        }
      },
    );
  }
}

function handleRpcEvent(ch, worker, ev) {
  const normalPromptReply =
    ev.command === 'prompt' && typeof ev.id === 'string' && ev.id.startsWith('mirc-send-');
  if (ev.type === 'response' && typeof ev.id === 'string') {
    if (
      ev.success === true &&
      ev.command === 'prompt' &&
      ev.data?.disposition === 'handled' &&
      (normalPromptReply || worker.replies.get(ev.id)?.expected === 'prompt')
    ) {
      // An extension command or input hook can change models without starting a turn.
      void readWorkerState(worker);
    }
    // Consume even late/mismatched replies; never use the legacy error broadcast.
    if (ev.id.startsWith('mirc-control-')) {
      acceptWorkerReply(worker, ev);
      return;
    }
    if (normalPromptReply) {
      worker.prompting = Math.max(0, worker.prompting - 1);
    }
  }
  if (
    ev.type === 'response' &&
    ev.success === false &&
    (ev.command === 'abort' || normalPromptReply)
  ) {
    appendMessage(ch, {
      kind: 'system',
      text: `Pi ${ev.command} failed: ${ev.error || 'unknown error'}`,
    });
  } else if (ev.type === 'agent_start') {
    worker.textAccum = '';
    setChannelStatus(ch, 'thinking...', true, Date.now());
  } else if (ev.type === 'tool_execution_start') {
    const toolName = ev.toolName || 'tool';
    const argHint = ev.args?.path || ev.args?.command || '';
    const shortHint = String(argHint).slice(0, 48);
    setChannelStatus(ch, `running ${toolName}${shortHint ? ` (${shortHint})` : ''}...`, true);
  } else if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') {
    worker.textAccum += ev.assistantMessageEvent.delta || '';
    setChannelStatus(ch, 'writing response...', true);
  } else if (ev.type === 'message_end' && ev.message?.role === 'assistant') {
    const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
    const finalText =
      blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim() || worker.textAccum.trim();

    if (finalText) {
      appendMessage(ch, { kind: 'chat', author: `pi-${ch}`, text: finalText });
    }
    worker.textAccum = '';
  } else if (ev.type === 'thinking_level_changed') {
    // A model switch may also change thinking; read the pair, not a lone level.
    void readWorkerState(worker);
  } else if (ev.type === 'agent_settled') {
    setChannelStatus(ch, 'idle', false);
    // There is no RPC model-change event for switches that leave thinking alone.
    void readWorkerState(worker);
  }
}

function blocksPrompt(target) {
  return target?.controlAction === 'model' || target?.controlAction === 'compact';
}

function sendPromptToChannel(ch, text, author = 'rob') {
  const info = meta.channels[ch];
  if (!info) return;

  if (info.type === 'lobby') {
    appendMessage(ch, { kind: 'chat', author, text });
    appendMessage(ch, {
      kind: 'system',
      author: 'system',
      text: 'Tip: /new <channel> [prompt] starts a worker, /theme <name> switches skins. In terminal Pi, use /mirc [channel] to attach or /mirc detach to disconnect.',
    });
    return;
  }

  const owner = attachments.get(ch);
  if (blocksPrompt(owner || rpcWorkers.get(ch))) {
    appendMessage(ch, {
      kind: 'system',
      text: 'Prompt not sent: wait for the session control to finish, then resend.',
    });
    return;
  }

  if (info.type === 'attached') {
    const stream = owner?.stream;
    if (!stream?.writable) {
      appendMessage(ch, {
        kind: 'system',
        text: `Prompt not sent: no terminal is connected to #${ch}. Attach with /mirc #${ch}, then resend.`,
      });
      return;
    }
    const entry = appendMessage(ch, { kind: 'chat', author, text, browserRequest: true });
    stream.write(eventFrame('message', entry));
    return;
  }

  if (info.type === 'rpc') {
    const worker = ensureRpcWorker(ch);
    if (!worker) return;
    appendMessage(ch, { kind: 'chat', author, text });
    if (worker.ready) worker.sendPrompt(text);
    else worker.pending.push(text);
  }
}

const VALID_THEMES = [
  'default',
  'bitchx',
  'mirc',
  'irssi',
  'textual',
  'thelounge',
  'quassel',
  'erc',
  'colloquy',
  'glowingbear',
];

function createRpcChannel(ch, topic, cwd) {
  meta.channels[ch] = {
    name: ch,
    type: 'rpc',
    topic: topic || `RPC worker #${ch}`,
    cwd: cwd || process.cwd(),
    status: 'offline',
    busy: false,
  };
  if (cwd) (meta.rpcCwds ??= {})[ch] = cwd;
  saveMeta(meta);
  broadcast('channels', getChannelList());
}

function handleBoardCommand(ch, cmd, parts, author) {
  if (cmd === '/theme') {
    const requested = (parts[1] || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!requested || requested === 'list') {
      appendMessage(ch, {
        kind: 'system',
        author: 'system',
        text: `Available themes: ${VALID_THEMES.join(', ')} (Usage: /theme bitchx)`,
      });
      return {};
    }
    if (!VALID_THEMES.includes(requested)) {
      appendMessage(ch, {
        kind: 'system',
        author: 'system',
        text: `Unknown theme "${requested}". Try: ${VALID_THEMES.join(', ')}`,
      });
      return {};
    }
    appendMessage(ch, {
      kind: 'system',
      author: 'system',
      text: `Switched theme to: ${requested}`,
    });
    return { setTheme: requested };
  }

  if (cmd === '/new') {
    const target = sanitizeChannel(parts[1] || `task-${Date.now().toString().slice(-4)}`);
    const initialPrompt = parts.slice(2).join(' ').trim();
    if (initialPrompt && !isPlainPrompt(initialPrompt)) {
      appendMessage(ch, {
        kind: 'system',
        text: 'Use plain prompt text after /new <channel>, not a slash or shell command.',
      });
      return {};
    }
    if (!meta.channels[target]) {
      const cwd = boundRpcCwd(target);
      createRpcChannel(target, cwd ? undefined : initialPrompt, cwd);
      appendMessage(ch, { kind: 'system', author: 'system', text: `Created channel #${target}` });
    }
    if (initialPrompt) sendPromptToChannel(target, initialPrompt, author);
    else ensureRpcWorker(target);
    return { switchTo: target };
  }

  if (cmd === '/topic') {
    const newTopic = parts.slice(1).join(' ').trim();
    if (meta.channels[ch] && newTopic) {
      meta.channels[ch].topic = newTopic;
      saveMeta(meta);
      broadcast('channels', getChannelList());
      appendMessage(ch, { kind: 'system', author: 'system', text: `Topic set to: ${newTopic}` });
    }
    return {};
  }

  if (cmd === '/stop' || cmd === '/abort') {
    const worker = rpcWorkers.get(ch);
    if (worker && !worker.ready) {
      worker.pending.length = 0;
      appendMessage(ch, { kind: 'system', text: `Cleared queued prompts for pi-${ch}` });
    } else if (worker) {
      worker.proc.stdin.write(JSON.stringify({ type: 'abort' }) + '\n');
      appendMessage(ch, {
        kind: 'system',
        author: 'system',
        text: `Sent abort signal to pi-${ch}`,
      });
    } else if (meta.channels[ch]?.type === 'attached') {
      const stream = attachments.get(ch)?.stream;
      if (stream?.writable) {
        const { id } = appendMessage(ch, {
          kind: 'system',
          text: `Stop requested for attached session #${ch}`,
          browserRequest: true,
        });
        stream.write(eventFrame('control', { channel: ch, action: 'abort', id }));
      } else {
        appendMessage(ch, {
          kind: 'system',
          text: `Nothing to stop: no terminal is connected to #${ch}.`,
        });
      }
    }
    return {};
  }

  if (cmd === '/kill') {
    const target = sanitizeChannel(parts[1] || ch);
    if (target === 'lobby') return {};
    const worker = rpcWorkers.get(target);
    if (worker) {
      releaseWorker(target, worker);
      worker.proc.kill(worker.ready ? 'SIGTERM' : 'SIGKILL');
    }
    const owner = attachments.get(target);
    if (owner)
      releaseAttachment(target, owner, eventFrame('control', { channel: target, action: 'close' }));
    delete meta.channels[target];
    saveMeta(meta);
    broadcast('channels', getChannelList());
    appendMessage('lobby', { kind: 'system', author: 'system', text: `Closed channel #${target}` });
    return { switchTo: 'lobby' };
  }

  return {};
}

async function handleSlash(ch, text, author, view) {
  const token = text.split(/\s/, 1)[0];
  const cmd = token.toLowerCase();
  if (Object.hasOwn(BOARD_COMMANDS, cmd)) {
    return handleBoardCommand(ch, cmd, text.trimEnd().split(/\s+/), author);
  }
  if (text.length > 8192) return { ok: false, error: 'slash-length' };
  if (text.includes('!{')) return { ok: false, error: 'shell-command' };
  if (Object.hasOwn(SESSION_ALIASES, token)) {
    const channel = meta.channels[ch];
    if (!channelConnection(channel).sessionSettings)
      return { ok: false, error: 'slash-unavailable' };
    const args = text.slice(token.length).trim();
    const separator = args.indexOf('/');
    if (token === '/model' && separator < 1) return { ok: false, error: 'slash-usage' };
    const control = parseControl(
      token === '/thinking'
        ? { action: 'thinking', level: args }
        : {
            action: 'model',
            provider: args.slice(0, separator),
            modelId: args.slice(separator + 1),
          },
    );
    if (!control) return { ok: false, error: 'slash-usage' };
    return (await dispatchSessionControl(channel, view, control)).result;
  }

  const worker = rpcWorkers.get(ch);
  const name = token.slice(1);
  const cached = worker?.slashCommands.get(name);
  if (!worker?.ready || !cached) return { ok: false, error: 'slash-unavailable' };
  if (worker.view !== view) return { ok: false, error: 'disconnected' };
  if (blocksPrompt(worker)) return { ok: false, error: 'pending' };

  // Pi can reload resources without replacing the worker. Don't let older
  // in-flight lookups overwrite newer results or dispatch from an old snapshot.
  const lookup = ++worker.slashLookup;
  const promptLike = cached.kind !== 'extension';
  if (promptLike) {
    if (meta.channels[ch].busy || worker.prompting) return { ok: false, error: 'busy' };
    const idle = await checkWorkerSlashIdle(worker);
    if (rpcWorkers.get(ch) !== worker) return { ok: false, error: 'disconnected' };
    if (lookup !== worker.slashLookup) return { ok: false, error: 'slash-unavailable' };
    if (blocksPrompt(worker)) return { ok: false, error: 'pending' };
    if (!idle.ok) return idle;
    if (meta.channels[ch].busy || worker.prompting) return { ok: false, error: 'busy' };
  }

  // Fetch the registry last so there's no idle-check wait after validating the name.
  const current = await discoverWorkerCommands(worker, RESERVED_WORKER_NAMES);
  if (rpcWorkers.get(ch) !== worker) return { ok: false, error: 'disconnected' };
  if (lookup !== worker.slashLookup) return { ok: false, error: 'slash-unavailable' };
  const previous = [...worker.slashCommands.keys()];
  worker.slashCommands = current;
  if (
    current.size !== previous.length ||
    [...current.keys()].some((name, i) => name !== previous[i])
  )
    broadcast('channels', getChannelList());
  if (blocksPrompt(worker)) return { ok: false, error: 'pending' };
  const command = current.get(name);
  if (command?.kind !== cached.kind) return { ok: false, error: 'slash-unavailable' };
  if (promptLike && (meta.channels[ch].busy || worker.prompting))
    return { ok: false, error: 'busy' };

  // Pi looks only for an ASCII space. Normalize the first separator, not the args.
  const message = token.length < text.length ? token + ' ' + text.slice(token.length + 1) : token;
  return await runWorkerSlash(worker, command, message);
}

function isOnline(channel) {
  return (
    channel?.type === 'lobby' ||
    (channel?.type === 'attached' && attachments.get(channel.name)?.stream?.writable === true) ||
    (channel?.type === 'rpc' && rpcWorkers.get(channel.name)?.ready === true)
  );
}

function channelConnection(channel) {
  const online = isOnline(channel);
  const target =
    channel?.type === 'attached' ? attachments.get(channel.name) : rpcWorkers.get(channel?.name);
  return {
    online,
    controlView: online ? (target?.view ?? null) : null,
    controls: online && (channel?.type === 'rpc' || target?.controls === CONTROL_PROTOCOL),
    sessionSettings: online && target?.sessionSettings === true,
    readout: online ? (target?.readout ?? null) : null,
  };
}

function getChannelList() {
  return Object.values(meta.channels).map((c) => ({
    ...c,
    ...channelConnection(c),
    slashNames: [...(rpcWorkers.get(c.name)?.slashCommands.keys() ?? [])],
  }));
}

function readJsonBody(req, limit = Infinity, tooLarge = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    let length = 0;
    req.on('data', (chunk) => {
      if (length > limit) return;
      length += chunk.length;
      if (length <= limit) chunks.push(chunk);
      else {
        chunks.length = 0;
        resolve(tooLarge);
      }
    });
    req.on('error', () => resolve({}));
    req.on('end', () => {
      if (length > limit) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') ?? {});
      } catch {
        resolve({});
      }
    });
  });
}

function controlResponse(res, result, status = 200) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(result));
}

async function handleCreateChannel(req, res, base) {
  const fail = (status, error) => controlResponse(res, { ok: false, error }, status);
  if (req.headers.origin !== undefined && req.headers.origin !== new URL(base).origin)
    return fail(403, 'Create channels from this board.');
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json')
    return fail(415, 'Send the channel request as JSON.');

  const body = await readJsonBody(req, 32 * 1024, null);
  if (!listening) return fail(503, 'Board is stopping.');
  if (res.destroyed) return;
  if (body === null) return fail(413, 'Keep the channel request within 32 KiB.');
  const name = typeof body.channel === 'string' ? body.channel.replace(/^#/, '') : '';
  if (name.length > 64 || !/^[a-z0-9]/i.test(name))
    return fail(400, 'Enter a channel name of 1 to 64 characters starting with a letter or digit.');
  const ch = sanitizeChannel(name);
  if (
    meta.channels[ch] ||
    Object.hasOwn(meta.rpcCwds ?? {}, ch) ||
    fs.existsSync(channelSessionPath(ch))
  )
    return fail(
      409,
      `#${ch} is already in use or reserved by a saved session. Choose another name.`,
    );

  const cwd = body.cwd;
  if (cwd !== undefined && cwd !== '') {
    if (typeof cwd !== 'string' || cwd.length > 4096 || !path.isAbsolute(cwd))
      return fail(400, 'Enter an absolute host directory path of at most 4,096 characters.');
    if (!canUseDirectory(cwd)) return fail(400, `Cannot use host directory ${cwd}.`);
  }
  createRpcChannel(ch, undefined, cwd);
  ensureRpcWorker(ch);
  controlResponse(res, { ok: true, switchTo: ch }, 201);
}

async function handleBrowserControl(req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  if (!listening || res.destroyed) return;
  const control = parseControl(body);
  if (!control) return controlResponse(res, { ok: false, error: 'invalid' }, 400);
  const channel = typeof body.channel === 'string' ? meta.channels[body.channel] : undefined;
  const { result, status } = await dispatchSessionControl(channel, body.view, control);
  controlResponse(res, result, status);
}

function controlConflict(error) {
  return { status: 409, result: { ok: false, error } };
}

async function dispatchSessionControl(channel, view, control) {
  if (!channel || (channel.type !== 'rpc' && channel.type !== 'attached'))
    return controlConflict('channel');
  const ch = channel.name;
  const worker = rpcWorkers.get(ch);
  const owner = attachments.get(ch);
  if (!isOnline(channel)) return controlConflict('offline');
  const target = worker || owner;
  if (view !== target.view) return controlConflict('disconnected');
  if (owner && (owner.controls !== CONTROL_PROTOCOL || control.action === 'clearQueue'))
    return controlConflict(control.action === 'clearQueue' ? 'mode' : 'legacy');
  if (target.control) return controlConflict('pending');

  // Once dispatched, the wait belongs to this Pi target, not the HTTP client.
  const controller = new AbortController();
  target.control = controller;
  target.controlAction = control.action;
  try {
    const result = worker
      ? await runWorkerControl(worker, control, controller.signal)
      : await waitForReply(owner, control.action, controller.signal, (id) => {
          owner.stream.write(eventFrame('session-control', { channel: ch, id, control }));
        });
    if (controller.signal.aborted) return controlConflict('disconnected');
    if (
      result.ok &&
      (control.action === 'steer' || control.action === 'followUp') &&
      result.disposition !== 'handled'
    ) {
      appendMessage(ch, { kind: 'chat', author: 'rob', text: control.text });
    }
    return { result };
  } finally {
    target.control = undefined;
    target.controlAction = undefined;
  }
}

function renderHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
  <title>mPiRC</title>
  <style>
    /* ==========================================================================
       DESIGN TOKENS & 10 AUTHENTIC IRC CLIENT SKINS
       ========================================================================== */
    :root, [data-theme="default"] {
      --bg: #0d1117;
      --panel: #161b22;
      --subpanel: #11161d;
      --border: #30363d;
      --text: #e6edf3;
      --muted: #8b949e;
      --human: #58a6ff;
      --agent: #3fb950;
      --status: #d29922;
      --btn-bg: #58a6ff;
      --btn-fg: #0d1117;
      --tab-active-bg: #1f2937;
      --radius: 6px;
      --font-body: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }

    /* 1. BITCHX (Late 1990s ANSI Cyberpunk TUI) */
    [data-theme="bitchx"] {
      --bg: #000000;
      --panel: #000000;
      --subpanel: #000814;
      --border: #2a4a6b;
      --text: #cccccc;
      --muted: #5588bb;
      --human: #00ffff;
      --agent: #00ff66;
      --status: #ffff55;
      --btn-bg: #002b55;
      --btn-fg: #00ffff;
      --tab-active-bg: #001a33;
      --radius: 0px;
    }

    /* 2. mIRC (1990s Windows 95 Classic MDI) */
    [data-theme="mirc"] {
      --bg: #ffffff;
      --panel: #c0c0c0;
      --subpanel: #000080;
      --border: #808080;
      --text: #000000;
      --muted: #555555;
      --human: #000080;
      --agent: #008000;
      --status: #800000;
      --btn-bg: #c0c0c0;
      --btn-fg: #000000;
      --tab-active-bg: #ffffff;
      --radius: 0px;
      --font-mono: "Courier New", Courier, monospace;
    }

    /* 3. irssi (2000s Terminal Linux Console) */
    [data-theme="irssi"] {
      --bg: #000000;
      --panel: #0000aa;
      --subpanel: #111111;
      --border: #333333;
      --text: #d8d8d8;
      --muted: #666666;
      --human: #55ffff;
      --agent: #55ff55;
      --status: #ffff55;
      --btn-bg: #0000aa;
      --btn-fg: #ffffff;
      --tab-active-bg: #00aaaa;
      --radius: 0px;
    }

    /* 4. Textual / LimeChat (2010s macOS Desktop) */
    [data-theme="textual"] {
      --bg: #f6f7f9;
      --panel: #e6e8ec;
      --subpanel: #dcdfe4;
      --border: #c5c9d0;
      --text: #1f2328;
      --muted: #656d76;
      --human: #0969da;
      --agent: #1a7f37;
      --status: #9a6700;
      --btn-bg: #0969da;
      --btn-fg: #ffffff;
      --tab-active-bg: #ffffff;
      --radius: 6px;
      --font-body: -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif;
    }

    /* 5. The Lounge / Halloy (2020s Modern Web & Mobile) */
    [data-theme="thelounge"] {
      --bg: #1e2124;
      --panel: #282b30;
      --subpanel: #23262a;
      --border: #36393f;
      --text: #dcddde;
      --muted: #72767d;
      --human: #7289da;
      --agent: #43b581;
      --status: #faa61a;
      --btn-bg: #7289da;
      --btn-fg: #ffffff;
      --tab-active-bg: #36393f;
      --radius: 8px;
      --font-body: system-ui, -apple-system, sans-serif;
    }

    /* 6. Quassel (Late 2000s Qt Distributed Core) */
    [data-theme="quassel"] {
      --bg: #fcfcfc;
      --panel: #e4e6e8;
      --subpanel: #eef0f2;
      --border: #b8bec4;
      --text: #1c1e21;
      --muted: #6c757d;
      --human: #0055aa;
      --agent: #227733;
      --status: #b35900;
      --btn-bg: #d0d4d8;
      --btn-fg: #000000;
      --tab-active-bg: #ffffff;
      --radius: 3px;
      --font-body: system-ui, "Segoe UI", sans-serif;
    }

    /* 7. Emacs ERC (Pure Text Buffer) */
    [data-theme="erc"] {
      --bg: #1c1c1c;
      --panel: #303030;
      --subpanel: #242424;
      --border: #444444;
      --text: #e4e4e4;
      --muted: #808080;
      --human: #87afff;
      --agent: #afd787;
      --status: #ffd787;
      --btn-bg: #444444;
      --btn-fg: #ffffff;
      --tab-active-bg: #1c1c1c;
      --radius: 0px;
    }

    /* 8. Colloquy (Mid-2000s macOS WebKit Bubbles) */
    [data-theme="colloquy"] {
      --bg: #edf1f5;
      --panel: #d5dce4;
      --subpanel: #e2e7ed;
      --border: #b4bec8;
      --text: #1a1a1a;
      --muted: #5c6670;
      --human: #1c5b9e;
      --agent: #2b6e3f;
      --status: #8a5300;
      --btn-bg: #3b82f6;
      --btn-fg: #ffffff;
      --tab-active-bg: #ffffff;
      --radius: 14px;
      --font-body: "Lucida Grande", -apple-system, sans-serif;
    }

    /* 9. Glowing Bear (WeeChat Web Frontend) */
    [data-theme="glowingbear"] {
      --bg: #22252a;
      --panel: #2c3036;
      --subpanel: #1b1d21;
      --border: #3a3f47;
      --text: #abb2bf;
      --muted: #5c6370;
      --human: #61afef;
      --agent: #98c379;
      --status: #e5c07b;
      --btn-bg: #61afef;
      --btn-fg: #1b1d21;
      --tab-active-bg: #3a3f47;
      --radius: 4px;
    }

    /* ==========================================================================
       CORE CHROME & STRUCTURAL MORPHING PER HISTORICAL DESIGN
       ========================================================================== */
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-body);
      display: flex;
      flex-direction: column;
      height: 100dvh;
    }

    /* The face and its drawn shadow share the same monospace grid. */
    .startup {
      --startup-rule: #557386;
      display: grid;
      grid-template-columns: max-content 1fr;
      align-items: center;
      column-gap: 18px;
      flex: none;
      margin: 8px 10px 6px;
      border: 3px double var(--startup-rule);
      background: #10202a;
      color: #d6e5e7;
      font: 12px/1.4 Menlo, 'DejaVu Sans Mono', Consolas, monospace;
    }
    .startup-logo {
      display: grid;
      margin: 6px 10px 3px;
      color: #d1f6ed;
      font-size: min(14px, 3.5vw);
      font-weight: normal;
      line-height: 1;
      font-variant-ligatures: none;
      white-space: pre;
    }
    .startup-logo > span { grid-area: 1 / 1; }
    .startup-shadow { color: #629eaa; }
    .startup-label { margin: 0 10px 0 0; color: #acc4ce; }
    .startup-copy {
      grid-column: 1 / -1;
      display: flex;
      flex-wrap: wrap;
      gap: 2px 16px;
      padding: 3px 10px;
      border-top: 3px double var(--startup-rule);
    }
    .startup-copy code { color: #efd58e; font: inherit; }
    @media (max-width: 580px) {
      .startup { grid-template-columns: minmax(0, 1fr); }
      .startup-label { margin: 0 10px 5px; }
    }

    /* mIRC Win95 Title Bar & Toolbar */
    .mirc-chrome { display: none; flex-shrink: 0; }
    [data-theme="mirc"] .mirc-chrome { display: block; }
    .mirc-titlebar {
      background: linear-gradient(90deg, #000080, #1084d0);
      color: #ffffff;
      font-family: "MS Sans Serif", Tahoma, sans-serif;
      font-weight: bold;
      font-size: 12px;
      padding: 3px 6px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .mirc-winbtns span {
      display: inline-block;
      background: #c0c0c0;
      color: #000;
      width: 15px;
      height: 14px;
      text-align: center;
      line-height: 12px;
      font-size: 10px;
      margin-left: 2px;
      border-top: 1px solid #fff;
      border-left: 1px solid #fff;
      border-right: 1px solid #404040;
      border-bottom: 1px solid #404040;
    }
    .mirc-toolbar {
      background: #c0c0c0;
      border-bottom: 1px solid #808080;
      padding: 3px 6px;
      display: flex;
      gap: 4px;
      font-size: 11px;
      font-family: Tahoma, sans-serif;
    }
    .mirc-toolbtn {
      font: inherit;
      color: inherit;
      padding: 2px 6px;
      background: #c0c0c0;
      border-top: 1px solid #fff;
      border-left: 1px solid #fff;
      border-right: 1px solid #808080;
      border-bottom: 1px solid #808080;
      cursor: pointer;
    }

    /* macOS Window Traffic Lights (Textual & Colloquy) */
    .mac-titlebar { display: none; flex-shrink: 0; }
    [data-theme="textual"] .mac-titlebar,
    [data-theme="colloquy"] .mac-titlebar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 6px 10px;
      background: linear-gradient(180deg, #ededed, #d8d8d8);
      border-bottom: 1px solid #b4b4b4;
      color: #333;
      font-size: 12px;
      font-weight: 600;
    }
    .traffic-lights { display: flex; gap: 6px; }
    .traffic-lights span { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }
    .tl-red { background: #ff5f56; border: 1px solid #e0443e; }
    .tl-yel { background: #ffbd2e; border: 1px solid #dea123; }
    .tl-grn { background: #27c93f; border: 1px solid #1aab29; }

    /* Glowing Bear Hotlist Bar */
    .gb-hotlist { display: none; flex-shrink: 0; }
    [data-theme="glowingbear"] .gb-hotlist {
      display: flex;
      gap: 8px;
      padding: 4px 10px;
      background: #1b1d21;
      border-bottom: 1px solid #3a3f47;
      font-family: var(--font-mono);
      font-size: 12px;
      color: #98c379;
      overflow-x: auto;
    }

    /* Top Channel Tabs */
    .tabs {
      display: flex;
      gap: 6px;
      padding: 8px 10px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      overflow-x: auto;
      white-space: nowrap;
      flex-shrink: 0;
      align-items: center;
    }
    .tab {
      padding: 6px 10px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--muted);
      font-family: var(--font-mono);
      font-size: 13px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .tab.active {
      color: var(--text);
      border-color: var(--human);
      background: var(--tab-active-bg);
      font-weight: bold;
    }

    /* mIRC Win95 Switchbar */
    [data-theme="mirc"] .tabs { padding: 4px 6px; gap: 3px; background: #c0c0c0; }
    [data-theme="mirc"] .tab, [data-theme="mirc"] .pill, [data-theme="mirc"] button.send {
      border-top: 2px solid #ffffff;
      border-left: 2px solid #ffffff;
      border-right: 2px solid #404040;
      border-bottom: 2px solid #404040;
      background: #c0c0c0;
      color: #000000;
      padding: 3px 8px;
    }
    [data-theme="mirc"] .tab.active {
      border-top: 2px solid #404040;
      border-left: 2px solid #404040;
      border-right: 2px solid #ffffff;
      border-bottom: 2px solid #ffffff;
      background: #e0e0e0;
    }
    [data-theme="mirc"] .topic-bar { background: #ffffff; color: #000080; border-bottom: 1px solid #808080; }

    /* irssi Top Info Bar */
    [data-theme="irssi"] .tabs { padding: 3px 8px; background: #0000aa; border-bottom: none; }
    [data-theme="irssi"] .tab { border: none; background: transparent; color: #cccccc; padding: 2px 6px; }
    [data-theme="irssi"] .tab.active { background: #00aaaa; color: #000000; }

    /* BitchX Bracketed Tabs & ASCII Banner */
    [data-theme="bitchx"] .tab { border: 1px dashed #2a4a6b; color: #5588bb; }
    [data-theme="bitchx"] .tab.active { border: 1px solid #00ffff; color: #00ffff; background: #001428; }
    .bitchx-banner {
      display: none;
      margin: 8px 12px 0 12px;
      padding: 6px 10px;
      border: 1px double #2a4a6b;
      color: #00aaaa;
      font-family: var(--font-mono);
      font-size: 11px;
      line-height: 1.15;
      white-space: pre;
      overflow-x: auto;
      flex-shrink: 0;
    }
    [data-theme="bitchx"] .bitchx-banner { display: block; }

    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); display: inline-block; }
    .dot.online { background: var(--agent); }
    .dot.busy { background: var(--status); }

    .topic-bar {
      padding: 6px 12px;
      font-size: 12px;
      color: var(--muted);
      background: var(--subpanel);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
    }
    [data-theme="erc"] .topic-bar { background: #1c1c1c; border-bottom: none; padding-bottom: 2px; }
    .topic-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .controls-right {
      display: flex;
      gap: 6px;
      align-items: center;
      justify-content: flex-end;
      flex-wrap: wrap;
      flex-shrink: 0;
      max-width: 100%;
    }
    .theme-select {
      font-family: var(--font-mono);
      font-size: 11px;
      padding: 2px 4px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
    }
    .badge {
      font-size: 11px;
      padding: 1px 6px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      color: var(--human);
    }

    /* Main Workspace (Supports Desktop-style Nicklist Drawer on Wide Screens for mIRC/Textual/Quassel/TheLounge) */
    .workspace {
      flex: 1;
      display: flex;
      overflow: hidden;
    }
    .log {
      flex: 1;
      overflow-y: auto;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .nicklist {
      display: none;
      width: 145px;
      background: var(--panel);
      border-left: 1px solid var(--border);
      padding: 8px;
      font-family: var(--font-mono);
      font-size: 12px;
      flex-shrink: 0;
      flex-direction: column;
      gap: 6px;
    }
    @media (min-width: 680px) {
      [data-theme="mirc"] .nicklist,
      [data-theme="textual"] .nicklist,
      [data-theme="thelounge"] .nicklist,
      [data-theme="quassel"] .nicklist {
        display: flex;
      }
    }
    .nicklist-title {
      font-size: 10px;
      text-transform: uppercase;
      color: var(--muted);
      border-bottom: 1px solid var(--border);
      padding-bottom: 4px;
    }

    .msg { line-height: 1.45; font-size: 14px; word-break: break-word; }
    .msg .ts { color: var(--muted); font-size: 12px; margin-right: 6px; font-family: var(--font-mono); }
    .msg .nick { font-weight: bold; font-family: var(--font-mono); }
    .nick.human { color: var(--human); }
    .nick.agent { color: var(--agent); }
    .msg.system { color: var(--muted); font-size: 12px; font-family: var(--font-mono); }
    .msg .chat-body {
      white-space: pre-wrap;
      font-family: var(--font-body);
    }

    /* irssi & Glowing Bear Pipe-Gutter Alignment */
    [data-theme="irssi"] .msg, [data-theme="glowingbear"] .msg {
      display: grid;
      grid-template-columns: 44px 108px 1fr;
      gap: 6px;
      align-items: baseline;
    }
    [data-theme="irssi"] .msg .nick, [data-theme="glowingbear"] .msg .nick {
      text-align: right;
      border-right: 1px solid var(--border);
      padding-right: 8px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    [data-theme="irssi"] .msg.system, [data-theme="glowingbear"] .msg.system { display: block; }

    /* Textual Zebra Striping */
    [data-theme="textual"] .log { gap: 0; padding: 0; }
    [data-theme="textual"] .msg { padding: 8px 12px; border-bottom: 1px solid #eaecef; }
    [data-theme="textual"] .msg:nth-child(even) { background: #ffffff; }

    /* Colloquy WebKit Speech Bubbles */
    [data-theme="colloquy"] .msg.chat-human {
      align-self: flex-end;
      background: #cfe5ff;
      border: 1px solid #9ec5fe;
      border-radius: 14px 14px 2px 14px;
      padding: 8px 12px;
      max-width: 88%;
    }
    [data-theme="colloquy"] .msg.chat-agent {
      align-self: flex-start;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 14px 14px 14px 2px;
      padding: 8px 12px;
      max-width: 92%;
      box-shadow: 0 1px 2px rgba(0,0,0,0.05);
    }
    [data-theme="colloquy"] .msg.system { text-align: center; }

    /* Quassel "New Messages" Marker */
    .new-marker {
      display: none;
      align-items: center;
      text-align: center;
      color: #d9534f;
      font-size: 11px;
      font-family: var(--font-mono);
      margin: 4px 0;
    }
    .new-marker::before, .new-marker::after {
      content: "";
      flex: 1;
      border-bottom: 1px solid #d9534f;
    }
    .new-marker::before { margin-right: 8px; }
    .new-marker::after { margin-left: 8px; }
    [data-theme="quassel"] .new-marker { display: flex; }

    /* Status / Telemetry Bar */
    .status-line {
      padding: 6px 12px;
      font-size: 12px;
      font-family: var(--font-mono);
      color: var(--status);
      background: var(--panel);
      border-top: 1px solid var(--border);
      display: none;
      flex-shrink: 0;
    }
    .status-line.visible { display: block; }

    [data-theme="bitchx"] .status-line,
    [data-theme="irssi"] .status-line,
    [data-theme="erc"] .status-line {
      display: block;
    }
    [data-theme="irssi"] .status-line { background: #0000aa; color: #ffffff; border-top: none; }
    [data-theme="erc"] .status-line { background: #303030; color: #e4e4e4; }

    .quick-pills {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding: 6px 10px 0 10px;
      background: var(--panel);
      flex-shrink: 0;
    }
    .quick-pills .pill { white-space: nowrap; }
    .session-readout {
      margin-inline-start: auto;
      max-width: 100%;
      overflow-wrap: anywhere;
      text-align: right;
      font: 12px var(--font-mono);
      color: var(--text);
    }
    @media (min-width: 581px) {
      .session-readout { flex: 1; min-width: 0; }
    }
    [data-theme="erc"] .quick-pills { background: var(--bg); }
    [data-theme="erc"] .quick-pills .pill,
    [data-theme="erc"] .quick-pills:has(.session-readout[hidden]) { display: none; }

    .pill {
      font-family: var(--font-mono);
      font-size: 12px;
      padding: 4px 8px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--muted);
      cursor: pointer;
    }
    .composer {
      display: flex;
      gap: 8px;
      padding: 8px 10px;
      background: var(--panel);
      border-top: 1px solid var(--border);
      flex-shrink: 0;
      align-items: center;
    }
    [data-theme="erc"] .composer { background: var(--bg); border-top: none; padding-top: 4px; }
    .erc-prompt { display: none; color: #87afff; font-family: var(--font-mono); font-weight: bold; }
    [data-theme="erc"] .erc-prompt { display: inline; }

    .composer-entry { position: relative; display: flex; flex: 1; min-width: 0; }
    #input:focus-visible { outline: 2px solid var(--status); outline-offset: -2px; }
    .slash-list {
      position: absolute;
      inset: auto auto calc(100% + 4px) 0;
      z-index: 2;
      min-width: min(100%, 12rem);
      max-width: 100%;
      max-height: min(14rem, 35dvh);
      overflow: auto;
      touch-action: pan-y;
      list-style: none;
      margin: 0;
      padding: 2px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--bg);
      color: var(--text);
      font: 14px var(--font-mono);
    }
    .slash-list li { padding: 6px 8px; cursor: pointer; overflow-wrap: anywhere; }
    .slash-list li:hover, .slash-list [aria-selected="true"] {
      background: var(--btn-bg);
      color: var(--btn-fg);
    }
    .slash-list [aria-selected="true"] { box-shadow: inset 3px 0 var(--status); }

    input[type="text"] {
      flex: 1;
      min-width: 0;
      font-family: var(--font-mono);
      font-size: 16px;
      padding: 10px;
      border-radius: var(--radius);
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
    }
    [data-theme="mirc"] input[type="text"] {
      border-top: 2px solid #808080;
      border-left: 2px solid #808080;
      border-right: 2px solid #ffffff;
      border-bottom: 2px solid #ffffff;
    }
    [data-theme="erc"] input[type="text"] { border: none; padding: 6px 4px; outline: none; }

    button.send {
      font-family: var(--font-mono);
      font-size: 14px;
      font-weight: bold;
      padding: 10px 14px;
      border-radius: var(--radius);
      border: none;
      background: var(--btn-bg);
      color: var(--btn-fg);
      cursor: pointer;
    }
    [data-theme="erc"] button.send { display: none; }

    .session-panel {
      padding: 6px 10px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      max-height: 40dvh;
      overflow: auto;
      flex-shrink: 0;
    }
    .session-group, .delivery {
      display: flex;
      flex-wrap: wrap;
      gap: 4px 6px;
      align-items: center;
    }
    .session-group + .session-group { margin-top: 4px; }
    .session-group label, .group-label, .control-result {
      font: 12px var(--font-mono);
      color: var(--text);
    }
    .group-label { color: var(--human); font-weight: bold; }
    .session-group input[type="text"] { flex: 0 1 15em; padding: 3px 6px; }
    .session-group .pill, .delivery .pill, .controls-right .pill { color: var(--text); min-height: 28px; }
    [data-theme="mirc"] .session-group .pill,
    [data-theme="mirc"] .delivery .pill,
    [data-theme="mirc"] .controls-right .pill { color: #000; }
    .pill:disabled, .session-group select:disabled { opacity: .55; cursor: default; }
    .session-panel :focus-visible, .controls-right .pill:focus-visible, .delivery :focus-visible {
      outline: 2px solid var(--status);
      outline-offset: 1px;
    }
    .control-result { margin: 4px 0 0; overflow-wrap: anywhere; }
    .control-result:empty { display: none; }
    [hidden] { display: none !important; }
    @media (max-width: 580px) {
      .composer { flex-wrap: wrap; }
      .delivery { flex-basis: 100%; }
      .session-group input[type="text"] { flex: 1 1 8em; }
    }
  </style>
</head>
<body data-theme="default">
  <!-- mIRC Windows 95 MDI Chrome -->
  <div class="mirc-chrome">
    <div class="mirc-titlebar">
      <span id="mircTitle">mIRC32 - [#lobby]</span>
      <div class="mirc-winbtns"><span>_</span><span>□</span><span>×</span></div>
    </div>
    <div class="mirc-toolbar">
      <button class="mirc-toolbtn" id="mircNew" type="button" aria-expanded="false" aria-controls="newChannelPanel" onclick="toggleNewChannel()">New</button>
      <span class="mirc-toolbtn" onclick="promptTopic()">Topic</span>
      <span class="mirc-toolbtn" onclick="sendRaw('/stop')">Abort</span>
      <span class="mirc-toolbtn" onclick="promptTheme()">Theme</span>
    </div>
  </div>

  <!-- macOS Traffic Light Window Chrome (Textual & Colloquy) -->
  <div class="mac-titlebar">
    <div class="traffic-lights"><span class="tl-red"></span><span class="tl-yel"></span><span class="tl-grn"></span></div>
    <span id="macTitle">pi-local / #lobby</span>
    <span style="width:36px"></span>
  </div>

  <!-- Glowing Bear Hotlist -->
  <div class="gb-hotlist" id="gbHotlist"></div>

  <header class="startup">
    <h1 class="startup-logo" aria-label="mPiRC"><span aria-hidden="true">         ████▄   ▄   ████▄   ▄████
▄██▄██▄  ██  █       ██  █   ██
██ █ ██  ████▀   █   ████▀   ██
██ █ ██  ██      █   ██ ▀█▄  ██
██ █ ██  ██     ▄█▄  ██   ▀█ ▀████</span><span class="startup-shadow" aria-hidden="true">
           ╔═ ╗   ╕    ╔═ ╗    ╔══╝
  ║ ║  ║      ║           ╝    ║
  ║ ║  ║   ╔══╝   ║    ║       ║
  ║ ║  ║   ║           ║ ╚        ╗
 ╚╝╚╝╚═╝  ╚╝     ╚═╝  ╚╝  ╚╝  ╚═══╝</span></h1>
    <p class="startup-label"><span aria-hidden="true">[ </span>Pi workers &amp; attached sessions<span aria-hidden="true"> ]</span></p>
    <div class="startup-copy">
      <span><code>/new &lt;channel&gt;</code> here</span>
      <span><code>/mirc [channel]</code> in Pi</span>
    </div>
  </header>

  <div class="tabs" id="tabs"></div>
  <div class="topic-bar">
    <span class="topic-text" id="topicText">Loading...</span>
    <div class="controls-right">
      <select class="theme-select" id="themeSelect" onchange="applyTheme(this.value)" title="Switch IRC Theme">
        <option value="default">default</option>
        <option value="bitchx">bitchx</option>
        <option value="mirc">mirc</option>
        <option value="irssi">irssi</option>
        <option value="textual">textual</option>
        <option value="thelounge">thelounge</option>
        <option value="quassel">quassel</option>
        <option value="erc">erc</option>
        <option value="colloquy">colloquy</option>
        <option value="glowingbear">glowingbear</option>
      </select>
      <span class="badge" id="typeBadge">lobby</span>
      <button class="pill" type="button" id="sessionToggle" aria-expanded="false" aria-controls="sessionPanel" onclick="toggleSession()" hidden>Session</button>
      <button class="pill" type="button" id="newChannelToggle" aria-expanded="false" aria-controls="newChannelPanel" onclick="toggleNewChannel()">New channel</button>
    </div>
  </div>

  <form class="session-panel" id="newChannelPanel" aria-label="New channel" onsubmit="submitNewChannel(event)" hidden>
    <div class="session-group">
      <label for="newChannelName">Channel name</label>
      <input id="newChannelName" type="text" maxlength="65" autocomplete="off" required />
    </div>
    <div class="session-group">
      <label for="newChannelCwd">Working directory on the host</label>
      <input id="newChannelCwd" type="text" maxlength="4096" autocomplete="off" placeholder="Default: board directory" />
      <button class="pill" type="submit" id="newChannelSubmit">Create channel</button>
    </div>
    <p class="control-result" id="newChannelResult" role="status"></p>
  </form>

  <section class="session-panel" id="sessionPanel" aria-label="Session controls" hidden>
    <div class="session-group">
      <span class="group-label">[run]</span>
      <button class="pill" type="button" data-control="status" onclick="runControl('status')">Refresh status</button>
      <button class="pill" type="button" id="clearQueue" data-control="clearQueue" onclick="runControl('clearQueue')">Clear queues</button>
      <button class="pill" type="button" data-control="compact" onclick="compactSession()">Compact</button>
      <span class="control-result">Compaction uses the current model.</span>
    </div>
    <form class="session-group" onsubmit="submitControl(event, 'rename')">
      <label class="group-label" for="sessionName">[name]</label>
      <input id="sessionName" type="text" maxlength="120" placeholder="New session name" autocomplete="off" required />
      <button class="pill" type="submit" data-control="rename">Rename</button>
    </form>
    <form class="session-group" onsubmit="submitControl(event, 'thinking')">
      <label class="group-label" for="thinkingLevel">[thinking]</label>
      <select class="theme-select" id="thinkingLevel"></select>
      <button class="pill" type="submit" data-control="thinking">Set thinking</button>
    </form>
    <form class="session-group" onsubmit="submitControl(event, 'model')">
      <label class="group-label" for="sessionModel">[model]</label>
      <input id="sessionModel" type="text" maxlength="257" placeholder="provider/model-id" autocomplete="off" required />
      <button class="pill" type="submit" data-control="model">Set model</button>
    </form>
  </section>

  <div class="bitchx-banner" id="bitchxBanner"></div>

  <div class="workspace">
    <div class="log" id="log"></div>
    <aside class="nicklist" id="nicklist"></aside>
  </div>

  <div class="status-line" id="statusLine"></div>
  <div class="session-panel" id="controlNotice" hidden><p class="control-result" id="controlResult" role="status"></p></div>
  <div class="quick-pills">
    <button class="pill" type="button" onclick="sendRaw('/stop')">/stop</button>
    <button class="pill" type="button" onclick="promptTopic()">/topic</button>
    <button class="pill" type="button" onclick="promptTheme()">/theme</button>
    <button class="pill" type="button" onclick="sendRaw('/kill')">/kill</button>
    <span class="session-readout" id="sessionReadout" hidden></span>
  </div>
  <form class="composer" onsubmit="handleSubmit(event)">
    <span class="erc-prompt">ERC&gt;</span>
    <div class="composer-entry">
      <input id="input" type="text" role="combobox" aria-label="Message channel" aria-autocomplete="list" aria-expanded="false" aria-controls="slashList"
        placeholder="Message channel, or type / for commands…" autocomplete="off" spellcheck="false"
        oninput="updateDraft()" onfocus="renderSlash()" onblur="closeSlash()" onclick="renderSlash()" onkeyup="renderSlash()"
        onkeydown="slashKey(event)" />
      <ul class="slash-list" id="slashList" role="listbox" aria-label="Slash commands" onpointerdown="event.preventDefault()" hidden></ul>
    </div>
    <button class="send" type="submit">Send</button>
    <div class="delivery" id="delivery" hidden>
      <button class="pill" type="button" data-control="steer" onclick="runControl('steer')" title="Send after the current assistant turn">Steer</button>
      <button class="pill" type="button" data-control="followUp" onclick="runControl('followUp')" title="Send after the run finishes">Follow up</button>
    </div>
  </form>

<script>
  let currentChannel = localStorage.getItem("pi_irc_channel") || "lobby";
  let currentTheme = localStorage.getItem("pi_irc_theme") || "default";
  let channels = [];
  let timerHandle = null;
  let channelUpdates = 0;
  let controlsConnected = false;
  let controlView = null;
  let controlEpoch = 0;
  let controlRequest;
  let composing = false;
  let draftRevision = 0;
  let slashMatches = [];
  let slashIndex = 0;
  let slashDismissed;
  let slashRequest;
  const boardNames = ${JSON.stringify(BOARD_NAMES)};
  const sessionAliases = ${JSON.stringify(SESSION_ALIASES)};
  const thinkingLevels = ${JSON.stringify(THINKING_LEVELS)};
  const el = (id) => document.getElementById(id);
  const composer = el('input');
  composer.addEventListener('compositionstart', () => {
    composing = true;
    closeSlash();
  });
  composer.addEventListener('compositionend', () => {
    composing = false;
    renderSlash();
  });

  function applyTheme(theme) {
    currentTheme = theme;
    localStorage.setItem("pi_irc_theme", theme);
    document.body.setAttribute("data-theme", theme);
    const sel = document.getElementById("themeSelect");
    if (sel && sel.value !== theme) sel.value = theme;
    renderTabs();
    const cur = channels.find(c => c.name === currentChannel);
    if (cur) updateStatus(cur.name, cur.status, cur.busy, cur.turnStart);
  }

  function escapeHtml(s) {
    return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  }

  function renderTabs() {
    const el = document.getElementById("tabs");
    el.innerHTML = channels.map((c, idx) => {
      const active = c.name === currentChannel ? "active" : "";
      const dotClass = c.busy ? "busy" : (c.online ? "online" : "");
      const label = (currentTheme === "bitchx" || currentTheme === "irssi")
        ? \`[\${idx + 1}:#\${c.name}\${c.busy ? "*" : ""}]\`
        : \`#\${c.name}\`;
      const showDot = !["bitchx", "irssi", "erc", "mirc"].includes(currentTheme);
      return \`<button class="tab \${active}" onclick="switchChannel('\${c.name}')">\${showDot ? \`<span class="dot \${dotClass}"></span>\` : ""}\${label}</button>\`;
    }).join("");

    // Glowing Bear hotlist
    const gb = document.getElementById("gbHotlist");
    gb.innerHTML = channels.map((c, idx) => \`<span>[\${idx + 1}: #\${c.name}\${c.busy ? " (act)" : ""}]</span>\`).join(" ");

    const cur = channels.find(c => c.name === currentChannel) || channels[0];
    if (cur) {
      document.getElementById("topicText").textContent = cur.topic || "#" + cur.name;
      document.getElementById("typeBadge").textContent = cur.type;
      document.getElementById("mircTitle").textContent = \`mIRC32 - [#\${cur.name}]\`;
      document.getElementById("macTitle").textContent = \`pi-local / #\${cur.name}\`;

      // BitchX ASCII Header
      const bannerTitle = \`#\${cur.name.toUpperCase()}\`;
      document.getElementById("bitchxBanner").textContent =
\`╔══[ pi-irc-1.0 ]══[ \${bannerTitle} ]══[ mode:\${cur.type} ]══╗
║  \${(cur.topic || "Ready").slice(0, 46).padEnd(46, " ")} ║
╚════════════════════════════════════════════════════╝\`;

      // Nicklist Sidebar (Desktop mIRC / Textual / The Lounge / Quassel)
      const nl = document.getElementById("nicklist");
      const agentNick = cur.type === "lobby" ? "@dispatcher" : \`@pi-\${cur.name}\`;
      nl.innerHTML = \`
        <div class="nicklist-title">Users (2)</div>
        <div style="color:var(--agent);font-weight:bold;">\${agentNick}</div>
        <div style="color:var(--human);">+rob</div>
      \`;

      updateStatus(cur.name, cur.status, cur.busy, cur.turnStart);
    }
    renderControls();
  }

  function setThinkingOptions(levels, selected) {
    const select = el('thinkingLevel');
    const previous = selected || select.value;
    select.replaceChildren(...levels.map(level => new Option(level, level)));
    if (levels.includes(previous)) select.value = previous;
  }

  function showControlResult(text) {
    el('controlResult').textContent = text;
    el('controlNotice').hidden = !text;
  }

  function resetControls() {
    closeSlash();
    controlEpoch++;
    controlRequest?.abort();
    controlRequest = undefined;
    el('sessionPanel').hidden = true;
    el('sessionToggle').setAttribute('aria-expanded', 'false');
    el('sessionName').value = '';
    el('sessionModel').value = '';
    setThinkingOptions(thinkingLevels, 'off');
    showControlResult('');
  }

  function renderControls() {
    const channel = channels.find(c => c.name === currentChannel);
    const view = controlsConnected ? channel?.controlView || null : null;
    if (view !== controlView) {
      controlView = view;
      resetControls();
    }
    const hasSession = channel?.type === 'rpc' || channel?.type === 'attached';
    const readout = hasSession && view && channel.readout;
    const indicator = el('sessionReadout');
    indicator.textContent = readout
      ? \`(\${readout.provider}) [\${readout.modelId}] • [\${readout.level}]\` : '';
    indicator.hidden = !readout;
    const available = !!view && channel?.controls === true;
    el('sessionToggle').hidden = !hasSession;
    el('delivery').hidden = !available || !channel?.busy;
    el('clearQueue').hidden = channel?.type !== 'rpc';
    for (const button of document.querySelectorAll('[data-control]')) {
      const action = button.dataset.control;
      button.disabled = !available || !!controlRequest ||
        ((action === 'compact' || action === 'model') && channel?.busy);
    }
    renderSlash();
  }

  function slashToken() {
    const token = composer.value.split(/\\s/, 1)[0];
    return token.startsWith('/') && composer.selectionEnd <= token.length ? token : '';
  }

  function closeSlash() {
    if (!slashMatches.length) return;
    slashMatches = [];
    el('slashList').hidden = true;
    el('slashList').replaceChildren();
    composer.setAttribute('aria-expanded', 'false');
    composer.removeAttribute('aria-activedescendant');
  }

  function selectSlash(index) {
    slashIndex = index;
    const options = el('slashList').children;
    for (let i = 0; i < options.length; i++) {
      options[i].setAttribute('aria-selected', String(i === index));
    }
    composer.setAttribute('aria-activedescendant', options[index].id);
    options[index].scrollIntoView({ block: 'nearest' });
  }

  function slashRank(name, query) {
    const lower = name.toLowerCase();
    if (lower === query) return 0;
    if (lower.startsWith(query)) return 1;
    let from = 0;
    for (const char of query) {
      from = lower.indexOf(char, from) + 1;
      if (!from) return -1;
    }
    return 2;
  }

  function renderSlash() {
    const token = slashToken();
    if (!token || composing || document.activeElement !== composer || slashDismissed === composer.value) {
      closeSlash();
      return;
    }
    const channel = channels.find(c => c.name === currentChannel);
    const workerNames = controlsConnected && channel?.type === 'rpc' && channel.controlView
      ? channel.slashNames || [] : [];
    const aliases = controlView && channel?.controls && channel.sessionSettings && !controlRequest
      ? Object.keys(sessionAliases).filter(name => name !== '/model' || !channel.busy) : [];
    const query = token.toLowerCase();
    const matches = [...boardNames, ...aliases, ...workerNames.map(name => '/' + name)]
      .map(name => ({ name, rank: slashRank(name, query) }))
      .filter(match => match.rank >= 0)
      .sort((a, b) => a.rank - b.rank || Number(b.name === token) - Number(a.name === token))
      .map(match => match.name);
    if (!matches.length) { closeSlash(); return; }
    if (matches.length === slashMatches.length && matches.every((name, i) => name === slashMatches[i])) return;
    const selected = matches.indexOf(slashMatches[slashIndex]);
    slashMatches = matches;
    const list = el('slashList');
    list.replaceChildren(...matches.map((name, i) => {
      const option = document.createElement('li');
      option.id = 'slash-option-' + i;
      option.setAttribute('role', 'option');
      option.textContent = Object.hasOwn(sessionAliases, name) ? name + ' ' + sessionAliases[name] : name;
      option.onclick = () => { if (list.children[i] === option) insertSlash(name); };
      return option;
    }));
    list.hidden = false;
    composer.setAttribute('aria-expanded', 'true');
    selectSlash(selected < 0 ? 0 : selected);
  }

  function updateDraft() {
    draftRevision++;
    slashDismissed = undefined;
    closeSlash();
    renderSlash();
  }

  function insertSlash(name) {
    const token = slashToken();
    if (composing || !token || !slashMatches.includes(name)) return;
    composer.value = name + (composer.value.slice(token.length) || ' ');
    composer.focus();
    composer.setSelectionRange(name.length + 1, name.length + 1);
    updateDraft();
  }

  function slashKey(event) {
    if (composing || event.isComposing || event.keyCode === 229 || (event.repeat && event.key === 'Enter')) {
      if (event.key === 'Enter') event.preventDefault();
      return;
    }
    renderSlash();
    if (!slashMatches.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      selectSlash((slashIndex + step + slashMatches.length) % slashMatches.length);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      slashDismissed = composer.value;
      closeSlash();
    } else if (event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) {
      event.preventDefault();
      insertSlash(slashMatches[slashIndex]);
    }
  }

  function toggleSession() {
    const panel = el('sessionPanel');
    panel.hidden = !panel.hidden;
    el('sessionToggle').setAttribute('aria-expanded', String(!panel.hidden));
    if (panel.hidden) return;
    const channel = channels.find(c => c.name === currentChannel);
    if (!controlView) showControlResult('Session offline. Reconnect before using controls.');
    else if (!channel?.controls) showControlResult('This terminal needs an updated /mirc extension.');
    else if (!controlRequest) void runControl('status');
  }

  function submitControl(event, action) {
    event.preventDefault();
    void runControl(action);
  }

  function compactSession() {
    if (confirm('Compact this session using its current model?')) void runControl('compact');
  }

  const controlErrors = {
    invalid: 'Enter plain prompt text, a valid name, or a known provider/model ID.',
    channel: 'Select a worker or attached terminal.',
    offline: 'Session offline. Reconnect and try again.',
    disconnected: 'Session connection changed. Check it before retrying.',
    legacy: 'Update the terminal extension and run /mirc again.',
    mode: 'Queue clearing is only available for browser workers.',
    pending: 'A session control is already in progress.',
    busy: 'Wait for the session and any queued work to finish.',
    idle: 'The terminal is idle. Use Send to start a new turn.',
    unsupported: 'This Pi version or mode does not support this session control safely.',
    unverified: 'The terminal could not verify its board connection. Check /mirc before retrying.',
    timeout: 'No confirmation from Pi. Check the session before retrying.',
  };
  const controlFailures = {
    compact: 'Compaction failed or was declined. It can require more conversation history.',
    model: 'Model not changed. Check the provider and model ID in Pi.',
  };

  function showSettingResult(action, data) {
    if (action === 'thinking') {
      el('thinkingLevel').value = data.level;
      showControlResult('Effective thinking: ' + data.level + '.');
    } else {
      setThinkingOptions(thinkingLevels, 'off');
      showControlResult('Model changed for this session. Refresh status for thinking levels.');
    }
  }

  async function runControl(action) {
    const channel = channels.find(c => c.name === currentChannel);
    if (!controlView || !channel?.controls || controlRequest) return;
    const args = {};
    const input = el('input');
    if (action === 'steer' || action === 'followUp') {
      if (!input.value.trim()) { input.focus(); return; }
      args.text = input.value;
    } else if (action === 'rename') args.name = el('sessionName').value;
    else if (action === 'thinking') args.level = el('thinkingLevel').value;
    else if (action === 'model') {
      const model = el('sessionModel').value.trim();
      const separator = model.indexOf('/');
      if (separator < 1) { showControlResult('Enter provider/model-id.'); return; }
      args.provider = model.slice(0, separator);
      args.modelId = model.slice(separator + 1);
    }
    const epoch = controlEpoch;
    const request = new AbortController();
    controlRequest = request;
    renderControls();
    showControlResult(action === 'compact' ? 'Compacting with the current model…' : 'Waiting for Pi…');
    try {
      const res = await fetch('/api/control', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: currentChannel, view: controlView, action, ...args }),
        signal: request.signal,
      });
      const data = await res.json();
      if (epoch !== controlEpoch) return;
      if (!data.ok) {
        showControlResult(controlErrors[data.error] || controlFailures[action] || 'Pi did not complete that action. Check the session before retrying.');
        return;
      }
      if (action === 'status') {
        setThinkingOptions(data.levels || thinkingLevels, data.level);
        const state = data.compacting ? 'Compacting' : data.busy ? 'Busy' : 'Idle';
        const counts = channel.type === 'rpc'
          ? \` · \${data.pending} queued · \${data.messages} messages · \${data.toolCalls} tool calls · \${data.tokens} tokens\`
          : '';
        showControlResult(\`[\${state}] Thinking: \${data.level}\${counts}\`);
      } else if (action === 'steer' || action === 'followUp') {
        if (input.value === args.text) input.value = '';
        showControlResult({
          queued: action === 'steer' ? 'Steer queued.' : 'Follow-up queued.',
          started: 'The worker was idle and started a new turn.',
          handled: 'Pi handled the message without queuing it.',
          submitted: 'Message submitted to the terminal.',
        }[data.disposition]);
      } else if (action === 'clearQueue') {
        showControlResult(\`Cleared \${data.steering} steering and \${data.followUp} follow-up messages.\`);
      } else if (action === 'rename') {
        if (el('sessionName').value === args.name) el('sessionName').value = '';
        showControlResult('Session renamed.');
      } else if (action === 'compact') showControlResult('Compaction complete.');
      else if (action === 'thinking' || action === 'model') showSettingResult(action, data);
    } catch {
      if (epoch === controlEpoch) showControlResult('Lost contact with the board. Check the session before retrying.');
    } finally {
      if (controlRequest === request) {
        controlRequest = undefined;
        renderControls();
      }
    }
  }

  function updateStatus(ch, status, busy, turnStart) {
    if (ch !== currentChannel) return;
    if (timerHandle) { clearInterval(timerHandle); timerHandle = null; }

    const renderBar = () => {
      const line = document.getElementById("statusLine");
      const elapsed = (busy && turnStart) ? \` \${((Date.now() - turnStart) / 1000).toFixed(1)}s\` : "";
      const chIdx = Math.max(1, channels.findIndex(c => c.name === ch) + 1);
      const timeStr = new Date().toTimeString().slice(0, 5);
      const state = status || "idle";

      if (currentTheme === "bitchx") {
        line.textContent = \`[\${timeStr}] [rob(+i)] [\${chIdx}:#\${ch}(+nt)] [state:\${state}]\${elapsed ? \` [turn:\${elapsed.trim()}]\` : ""}\`;
        line.classList.add("visible");
        return;
      }
      if (currentTheme === "irssi") {
        line.textContent = \`[\${timeStr}] [rob(+i)] [\${chIdx}:#\${ch}] [\${state}\${elapsed}]\`;
        line.classList.add("visible");
        return;
      }
      if (currentTheme === "erc") {
        line.textContent = \`-U:--- #\${ch} (ERC:rob [pi-lan])---\${state}\${elapsed}---------\`;
        line.classList.add("visible");
        return;
      }

      if (state !== "idle") {
        line.textContent = \`* pi-\${ch} \${state}\${elapsed}\`;
        line.classList.add("visible");
      } else {
        line.classList.remove("visible");
      }
    };

    renderBar();
    if (busy && turnStart) {
      timerHandle = setInterval(renderBar, 500);
    }
  }

  function appendMsgDom(m) {
    if (m.channel !== currentChannel) return;
    const log = document.getElementById("log");
    const div = document.createElement("div");
    const time = (m.ts || "").slice(11, 16);
    if (m.kind === "system") {
      div.className = "msg system";
      let prefix = "* ";
      if (currentTheme === "bitchx") prefix = "-!- ";
      else if (currentTheme === "mirc") prefix = "*** ";
      else if (currentTheme === "irssi" || currentTheme === "glowingbear") prefix = "--> ";
      div.innerHTML = \`<span class="ts">\${time}</span>\${prefix}\${escapeHtml(m.text)}\`;
    } else {
      const isHuman = m.author === "rob";
      const cls = isHuman ? "human" : "agent";
      div.className = \`msg \${isHuman ? "chat-human" : "chat-agent"}\`;
      let nickDisplay = \`&lt;\${escapeHtml(m.author)}&gt;\`;
      if (currentTheme === "irssi" || currentTheme === "glowingbear") {
        nickDisplay = \`\${isHuman ? "" : "@"}\${escapeHtml(m.author)}\`;
      } else if (currentTheme === "bitchx") {
        nickDisplay = \`&lt;\${isHuman ? "" : "@"}\${escapeHtml(m.author)}&gt;\`;
      } else if (currentTheme === "textual" || currentTheme === "colloquy") {
        nickDisplay = \`\${escapeHtml(m.author)}:\`;
      }
      div.innerHTML = \`<span class="ts">\${time}</span><span class="nick \${cls}">\${nickDisplay}</span> <span class="chat-body">\${escapeHtml(m.text)}</span>\`;
    }
    if (m.requestId) {
      const reference = document.createElement("span");
      reference.className = "ts";
      reference.textContent = " [request " + m.requestId + "]";
      (div.querySelector(".chat-body") || div).appendChild(reference);
    }
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
  }

  async function switchChannel(name) {
    if (currentChannel !== name) resetControls();
    currentChannel = name;
    localStorage.setItem("pi_irc_channel", name);
    renderTabs();
    const res = await fetch(\`/api/messages?channel=\${encodeURIComponent(name)}\`);
    const msgs = await res.json();
    if (name !== currentChannel) return;
    const log = document.getElementById("log");
    log.innerHTML = "";
    msgs.forEach((m, idx) => {
      if (idx === Math.max(0, msgs.length - 2) && msgs.length > 2) {
        const marker = document.createElement("div");
        marker.className = "new-marker";
        marker.textContent = "New Messages";
        log.appendChild(marker);
      }
      appendMsgDom(m);
    });
  }

  async function loadChannels() {
    const updates = channelUpdates;
    const res = await fetch("/api/channels");
    const list = await res.json();
    if (updates === channelUpdates) channels = list;
    if (!channels.some(c => c.name === currentChannel)) {
      currentChannel = "lobby";
    }
    renderTabs();
  }

  async function sendRaw(text) {
    if (!text.trim()) return;
    const res = await fetch("/api/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel: currentChannel, view: controlView, text, author: "rob" })
    });
    const data = await res.json();
    if (data.setTheme) {
      applyTheme(data.setTheme);
    }
    if (data.switchTo) {
      await loadChannels();
      await switchChannel(data.switchTo);
    }
    return data;
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (composing) return;
    const text = composer.value;
    const token = text.trimStart().split(/\\s/, 1)[0];
    if (!token) return;
    const alias = Object.hasOwn(sessionAliases, token) ? token.slice(1) : null;
    const keepDraft = token.startsWith('!') || (token.startsWith('/') && !boardNames.includes(token.toLowerCase()));
    const epoch = controlEpoch;
    const revision = draftRevision;
    if (keepDraft && slashRequest?.epoch === epoch) return;
    const request = { epoch };
    if (keepDraft) slashRequest = request;
    else composer.value = '';
    slashDismissed = text;
    closeSlash();
    try {
      const data = await sendRaw(text);
      if (!keepDraft || epoch !== controlEpoch) return;
      if (!data.ok) {
        showControlResult({
          'slash-unavailable': 'Command unavailable. Type / for suggestions.',
          'slash-length': 'Keep slash commands to 8,192 characters or fewer.',
          'slash-skill': 'Pi could not read the skill file. Check the worker before retrying.',
          'slash-usage': 'Use ' + token + ' ' + sessionAliases[token] + ' or the Session controls.',
          'shell-command': 'Shell commands are not accepted by the board.',
        }[data.error] || controlErrors[data.error] || controlFailures[alias] || 'Pi did not acknowledge the command. Check the worker before retrying.');
      } else {
        if (!composing && revision === draftRevision && composer.value === text) composer.value = '';
        if (alias) showSettingResult(alias, data);
        else showControlResult(data.disposition === 'started' ? 'Pi started a new turn.' : 'Pi handled the command.');
      }
    } catch {
      if (epoch === controlEpoch) showControlResult('Lost contact with the board. Check the session before retrying.');
    } finally {
      if (slashRequest === request) slashRequest = undefined;
    }
  }

  function toggleNewChannel(open = el('newChannelPanel').hidden) {
    el('newChannelPanel').hidden = !open;
    for (const id of ['newChannelToggle', 'mircNew']) el(id).setAttribute('aria-expanded', String(open));
    if (open) el('newChannelName').focus();
  }

  async function submitNewChannel(event) {
    event.preventDefault();
    const button = el('newChannelSubmit');
    if (button.disabled) return;
    const name = el('newChannelName');
    const cwd = el('newChannelCwd');
    const result = el('newChannelResult');
    button.disabled = true;
    result.textContent = '';
    try {
      const res = await fetch('/api/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: name.value, cwd: cwd.value }),
      });
      const data = await res.json();
      if (!res.ok) {
        result.textContent = data.error;
        return;
      }
      await loadChannels();
      await switchChannel(data.switchTo);
      name.value = '';
      cwd.value = '';
      toggleNewChannel(false);
      composer.focus();
    } catch {
      result.textContent = 'Lost contact with the board. Check the channel list before retrying.';
    } finally {
      button.disabled = false;
    }
  }

  function promptTopic() {
    const t = prompt("Set channel topic:");
    if (t) sendRaw("/topic " + t.trim());
  }

  function promptTheme() {
    const t = prompt("Theme (default, bitchx, mirc, irssi, textual, thelounge, quassel, erc, colloquy, glowingbear):");
    if (t) sendRaw("/theme " + t.trim());
  }

  const es = new EventSource("/api/events");
  es.addEventListener("message", (e) => appendMsgDom(JSON.parse(e.data)));
  es.addEventListener("error", () => {
    controlsConnected = false;
    renderControls();
  });
  es.addEventListener("channels", (e) => {
    controlsConnected = true;
    channelUpdates++;
    channels = JSON.parse(e.data);
    renderTabs();
  });
  es.addEventListener("status", (e) => {
    const s = JSON.parse(e.data);
    channelUpdates++;
    const ch = channels.find(c => c.name === s.channel);
    if (ch) {
      if (ch.controlView !== s.controlView) ch.slashNames = [];
      Object.assign(ch, s);
      renderTabs();
    }
  });

  (async () => {
    applyTheme(currentTheme);
    await loadChannels();
    await switchChannel(currentChannel);
  })();
</script>
</body>
</html>`;
}

const lan = getLanAddress();
const LAN_IP = lan?.address ?? '127.0.0.1';
const hostStop = `mirc-stop-v1:${randomUUID()}`;
let listening = false;

async function handleRequest(req, res) {
  const base = `http://${req.headers.host || 'localhost'}`;
  const url = new URL(req.url, base);
  // Host and proxy headers cannot authorize a stop. Browser POSTs cannot omit Origin
  // and set this custom header, and there is no CORS authorization for the route.
  const local = req.socket.remoteAddress === '127.0.0.1' && req.headers.origin === undefined;

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return controlResponse(
      res,
      {
        ok: listening,
        lanUrl: `http://${LAN_IP}:${PORT}`,
        ...(local ? { mircHostStop: hostStop } : {}),
      },
      listening ? 200 : 503,
    );
  }
  if (!listening) return controlResponse(res, { ok: false, error: 'Board is not ready.' }, 503);

  if (req.method === 'POST' && url.pathname === '/api/host/stop') {
    if (!local || req.headers['x-mirc-host-stop'] !== hostStop)
      return controlResponse(res, { ok: false, error: 'Host stop forbidden.' }, 403);
    await stopBoard(res);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderHtml());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/channels') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getChannelList()));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/channels') {
    await handleCreateChannel(req, res, base);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/messages') {
    const ch = sanitizeChannel(url.searchParams.get('channel') || 'lobby');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(readMessages(ch)));
    return;
  }

  if (req.method === 'HEAD' && url.pathname === '/api/events') {
    const owner = attachments.get(url.searchParams.get('channel'));
    const controlId = url.searchParams.get('controlId');
    const selected =
      owner?.id === url.searchParams.get('attachmentId') &&
      owner?.stream?.writable &&
      (controlId === null || owner.replies.has(controlId));
    res.writeHead(selected ? 200 : 409, {
      'Cache-Control': 'no-store',
      ...(selected ? { 'X-Mirc-Stream': 'selected' } : {}),
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/events') {
    const ch = url.searchParams.get('channel');
    const isPiStream = url.searchParams.has('attachmentId');
    if (isPiStream) {
      const owner = attachments.get(ch);
      if (!owner || owner.id !== url.searchParams.get('attachmentId') || owner.stream) {
        res.writeHead(409);
        res.end('Attachment is no longer current or already has an event stream');
        return;
      }
      clearTimeout(owner.pendingTimeout);
      owner.pendingTimeout = null;
      owner.stream = res;
      res.once('close', () => detachChannel(ch, owner));
    } else {
      sseClients.add(res);
      res.once('close', () => sseClients.delete(res));
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed && !res.closed && !res.writableNeedDrain) {
        res.write(': heartbeat\n\n');
      }
    }, SSE_HEARTBEAT_INTERVAL).unref();
    res.once('close', () => clearInterval(heartbeat));

    if (isPiStream) {
      broadcast('channels', getChannelList());
      appendMessage(ch, { kind: 'system', text: `Terminal session attached to #${ch}` });
    } else {
      res.write(eventFrame('channels', getChannelList()));
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/send') {
    const body = await readJsonBody(req);
    if (!listening) return controlResponse(res, { ok: false, error: 'Board is stopping.' }, 503);
    const ch = sanitizeChannel(body.channel || 'lobby');
    const text = typeof body.text === 'string' ? body.text.trimStart() : '';
    const author = String(body.author || 'rob').trim();
    if (text.startsWith('/')) {
      const result = await handleSlash(ch, text, author, body.view);
      return controlResponse(res, { ok: true, ...result });
    }
    if (text.startsWith('!')) return controlResponse(res, { ok: false, error: 'shell-command' });
    if (text) sendPromptToChannel(ch, text.trimEnd(), author);
    controlResponse(res, { ok: true });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/control') {
    await handleBrowserControl(req, res);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/control-result') {
    const body = await readJsonBody(req, 4096);
    const owner = attachments.get(body.channel);
    const pending =
      owner?.id === body.attachmentId && owner?.stream?.writable && owner.replies.get(body.id);
    const result =
      pending && pending.expected === body.action && parseAttachedResult(body.action, body.result);
    if (result) pending.finish(result);
    controlResponse(res, result ? { ok: true } : { ok: false }, result ? 200 : 409);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/attach') {
    const body = await readJsonBody(req);
    if (!listening) return controlResponse(res, { ok: false, error: 'Board is stopping.' }, 503);
    const ch = sanitizeChannel(body.channel || path.basename(body.cwd || 'terminal'));
    const conflict =
      (ch === 'lobby' && 'reserved') ||
      (meta.channels[ch]?.type === 'rpc' && 'an RPC worker channel') ||
      (attachments.has(ch) && 'already attached to another Pi session');
    if (conflict) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: false,
          error: `#${ch} is ${conflict}. Choose a different channel for /mirc.`,
        }),
      );
      return;
    }
    meta.channels[ch] = {
      name: ch,
      type: 'attached',
      topic: body.topic || `Attached terminal session (${body.cwd || ''})`,
      cwd: body.cwd || process.cwd(),
      status: 'idle',
      busy: false,
    };
    const attachmentId = randomUUID();
    const owner = {
      id: attachmentId,
      stream: null,
      pendingTimeout: null,
      view: randomUUID(),
      controls: body.controls === CONTROL_PROTOCOL ? CONTROL_PROTOCOL : undefined,
      sessionSettings: body.controls === CONTROL_PROTOCOL && body.sessionSettings === true,
      readout: null,
      readoutRevision: 0,
      replies: new Map(),
    };
    attachments.set(ch, owner);
    owner.pendingTimeout = setTimeout(() => {
      if (!owner.stream)
        detachChannel(ch, owner, `Terminal attachment to #${ch} expired before connecting.`);
    }, ATTACH_STREAM_TIMEOUT);
    saveMeta(meta);
    broadcast('channels', getChannelList());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({ ok: true, channel: ch, attachmentId, lanUrl: `http://${LAN_IP}:${PORT}` }),
    );
    return;
  }

  if (req.method === 'POST' && ['/api/detach', '/api/bridge'].includes(url.pathname)) {
    const body = await readJsonBody(req);
    const ch = body.channel;
    const owner = attachments.get(ch);
    if (owner && owner.id === body.attachmentId) {
      if (url.pathname === '/api/detach') {
        detachChannel(ch, owner);
      } else if (body.unverifiedAction === 'prompt' || body.unverifiedAction === 'abort') {
        if (owner.stream?.writable && typeof body.requestId === 'string' && body.requestId.trim()) {
          const action = body.unverifiedAction === 'prompt' ? 'Prompt' : 'Abort';
          appendMessage(ch, {
            kind: 'system',
            requestId: body.requestId,
            text: `${action} ignored: the terminal could not verify its attachment to #${ch}. Check the terminal before trying again.`,
          });
        }
      } else {
        if (
          owner.stream?.writable &&
          isCount(body.readoutRevision) &&
          body.readoutRevision > owner.readoutRevision
        ) {
          owner.readoutRevision = body.readoutRevision;
          const { provider, modelId, level } = body.readout ?? {};
          updateReadout(owner, sessionReadout(provider, modelId, level));
        }
        if (body.status !== undefined) setChannelStatus(ch, body.status, Boolean(body.busy));
        if (body.message) {
          appendMessage(ch, {
            kind: body.kind || 'chat',
            author: body.author || `pi-${ch}`,
            text: body.message,
            fromTerminal: true,
          });
        }
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  res.writeHead(404);
  res.end('Not found');
}

const server = http.createServer(handleRequest);
const localServer = LAN_IP !== '127.0.0.1' ? http.createServer(handleRequest) : undefined;
const listeners = localServer ? [server, localServer] : [server];
const stopSignals = ['SIGHUP', 'SIGINT', 'SIGTERM'];

function stopOnSignal(signal) {
  if (listening) void stopBoard(undefined, signal);
}

async function stopBoard(response, signal) {
  listening = false;
  for (const listener of listeners) listener.close();
  for (const [ch, owner] of attachments) releaseAttachment(ch, owner);
  for (const res of sseClients) res.end();
  for (const [ch, worker] of rpcWorkers) releaseWorker(ch, worker);

  for (const child of ownedChildren.keys()) child.kill();
  const force = setTimeout(() => {
    for (const child of ownedChildren.keys()) {
      child.kill('SIGKILL');
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  }, 1000);
  await Promise.all(ownedChildren.values());
  clearTimeout(force);

  // Acknowledge only after both listeners stopped accepting and the children were reaped.
  if (response && !response.destroyed) {
    await new Promise((resolve) => {
      response.once('close', resolve);
      response.setHeader('Connection', 'close');
      controlResponse(response, { stopped: hostStop });
    });
  }
  // Drop any remaining requests (e.g. clients still uploading a body).
  for (const listener of listeners) listener.closeAllConnections();
  for (const stopSignal of stopSignals) process.off(stopSignal, stopOnSignal);
  if (signal) process.kill(process.pid, signal);
}

function listen(listener, host) {
  return new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(PORT, host, () => {
      listener.off('error', reject);
      resolve();
    });
  });
}

function advertiseLocal({ name, address }) {
  let registrar;
  try {
    registrar = spawn(
      '/usr/bin/dns-sd',
      ['-i', name, '-P', 'mirc', '_http._tcp', 'local', String(PORT), 'mirc.local.', address],
      { stdio: 'ignore' },
    );
  } catch {
    return;
  }
  // Bonjour is optional. Neither starting nor keeping this process proves the name resolves.
  registrar.on('error', () => {});
  ownChild(registrar);
}

try {
  await listen(server, LAN_IP);
  if (localServer) await listen(localServer, '127.0.0.1');
  listening = true;
  for (const signal of stopSignals) process.on(signal, stopOnSignal);
  process.once('exit', () => {
    for (const child of ownedChildren.keys()) child.kill('SIGKILL');
  });
  console.log(`mPiRC LAN URL:   http://${LAN_IP}:${PORT}`);
  console.log(`mPiRC host URL:  http://127.0.0.1:${PORT}`);
} catch (err) {
  console.error(`mPiRC could not listen: ${err.message}`);
  process.exit(1);
}

if (
  process.platform === 'darwin' &&
  process.env.PI_MIRC_ADVERTISE_LOCAL === '1' &&
  lan &&
  !lan.address.startsWith('127.')
) {
  advertiseLocal(lan);
}
