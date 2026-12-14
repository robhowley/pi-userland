/* global process, console, setTimeout, clearTimeout, URL */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.PI_BOARD_PORT || 8787);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error('PI_BOARD_PORT must be an integer from 1 to 65535');
}
const DATA_DIR = path.resolve(process.env.PI_BOARD_DIR || './.pi-irc-board');
const CHANNELS_DIR = path.join(DATA_DIR, 'channels');
const META_FILE = path.join(DATA_DIR, 'meta.json');
const WORKER_CLI = process.env.PI_BOARD_PI;
const HOST_CLI = process.env.PI_BOARD_HOST_CLI;
const WORKER_START_TIMEOUT = 10_000;
const HANDSHAKE_ID = 'mirc-ready';
const ATTACH_STREAM_TIMEOUT = 3000;

fs.mkdirSync(CHANNELS_DIR, { recursive: true });

function getLanIp() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const iface of ifaces || []) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return '127.0.0.1';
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
          topic:
            'Commands: /new <channel> [prompt] | /theme <name> | /topic <text> | /stop | /kill',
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
    topic: 'Commands: /new <channel> [prompt] | /theme <name> | /topic <text> | /stop | /kill',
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
    online: isOnline(meta.channels[ch]),
    turnStart: meta.channels[ch]?.turnStart || null,
  });
}

function detachChannel(ch, owner, text = `Terminal session detached from #${ch}`) {
  if (attachments.get(ch) !== owner) return;
  attachments.delete(ch);
  clearTimeout(owner.pendingTimeout);
  owner.stream?.end();
  appendMessage(ch, { kind: 'system', text });
  setChannelStatus(ch, 'detached', false);
}

function ensureRpcWorker(ch) {
  const info = meta.channels[ch];
  if (!info || info.type !== 'rpc') return null;
  if (rpcWorkers.has(ch)) return rpcWorkers.get(ch);

  const cwd = info.cwd && fs.existsSync(info.cwd) ? info.cwd : process.cwd();
  const executable = WORKER_CLI || (HOST_CLI ? process.execPath : 'pi');
  const args = !WORKER_CLI && HOST_CLI ? [HOST_CLI] : [];
  const proc = spawn(executable, [...args, '--mode', 'rpc', '--session', channelSessionPath(ch)], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const worker = { proc, ready: false, pending: [], textAccum: '', turnStart: null };
  rpcWorkers.set(ch, worker);
  setChannelStatus(ch, 'starting...', false);

  let stderr = '';
  let buffer = '';
  const deadline = setTimeout(
    () => stopWorker('no get_state response within 10 seconds'),
    WORKER_START_TIMEOUT,
  );

  function stopWorker(reason) {
    clearTimeout(deadline);
    if (rpcWorkers.get(ch) !== worker) return;
    rpcWorkers.delete(ch);
    // No prompt has run while starting; do not leave a failed worker alive for the retry.
    proc.kill(worker.ready ? 'SIGTERM' : 'SIGKILL');
    if (worker.ready) {
      setChannelStatus(ch, 'offline', false);
      appendMessage(ch, {
        kind: 'system',
        text: `pi-${ch} disconnected (${reason}). Send a message to restart it.`,
      });
    } else {
      setChannelStatus(ch, 'startup failed', false);
      const diagnostic = stderr.trim() ? `: ${stderr.trim()}` : '';
      const unsent = worker.pending.length ? ' Queued messages were not sent.' : '';
      const command = args[0] || executable;
      appendMessage(ch, {
        kind: 'system',
        text: `pi-${ch} failed to start (${command}; ${reason})${diagnostic}.${unsent} Check PI_BOARD_PI or PATH, then send a message to retry.`,
      });
    }
  }

  proc.on('error', (err) => stopWorker(err.message));
  proc.stdin.on('error', (err) => {
    // For a closed pipe, let close report the exit code and final stderr.
    if (err.code !== 'EPIPE') stopWorker(err.message);
  });
  proc.on('close', (code, signal) => stopWorker(signal || `exit ${code}`));
  proc.stderr.setEncoding('utf8').on('data', (chunk) => {
    if (!worker.ready) stderr = (stderr + chunk).slice(-2000);
    else if (rpcWorkers.get(ch) === worker && chunk.trim()) {
      appendMessage(ch, { kind: 'system', author: 'stderr', text: chunk.trim() });
    }
  });
  proc.stdout.setEncoding('utf8').on('data', (chunk) => {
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
        if (event.success !== true || typeof event.data?.sessionId !== 'string') {
          stopWorker(event.error || 'invalid get_state response');
          continue;
        }
        clearTimeout(deadline);
        worker.ready = true;
        setChannelStatus(ch, 'idle', false);
        appendMessage(ch, {
          kind: 'system',
          text: `pi-${ch} [pi@local] has joined #${ch} (RPC ready, cwd: ${cwd})`,
        });
        if (stderr.trim())
          appendMessage(ch, { kind: 'system', author: 'stderr', text: stderr.trim() });
        for (const message of worker.pending.splice(0)) sendRpcPrompt(worker, message);
      }
    }
  });
  proc.once('spawn', () => {
    proc.stdin.write(JSON.stringify({ type: 'get_state', id: HANDSHAKE_ID }) + '\n');
  });
  return worker;
}

function sendRpcPrompt(worker, message) {
  worker.proc.stdin.write(
    JSON.stringify({ type: 'prompt', message, streamingBehavior: 'steer' }) + '\n',
  );
}

function handleRpcEvent(ch, worker, ev) {
  if (ev.type === 'response' && ev.success === false) {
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
  } else if (ev.type === 'agent_settled') {
    setChannelStatus(ch, 'idle', false);
  }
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

  if (info.type === 'attached') {
    const stream = attachments.get(ch)?.stream;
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
    appendMessage(ch, { kind: 'chat', author, text });
    if (worker.ready) sendRpcPrompt(worker, text);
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

function handleCommand(ch, rawText, author = 'rob') {
  const parts = rawText.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();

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
    if (!meta.channels[target]) {
      meta.channels[target] = {
        name: target,
        type: 'rpc',
        topic: initialPrompt || `RPC worker #${target}`,
        cwd: process.cwd(),
        status: 'offline',
        busy: false,
      };
      saveMeta(meta);
      broadcast('channels', getChannelList());
      appendMessage(ch, { kind: 'system', author: 'system', text: `Created channel #${target}` });
    }
    ensureRpcWorker(target);
    if (initialPrompt) {
      sendPromptToChannel(target, initialPrompt, author);
    }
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
      rpcWorkers.delete(target);
      worker.proc.kill(worker.ready ? 'SIGTERM' : 'SIGKILL');
    }
    const owner = attachments.get(target);
    attachments.delete(target);
    clearTimeout(owner?.pendingTimeout);
    owner?.stream?.end(eventFrame('control', { channel: target, action: 'close' }));
    delete meta.channels[target];
    saveMeta(meta);
    broadcast('channels', getChannelList());
    appendMessage('lobby', { kind: 'system', author: 'system', text: `Closed channel #${target}` });
    return { switchTo: 'lobby' };
  }

  appendMessage(ch, {
    kind: 'system',
    author: 'system',
    text: `Unknown command: ${cmd}. Available: /new, /theme, /topic, /stop, /kill`,
  });
  return {};
}

function isOnline(channel) {
  return (
    channel?.type === 'lobby' ||
    (channel?.type === 'attached' && attachments.get(channel.name)?.stream?.writable === true) ||
    (channel?.type === 'rpc' && rpcWorkers.get(channel.name)?.ready === true)
  );
}

function getChannelList() {
  return Object.values(meta.channels).map((c) => ({ ...c, online: isOnline(c) }));
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk.toString()));
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        resolve({});
      }
    });
  });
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
    .controls-right { display: flex; gap: 6px; align-items: center; flex-shrink: 0; }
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
    .msg .nick { font-weight: bold; margin-right: 6px; font-family: var(--font-mono); }
    .nick.human { color: var(--human); }
    .nick.agent { color: var(--agent); }
    .msg.system { color: var(--muted); font-size: 12px; font-family: var(--font-mono); }
    .msg pre {
      margin: 4px 0 0 0;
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
      margin-right: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    [data-theme="irssi"] .msg pre, [data-theme="glowingbear"] .msg pre { margin: 0; }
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
      gap: 6px;
      padding: 6px 10px 0 10px;
      background: var(--panel);
      overflow-x: auto;
      flex-shrink: 0;
    }
    [data-theme="erc"] .quick-pills { display: none; }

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
      <span class="mirc-toolbtn" onclick="promptNew()">New</span>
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
    </div>
  </div>

  <div class="bitchx-banner" id="bitchxBanner"></div>

  <div class="workspace">
    <div class="log" id="log"></div>
    <aside class="nicklist" id="nicklist"></aside>
  </div>

  <div class="status-line" id="statusLine"></div>
  <div class="quick-pills">
    <button class="pill" type="button" onclick="promptNew()">+ /new</button>
    <button class="pill" type="button" onclick="sendRaw('/stop')">/stop</button>
    <button class="pill" type="button" onclick="promptTopic()">/topic</button>
    <button class="pill" type="button" onclick="promptTheme()">/theme</button>
    <button class="pill" type="button" onclick="sendRaw('/kill')">/kill</button>
  </div>
  <form class="composer" onsubmit="handleSubmit(event)">
    <span class="erc-prompt">ERC&gt;</span>
    <input id="input" type="text" placeholder="Message channel, /new <name>, or /theme..." autocomplete="off" />
    <button class="send" type="submit">Send</button>
  </form>

<script>
  let currentChannel = localStorage.getItem("pi_irc_channel") || "lobby";
  let currentTheme = localStorage.getItem("pi_irc_theme") || "default";
  let channels = [];
  let timerHandle = null;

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
      div.innerHTML = \`<span class="ts">\${time}</span><span class="nick \${cls}">\${nickDisplay}</span><pre>\${escapeHtml(m.text)}</pre>\`;
    }
    if (m.requestId) {
      const reference = document.createElement("span");
      reference.className = "ts";
      reference.textContent = " [request " + m.requestId + "]";
      (div.querySelector("pre") || div).appendChild(reference);
    }
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
  }

  async function switchChannel(name) {
    currentChannel = name;
    localStorage.setItem("pi_irc_channel", name);
    renderTabs();
    const res = await fetch(\`/api/messages?channel=\${encodeURIComponent(name)}\`);
    const msgs = await res.json();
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
    const res = await fetch("/api/channels");
    channels = await res.json();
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
      body: JSON.stringify({ channel: currentChannel, text, author: "rob" })
    });
    const data = await res.json();
    if (data.setTheme) {
      applyTheme(data.setTheme);
    }
    if (data.switchTo) {
      await loadChannels();
      await switchChannel(data.switchTo);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    const input = document.getElementById("input");
    const text = input.value;
    input.value = "";
    await sendRaw(text);
  }

  function promptNew() {
    const name = prompt("New channel name (e.g. auth-fix):");
    if (name) sendRaw("/new " + name.trim());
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
  es.addEventListener("channels", (e) => {
    channels = JSON.parse(e.data);
    renderTabs();
  });
  es.addEventListener("status", (e) => {
    const s = JSON.parse(e.data);
    const ch = channels.find(c => c.name === s.channel);
    if (ch) { Object.assign(ch, s); renderTabs(); }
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

const LAN_IP = getLanIp();
let listening = false;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderHtml());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    res.writeHead(listening ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: listening, lanUrl: `http://${LAN_IP}:${PORT}` }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/channels') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getChannelList()));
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
    const selected = owner?.id === url.searchParams.get('attachmentId') && owner?.stream?.writable;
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
    if (isPiStream) {
      broadcast('channels', getChannelList());
      appendMessage(ch, { kind: 'system', text: `Terminal session attached to #${ch}` });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/send') {
    const body = await readJsonBody(req);
    const ch = sanitizeChannel(body.channel || 'lobby');
    const text = String(body.text || '').trim();
    const author = String(body.author || 'rob').trim();
    let result = {};

    if (text.startsWith('/')) {
      result = handleCommand(ch, text, author);
    } else if (text) {
      sendPromptToChannel(ch, text, author);
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ...result }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/attach') {
    const body = await readJsonBody(req);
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
    const owner = { id: attachmentId, stream: null, pendingTimeout: null };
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
});

function listen(listener, host) {
  return new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(PORT, host, () => {
      listener.off('error', reject);
      resolve();
    });
  });
}

try {
  await listen(server, LAN_IP);
  if (LAN_IP !== '127.0.0.1') {
    const localServer = http.createServer((req, res) => server.emit('request', req, res));
    await listen(localServer, '127.0.0.1');
  }
  listening = true;
  console.log(`mPiRC LAN URL:   http://${LAN_IP}:${PORT}`);
  console.log(`mPiRC host URL:  http://127.0.0.1:${PORT}`);
  console.log(`mPiRC mDNS URL:  http://${os.hostname()}:${PORT}`);
} catch (err) {
  console.error(`mPiRC could not listen: ${err.message}`);
  process.exit(1);
}
