import fs from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { createHost, webSocketLink } from '@earendil-works/chord';
import { createRequire } from 'node:module';
import { HostControl, RoomBoard, Terminal } from '../server/contracts.mjs';
import { browserLink } from '../server/host-client.mjs';
import { alive, expectNoBonjour, extension, harness, lan, setupBoard } from './board-fixture.ts';
import { boardScript, setup, waitFor } from './harness.mjs';
import { png } from './screenshot-fixtures.mjs';

test('Chord history returns only the latest 120 rows, preserving Unicode, long text and order after restart', async () => {
  await setupBoard();
  let proc = await harness.startBoard(),
    c = await harness.chord();
  try {
    const log = await c.transcript('desk');
    expect(log.rows.value).toEqual([]);
    const terminal = await c.host.get(Terminal, { lease: 'history-proof' }, c.ctx);
    await terminal.attach({ channel: 'desk', cwd: harness.cwd }, c.ctx);
    const entries = Array.from({ length: 128 }, (_, i) =>
      i === 10 ? 'a'.repeat(100_000) + '😀\n雪' : 'row ' + i + ' · café',
    );
    for (const message of entries)
      await terminal.update({ kind: 'chat', author: 'desk', assistant: true, message }, c.ctx);
    await waitFor(() => log.rows.value.at(-1)?.text === entries.at(-1), 'latest row');
    expect(log.rows.value.map((r) => r.text)).toEqual(entries.slice(-120));
    const exact = log.rows.value;
    await c.close();
    proc.child.kill('SIGTERM');
    await proc.closed;
    proc = await harness.startBoard();
    c = await harness.chord();
    expect((await c.transcript('desk')).rows.value).toEqual(exact);
  } finally {
    await c.close();
    proc.child.kill('SIGTERM');
    await proc.closed;
  }
}, 12000);

test('an absolute override is required before starting or attaching', async () => {
  await setupBoard();
  const terminal = extension(undefined, { PI_TROUTLINE_DIR: 'relative' });
  await terminal.command('desk');
  expect(terminal.ui.notify).toHaveBeenLastCalledWith(
    'PI_TROUTLINE_DIR must be an absolute path.',
    'error',
  );
  const board = harness.launch(process.execPath, [boardScript], { PI_TROUTLINE_DIR: 'relative' });
  expect(await board.closed).toBe(1);
  expect(board.stderr()).toContain('PI_TROUTLINE_DIR must be an absolute path.');
  await expect(fs.stat(path.join(harness.cwd, 'relative'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

test('Chord locks the physical data directory across aliases but not independent stores', async () => {
  await setupBoard();
  const first = await harness.startBoard(),
    alias = path.join(harness.root, 'alias');
  await fs.symlink(harness.env.PI_TROUTLINE_DIR, alias);
  const other = await setup();
  try {
    await other.releasePort();
    const refused = other.launch(process.execPath, [boardScript], { PI_TROUTLINE_DIR: alias });
    expect(await refused.closed).toBe(1);
    expect(refused.stderr()).toContain('another server runs on');
    const independent = await other.startBoard();
    const c = await other.chord();
    try {
      expect(c.board.channels.value.map((r) => r.name)).toEqual(['lobby']);
    } finally {
      await c.close();
    }
    independent.child.kill('SIGTERM');
    await independent.closed;
    first.child.kill('SIGTERM');
    await first.closed;
    const next = await other.startBoard({ PI_TROUTLINE_DIR: alias });
    next.child.kill('SIGTERM');
    await next.closed;
  } finally {
    await other.cleanup();
  }
}, 12000);

test('retired LAN and Bonjour settings cannot create a second listener', async () => {
  await setupBoard();
  const proc = await harness.startBoard({
    TEST_LAN_IP: lan,
    PI_TROUTLINE_LAN_BIND: lan,
    TEST_BONJOUR: 'running',
  });
  try {
    expect((await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).trim().split('\n')).toEqual([
      '127.0.0.1:' + harness.port,
    ]);
    await expectNoBonjour();
  } finally {
    proc.child.kill('SIGTERM');
    await proc.closed;
  }
});

test('SIGTERM during a pending loopback bind releases the Chord store', async () => {
  await setupBoard();
  await harness.releasePort();
  const gate = path.join(harness.root, 'bind-gate');
  const proc = harness.launch(process.execPath, [boardScript], { TEST_BIND_GATE: gate });
  try {
    await waitFor(() => fs.stat(gate + '.waiting').catch(() => false), 'bind pending');
    proc.child.kill('SIGTERM');
    await proc.closed;
    await fs.writeFile(gate, '');
    const next = await harness.startBoard();
    next.child.kill('SIGTERM');
    await next.closed;
  } finally {
    await fs.writeFile(gate, '');
  }
});

test.each(['SIGINT', 'SIGHUP'] as const)(
  'the foreground board releases its listener and store on %s',
  async (signal) => {
    await setupBoard();
    const proc = await harness.startBoard();
    proc.child.kill(signal);
    expect(await proc.closed).toBe(0);
    const next = await harness.startBoard();
    next.child.kill('SIGTERM');
    await next.closed;
  },
);

test('host stop reaps an active native worker, closes the attachment link, and preserves both histories', async () => {
  await setupBoard();
  await harness.configureLocalProvider();
  const proc = await harness.startBoard(),
    c = await harness.chord();
  try {
    const desk = await c.host.get(Terminal, { lease: 'before-stop' }, c.ctx);
    await desk.attach({ channel: 'desk', cwd: harness.cwd }, c.ctx);
    await desk.update(
      { kind: 'chat', author: 'rob', assistant: false, message: 'retained after shutdown' },
      c.ctx,
    );
    expect(await c.send({ channel: 'lobby', text: '/open work' })).toMatchObject({ ok: true });
    const work = await waitFor(
      () => c.board.channels.value.find((r) => r.name === 'work' && r.online),
      'native worker',
    );
    await fs.writeFile(path.join(harness.root, 'turn-gate'), '');
    expect(
      await c.send({
        channel: 'work',
        text: 'SMOKE-GATE',
        view: work.controlView,
        generation: work.generation,
      }),
    ).toMatchObject({ ok: true });
    await waitFor(
      () => c.board.channels.value.find((r) => r.name === 'work' && r.busy),
      'native turn running',
    );
    const pid = JSON.parse(
      (await fs.readFile(path.join(harness.root, 'agents.jsonl'), 'utf8')).trim(),
    ).pid;
    await (await c.host.get(HostControl, {}, c.ctx)).stop(c.ctx);
    expect(alive(pid)).toBe(false);
    expect(await proc.closed).toBe(0);
    await waitFor(() => c.socket.readyState === c.socket.CLOSED, 'terminal connection closed');
    await harness.startBoard();
    const restored = await harness.chord();
    try {
      expect(restored.board.channels.value.find((r) => r.name === 'work')).toMatchObject({
        online: false,
        generation: work.generation,
      });
      expect((await restored.transcript('desk')).rows.value.map((r) => r.text)).toContain(
        'retained after shutdown',
      );
      expect(
        (await restored.transcript('work')).rows.value.some((r) => r.text === 'SMOKE-GATE'),
      ).toBe(true);
    } finally {
      await restored.close();
    }
  } finally {
    await c.close();
  }
}, 15000);

test.each(['absolute', 'relative', 'unset'])(
  'a %s XDG state home selects one board across project directories',
  async (mode) => {
    await setupBoard();
    await harness.configureLocalProvider();
    const home = harness.env.HOME,
      xdg =
        mode === 'absolute'
          ? path.join(harness.root, 'xdg')
          : mode === 'relative'
            ? 'relative-state'
            : undefined;
    harness.env.PI_TROUTLINE_DIR = path.join(
      xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.local', 'state'),
      'troutline',
    );
    const env = { PI_TROUTLINE_DIR: undefined, XDG_STATE_HOME: xdg };
    await harness.startBoard(env);
    const c = await harness.chord(),
      other = path.join(harness.root, 'other project');
    await fs.mkdir(other);
    const localFetch = globalThis.fetch,
      t = extension(undefined, env, other);
    vi.stubGlobal('fetch', localFetch);
    try {
      await t.command('desk');
      expect(t.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Attached to #desk'),
        'info',
      );
      expect(await c.send({ channel: 'lobby', text: '/open work' })).toMatchObject({ ok: true });
      await waitFor(
        () => c.board.channels.value.some((r) => r.name === 'work' && r.online),
        'worker bound',
      );
      expect(c.board.channels.value.find((r) => r.name === 'desk')!.cwd).toBe(other);
      expect(c.board.channels.value.find((r) => r.name === 'work')!.cwd).toBe(harness.cwd);
      const desk = () => c.board.channels.value.find((r) => r.name === 'desk')!;
      const log = await c.transcript('desk');
      await t.emit('input', { source: 'interactive', text: 'local human' });
      await t.emit('agent_start');
      await waitFor(() => desk().busy, 'terminal turn active');
      const delta = {
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', delta: 'part' },
      };
      await t.emit('message_update', delta);
      await t.emit('message_update', delta);
      await waitFor(() => desk().status === 'writing response...', 'active writing phase');
      expect(log.rows.value.filter((r) => r.kind === 'chat').map((r) => r.text)).toEqual([
        'local human',
      ]);
      await t.emit('message_end', {
        message: { role: 'assistant', content: [{ type: 'text', text: 'final' }] },
      });
      await t.emit('agent_settled');
      await waitFor(
        () => !desk().busy && log.rows.value.some((r) => r.text === 'final'),
        'terminal turn settled',
      );
      expect(
        log.rows.value.filter((r) => r.kind === 'chat').map((r) => [r.author, r.assistant, r.text]),
      ).toEqual([
        ['rob', false, 'local human'],
        ['desk', true, 'final'],
      ]);
    } finally {
      await t.command('detach');
      await c.close();
    }
  },
  15000,
);

test('a foreign listener receives no attachment, credentials or host mutations', async () => {
  await setupBoard();
  await harness.releasePort();
  const requests: {
    method: string | undefined;
    url: string | undefined;
    authorization: string | undefined;
  }[] = [];
  const listener = http
    .createServer((req, res) => {
      requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
      res.writeHead(404).end();
    })
    .listen(harness.port, '127.0.0.1');
  await once(listener, 'listening');
  const localFetch = globalThis.fetch,
    t = extension();
  vi.stubGlobal('fetch', localFetch);
  try {
    for (const cmd of ['desk', 'stop']) {
      await t.command(cmd);
      expect(t.ui.notify).toHaveBeenLastCalledWith(
        expect.stringMatching(/not this Troutline board/i),
        'error',
      );
    }
    expect(requests).toHaveLength(2);
    for (const req of requests)
      expect(req).toMatchObject({
        method: 'GET',
        url: expect.stringMatching(/^\/troutline\/instance\//),
        authorization: undefined,
      });
    await expect(fs.stat(harness.env.PI_TROUTLINE_DIR)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    listener.closeAllConnections();
    await new Promise<void>((res) => listener.close(() => res()));
  }
});

test('a signed-in browser can read the room but cannot acquire host or terminal controls', async () => {
  await setupBoard();
  await harness.startBoard();
  const c = await harness.chord(),
    page = createHost({ onError: (e) => console.error('Browser host:', e.kind) });
  try {
    const token = (
      await fs.readFile(path.join(harness.env.PI_TROUTLINE_DIR, 'owner-token'), 'utf8')
    ).trim();
    const invite = new URL(await browserLink(harness.url, token));
    const res = await fetch(harness.url + invite.pathname, {
      method: 'POST',
      headers: { origin: harness.url, 'content-type': 'application/json' },
      body: JSON.stringify({ token: invite.hash.slice(1) }),
    });
    expect(res.ok).toBe(true);
    await res.body?.cancel();
    const cookie = res.headers.get('set-cookie')!.split(';')[0];
    const WebSocket = createRequire(import.meta.url)('ws');
    const socket = new WebSocket(harness.url.replace('http:', 'ws:') + '/chord', {
      headers: { origin: harness.url, cookie },
    });
    await page.load([], c.ctx);
    page.connect(webSocketLink(socket), { principal: { kind: 'server' } }, c.ctx);
    const browser = await page.get(RoomBoard, {}, c.ctx);
    expect(browser.channels.value.map((r) => r.name)).toEqual(['lobby']);
    await expect(page.get(HostControl, {}, c.ctx)).rejects.toThrow();
    await expect(page.get(Terminal, { lease: 'not-an-owner' }, c.ctx)).rejects.toThrow();
    expect(c.board.channels.value.map((r) => r.name)).toEqual(['lobby']);
  } finally {
    await page.close(c.ctx);
    await c.close();
  }
}, 10000);

test('wrong-store attach and stop refuse without modifying either store', async () => {
  await setupBoard();
  await harness.startBoard();
  const c = await harness.chord();
  const wrong = path.join(harness.root, 'other');
  const localFetch = globalThis.fetch;
  const t = extension(undefined, { PI_TROUTLINE_DIR: wrong });
  vi.stubGlobal('fetch', localFetch);
  try {
    await t.command('stop');
    await expect(fs.stat(wrong)).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.mkdir(wrong);
    await fs.writeFile(path.join(wrong, 'owner-token'), 'another-disposable-store');
    for (const command of ['desk', 'stop']) {
      await t.command(command);
      expect(t.ui.notify).toHaveBeenLastCalledWith(
        expect.stringMatching(/different.*store/i),
        'error',
      );
    }
    expect(await fs.readdir(wrong)).toEqual(['owner-token']);
    expect(c.board.channels.value.map((r) => r.name)).toEqual(['lobby']);
  } finally {
    await c.close();
  }
});

test('an occupied loopback port reports actionable startup feedback and a retry can attach', async () => {
  await setupBoard();
  const localFetch = globalThis.fetch;
  const t = extension();
  vi.stubGlobal('fetch', localFetch);
  await t.command('help');
  expect(t.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining('/troutline detach'),
    'info',
  );
  await t.command('desk'); // The harness owns the reservation and closes incoming sockets.
  const [diagnostic, level] = t.ui.notify.mock.lastCall!;
  expect(level).toBe('error');
  await harness.startBoard();
  try {
    await t.command('desk');
    expect(t.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('Attached to #desk'),
      'info',
    );
  } finally {
    await t.command('detach');
  }
  expect(diagnostic).toMatch(
    /(?:listener|port|board).*(?:attach|retry|in use|start|store)|EADDRINUSE/i,
  );
}, 15000);

test.each([false, true])(
  'combined /open prompt is first at native startup unless stopped (stop: %s)',
  async (stop) => {
    await setupBoard();
    await harness.configureLocalProvider();
    const gate = path.join(harness.root, 'startup-gate');
    await fs.writeFile(gate, '');
    await fs.writeFile(
      path.join(harness.env.PI_CODING_AGENT_DIR, 'extensions', 'gate.ts'),
      `import fs from 'node:fs';import path from 'node:path';import {setTimeout as delay} from 'node:timers/promises';export default pi=>pi.on('session_start',async(_,ctx)=>{ctx.ui.setStatus('starting','Loading');const gate=path.join(process.env.TMPDIR,'startup-gate');fs.writeFileSync(gate+'.waiting','');const end=Date.now()+10000;while(fs.existsSync(gate)&&Date.now()<end)await delay(10);});`,
    );
    await harness.startBoard();
    const c = await harness.chord();
    try {
      expect(
        await c.send({ channel: 'lobby', text: '/open work SMOKE-P', author: 'Lydia' }),
      ).toMatchObject({
        ok: true,
        switchTo: 'work',
        prompt: {
          ok: true,
          disposition: 'queued',
          promptAccepted: false,
          row: { author: 'Lydia', text: 'SMOKE-P', presentation: 'board-held' },
        },
      });
      await waitFor(
        () => fs.stat(gate + '.waiting').catch(() => false),
        'SDK startup before binding',
      );
      const room = () => {
        const r = c.board.channels.value.find((r) => r.name === 'work');
        if (!r || !('generation' in r)) throw Error('missing solo room');
        return r;
      };
      const selected = await waitFor(() => {
        const r = room();
        return r.startup && !r.online && r.generation && r.readout && r.targetToken && r;
      }, 'selected conversation and model before binding');
      const cold = {
        channel: 'work',
        view: selected.controlView,
        generation: selected.generation,
        targetToken: selected.targetToken,
      };
      if (stop)
        expect(await c.send({ ...cold, text: '/stop' })).toMatchObject({
          ok: true,
          boardDropped: 1,
        });
      expect(
        await c.send({ ...cold, targetToken: 'replaced', text: 'stale target' }),
      ).toMatchObject({
        ok: false,
        error: 'stale',
      });
      expect(await c.send({ ...cold, text: 'SMOKE-IMAGE', image: png })).toMatchObject({
        ok: true,
        disposition: 'queued',
        promptAccepted: false,
      });
      const accepted = await c.send({ ...cold, text: 'SMOKE-R' });
      expect(accepted).toMatchObject({ ok: true, disposition: 'queued', promptAccepted: false });
      await fs.unlink(gate);
      const log = await c.transcript('work');
      await waitFor(
        () => log.rows.value.some((r) => r.text === 'Fresh review reply') && !room().busy,
        'next startup input completed',
      );
      expect(log.rows.value.filter((r) => r.presentation === 'screenshot')).toMatchObject([
        { text: 'SMOKE-IMAGE\n[image attached]' },
      ]);
      expect(log.rows.value.filter((r) => r.assistant).map((r) => r.text)).toEqual([
        ...(stop ? [] : ['Primary initial reply']),
        'Image received',
        'Fresh review reply',
      ]);
      const settled = room();
      const exported = (await c.send({
        channel: 'work',
        view: settled.controlView,
        generation: settled.generation,
        text: '/export --jsonl',
      })) as { content: string };
      expect(
        exported.content
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
          .filter((e) => e.message?.role === 'user')
          .map((e) => e.message.content),
      ).toEqual([
        ...(stop ? [] : [[{ type: 'text', text: 'SMOKE-P' }]]),
        [
          { type: 'text', text: 'SMOKE-IMAGE' },
          { type: 'image', ...png },
        ],
        [{ type: 'text', text: 'SMOKE-R' }],
      ]);
    } finally {
      await fs.rm(gate, { force: true });
      await c.close();
    }
  },
  20000,
);

test('terminal leases isolate selected prompts and aborts from a same-name replacement', async () => {
  await setupBoard();
  await harness.configureLocalProvider();
  await harness.startBoard();
  const c = await harness.chord();
  try {
    await c.send({ channel: 'lobby', text: '/open work' });
    await waitFor(
      () => c.board.channels.value.some((r) => r.name === 'work' && r.online),
      'owned worker',
    );
    const a = await c.host.get(Terminal, { lease: 'first' }, c.ctx);
    const b = await c.host.get(Terminal, { lease: 'second' }, c.ctx);
    for (const channel of ['lobby', 'work'])
      await expect(a.attach({ channel, cwd: harness.cwd }, c.ctx)).rejects.toThrow();
    await a.attach({ channel: 'desk', cwd: harness.cwd }, c.ctx);
    await expect(b.attach({ channel: 'desk', cwd: harness.cwd }, c.ctx)).rejects.toThrow();
    const pending: { id: string; action: string; payload: unknown }[] = [];
    await a.request.on(({ value }) => {
      pending.push(value);
    }, c.ctx);
    await a.update({ busy: true, status: 'thinking...' }, c.ctx);
    const old = { channel: 'desk', view: 'first' };
    const prompt = c.send({ ...old, text: 'not acknowledged' });
    const abort = c.send({ ...old, channel: 'lobby', text: '/slap desk' });
    await waitFor(() => pending.length === 2, 'both requests reached first terminal');
    expect(pending.map((e) => e.action).sort()).toEqual(['prompt', 'stop']);
    for (const e of pending) expect(await a.selected(e.id, c.ctx)).toBe(true);
    await c.send({ ...old, text: '/kill' });
    for (const result of await Promise.all([prompt, abort]))
      expect(result).toMatchObject({ ok: false });
    expect(await c.send({ channel: 'desk', view: null, text: 'detached' })).toMatchObject({
      ok: false,
    });
    await b.attach({ channel: 'desk', cwd: harness.cwd }, c.ctx);
    for (const e of pending) {
      expect(await a.selected(e.id, c.ctx)).toBe(false);
      expect(await b.selected(e.id, c.ctx)).toBe(false);
    }
    await expect(a.update({ busy: true, status: 'stale' }, c.ctx)).rejects.toThrow();
    await a.detach(c.ctx);
    const next: string[] = [];
    await b.request.on(async ({ value }) => {
      next.push(value.action);
      await b.finish({ id: value.id, result: { ok: true, disposition: 'submitted' } }, c.ctx);
    }, c.ctx);
    for (const text of ['old prompt', '/slap desk'])
      expect(await c.send({ ...old, text })).toMatchObject({ ok: false, error: 'stale' });
    expect(await c.send({ channel: 'desk', view: 'second', text: 'fresh prompt' })).toMatchObject({
      ok: true,
    });
    await b.update({ busy: true, status: 'working' }, c.ctx);
    expect(await c.send({ channel: 'lobby', view: 'second', text: '/slap desk' })).toMatchObject({
      ok: true,
    });
    expect(next).toEqual(['prompt', 'stop']);
    const log = await c.transcript('desk');
    for (const assistant of [false, true])
      await b.update({ kind: 'chat', author: 'desk', assistant, message: 'same name' }, c.ctx);
    await waitFor(
      () => log.rows.value.filter((r) => r.text === 'same name').length === 2,
      'both roles',
    );
    expect(
      log.rows.value.filter((r) => r.kind === 'chat').map((r) => [r.text, r.assistant]),
    ).toEqual([
      ['fresh prompt', false],
      ['same name', false],
      ['same name', true],
    ]);
  } finally {
    await c.close();
  }
}, 15000);
