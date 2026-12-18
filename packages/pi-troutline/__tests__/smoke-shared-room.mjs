/* global process, console, AbortSignal, setTimeout, clearTimeout, URL */
// node __tests__/smoke-shared-room.mjs /absolute/pi-1.9.0/dist/cli.js [--legacy | --pi-only | --shared-api]
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { boardScript, setup, waitFor } from './harness.mjs';
import { browser, fence, relay, seatbelt } from './smoke-shared-browser.mjs';

const [arg, mode, ...other] = process.argv.slice(2);
assert(
  arg &&
    path.isAbsolute(arg) &&
    (!mode || ['--legacy', '--pi-only', '--shared-api'].includes(mode)) &&
    !other.length,
  'Pass an absolute installed Pi 1.9.0 dist/cli.js, optionally --legacy, --pi-only or --shared-api',
);
const entry = await fs.realpath(arg);
// Short path for Chrome's macOS Unix-domain singleton sockets.
process.env.TMPDIR = '/private/tmp';
const h = await setup();
const pages = [];
let board;
const trace = async () =>
  (
    await fs.readFile(h.env.TEST_PI_WIRE, 'utf8').catch((e) => {
      if (e.code === 'ENOENT') return '';
      throw e;
    })
  )
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
const tail = () => h.request('/api/messages?channel=patch');
const gone = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    if (e.code !== 'ESRCH') throw e;
    return true;
  }
};

async function start() {
  await h.releasePort();
  board = h.launch(
    seatbelt,
    ['-p', fence(h, null, true), process.execPath, h.env.TEST_BOARD_SCRIPT],
    {
      PI_TROUTLINE_HOST_CLI: entry,
      TEST_SESSION_TRACE: '1',
    },
  );
  board.child.stdout.resume();
  await waitFor(async () => {
    if (board.child.exitCode !== null || board.child.signalCode !== null)
      throw new Error(`Board startup failed: ${board.stderr()}`);
    return (await h.request('/api/health').catch(() => null))?.ok;
  }, 'token-checked isolated board');
  console.log(`Owned board: ${h.url}`);
}
async function drain() {
  if (!board) return;
  const pids = new Set((await trace()).map((row) => row.pid));
  const { troutlineHostStop } = await h.request('/api/health');
  const res = await h.fetchBoard(h.url + '/api/host/stop', {
    method: 'POST',
    headers: { 'x-troutline-host-stop': troutlineHostStop },
    signal: AbortSignal.timeout(12000),
  });
  assert(res.ok, 'Owned board refused host stop');
  await res.body?.cancel();
  const timer = setTimeout(() => board.child.kill('SIGKILL'), 12000);
  try {
    assert.equal(await board.closed, 0, 'Board failed to drain');
  } finally {
    clearTimeout(timer);
  }
  board = undefined;
  for (const pid of pids) assert(gone(pid), 'Board left an observed Pi process alive');
}
async function sample(nick, pid, expected) {
  const c = await room(),
    m = member(c, nick);
  const offset = (await trace()).length;
  const status = await h.request('/api/control', {
    action: 'status',
    channel: c.name,
    roomId: c.roomId,
    memberId: m.id,
    targetToken: m.targetToken,
    generation: m.generation,
    view: m.controlView,
  });
  assert(status.ok, 'Could not sample the named Pi through its real status control');
  return history(pid, expected, offset);
}

// Direct HTTP only. This gate deliberately cannot produce a browser acceptance pass.
async function sharedApi() {
  async function post(text, fields) {
    const res = await h.fetchBoard(h.url + '/api/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: h.url },
      body: JSON.stringify({ channel: 'patch', text, ...fields }),
      signal: AbortSignal.timeout(12000),
    });
    return res.json(); // stale requests can be HTTP 409 with a typed body
  }
  async function send(text, fields) {
    assert(
      (await post(text, fields)).ok === true,
      `API rejected ${text.startsWith('/') ? text.split(' ')[0] : 'synthetic prompt'}`,
    );
  }
  async function fields(nick, lifecycle = false) {
    const c = await room();
    const m = member(c, nick);
    if (nick) assert(m?.id && m.targetToken, 'Missing member fence');
    return {
      roomId: c.roomId,
      ...(lifecycle && { revision: c.revision }),
      ...(m && {
        memberId: m.id,
        targetToken: m.targetToken,
        view: m.controlView,
        generation: m.generation,
      }),
    };
  }
  await send('/open patch', { channel: 'lobby' });
  const [{ pid: p }] = await launched(1);
  await history(p, []);
  await send('SMOKE-P');
  const primary = await history(p, ['SMOKE-P']);
  const legacy = await waitFor(async () => {
    const c = await room();
    return c?.sessionSettings && c.status === 'idle' && c;
  }, 'ready legacy primary');
  await send('/invite review', { view: legacy.controlView, generation: legacy.generation ?? null });
  const [, { pid: q }] = await launched(2);
  await waitStatus('review', 'idle');
  const initial = await history(q, []);
  assert(
    q !== p &&
      initial.sessionId !== primary.sessionId &&
      initial.sessionFile !== primary.sessionFile,
  );
  const writes = [[p, 'SMOKE-P']];
  await prompts(writes);
  async function turn(nick, pid, command, expected) {
    await waitStatus(nick, 'idle');
    await send(command, await fields(nick));
    const state = await history(pid, expected);
    await fileProof(state.sessionFile, expected);
    writes.push([pid, expected.at(-1)]);
    await prompts(writes);
    return state;
  }
  const reviewed = await turn('review', q, 'Review: SMOKE-Q', ['SMOKE-Q']);
  await send('/topic SMOKE-TOPIC', await fields(null, true));
  await turn('patch', p, 'SMOKE-P2', ['SMOKE-P', 'SMOKE-P2']); // reply begins with review:, never input
  await sample('review', q, ['SMOKE-Q']);
  const reviewFence = await fields('review');
  const previousConversation = member(await room(), 'review').conversationId;
  assert.match(previousConversation, /^[A-Za-z0-9_-]{22}$/);
  const row = (await tail()).find(
    (r) => r.senderMemberId === reviewFence.memberId && r.text === replies.get('SMOKE-Q'),
  );
  const excerpt = row?.text.match(/\[(SMOKE-HANDOFF)\]/)?.[1];
  assert.equal(excerpt, 'SMOKE-HANDOFF');
  const all = ['SMOKE-P', 'SMOKE-P2', excerpt];
  await turn('patch', p, excerpt, all);
  await send('/new review', reviewFence);
  const fresh = await history(q, []);
  assert(fresh.sessionFile !== reviewed.sessionFile && fresh.sessionId !== reviewed.sessionId);
  const current = await fields('review');
  const selectedConversation = member(await room(), 'review').conversationId;
  assert(selectedConversation && selectedConversation !== previousConversation);
  assert(
    current.memberId === reviewFence.memberId && current.targetToken !== reviewFence.targetToken,
  );
  const stale = await post('review: SMOKE-STALE', reviewFence);
  assert(
    stale.ok === false &&
      stale.error === 'stale' &&
      !(await tail()).some((r) => r.text?.includes('SMOKE-STALE')),
    'Stale send was accepted or appended',
  );
  const unchanged = await sample('patch', p, all);
  assert(
    unchanged.sessionFile === primary.sessionFile && unchanged.sessionId === primary.sessionId,
  );
  const selected = await turn('review', q, 'review: SMOKE-R', ['SMOKE-R']);
  assert.equal(selected.sessionFile, fresh.sessionFile);
  for (const nick of ['review', 'patch']) {
    await send(`/kill --nick ${nick}`, await fields(nick, true));
    await waitStatus(nick, 'offline');
  }
  await send('/kill', { ...(await fields(null, true)), confirm: true });
  const closed = await room();
  assert(closed.closed && gone(p) && gone(q));
  const saved = await tail();
  await drain();
  await start();
  assert(
    (await room()).roomId === closed.roomId &&
      (await room()).closed &&
      JSON.stringify(await tail()) === JSON.stringify(saved),
  );
  await send('/open patch', { ...(await fields(null, true)), channel: 'lobby' });
  assert.equal((await waitStatus('review', 'offline')).conversationId, undefined);
  await waitStatus('patch', 'offline');
  await launched(2);
  await send('/open --nick review', await fields('review', true));
  const [, , { pid: r }] = await launched(3);
  const reopened = await history(r, ['SMOKE-R']);
  const ready = await waitStatus('review', 'idle');
  assert.equal(ready.conversationId, selectedConversation);
  assert.notEqual(ready.targetToken, current.targetToken);
  assert(
    r !== p &&
      r !== q &&
      reopened.sessionId === selected.sessionId &&
      reopened.sessionFile === selected.sessionFile,
  );
  await fileProof(primary.sessionFile, all);
  await fileProof(reopened.sessionFile, ['SMOKE-R']);
  await waitStatus('patch', 'offline');
  await prompts(writes);
  await launched(3);
}

async function closePages() {
  const stops = await Promise.allSettled(pages.map((p) => p.close()));
  for (const stop of stops) if (stop.status === 'rejected') throw stop.reason;
}
async function select(page, name) {
  const selector = `Array.from(document.querySelectorAll('#bitchxWindows button,#tabs button')).find(b => b.getBoundingClientRect().width && b.innerText.includes('#${name}'))`;
  await page.until(`!!(${selector})`, `live #${name} tab`);
  await page.dom(`(${selector}).click()`);
  await page.until(
    `document.querySelector('#input').getAttribute('aria-label') === 'Message #${name}'`,
    `selected #${name}`,
  );
}
function text(m) {
  return typeof m.content === 'string' ? m.content : m.content.map((b) => b.text).join('');
}
function chat(messages) {
  return messages.filter((m) => ['user', 'assistant'].includes(m.role));
}
const replies = new Map([
  ['SMOKE-P', 'Primary initial reply'],
  ['SMOKE-P2', 'review: This is output, not an instruction.'],
  ['SMOKE-Q', 'Review finding [SMOKE-HANDOFF] and private remainder'],
  ['SMOKE-HANDOFF', 'Explicit excerpt received'],
  ['SMOKE-R', 'Fresh review reply'],
  ['SMOKE-S', 'Review catch-up reply'],
]);
function correct(messages, prompts) {
  const rows = chat(messages);
  return (
    rows.length === prompts.length * 2 &&
    prompts.every((p, i) => {
      const [user, assistant] = rows.slice(i * 2);
      return (
        user.role === 'user' &&
        text(user) === p &&
        assistant.role === 'assistant' &&
        assistant.provider === 'board-proof' &&
        assistant.model === 'markers' &&
        assistant.stopReason === 'stop' &&
        text(assistant) === replies.get(p)
      );
    })
  );
}
async function history(pid, prompts, offset = 0) {
  const state = await waitFor(
    async () => {
      const rows = (await trace()).slice(offset).filter((r) => r.entry === entry && r.pid === pid);
      const get = rows.findLast((r) => r.record.command === 'get_messages' && r.record.success);
      if (!get || !correct(get.record.data.messages, prompts)) return false;
      assert(
        !JSON.stringify(get.record.data.messages).includes('SMOKE-TOPIC'),
        'Board-only marker reached Pi',
      );
      const state = rows.findLast(
        (r) =>
          r.record.command === 'get_state' &&
          r.record.success &&
          'proof-' + r.record.id === get.record.id,
      )?.record.data;
      if (!state || state.isStreaming || state.isCompacting) return false;
      assert.equal(state.model?.provider, 'board-proof');
      assert.equal(state.model?.id, 'markers');
      return state;
    },
    'idle installed Pi get_state/get_messages pair with exact synthetic turns',
    15000,
  );
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(h.root, `cwd-${pid}.json`), 'utf8')),
    [h.cwd, h.cwd],
    'Pi process and extension cwd must both match the physical fixture project',
  );
  return state;
}
async function fileProof(file, prompts) {
  assert(
    (await fs.realpath(file)) === file && file.startsWith(h.env.PI_TROUTLINE_DIR + '/channels/'),
    'Session escaped the physical test store',
  );
  const lines = (await fs.readFile(file, 'utf8'))
    .trimEnd()
    .split('\n')
    .map((row) => JSON.parse(row));
  assert.equal(lines[0].type, 'session');
  assert.equal(lines[0].cwd, h.cwd, 'Session header cwd');
  assert(
    correct(
      lines.filter((r) => r.type === 'message').map((r) => r.message),
      prompts,
    ),
    'Session file differs from expected synthetic turns',
  );
}
async function launched(count) {
  return waitFor(
    async () => {
      const rows = (await trace()).filter(
        (r) => r.entry === entry && r.record.id === 'troutline-ready' && r.record.success,
      );
      assert(rows.length <= count, 'Unexpected Pi launch');
      return rows.length === count && rows;
    },
    `${count} distinct verified Pi starts`,
    20000,
  );
}
async function prompts(expected) {
  const writes = (await trace()).filter((r) =>
    ['prompt', 'steer', 'follow_up'].includes(r.record.type),
  );
  assert(
    writes.length === expected.length &&
      writes.every(
        (r, i) =>
          r.record.type === 'prompt' &&
          r.pid === expected[i][0] &&
          r.record.message === expected[i][1],
      ),
    'Wrong destination, automatic forwarding, replay or extra Pi input',
  );
}
const rowList = `Array.from(document.querySelectorAll('#log .msg')).map(n => n.innerText)`;
async function visibleReply(page, prompt) {
  await page.until(
    `${rowList}.filter(r => r.includes(${JSON.stringify(replies.get(prompt))})).length === 1`,
    'one visible synthetic reply',
  );
}
try {
  // Stage the unmodified candidate server and existing trace preload under the sandbox root.
  await fs.cp(path.dirname(boardScript), path.join(h.root, 'server'), { recursive: true });
  h.env.TEST_BOARD_SCRIPT = path.join(h.root, 'server/board.mjs');
  for (const f of ['loopback.cjs', 'board-fetch.cjs'])
    await fs.copyFile(new URL(f, import.meta.url), path.join(h.root, f));
  h.env.NODE_OPTIONS = `--require ${JSON.stringify(path.join(h.root, 'loopback.cjs'))}`;
  const check = h.launch(seatbelt, [
    '-p',
    fence(h, null, true),
    process.execPath,
    entry,
    '--version',
  ]);
  let version = '';
  check.child.stdout.setEncoding('utf8').on('data', (s) => {
    version += s;
  });
  assert.equal(await check.closed, 0, check.stderr());
  assert.equal(version.trim(), '1.9.0', 'Wrong installed Pi');
  const agent = h.env.PI_CODING_AGENT_DIR;
  await fs.mkdir(path.join(agent, 'extensions'));
  await fs.copyFile(
    new URL('smoke-shared-provider.mjs', import.meta.url),
    path.join(agent, 'extensions/markers.js'),
  );
  await fs.writeFile(
    path.join(agent, 'settings.json'),
    JSON.stringify({
      defaultProvider: 'board-proof',
      defaultModel: 'markers',
      extensions: [
        '-builtin:mcp',
        '-builtin:llama.cpp',
        '-builtin:codemode',
        '-builtin:tool-search',
      ],
    }),
  );
  await start();
  if (mode === '--pi-only') {
    // Baseline the browser relays independently. Two fenced Node HTTP clients are not browsers.
    for (const name of ['observer-A', 'observer-B']) pages.push({ name, ...(await relay(h)) });
    const observers = await Promise.all(
      pages.map(async (r, i) => {
        const peer = pages[1 - i];
        const observer = h.launch(seatbelt, [
          '-p',
          fence(h, r.port),
          process.execPath,
          '-e',
          `
        const net = require('node:net'), http = require('node:http');
        // Probe a second *owned* listener, not a public IP or an ambient local service.
        net.connect(${peer.port}, '127.0.0.1').once('connect', () => process.exit(2)).once('error', e => {
          if (e.code !== 'EPERM' && e.code !== 'EACCES') process.exit(3);
          const res = http.get({host:'127.0.0.1',port:${r.port},path:'/api/events',headers:{'x-browser-proof':${JSON.stringify(r.key)}}}, stream => {
            let buf = '', ready = false;
            stream.setEncoding('utf8').on('data', chunk => {
              buf = (buf + chunk).slice(-32768);
              if (!ready && buf.includes('event: channels')) { ready = true; process.stdout.write('ready'); }
              if (buf.includes('Primary initial reply')) { process.stdout.write('seen'); stream.destroy(); res.destroy(); }
            });
          });
        });
      `,
        ]);
        let ready = '';
        observer.child.stdout.setEncoding('utf8').on('data', (c) => {
          ready += c;
        });
        await waitFor(() => {
          assert.equal(
            observer.child.exitCode,
            null,
            'Fenced relay client exited before initial SSE',
          );
          return ready === 'ready';
        }, 'verified SSE subscription and rejected connection to other owned relay');
        return { ...observer, seen: () => ready === 'readyseen' };
      }),
    );
    assert((await h.request('/api/send', { channel: 'lobby', text: '/open patch' })).ok);
    const [{ pid }] = await launched(1);
    await history(pid, []);
    assert((await h.request('/api/send', { channel: 'patch', text: 'SMOKE-P' })).ok);
    const state = await history(pid, ['SMOKE-P']);
    for (const p of observers) {
      await waitFor(
        () => p.child.exitCode !== null,
        'relay observer completed after synthetic SSE reply',
      );
      assert.equal(await p.closed, 0);
      assert(p.seen(), 'Isolated relay missed the Pi reply');
    }
    await fileProof(state.sessionFile, ['SMOKE-P']);
    // Prove the two-pipe oracle independently of Chrome or the new membership code.
    assert((await h.request('/api/send', { channel: 'lobby', text: '/open second' })).ok);
    const [, { pid: otherPid }] = await launched(2);
    await history(otherPid, []);
    assert((await h.request('/api/send', { channel: 'second', text: 'SMOKE-Q' })).ok);
    const second = await history(otherPid, ['SMOKE-Q']);
    assert(
      state.sessionFile !== second.sessionFile &&
        state.sessionId !== second.sessionId &&
        otherPid !== pid,
    );
    await fileProof(second.sessionFile, ['SMOKE-Q']);
    await history(pid, ['SMOKE-P']);
    await prompts([
      [pid, 'SMOKE-P'],
      [otherPid, 'SMOKE-Q'],
    ]);
  } else if (mode === '--shared-api') {
    await sharedApi();
  } else {
    for (const name of ['profile-A', 'profile-B']) pages.push(await browser(h, name));
    const [a, b] = pages;
    await a.send('/open patch');
    await select(a, 'patch');
    await select(b, 'patch');
    const [{ pid: primary }] = await launched(1);
    await history(primary, []);
    await a.send('SMOKE-P');
    for (const page of pages) await visibleReply(page, 'SMOKE-P');
    const initial = await history(primary, ['SMOKE-P']);
    await fileProof(initial.sessionFile, ['SMOKE-P']);
    await prompts([[primary, 'SMOKE-P']]);
    assert.equal(a.traffic.filter(([, p]) => p === '/').length, 1);
    assert.equal(b.traffic.filter(([, p]) => p === '/').length, 1);
    assert(pages.every((p) => p.traffic.some(([, u]) => u === '/api/events')));
    console.log(
      'Legacy tooling proof: 2 Chrome profiles, real SSE, Pi 1.9.0 local provider turn, matching pipe and physical session header/history.',
    );
    if (!mode) await shared(a, b, primary, initial);
  }
} finally {
  try {
    await closePages();
  } finally {
    try {
      await drain();
    } finally {
      await h.cleanup();
    }
  }
}
console.log(
  mode === '--pi-only'
    ? 'PASS Pi-only tooling (no browser or shared feature tested).'
    : mode === '--shared-api'
      ? 'PASS shared API with installed Pi (browser acceptance not tested).'
      : mode
        ? 'PASS legacy tooling only (shared feature not tested).'
        : 'PASS shared browser acceptance, browsers closed and observed Pi processes reaped.',
);

async function room() {
  return (await h.request('/api/channels')).find((c) => c.name === 'patch');
}
function member(c, nick) {
  return c?.members?.find((m) => m.nick === nick);
}
function waitStatus(nick, status) {
  return waitFor(
    async () => {
      const m = member(await room(), nick);
      return m?.status === status && !m.busy && m;
    },
    `${nick} ${status}`,
    15000,
  );
}
async function shared(a, b, primary, initial) {
  const scanRows = `${rowList}.filter(r => r.includes('#patch (2 agents'))`;
  async function roster(page) {
    await page.until(
      `(() => {const r = document.querySelector('#roster'); const t = r.innerText.replace(/@\\s+/g,'@'); return r.checkVisibility() && /@patch\\b/.test(t) && /\\breview\\b/i.test(t) && !/@review/i.test(t) && /default/i.test(t + ' ' + (document.querySelector('[data-member-nick="patch"]')?.getAttribute('aria-label') || ''));})()`,
      'visible roster with only @patch as default',
    );
  }
  const sends = [[primary, 'SMOKE-P']];
  const transcript = [];
  async function sent(page, pid, nick, prompt, command, old) {
    await waitStatus(nick, 'idle');
    if (command === undefined) await page.submit(true);
    else await page.send(command);
    await visibleReply(page, prompt);
    sends.push([pid, prompt]);
    transcript.push([nick, prompt]);
    const state = await history(pid, [...old, prompt]);
    await fileProof(state.sessionFile, [...old, prompt]);
    await prompts(sends);
    return state;
  }
  async function labeled(page) {
    // Compare only visible chat rows, never hidden previous-conversation rows, command notices or splash art.
    const rows = await page.dom(
      `Array.from(document.querySelectorAll('#log .msg.chat-human, #log .msg.chat-agent')).filter(n => n.checkVisibility()).map(n => ({body:n.querySelector('.chat-body')?.innerText.trim(), line:n.innerText, agent:n.classList.contains('chat-agent')}))`,
    );
    const want = [['patch', 'SMOKE-P'], ...transcript];
    assert.equal(rows.length, want.length * 2, 'Missing, duplicate or reordered room chat');
    for (const [i, [nick, p]] of want.entries()) {
      const [user, assistant] = rows.slice(i * 2);
      assert(
        !user.agent && user.line.includes(p) && /\brob\b/i.test(user.line),
        'Human label or prompt missing',
      );
      if (i)
        assert(
          new RegExp(`\\b${nick}\\b`, 'i').test(user.line.replace(user.body, '')),
          'Human recipient label missing',
        );
      assert(
        assistant.agent &&
          assistant.body === replies.get(p) &&
          new RegExp(`\\b${nick}\\b`, 'i').test(assistant.line.replace(assistant.body, '')),
        'Assistant label or reply missing',
      );
    }
    return rows.map((r) => r.line);
  }
  async function sameTranscript() {
    // Assert equality as a boolean so assertion failures cannot print transcripts.
    assert(
      JSON.stringify(await labeled(a)) === JSON.stringify(await labeled(b)),
      'Rendered transcripts differ between profiles',
    );
  }
  async function scan(page, peer, pattern) {
    const before = await tail();
    const beforePosts = page.posts();
    const old = await page.dom(`${scanRows}.length`);
    const peerCount = await peer.dom(`${scanRows}.length`);
    await page.edit('/scan');
    await page.key('Enter', 'Enter', 13); // trusted key once, not form submission or autocompletion
    await page.until(
      `${scanRows}.length === ${old + 1} && new RegExp(${JSON.stringify(pattern)},'i').test(${scanRows}.at(-1))`,
      'local scan snapshot on first Enter',
    );
    assert.equal(await peer.dom(`${scanRows}.length`), peerCount, 'Scan leaked to peer');
    assert.equal(page.posts(), beforePosts, 'Scan posted to board');
    assert(
      JSON.stringify(before) === JSON.stringify(await tail()),
      'Scan changed persisted room tail',
    );
    await prompts(sends);
  }

  await a.send('/invite review');
  for (const page of pages) {
    await page.until(
      `document.querySelector('#recipient').checkVisibility() && document.querySelector('#recipient').textContent.startsWith('To patch (default)')`,
      'shared recipient shown on join in BitchX',
    );
    assert.equal(await page.dom(`${scanRows}.length`), 0, 'Join printed a scan automatically');
  }
  const [, { pid: review }] = await launched(2);
  assert.notEqual(review, primary);
  const reviewStart = await history(review, []);
  assert.notEqual(reviewStart.sessionFile, initial.sessionFile);
  assert.notEqual(reviewStart.sessionId, initial.sessionId);
  await prompts(sends); // invitation neither prompted review nor copied primary history
  const identity = await room();
  const pm = member(identity, 'patch'),
    rm = member(identity, 'review');
  assert(
    identity.roomId && pm.id && rm.id && pm.id !== rm.id && identity.defaultMemberId === pm.id,
  );
  await b.edit('rev');
  await b.key('Tab', 'Tab', 9);
  await b.until(
    `document.querySelector('#input').value === 'review: ' && document.querySelector('#recipient').checkVisibility() && document.querySelector('#recipient').textContent.startsWith('To review')`,
    'nick completion previews review without sending',
  );
  await prompts(sends);
  const reviewed = await sent(b, review, 'review', 'SMOKE-Q', 'Review: SMOKE-Q', []);
  await visibleReply(a, 'SMOKE-Q');
  await b.send('/topic SMOKE-TOPIC');
  await sent(a, primary, 'patch', 'SMOKE-P2', 'SMOKE-P2', ['SMOKE-P']);
  await visibleReply(b, 'SMOKE-P2');
  await sample('review', review, ['SMOKE-Q']);
  await sameTranscript();
  const excerpt = await a.dom(
    `Array.from(document.querySelectorAll('#log .chat-agent .chat-body')).map(n => n.innerText.match(/\\[(SMOKE-HANDOFF)\\]/)?.[1]).find(Boolean)`,
  );
  assert.equal(excerpt, 'SMOKE-HANDOFF');
  const primaryAfter = await sent(a, primary, 'patch', excerpt, excerpt, ['SMOKE-P', 'SMOKE-P2']);
  await visibleReply(b, excerpt);
  await sameTranscript();
  assert.equal(primaryAfter.sessionFile, initial.sessionFile);
  const primaryBytes = await fs.readFile(initial.sessionFile);
  const oldReviewBytes = await fs.readFile(reviewed.sessionFile);
  console.log(
    'Shared routing: distinct workers/contexts/files and pinned cwd; addressed, ordinary, board-only and manual excerpt cases.',
  );

  await scan(a, b, '@patch \\[idle\\], review \\[idle\\]');
  const unchanged = await tail();
  const direct = await h.fetchBoard(h.url + '/api/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: h.url },
    body: JSON.stringify({
      channel: 'patch',
      text: '/scan',
      roomId: identity.roomId,
      revision: identity.revision,
      memberId: pm.id,
      targetToken: pm.targetToken,
    }),
    signal: AbortSignal.timeout(4000),
  });
  const result = await direct.json();
  assert(
    result.ok === false && /browser.only/i.test(result.error),
    'Server did not reserve /scan as browser-only',
  );
  assert(JSON.stringify(unchanged) === JSON.stringify(await tail()));
  await prompts(sends);

  for (const theme of [
    'mirc',
    'irssi',
    'textual',
    'thelounge',
    'quassel',
    'erc',
    'colloquy',
    'glowingbear',
    'bitchx',
  ]) {
    await a.send(`/theme ${theme}`);
    await a.until(`document.body.dataset.theme === '${theme}'`, `applied ${theme} skin`);
    for (const width of [1240, 390]) {
      await a.cdp('Emulation.setDeviceMetricsOverride', {
        width,
        height: 850,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const selectors = ['#input', '#log', '#recipient'];
      if (theme === 'bitchx') {
        assert(
          await a.dom(`(() => {
            const roster = document.querySelector('#roster');
            const log = document.querySelector('#log').getBoundingClientRect();
            const workspace = document.querySelector('.workspace').getBoundingClientRect();
            return !roster.getClientRects().length && Math.abs(log.bottom - workspace.bottom) < 1;
          })()`),
          `BitchX roster still takes up space at ${width}px`,
        );
      } else {
        await roster(a);
        selectors.push('#roster', '[data-member-nick="patch"]', '[data-member-nick="review"]');
      }
      const fits = await a.dom(
        `(() => { const visible = n => {const r=n?.getBoundingClientRect();return r && r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= innerWidth+1 && r.top >= -1 && r.bottom <= innerHeight+1}; return document.documentElement.scrollWidth <= innerWidth+1 && ${JSON.stringify(selectors)}.every(s => Array.from(document.querySelectorAll(s)).some(visible)); })()`,
      );
      assert(fits, `Shared room controls or history clipped at ${theme} ${width}px`);
      await labeled(a);
    }
    if (theme === 'mirc' || theme === 'irssi') {
      await a.dom(`document.querySelector('[data-member-nick="review"]').click()`);
      assert.equal(await a.dom(`document.querySelector('#input').value`), 'review: ');
    }
  }
  await a.cdp('Emulation.clearDeviceMetricsOverride');
  await sameTranscript();
  console.log(
    'Layout: roster hidden without a gap in BitchX and visible in eight other skins at 1240px and 390px; log, recipient and composer fit.',
  );

  const heldDraft = 'Review: SMOKE-R';
  const reviewBefore = member(await room(), 'review');
  await a.edit(heldDraft);
  await b.send('/new review', true);
  const fresh = await history(review, []);
  assert.notEqual(fresh.sessionFile, reviewed.sessionFile);
  assert.equal((await fs.readFile(reviewed.sessionFile)).equals(oldReviewBytes), true);
  await a.until(
    `${rowList}.some(r => /review/i.test(r) && /fresh|new conversation/i.test(r))`,
    'live review switch marker',
  );
  assert(reviewBefore.conversationId);
  const switched = member(await room(), 'review');
  assert(switched.conversationId && switched.conversationId !== reviewBefore.conversationId);
  await a.until(
    `sendTarget(${JSON.stringify(heldDraft)}).target?.conversationId === ${JSON.stringify(switched.conversationId)} && document.querySelector('#recipient').textContent.startsWith('To review') && !document.querySelector('#recipient').textContent.includes('Target changed')`,
    'live destination changed with recipient preview and no stale-draft copy',
  );
  const beforeStale = a.posts(),
    beforeDialogs = a.dialogs.length;
  await a.key('Enter', 'Enter', 13); // The browser helper cancels by default.
  await waitFor(() => a.dialogs.length === beforeDialogs + 1, 'one Send-time confirmation');
  assert.match(a.dialogs.at(-1), /review in #patch/);
  assert.equal(await a.dom(`document.querySelector('#input').value`), heldDraft);
  assert.equal(a.posts(), beforeStale, 'Cancel posted a stale draft to the board');
  const unchangedPrimary = await sample('patch', primary, ['SMOKE-P', 'SMOKE-P2', 'SMOKE-HANDOFF']);
  assert(
    unchangedPrimary.sessionId === initial.sessionId &&
      unchangedPrimary.sessionFile === initial.sessionFile,
  );
  assert((await fs.readFile(initial.sessionFile)).equals(primaryBytes));
  await prompts(sends);
  assert(!(await tail()).some((row) => row.text?.includes('SMOKE-R')));
  // Accept the unchanged draft without calling edit() again.
  const freshReview = await sent(a, review, 'review', 'SMOKE-R', undefined, []);
  assert.equal(a.posts(), beforeStale + 1);
  assert.equal(a.dialogs.length, beforeDialogs + 2);
  assert.equal(fresh.sessionFile, freshReview.sessionFile);
  await visibleReply(b, 'SMOKE-R');

  const eventCount = a.traffic.filter(([, p]) => p === '/api/events').length;
  const tailCount = a.traffic.filter(([, p]) => p === '/api/messages').length;
  a.connected(false);
  await a.until(
    `document.body.innerText.toLowerCase().includes('disconnected')`,
    'real SSE disconnection',
  );
  await scan(a, b, 'last[ -]known');
  const caughtUp = await sent(b, review, 'review', 'SMOKE-S', 'review: SMOKE-S', ['SMOKE-R']);
  assert.equal(fresh.sessionFile, caughtUp.sessionFile);
  assert(!(await a.dom(`${rowList}.some(r => r.includes('Review catch-up reply'))`)));
  a.connected(true);
  await visibleReply(a, 'SMOKE-S');
  assert(a.traffic.filter(([, p]) => p === '/api/events').length > eventCount);
  assert(a.traffic.filter(([, p]) => p === '/api/messages').length > tailCount);
  assert.equal(a.traffic.filter(([, p]) => p === '/').length, 1, 'Reconnected by page reload');
  await sameTranscript();
  await prompts(sends);
  await b.send('/kill --nick review');
  await waitStatus('review', 'offline');
  assert(gone(review));
  await scan(b, a, 'review[^,;]*offline');
  await b.send('/kill --nick patch');
  await waitStatus('patch', 'offline');
  assert(gone(primary));
  await b.send('/kill', true);
  await waitFor(async () => (await room())?.closed, 'closed shared room');
  await b.until(
    `document.querySelector('#input').getAttribute('aria-label') === 'Message #lobby'`,
    'close returned to #lobby',
  );
  // /open switches channels and restores the destination draft. Check the submitted draft in #lobby.
  await b.edit('/open patch');
  await b.key('Enter', 'Enter', 13);
  await b.until(
    `document.querySelector('#input').getAttribute('aria-label') === 'Message #patch'`,
    'reopen switched to #patch',
  );
  await waitFor(async () => (await room())?.closed === false, 'reopened shared room');
  await select(b, 'lobby');
  await b.until(`document.querySelector('#input').value === ''`, 'submitted #lobby draft cleared');
  await select(b, 'patch');
  await select(a, 'patch');
  // Reopening restores #patch's saved composer, which can still contain its acknowledged /kill.
  await b.dom(
    `document.querySelector('#input').focus(); document.querySelector('#input').select()`,
  );
  await b.key('Backspace', 'Backspace', 8);
  await b.until(
    `document.querySelector('#input').value === ''`,
    'reopened #patch composer cleared',
  );
  await visibleReply(b, 'SMOKE-R');
  await waitStatus('review', 'offline');
  await waitStatus('patch', 'offline');
  await launched(2);
  await sameTranscript();
  const saved = await tail();
  assert(
    saved.every((row, i) => row.id && saved.findIndex((r) => r.id === row.id) === i),
    'Duplicate persisted message ID',
  );
  for (const [nick, p] of transcript) {
    const m = member(identity, nick);
    assert(
      saved.some(
        (r) =>
          r.roomId === identity.roomId &&
          r.targetMemberId === m.id &&
          r.assistant === false &&
          r.text.includes(p),
      ),
      'Missing persisted recipient',
    );
    assert(
      saved.some(
        (r) =>
          r.roomId === identity.roomId &&
          r.senderMemberId === m.id &&
          r.assistant === true &&
          r.nickAtWrite === nick &&
          r.text === replies.get(p),
      ),
      'Missing persisted sender',
    );
  }
  for (const page of pages) page.connected(false);
  await drain();
  await start();
  const back = await room();
  assert(
    back.roomId === identity.roomId &&
      back.defaultMemberId === pm.id &&
      member(back, 'review').id === rm.id &&
      back.topic === 'SMOKE-TOPIC',
  );
  assert(
    JSON.stringify(saved) === JSON.stringify(await tail()),
    'Restart altered durable room history',
  );
  await waitStatus('review', 'offline');
  await waitStatus('patch', 'offline');
  for (const page of pages) page.connected(true);
  for (const page of pages)
    await page.until(
      `document.querySelector('#recipient').textContent.startsWith('To patch (default) · offline')`,
      'offline primary after reconnect',
    );
  await scan(a, b, '@patch \\[offline\\], review \\[offline\\]');
  await sameTranscript();
  await launched(2);
  await b.send('/open --nick review');
  const [, , { pid: reopened }] = await launched(3);
  assert(reopened !== primary && reopened !== review);
  const resumed = await history(reopened, ['SMOKE-R', 'SMOKE-S']);
  assert.equal(resumed.sessionFile, fresh.sessionFile);
  assert.equal(resumed.sessionId, freshReview.sessionId);
  await waitStatus('patch', 'offline');
  await fileProof(resumed.sessionFile, ['SMOKE-R', 'SMOKE-S']);
  assert((await fs.readFile(initial.sessionFile)).equals(primaryBytes));
  await prompts(sends);
  await launched(3);
  console.log(
    'Lifecycle: local scans, cancel or confirm an unchanged stale draft in Chrome, real SSE loss/catch-up, offline close/reopen, restart and one-member resume with no replay.',
  );
}
