/* global process, URL, console */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHost, webSocketLink } from '@earendil-works/chord';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import WebSocket from 'ws';
import { Terminal, Transcript } from '../server/contracts.mjs';
import { waitFor } from './harness.mjs';

const fence = (m) => ({
  memberId: m.id,
  targetToken: m.targetToken,
  generation: m.generation,
  view: m.controlView,
});
const until = (fn, description) => waitFor(fn, description, 15000);

async function lostTerminalReceipt({ board, client, port, dataDir, channel, nick }) {
  const host = createHost({}),
    token = (await readFile(join(dataDir, 'owner-token'), 'utf8')).trim(),
    socket = new WebSocket(`ws://127.0.0.1:${port}/chord`, {
      headers: { authorization: `Bearer ${token}` },
    });
  socket.on('error', () => {});
  try {
    await host.load([], ctx);
    host.connect(webSocketLink(socket), { principal: { kind: 'server' } }, ctx);
    const lease = randomUUID(),
      ref = await host.get(Terminal, { lease }, ctx),
      requests = [];
    await ref.request.on(({ value }) => requests.push(value), ctx);
    await ref.attach(
      { channel, cwd: process.cwd(), ...(nick ? { nick, sessionId: randomUUID() } : {}) },
      ctx,
    );
    const room = () => board.channels.value.find((c) => c.name === channel),
      terminal = () => (nick ? room()?.members.find((m) => m.nick === nick) : room());
    const payload = 'Delivered without a receipt',
      text = nick ? `${nick}: ${payload}` : payload;
    const send = () =>
      board.send(
        {
          channel,
          ...(nick
            ? { roomId: room().roomId, ...fence(terminal()) }
            : { view: terminal().controlView }),
          text,
        },
        ctx,
      );
    await until(() => terminal()?.controlView === lease, 'receipt-test lease visible');
    const pending = send();
    await until(() => requests.length, 'prompt arrived on terminal connection');
    const [request] = requests;
    assert.equal(request.action, 'prompt');
    assert.equal(request.payload, payload);
    assert.equal(await ref.selected(request.id, ctx), true);
    const response = 'Processed before losing the receipt';
    await ref.update({ author: 'test', assistant: true, kind: 'chat', message: response }, ctx);
    socket.terminate(); // The terminal handled the prompt but never called finish.
    assert.deepEqual(await pending, { ok: false, error: 'unknown' });
    await until(() => !terminal().online, 'receipt-test terminal is offline');
    assert.equal((await send()).error, 'offline');
    assert.equal(requests.length, 1);
    const log = await client.get(Transcript, { channel }, ctx);
    try {
      assert.equal(log.rows.value.filter((r) => r.text === response).length, 1);
    } finally {
      log.release();
    }
  } finally {
    socket.terminate();
    await host.close(ctx);
  }
}

// tmux owns only this private socket. The Pi CLI and extension come from this install.
export async function terminalProof({ base, board, client, port, dataDir, stopBoard }) {
  const mux = join(base, 'tmux.sock'),
    env = {
      ...process.env,
      PI_TROUTLINE_DIR: dataDir,
      PI_TROUTLINE_PORT: String(port),
      PI_OFFLINE: '1',
      TERM: 'xterm-256color',
      SHELL: '/bin/sh',
    };
  const tmux = (...args) =>
    execFileSync('tmux', ['-f', '/dev/null', '-S', mux, ...args], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  const cli = fileURLToPath(
    new URL('../node_modules/@earendil-works/pi-coding-agent/dist/cli.js', import.meta.url),
  );
  const extension = fileURLToPath(new URL('../extensions/troutline/index.ts', import.meta.url));
  const abortFixture = fileURLToPath(
    new URL('./chord-terminal-abort-fixture.mjs', import.meta.url),
  );
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const type = (s) => {
    tmux('send-keys', '-t', 'proof', '-l', s);
    tmux('send-keys', '-t', 'proof', 'Enter');
  };
  const capture = () => tmux('capture-pane', '-pt', 'proof', '-S', '-120');
  const attached = () => board.channels.value.find((c) => c.name === 'desk');
  try {
    tmux(
      'new-session',
      '-d',
      '-s',
      'proof',
      '-x',
      '120',
      '-y',
      '40',
      '-c',
      process.cwd(),
      'exec ' +
        [
          process.execPath,
          cli,
          '--offline',
          '-e',
          extension,
          '-e',
          abortFixture,
          '--model',
          'board-proof/markers',
        ]
          .map(quote)
          .join(' '),
    );
    await until(() => capture().includes('markers'), 'Pi TUI ready');
    type('/troutline desk');
    await until(() => attached()?.online, 'interactive Pi attached');
    await until(() => capture().includes('IRC #desk'), 'terminal footer');
    const first = attached().controlView;
    const log = await client.get(Transcript, { channel: 'desk' }, ctx);
    const response = await board.send(
      { channel: 'desk', view: first, text: 'SMOKE-P', submissionId: 'e'.repeat(32) },
      ctx,
    );
    assert(response.ok);
    await until(
      () =>
        log.rows.value.some((r) => r.text === 'Primary initial reply') &&
        capture().includes('Primary initial reply'),
      'bidirectional Pi turn',
    );
    assert.equal(log.rows.value.filter((r) => r.text === 'SMOKE-P').length, 1);
    const control = (text) => board.send({ channel: 'desk', view: first, text }, ctx);
    await until(() => !attached().busy, 'terminal idle');
    assert((await control('/session')).sessionStatus.ok);
    for (const text of ['/name desk-proof', '/model board-proof/markers', '/thinking off'])
      assert((await control(text)).ok, text);
    for (const text of ['/clearqueue', '/new', '/export --jsonl'])
      assert.equal((await control(text)).ok, false, text);
    await control('SMOKE-LONG' + '.'.repeat(24000));
    await until(
      () => log.rows.value.some((r) => r.text === 'Long context received') && !attached().busy,
      'enough history to compact',
    );
    type('SMOKE-R');
    await until(
      () => log.rows.value.some((r) => r.text === 'Fresh review reply'),
      'local TUI prompt reaches board',
    );
    assert.equal(log.rows.value.filter((r) => r.text === 'SMOKE-R').length, 1);
    await until(() => !attached().busy, 'idle before compact');
    const compact = await control('/compact');
    assert(
      compact.ok,
      await readFile(join(base, 'compaction-failure'), 'utf8').catch(() => JSON.stringify(compact)),
    );
    type('/new');
    await until(
      () => capture().includes('Confirm replacement'),
      'extension confirmation remains in terminal',
    );
    tmux('send-keys', '-t', 'proof', 'Enter');
    await until(
      () => !attached()?.online && capture().includes('New session started'),
      'native new session detached and replacement ready',
    );
    type('/troutline desk');
    await until(() => attached()?.online, 'new session attached');
    assert.notEqual(attached().controlView, first);
    assert.equal(
      (await board.send({ channel: 'desk', view: first, text: 'SMOKE-Q' }, ctx)).ok,
      false,
    );
    const shared = () => board.channels.value.find((r) => r.name === 'work'),
      guest = () => shared().members.find((m) => m.nick === 'desk');
    const mixed = (text, more = {}) =>
      board.send({ channel: 'work', roomId: shared().roomId, ...more, text }, ctx);
    type('/troutline work desk');
    await until(() => guest()?.online, 'terminal joined owned room');
    const firstGuest = fence(guest()),
      history = await client.get(Transcript, { channel: 'work' }, ctx);
    const ask = await mixed('desk: SMOKE-S', firstGuest);
    assert.equal(ask.disposition, 'submitted');
    await until(
      () =>
        history.rows.value.some(
          (r) =>
            r.senderMemberId === firstGuest.memberId &&
            r.author === 'desk' &&
            r.text === 'Review catch-up reply',
        ),
      'member received direct turn',
    );
    assert.equal((await mixed('/new desk', firstGuest)).error, 'unsupported');
    const review = shared().members.find((m) => m.nick === 'review'),
      before = history.rows.value.at(-1).roomSequence;
    assert(
      (await mixed('review, desk: SMOKE-SELECT', { recipients: [fence(review), firstGuest] })).ok,
    );
    const authors = (text, after) =>
      history.rows.value
        .filter((r) => r.roomSequence > after && r.assistant && r.text === text)
        .map((r) => r.senderMemberId)
        .sort();
    await until(() => authors('Selected recipients only', before).length === 2, 'mixed multicast');
    assert.deepEqual(
      authors('Selected recipients only', before),
      [review.id, firstGuest.memberId].sort(),
    );
    const through = history.rows.value.at(-1).roomSequence;
    assert(
      (
        await mixed('/notice SMOKE-HANDOFF', {
          revision: shared().revision,
          recipients: shared().members.map(fence),
        })
      ).ok,
    );
    await until(
      () => authors('Explicit excerpt received', through).length === 3,
      'mixed broadcast',
    );
    assert.deepEqual(
      authors('Explicit excerpt received', through),
      shared()
        .members.map((m) => m.id)
        .sort(),
    );
    await until(() => !shared().busy, 'mixed room idle');
    const gate = join(base, 'stream-gate');
    await writeFile(gate, '');
    try {
      assert.equal((await mixed('desk: SMOKE-P2', firstGuest)).disposition, 'submitted');
      await until(
        () => guest().busy && existsSync(join(base, 'terminal-streaming')),
        'gated guest turn is streaming',
      );
      assert.equal((await mixed('/stop review', firstGuest)).error, 'stale');
      assert((await mixed('/stop desk', firstGuest)).ok);
      assert.equal(guest().controlView, firstGuest.view, '/stop must not detach the terminal');
      await until(() => existsSync(join(base, 'terminal-aborted')), 'native turn received abort');
    } finally {
      await rm(gate, { force: true });
    }
    await until(() => !guest().busy, 'aborted guest settled');
    assert.deepEqual(fence(guest()), firstGuest);

    for (const m of shared().members.filter((m) => !m.attached && m.online))
      assert(
        (await mixed(`/kill --nick ${m.nick}`, { ...fence(m), revision: shared().revision })).ok,
      );
    await until(
      () => shared().members.every((m) => m.attached || !m.online),
      'owned workers are stopped',
    );
    const close = () => mixed('/kill', { revision: shared().revision, confirm: true });
    assert.equal((await close()).ok, false, 'cannot close with only the terminal guest live');
    assert(guest().online && !shared().closed);
    assert((await mixed('/kill --nick desk', { ...firstGuest, revision: shared().revision })).ok);
    await until(() => !guest().online, 'detached without killing Pi');
    assert((await close()).ok, 'can close once the guest has detached');
    await until(() => shared().closed, 'shared room closed');
    type('SMOKE-GATE');
    await until(
      () => capture().includes('Gate opened'),
      'same Pi completes a local turn after kill',
    );
    assert((await mixed('/open work', { revision: shared().revision })).ok);
    assert(
      !(await mixed('/open --nick desk', { ...fence(guest()), revision: shared().revision })).ok,
    );
    type('/troutline work desk');
    await until(() => guest()?.online, 'terminal explicitly rejoined');
    assert.equal(guest().id, firstGuest.memberId);
    assert.notEqual(guest().controlView, firstGuest.view);
    assert.equal((await mixed('/abort desk', firstGuest)).error, 'stale');
    assert((await mixed('/kick desk', { ...fence(guest()), revision: shared().revision })).ok);
    await until(() => !guest(), 'kick removed terminal slot');
    type('/troutline work desk');
    await until(() => guest()?.online, 'same Pi joined after kick');
    assert.notEqual(guest().id, firstGuest.memberId);
    await lostTerminalReceipt({ board, client, port, dataDir, channel: 'work', nick: 'receipt' });
    await lostTerminalReceipt({ board, client, port, dataDir, channel: 'receipt-desk' });
    const reviewer = () => shared().members.find((m) => m.nick === 'review');
    assert(
      (await mixed('/open --nick review', { ...fence(reviewer()), revision: shared().revision }))
        .ok,
    );
    await until(() => reviewer().online, 'native worker restarted for shutdown proof');
    const nativeId = reviewer().generation;
    const owner = (await readFile(join(base, 'agents.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(JSON.parse)
      .findLast((a) => a.id === nativeId);
    process.kill(owner.pid, 0);
    type('/troutline stop');
    await until(() => capture().includes('Stopped Troutline.'), 'host acknowledged stop');
    assert.throws(() => process.kill(owner.pid, 0), { code: 'ESRCH' });
    await stopBoard();
    type('SMOKE-Q');
    await until(() => capture().includes('Review finding'), 'terminal survived board shutdown');
    console.log(
      'PASS: independent Pi stays attached on /stop, survives detach and shutdown, and lost mixed and standalone receipts remain unknown.',
    );
  } catch (error) {
    console.error('TUI state:', capture().replace(/#[-\w]{20,}/g, '#<redacted>'));
    throw error;
  } finally {
    try {
      tmux('kill-server');
    } catch {
      /* Already gone. */
    }
  }
}
