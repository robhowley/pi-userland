import { once } from 'node:events';
import { closeSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { boardStoreId } from '../server/board-location.mjs';
import { acquireBoardLock } from '../server/board-lock.mjs';
import { guardBoardFetch, identityHeader } from './board-fetch.cjs';
import {
  alive,
  chatEchoes,
  cliScript,
  control,
  emitMemberEvents,
  enroll,
  expectNoBonjour,
  extension,
  fenced,
  fixture,
  harness,
  humanPromptIds,
  lan,
  messages,
  registrations,
  reopenWorker,
  roomSend,
  send,
  setupBoard,
  sharedRoom,
  startClockedBoard,
  startControlWorker,
  startUiWorker,
  startupAndActions,
  startupFailures,
  state,
  stopRoomMembers,
  tickBoard,
  type SharedMember,
  type SharedRoom,
  uiRecord,
  workerStarts,
} from './board-fixture.ts';
import {
  browserStartupLine,
  connectBrowserFeed,
  draftKey,
  loadBrowser,
  promptSuffix,
  queueBrowser,
  submitBrowserCommand,
  submitGate,
} from './browser-fixture.ts';
import { boardScript, setup, waitFor } from './harness.mjs';
import { watchHealth, watchSourceCopy } from './watch-fixture.ts';

function wrapFirstPiStream(
  read: (reader: ReadableStreamDefaultReader<Uint8Array>) => ReturnType<typeof reader.read>,
) {
  let streamUrl: string | URL | undefined;
  vi.stubGlobal('fetch', async (...args: Parameters<typeof harness.fetchBoard>) => {
    const res = await harness.fetchBoard(...args);
    if (streamUrl || new URL(args[0]).pathname !== '/api/events' || !res.ok) return res;
    streamUrl = args[0];
    const reader = res.body!.getReader();
    return {
      ok: res.ok,
      body: { getReader: () => ({ read: () => read(reader), cancel: () => reader.cancel() }) },
    };
  });
  return () => streamUrl!;
}

function holdFirstPiStreamThroughClose() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let buffered: Buffer | undefined;
  const url = wrapFirstPiStream(async (reader) => {
    const chunks = [];
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      chunks.push(part.value);
    }
    buffered = Buffer.concat(chunks);
    await held;
    return { done: false, value: buffered };
  });
  return { url, release, frames: () => buffered?.toString() };
}

test('history returns empty, short, and unterminated final JSONL records without changing the store', async () => {
  await setupBoard();
  await harness.startBoard();
  const logs = path.join(harness.env.PI_TROUTLINE_DIR, 'channels');
  const row = { id: 'last', channel: 'short', text: 'café & <tag>' };
  const short = '\u00a0 \n'.repeat(9000) + JSON.stringify(row) + ' \t';
  await fs.writeFile(path.join(logs, 'empty.jsonl'), '');
  await fs.writeFile(path.join(logs, 'blank.jsonl'), ' \n\t\r\n');
  await fs.writeFile(path.join(logs, 'short.jsonl'), short);
  for (const channel of ['missing', 'empty', 'blank']) expect(await messages(channel)).toEqual([]);
  expect(await messages('short')).toEqual([row]);
  expect(await fs.readFile(path.join(logs, 'short.jsonl'), 'utf8')).toBe(short);
});

test('history keeps the latest 120 JSONL rows, including a long row with UTF-8 across a read boundary', async () => {
  await setupBoard();
  await harness.startBoard();
  const rows = Array.from({ length: 128 }, (_, i) => ({
    id: String(i),
    channel: 'work',
    text: `row ${i} · café`,
  }));
  const encode = (entries: typeof rows) =>
    entries.map((entry) => JSON.stringify(entry)).join('\r\n');
  // Empty lines count as LF bytes but not as retained rows.
  const rest = `\r\n${'\n'.repeat(150)}${encode(rows.slice(11))}\n\u3000 `;
  // Split a code point across the first 32 KiB of the reverse read. This row
  // spans several reads, and the old malformed row is outside the retained tail.
  rows[10]!.text =
    'a'.repeat(100_000) + '😀' + 'b'.repeat(32 * 1024 - 3 - Buffer.byteLength(`"}${rest}`));
  const history = Buffer.from(`\nnot JSON\n${encode(rows.slice(0, 11))}${rest}`);
  expect(history.at(-32 * 1024)).toBe(0x9f);
  const log = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'work.jsonl');
  await fs.writeFile(log, history);
  expect(await messages('work')).toEqual(rows.slice(-120));
  expect(await fs.readFile(log)).toEqual(history);
});

test('history still errors on a whitespace-only interior JSONL row in the retained tail', async () => {
  await setupBoard();
  const board = await harness.startBoard();
  const log = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'work.jsonl');
  await fs.writeFile(
    log,
    '{"id":"first"}\n' + ' \r\n'.repeat(11_000) + '{"id":"last"}\n'.repeat(119),
  );
  await expect(messages('work')).rejects.toThrow();
  await board.closed;
  expect(board.stderr()).toContain('SyntaxError');
});

test('/troutline reports a board bind failure, then starts, attaches and detaches on retry', async () => {
  await setupBoard();
  const { command, ui, emit, sendUserMessage } = extension();
  await command('help');
  expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('/troutline detach'), 'info');
  expect(await fs.stat(harness.env.TEST_BOARD_PID).catch(() => undefined)).toBeUndefined();
  await command('Desk');
  expect(ui.notify).toHaveBeenLastCalledWith(
    expect.stringMatching(/troutline board did not start.*EADDRINUSE.*retry \/troutline/s),
    'error',
  );
  await harness.releasePort();
  await command('');
  expect(ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining('Attached to #project'),
    'info',
  );
  expect(await state('project')).toMatchObject({ type: 'attached', status: 'idle', online: true });
  await emit('input', { source: 'interactive', text: 'terminal echo' });
  expect(await messages('project')).toContainEqual(
    expect.objectContaining({ author: 'rob', text: 'terminal echo', fromTerminal: true }),
  );
  await emit('agent_start');
  expect(await state('project')).toMatchObject({ status: 'thinking...', busy: true, online: true });
  await emit('agent_settled');
  expect(await state('project')).toMatchObject({ status: 'idle', busy: false, online: true });
  const prompt = 'from browser\n\n\tindented line\n/ordinary text';
  const reply = submitGate();
  const browser = await loadBrowser(async (route, init) => {
    const response = await harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
    if (route === '/api/send') await reply.promise;
    return response;
  }, 'project');
  const closeFeed = await connectBrowserFeed(browser);
  const input = browser.node('input');
  input.value = ` \n${prompt}\n `;
  browser.run('updateDraft()');
  const sent = browser.run('composerKey(key)', { key: draftKey('Enter') });
  try {
    expect(input.value).toBe('');
    expect(browser.node('localPrompts').textContent).toContain('[sending]');
    await waitFor(() => sendUserMessage.mock.calls.length, 'browser input forwarded');
    expect(sendUserMessage.mock.calls).toEqual([[prompt, undefined]]);
    const rows = (await messages('project')) as { id: string; text: string }[];
    const id = rows.find((row) => row.text === prompt)?.id;
    expect(id).toBeDefined();
    await waitFor(() => browser.run('displayed.has(id)', { id }), 'attached SSE before HTTP');
    expect(browser.node('localPrompts').children).toHaveLength(0);
  } finally {
    reply.resolve();
    await sent;
    await closeFeed();
  }
  await command('detach');
  expect(await state('project')).toMatchObject({ status: 'detached', online: false });
  expect(ui.notify).toHaveBeenLastCalledWith('Detached from #project', 'info');
  await command('Desk');
  expect(await state('desk')).toMatchObject({ type: 'attached', online: true });
  await emit('session_shutdown');
  expect(await state('desk')).toMatchObject({ status: 'detached', online: false });
});

test('/troutline uses port 8787 when only obsolete port variables are set', async () => {
  await setupBoard();
  const { command } = extension(undefined, {
    PI_TROUTLINE_PORT: undefined,
    PI_MIRC_PORT: '9000',
    PI_BOARD_PORT: '9001',
  });
  await fs.mkdir(harness.env.PI_TROUTLINE_DIR);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ ok: true, troutlineStoreId: boardStoreId(harness.env.PI_TROUTLINE_DIR) }),
    )
    .mockResolvedValueOnce(Response.json({ error: 'no test attachment' }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);

  await command('desk');
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    'http://127.0.0.1:8787/api/health',
    'http://127.0.0.1:8787/api/attach',
  ]);
});

test.each(['absolute XDG state home', 'relative XDG state home', 'unset XDG state home'])(
  'the board is reused across projects with %s, without changing worker or attachment cwd',
  async (stateHomeKind) => {
    await setupBoard();
    await harness.releasePort();
    const otherCwd = path.join(harness.root, 'other-project');
    const starts = path.join(harness.root, 'starts');
    const gate = path.join(harness.root, 'rpc-gate');
    const exe = path.join(harness.root, 'worker');
    await fs.mkdir(otherCwd);
    await fs.writeFile(gate, 'ready');
    await fs.writeFile(exe, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
      mode: 0o755,
    });
    const xdg =
      stateHomeKind === 'absolute XDG state home'
        ? harness.env.XDG_STATE_HOME
        : stateHomeKind === 'relative XDG state home'
          ? 'relative-state'
          : undefined;
    const dir = path.join(
      xdg === harness.env.XDG_STATE_HOME ? xdg : path.join(harness.env.HOME, '.local', 'state'),
      'troutline',
    );
    const env = {
      PI_TROUTLINE_DIR: undefined,
      XDG_STATE_HOME: xdg,
      PI_TROUTLINE_PI: exe,
      TEST_RPC_GATE: gate,
      TEST_RPC_WIRE: path.join(harness.root, 'wire'),
      TEST_RPC_STARTS: starts,
    };
    const first = extension(undefined, env);
    await first.command('');
    expect(await state('project')).toMatchObject({ cwd: harness.cwd });
    const pid = await fs.readFile(harness.env.TEST_BOARD_PID, 'utf8');
    const second = extension(undefined, env, otherCwd);
    await second.command('');
    expect(await fs.readFile(harness.env.TEST_BOARD_PID, 'utf8')).toBe(pid);
    expect(await state('other-project')).toMatchObject({ cwd: otherCwd });
    expect(await harness.request('/api/health')).toMatchObject({
      troutlineStoreId: boardStoreId(dir),
    });
    await expect(fs.stat(path.join(harness.cwd, '.pi-irc-board'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await send('other-project', '/open plain');
    await waitFor(async () => (await state('plain'))?.online, 'plain worker');
    await send('other-project', `/open explicit --cwd "${otherCwd}"`);
    await waitFor(async () => (await state('explicit'))?.online, 'explicit worker');
    expect(await workerStarts(starts)).toEqual([
      {
        pid: expect.any(Number),
        cwd: harness.cwd,
        session: path.join(dir, 'channels', 'plain.pi.jsonl'),
      },
      {
        pid: expect.any(Number),
        cwd: otherCwd,
        session: path.join(dir, 'channels', 'explicit.pi.jsonl'),
      },
    ]);
    await second.command('stop');
    expect(second.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('Stopped the troutline board'),
      'info',
    );
  },
);

test('legacy history is ignored by default and available unchanged through PI_TROUTLINE_DIR', async () => {
  await setupBoard();
  await harness.releasePort();
  const legacy = path.join(harness.env.XDG_STATE_HOME, 'mpirc');
  const log = path.join(legacy, 'channels', 'lobby.jsonl');
  const row = { id: 'old-message', channel: 'lobby', text: 'previous board history' };
  const jsonl = `${JSON.stringify(row)}\n`;
  await fs.mkdir(path.dirname(log), { recursive: true });
  await fs.writeFile(log, jsonl);
  const fresh = extension(undefined, { PI_TROUTLINE_DIR: undefined, PI_MIRC_DIR: legacy });
  await fresh.command('desk');
  const deskOpened = expect.objectContaining({ text: '#desk opened by rob' });
  expect(await messages('lobby')).toEqual([deskOpened]);
  expect(await harness.request('/api/health')).toMatchObject({
    troutlineStoreId: boardStoreId(path.join(harness.env.XDG_STATE_HOME, 'troutline')),
  });
  await expect(fs.stat(path.join(legacy, 'board.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  await fresh.command('stop');

  const retained = extension(undefined, { PI_TROUTLINE_DIR: legacy });
  await retained.command('desk');
  expect(await messages('lobby')).toEqual([row, deskOpened]);
  expect(await harness.request('/api/health')).toMatchObject({
    troutlineStoreId: boardStoreId(legacy),
  });
  await retained.command('stop');
  expect((await fs.readFile(log, 'utf8')).startsWith(jsonl)).toBe(true);
});

test('wrong-store attach and stop are refused, and stop does not create a store', async () => {
  await setupBoard();
  await harness.startBoard();
  const wrong = path.join(harness.root, 'wrong-store');
  const terminal = extension(undefined, { PI_TROUTLINE_DIR: wrong });
  await terminal.command('stop');
  await expect(fs.stat(wrong)).rejects.toMatchObject({ code: 'ENOENT' });
  await fs.mkdir(wrong);
  const fetch = vi.fn(harness.fetchBoard);
  vi.stubGlobal('fetch', fetch);
  for (const cmd of ['desk', 'stop']) {
    await terminal.command(cmd);
    expect(terminal.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('different troutline store'),
      'error',
    );
  }
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/api/health',
    '/api/health',
  ]);

  // The actual listener must check the identity even after a successful local health probe.
  for (const body of [
    { channel: 'desk' },
    { channel: 'desk', troutlineStoreId: boardStoreId(wrong) },
    { channel: 'desk', mircStoreId: boardStoreId(harness.env.PI_TROUTLINE_DIR) },
  ]) {
    const res = await harness.fetchBoard(`${harness.url}/api/attach`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Cannot attach to a different troutline store.',
    });
  }
  expect(await state('desk')).toBeUndefined();
  expect(await harness.request('/api/health')).toMatchObject({ ok: true });
});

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

test.each(['missing', 'unsupported'])(
  'the board fails closed when the lock helper is %s',
  async (mode) => {
    await setupBoard();
    await harness.releasePort();
    const board = harness.launch(process.execPath, [boardScript], { TEST_LOCK_HELPER: mode });
    expect(await board.closed).toBe(1);
    expect(board.stderr()).toMatch(
      mode === 'missing'
        ? /lock.*(?:\/usr\/bin\/lockf|util-linux)/is
        : /locking is not supported on UnverifiedOS/,
    );
    await expect(
      fs.stat(path.join(harness.env.PI_TROUTLINE_DIR, 'channels')),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await harness.startBoard();
  },
);

test('a physical store is locked across ports and symlink aliases, without blocking other stores', async () => {
  await setupBoard();
  await harness.startBoard();
  const alias = path.join(harness.root, 'alias');
  const first = (await harness.request('/api/health')) as { troutlineStoreId: string };
  await fs.symlink(harness.env.PI_TROUTLINE_DIR, alias);
  const other = await setup();
  try {
    await other.releasePort();
    const refused = other.launch(process.execPath, [boardScript], { PI_TROUTLINE_DIR: alias });
    expect(await refused.closed).toBe(1);
    expect(refused.stderr()).toContain('troutline store is already in use');
    await other.startBoard();
    const another = await other.request('/api/health');
    expect(another).toMatchObject({ troutlineStoreId: expect.any(String) });
    expect(another).not.toMatchObject({ troutlineStoreId: first.troutlineStoreId });
    const terminal = extension(undefined, { PI_TROUTLINE_DIR: alias });
    await terminal.command('desk');
    expect(await state('desk')).toMatchObject({ online: true });
    await terminal.command('stop');
    expect(terminal.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('Stopped the troutline board'),
      'info',
    );
    const lockPath = path.join(alias, 'board.lock');
    expect((await fs.stat(lockPath)).isFile()).toBe(true);
    closeSync(acquireBoardLock(alias));
  } finally {
    await other.cleanup();
  }
});

test('SIGKILL does not release the store while an RPC child can still write its session', async () => {
  await setupBoard();
  const gate = path.join(harness.root, 'ready');
  const crashGate = path.join(harness.root, 'end-writer');
  const session = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'work.pi.jsonl');
  await fs.writeFile(gate, 'ready');
  const board = await harness.startBoard({
    PI_TROUTLINE_HOST_CLI: fixture,
    TEST_RPC_GATE: gate,
    TEST_RPC_WIRE: path.join(harness.root, 'wire'),
    TEST_RPC_CRASH_GATE: crashGate,
  });
  try {
    await send('lobby', '/open work');
    await waitFor(async () => (await state('work'))?.online, 'worker ready before board crash');
    board.child.kill('SIGKILL');
    await board.closed;
    await waitFor(() => fs.readFile(session, 'utf8').catch(() => undefined), 'late session write');
    const refused = harness.launch(process.execPath, [boardScript]);
    expect(await refused.closed).toBe(1);
    expect(refused.stderr()).toContain('troutline store is already in use');
  } finally {
    await fs.writeFile(crashGate, '');
  }
  await waitFor(() => {
    try {
      closeSync(acquireBoardLock(harness.env.PI_TROUTLINE_DIR));
      return true;
    } catch (err) {
      if (!(err instanceof Error) || !err.message.includes('already in use')) throw err;
      return false;
    }
  }, 'the last writer releases its descriptor');
  await harness.startBoard();
  expect(await state('work')).toMatchObject({ status: 'offline' });
  expect(await fs.readFile(session, 'utf8')).toBe('late session write\n');
});

test('local-only Bonjour starts after loopback binds and outlives an attachment, not the board', async () => {
  await setupBoard();
  const getSettings = vi.fn(() => ({ 'pi-troutline': { enableLocalHostname: false } }));
  const { command, ui, emit } = extension(getSettings);
  vi.stubEnv('TEST_LAN_IP', lan);
  vi.stubEnv('TEST_BONJOUR', 'running');
  vi.stubEnv('PI_BOARD_PORT', 'obsolete'); // Only the configured PI_TROUTLINE_PORT should affect startup.

  await command('desk'); // The harness still holds the loopback port.
  expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('EADDRINUSE'), 'error');
  await expectNoBonjour();
  await harness.releasePort();
  await command('desk');
  expect(ui.notify).toHaveBeenLastCalledWith(
    `Attached to #desk → http://troutline.local:${harness.port}`,
    'info',
  );
  const records = await registrations();
  const registrarPid = records[0]!.pid!;
  const boardPid = await fs.readFile(harness.env.TEST_BOARD_PID, 'utf8');
  expect(records).toEqual([
    {
      args: [
        '-lo',
        '-P',
        'troutline',
        '_http._tcp',
        'local',
        String(harness.port),
        'troutline.local.',
        '127.0.0.1',
      ],
      pid: expect.any(Number),
    },
  ]);

  await command('detach');
  expect(await state('desk')).toMatchObject({ online: false });
  expect(alive(registrarPid)).toBe(true);
  getSettings.mockClear();
  await command('another');
  expect(await state('another')).toMatchObject({ online: true });
  await emit('session_shutdown');
  expect(await state('another')).toMatchObject({ online: false });
  expect(getSettings).not.toHaveBeenCalled();
  expect(await fs.readFile(harness.env.TEST_BOARD_PID, 'utf8')).toBe(boardPid);
  expect(await registrations()).toEqual(records);
  expect(alive(registrarPid)).toBe(true);

  process.kill(Number(boardPid), 'SIGTERM');
  await waitFor(() => !alive(Number(boardPid)), 'board exit');
  expect(alive(registrarPid)).toBe(false);
});

test.each([false, true])('LAN host commands stay local (discovery: %s)', async (discover) => {
  await setupBoard();
  const lanPortFile = path.join(harness.root, 'lan-port');
  const board = await harness.startBoard({
    TEST_LAN_IP: lan,
    TEST_BOARD_LAN_PORT: lanPortFile,
    TEST_BONJOUR: 'running',
    TEST_BONJOUR_ADDRESS: discover ? lan : '127.0.0.1',
    PI_TROUTLINE_LAN_BIND: lan,
    PI_TROUTLINE_ADVERTISE_LOCAL: discover ? '1' : undefined,
  });
  expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
    `127.0.0.1:${harness.port}\n${lan}:${harness.port}\n`,
  );
  const [registration] = await registrations();
  expect(registration?.args).toEqual([
    ...(discover ? ['-i', 'testLan'] : ['-lo']),
    '-P',
    'troutline',
    '_http._tcp',
    'local',
    String(harness.port),
    'troutline.local.',
    discover ? lan : '127.0.0.1',
  ]);
  const local = await watchHealth();
  const peer = `http://127.0.0.1:${await fs.readFile(lanPortFile, 'utf8')}`;
  const fetchPeer = guardBoardFetch(peer, harness.env.TEST_BOARD_TOKEN);
  const response = await fetchPeer(`${peer}/api/health`);
  expect(await response.json()).toEqual({ ok: true, lanUrl: `http://${lan}:${harness.port}` });
  const denied = await fetchPeer(`${peer}/api/host/stop`, {
    method: 'POST',
    headers: { 'X-Troutline-Host-Stop': local.troutlineHostStop },
  });
  expect(denied.status).toBe(403);
  await denied.body?.cancel();
  expect(await watchHealth()).toEqual(local);
  board.child.kill('SIGTERM');
  await board.closed;
  expect(alive(registration!.pid!)).toBe(false);
});

test.each(['', '0.0.0.0', '127.0.0.1', '192.0.2.99'])(
  'invalid LAN bind %j fails before listening',
  async (address) => {
    await setupBoard();
    const board = harness.launch(process.execPath, [boardScript], {
      TEST_LAN_IP: lan,
      PI_TROUTLINE_LAN_BIND: address,
    });
    expect(await board.closed).toBe(1);
    expect(board.stderr()).toContain('PI_TROUTLINE_LAN_BIND must be an IPv4 address');
    await expect(fs.stat(harness.env.TEST_BOARD_BINDS)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

test.each([
  ['verified', { TEST_BONJOUR: 'running' }],
  ['missing', { TEST_BONJOUR: 'missing' }],
  ['early exit', { TEST_BONJOUR: 'exit' }],
  ['wrong address', { TEST_BONJOUR: 'running', TEST_BONJOUR_ADDRESS: lan }],
  ['unsupported', { TEST_BONJOUR: 'unsupported' }],
] as const)('the startup script prints the usable URL with Bonjour %s', async (status, env) => {
  await setupBoard(cliScript);
  await harness.releasePort();
  const board = harness.launch(process.execPath, [cliScript], env);
  let stdout = '';
  board.child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  try {
    await waitFor(() => stdout.includes('troutline host URL:'), 'printed startup URL');
    const url = status === 'verified' ? `http://troutline.local:${harness.port}` : harness.url;
    expect(stdout).toContain(`troutline host URL:  ${url}\n`);
    if (status === 'unsupported') await expectNoBonjour();
    else expect(await registrations()).toHaveLength(1);
  } finally {
    board.child.kill('SIGTERM');
    await board.closed;
  }
});

test.each(['missing', 'exit'])(
  'the IP URL and attachment still work if Bonjour is %s',
  async (bonjour) => {
    await setupBoard();
    await harness.releasePort();
    const { command, ui, emit } = extension();
    vi.stubEnv('TEST_BONJOUR', bonjour);
    await command('desk');
    const { pid } = (await registrations())[0]!;
    if (bonjour === 'exit') await waitFor(() => !alive(pid!), 'registrar exit');
    else expect(pid).toBeUndefined();
    expect(await harness.request('/api/health')).toMatchObject({
      ok: true,
      lanUrl: harness.url,
    });
    expect(ui.notify).toHaveBeenLastCalledWith(`Attached to #desk → ${harness.url}`, 'info');
    expect(await state('desk')).toMatchObject({ online: true });
    await emit('session_shutdown');
  },
);

test('SIGTERM during a pending loopback bind closes the listener and releases the store', async () => {
  await setupBoard();
  await harness.releasePort();
  const gate = path.join(harness.root, 'bind-gate');
  const board = harness.launch(process.execPath, [boardScript], { TEST_BIND_GATE: gate });
  try {
    await waitFor(() => fs.stat(`${gate}.waiting`).catch(() => undefined), 'bind waiting');
    await expect(watchHealth()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    board.child.kill('SIGTERM');
    const contender = harness.launch(process.execPath, [boardScript]);
    expect(await contender.closed).toBe(1);
    expect(contender.stderr()).toContain('troutline store is already in use');
    await fs.writeFile(gate, '');
    await board.closed;
    expect(board.child.signalCode).toBe('SIGTERM');
    expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
      `127.0.0.1:${harness.port}\n`,
    );
    await harness.startBoard();
  } finally {
    await fs.writeFile(gate, '');
  }
});

test.each(['SIGINT', 'SIGHUP'] as const)('the board reaps Bonjour on %s', async (signal) => {
  await setupBoard();
  const board = await harness.startBoard({
    TEST_BONJOUR: 'running',
  });
  const { pid } = (await registrations())[0]!;
  board.child.kill(signal);
  await board.closed;
  expect(board.child.signalCode).toBe(signal);
  expect(alive(pid!)).toBe(false);
});

test('host stop refuses browser and nonlocal requests without disconnecting Pi', async () => {
  await setupBoard();
  await harness.startBoard({ TEST_LAN_IP: lan });
  const remoteHeaders = {
    'X-Test-Remote': '1',
    Host: `127.0.0.1:${harness.port}`,
    'X-Forwarded-For': '127.0.0.1',
  };
  const remoteHealth = await (
    await harness.fetchBoard(`${harness.url}/api/health`, { headers: remoteHeaders })
  ).json();
  const originHealth = await (
    await harness.fetchBoard(`${harness.url}/api/health`, { headers: { Origin: harness.url } })
  ).json();
  for (const health of [remoteHealth, originHealth]) {
    expect(health).not.toHaveProperty('troutlineHostStop');
    expect(health).not.toHaveProperty('troutlineStoreId');
  }
  const health = (await harness.request('/api/health')) as { troutlineHostStop: string };
  expect(health).not.toHaveProperty('mircHostStop');
  expect(health).not.toHaveProperty('mircStoreId');
  const { troutlineHostStop } = health;
  expect(troutlineHostStop).toMatch(/^troutline-stop-v1:/);
  const header = { 'X-Troutline-Host-Stop': troutlineHostStop };
  const terminal = extension();
  await terminal.command('desk');
  const localStop = `${harness.url}/api/host/stop`;
  const post = { method: 'POST', signal: AbortSignal.timeout(3000) };
  const responses = await Promise.all([
    harness.fetchBoard(localStop, post),
    harness.fetchBoard(localStop, { ...post, headers: { 'X-Mirc-Host-Stop': troutlineHostStop } }),
    harness.fetchBoard(localStop, { ...post, headers: { ...header, Origin: harness.url } }),
    harness.fetchBoard(localStop, {
      ...post,
      headers: { 'X-Troutline-Host-Stop': 'old-instance' },
    }),
    harness.fetchBoard(localStop, { ...post, headers: { ...header, ...remoteHeaders } }),
  ]);
  for (const response of responses) {
    expect(response.status).toBe(403);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    await response.body?.cancel();
  }
  const preflight = await harness.fetchBoard(localStop, {
    method: 'OPTIONS',
    signal: post.signal,
    headers: {
      Origin: 'http://other.invalid',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'x-troutline-host-stop',
    },
  });
  expect(preflight.status).toBe(404);
  expect(preflight.headers.get('Access-Control-Allow-Headers')).toBeNull();
  await preflight.body?.cancel();
  await send('desk', 'still attached');
  await waitFor(() => terminal.sendUserMessage.mock.calls.length, 'prompt after refused stops');
  expect(terminal.sendUserMessage).toHaveBeenCalledWith('still attached', undefined);
  await terminal.command('detach');
});

test('/troutline stop reaps a busy worker and Bonjour, ends streams and allows restart with history', async () => {
  await setupBoard();
  const exe = path.join(harness.root, 'worker');
  const wire = path.join(harness.root, 'wire');
  const gate = path.join(harness.root, 'gate');
  const pidFile = path.join(harness.root, 'worker.pid');
  await fs.writeFile(exe, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
    mode: 0o755,
  });
  await fs.writeFile(gate, 'ready');
  const board = await harness.startBoard({
    TEST_BONJOUR: 'running',
    PI_TROUTLINE_PI: exe,
    TEST_RPC_WIRE: wire,
    TEST_RPC_GATE: gate,
    TEST_STUBBORN_PID: pidFile,
  });

  const attached = extension();
  await attached.command('desk');
  await attached.emit('input', { source: 'interactive', text: 'retained after shutdown' });
  const browser = await harness.fetchBoard(`${harness.url}/api/events`, {
    signal: AbortSignal.timeout(4500),
  });
  expect(browser.status).toBe(200);
  const frames = browser.text();
  await send('lobby', '/open work hold run');
  await waitFor(async () => (await state('work'))?.status === 'thinking...', 'worker busy');
  const workerPid = Number(await fs.readFile(pidFile, 'utf8'));
  const registrarPid = (await registrations())[0]!.pid!;
  expect(alive(workerPid)).toBe(true);
  expect(alive(registrarPid)).toBe(true);

  const unattached = extension();
  await unattached.command('stop');
  expect(unattached.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining('Stopped the troutline board'),
    'info',
  );
  expect(alive(workerPid)).toBe(false);
  expect(alive(registrarPid)).toBe(false);
  closeSync(acquireBoardLock(harness.env.PI_TROUTLINE_DIR));
  expect(await frames).toContain(': connected');
  await waitFor(
    () => attached.ui.notify.mock.calls.some(([message]) => message.includes('disconnected')),
    'the other terminal sees the board disconnect',
  );
  expect(attached.abort).not.toHaveBeenCalled();
  expect(await board.closed).toBe(0);
  await unattached.command('stop');
  expect(unattached.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining('No troutline board is running'),
    'info',
  );

  await harness.startBoard();
  expect(await state('work')).toMatchObject({ status: 'offline', online: false });
  expect(await messages('desk')).toContainEqual(
    expect.objectContaining({ text: 'retained after shutdown' }),
  );
  await attached.command('desk');
  expect(await state('desk')).toMatchObject({ status: 'idle', online: true });
  await attached.command('detach');
});

test('/troutline cannot replace the lobby or a running RPC worker', async () => {
  await setupBoard();
  const exe = path.join(harness.root, 'worker');
  const wire = path.join(harness.root, 'wire');
  const gate = path.join(harness.root, 'gate');
  await fs.writeFile(exe, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
    mode: 0o755,
  });
  await fs.writeFile(gate, 'ready');
  await harness.startBoard({ PI_TROUTLINE_PI: exe, TEST_RPC_WIRE: wire, TEST_RPC_GATE: gate });
  const { command, ui } = extension();
  await send('lobby', '/open work initial worker prompt');
  try {
    await waitFor(
      async () =>
        JSON.stringify(await messages('work')).includes('fixture received: initial worker prompt'),
      'worker replies to the /open prompt',
    );
    await command('#LoBBy');
    expect(ui.notify).toHaveBeenLastCalledWith(
      expect.stringMatching(/#lobby.*Choose a different channel/),
      'error',
    );
    expect(await state('lobby')).toMatchObject({ type: 'lobby', online: true });
    await command('#Work');
    expect(ui.notify).toHaveBeenLastCalledWith(
      expect.stringMatching(/#work.*Choose a different channel/),
      'error',
    );
    expect(await state('work')).toMatchObject({ type: 'rpc', online: true, status: 'idle' });
    await send('work', 'still running');
    await waitFor(
      async () =>
        JSON.stringify(await messages('work')).includes('fixture received: still running'),
      'same worker reply',
    );
    const commands = (await fs.readFile(wire, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(startupAndActions(commands, 'get_commands', 'get_session_stats')).toEqual([
      'get_state',
      'prompt',
      'prompt',
    ]);
  } finally {
    await command('detach');
    await send('work', '/kill');
  }
});

test('named slap uses the selected terminal abort, not input or a same-name replacement', async () => {
  await setupBoard();
  await harness.startBoard();
  const original = extension();
  const replacement = extension();
  await original.command('desk');
  const view = (await state('desk'))!.controlView;
  expect(await send('lobby', '/slap @DESK', view)).toEqual({
    ok: false,
    error: '#desk is idle.',
  });
  original.isIdle.mockReturnValue(false);
  await original.emit('agent_start');
  const log = await messages('desk');
  expect(await send('lobby', '/slap @PI-DESK', view)).toEqual({ ok: true });
  await waitFor(() => original.abort.mock.calls.length, 'slap reaches ctx.abort');
  expect(await messages('desk')).toEqual(log);

  await original.command('detach');
  await replacement.command('desk');
  replacement.isIdle.mockReturnValue(false);
  await replacement.emit('agent_start');
  expect(await send('lobby', '/slap DESK', view)).toEqual({ ok: false, error: 'disconnected' });
  const currentView = (await state('desk'))!.controlView;
  expect(await send('lobby', '/slap DESK', currentView)).toEqual({ ok: true });
  await waitFor(() => replacement.abort.mock.calls.length, 'bare channel name reaches new owner');
  expect(original.abort).toHaveBeenCalledTimes(1);
  expect(replacement.abort).toHaveBeenCalledTimes(1);
  expect(original.sendUserMessage).not.toHaveBeenCalled();
  expect(replacement.sendUserMessage).not.toHaveBeenCalled();
  await replacement.command('detach');
});

test('a second terminal cannot take a live channel and can reuse it after owner detach', async () => {
  await setupBoard();
  await harness.startBoard();
  const owner = extension();
  const other = extension();
  try {
    await owner.command('Desk');
    await owner.emit('agent_start');
    await other.command('#dEsK');
    expect
      .soft(other.ui.notify)
      .toHaveBeenLastCalledWith(
        expect.stringMatching(/#desk.*already attached.*Choose a different channel/),
        'error',
      );
    expect.soft(await state('desk')).toMatchObject({ status: 'thinking...', online: true });
    await send('desk', 'for the current owner');
    await send('desk', '/stop');
    await waitFor(() => owner.abort.mock.calls.length, 'current owner receives abort');
    expect(owner.sendUserMessage.mock.calls).toEqual([['for the current owner', undefined]]);
    expect.soft(other.sendUserMessage).not.toHaveBeenCalled();
    expect.soft(other.abort).not.toHaveBeenCalled();
    await owner.command('detach');
    await other.command('desk');
    expect(other.ui.setStatus).toHaveBeenLastCalledWith('troutline', 'IRC #desk');
    await send('desk', 'for the new owner');
    await send('desk', '/stop');
    await waitFor(() => other.abort.mock.calls.length, 'new owner receives abort');
    expect(other.sendUserMessage).toHaveBeenLastCalledWith('for the new owner', undefined);
    expect(owner.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(owner.abort).toHaveBeenCalledTimes(1);
  } finally {
    await owner.command('detach');
    await other.command('detach');
  }
});

test('a killed terminal cannot bridge or detach its replacement while its close is unread', async () => {
  await setupBoard();
  await harness.startBoard();
  const old = extension();
  const replacement = extension();
  let releaseRead!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  wrapFirstPiStream(async (reader) => {
    await held;
    return reader.read();
  });
  try {
    await old.command('Desk');
    expect(old.ui.setStatus).toHaveBeenLastCalledWith('troutline', 'IRC #desk');
    await send('lobby', '/kill desk');
    await replacement.command('Desk');
    expect(await state('desk')).toMatchObject({ status: 'idle', online: true });
    expect(old.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining('Closed #desk'), 'info');

    await old.emit('input', { source: 'interactive', text: 'old terminal echo' });
    await old.emit('agent_start');
    await old.emit('message_update', {
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', delta: 'old partial reply' },
    });
    expect
      .soft(await messages('desk'))
      .not.toContainEqual(expect.objectContaining({ text: 'old terminal echo' }));
    expect.soft(await state('desk')).toMatchObject({ status: 'idle', busy: false, online: true });
    await old.emit('session_shutdown');
    expect(await state('desk')).toMatchObject({ status: 'idle', online: true });

    await replacement.emit('input', { source: 'interactive', text: 'new terminal echo' });
    expect(await messages('desk')).toContainEqual(
      expect.objectContaining({ text: 'new terminal echo', fromTerminal: true }),
    );
    await send('desk', 'for the replacement with close still unread');
    await send('desk', '/stop');
    await waitFor(() => replacement.abort.mock.calls.length, 'replacement receives abort');
    expect(replacement.sendUserMessage.mock.calls).toEqual([
      ['for the replacement with close still unread', undefined],
    ]);
    expect(old.sendUserMessage).not.toHaveBeenCalled();
    expect(old.abort).not.toHaveBeenCalled();
  } finally {
    releaseRead();
    await old.command('detach');
    await replacement.command('detach');
  }
});

test('only the selected stream can deliver, and buffered frames cannot follow a local reattach', async () => {
  await setupBoard();
  await harness.startBoard();
  const terminal = extension();
  const oldStream = holdFirstPiStreamThroughClose();
  async function expectOldStreamRejected() {
    const res = await harness.fetchBoard(oldStream.url(), { signal: AbortSignal.timeout(1000) });
    await res.body?.cancel();
    expect(res.status).toBe(409);
  }
  try {
    await terminal.command('Desk');
    await expectOldStreamRejected();
    await send('desk', 'buffered for the old attachment');
    await send('desk', '/stop');
    await send('lobby', '/kill desk');
    const frames = await waitFor(oldStream.frames, 'old stream ends with close');
    expect(frames).toMatch(
      /buffered for the old attachment[\s\S]*"action":"abort"[\s\S]*"action":"close"/,
    );
    await terminal.command('Desk');
    await expectOldStreamRejected();
    oldStream.release();

    await send('desk', 'for the new attachment');
    await send('desk', '/stop');
    await waitFor(() => terminal.abort.mock.calls.length, 'new attachment receives abort');
    expect(terminal.sendUserMessage.mock.calls).toEqual([['for the new attachment', undefined]]);
    expect(terminal.abort).toHaveBeenCalledTimes(1);
    expect(terminal.ui.setStatus).toHaveBeenLastCalledWith('troutline', 'IRC #desk');
    expect(terminal.ui.notify).not.toHaveBeenCalledWith(
      expect.stringContaining('Closed #desk'),
      'info',
    );
    expect(await state('desk')).toMatchObject({ status: 'idle', online: true });
  } finally {
    oldStream.release();
    await terminal.command('detach');
  }
});

test('a killed terminal drops buffered prompt and abort frames after a different Pi attaches', async () => {
  await setupBoard();
  await harness.startBoard();
  const old = extension();
  const replacement = extension();
  const oldStream = holdFirstPiStreamThroughClose();
  try {
    await old.command('Desk');
    await send('desk', 'buffered for the killed terminal');
    await send('desk', '/stop');
    await send('lobby', '/kill desk');
    const frames = await waitFor(oldStream.frames, 'old stream ends with close');
    expect(frames).toMatch(
      /buffered for the killed terminal[\s\S]*"action":"abort"[\s\S]*"action":"close"/,
    );
    await replacement.command('Desk');
    expect(replacement.ui.setStatus).toHaveBeenLastCalledWith('troutline', 'IRC #desk');
    expect(old.ui.setStatus).toHaveBeenLastCalledWith('troutline', 'IRC #desk');

    oldStream.release();
    await waitFor(
      () => old.ui.notify.mock.calls.some(([text]) => text.includes('Closed #desk')),
      'the killed terminal processes close',
    );
    expect(old.ui.setStatus).toHaveBeenLastCalledWith('troutline', undefined);
    expect(old.ui.notify).not.toHaveBeenCalledWith(
      expect.stringContaining('could not verify'),
      'warning',
    );
    expect.soft(old.sendUserMessage).not.toHaveBeenCalled();
    expect.soft(old.abort).not.toHaveBeenCalled();

    await send('desk', 'for the live replacement');
    await send('desk', '/stop');
    await waitFor(() => replacement.abort.mock.calls.length, 'replacement receives abort');
    expect(replacement.sendUserMessage.mock.calls).toEqual([
      ['for the live replacement', undefined],
    ]);
    expect(replacement.abort).toHaveBeenCalledTimes(1);
    expect(await state('desk')).toMatchObject({ status: 'idle', online: true });
  } finally {
    oldStream.release();
    await old.command('detach');
    await replacement.command('detach');
  }
});

test.each(['selected', 'unverified'])(
  'a local reattach supersedes a prompt with an in-flight check (%s)',
  async (result) => {
    await setupBoard();
    await harness.startBoard();
    const terminal = extension();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let confirmation: Response | undefined;
    const fetch = vi.fn(async (...args: Parameters<typeof harness.fetchBoard>) => {
      const res = await harness.fetchBoard(...args);
      if (args[1]?.method === 'HEAD' && !confirmation) {
        confirmation = res;
        await held;
        if (result === 'unverified') throw new TypeError('injected HEAD failure');
      }
      return res;
    });
    vi.stubGlobal('fetch', fetch);
    try {
      await terminal.command('Desk');
      await send('desk', 'confirmed before local reattach');
      const res = await waitFor(() => confirmation, 'board confirms the old stream');
      expect(res.status).toBe(200);
      await terminal.command('Desk');
      expect(terminal.ui.setStatus).toHaveBeenLastCalledWith('troutline', 'IRC #desk');
      release();

      await send('desk', 'for the new local attachment');
      await waitFor(() => terminal.sendUserMessage.mock.calls.length, 'new local prompt');
      expect(terminal.sendUserMessage.mock.calls).toEqual([
        ['for the new local attachment', undefined],
      ]);
      expect(terminal.ui.notify).not.toHaveBeenCalledWith(expect.any(String), 'warning');
      expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/api/bridge'))).toBe(false);
    } finally {
      release();
      await terminal.command('detach');
    }
  },
);

test.each([
  ['fetch rejection', () => Promise.reject(new TypeError('injected HEAD failure'))],
  ['HTTP 503', () => Promise.resolve(new Response(null, { status: 503 }))],
  ['missing selection header', () => Promise.resolve(new Response(null))],
] as const)('relates delayed check notices (%s) to the exact browser requests', async (_, fail) => {
  await setupBoard();
  await harness.startBoard();
  const terminal = extension();
  let checks = 0;
  const notices: Promise<Response>[] = [];
  let releasePrompt!: () => void;
  let releaseAbort!: () => void;
  const gates = [
    new Promise<void>((resolve) => {
      releasePrompt = resolve;
    }),
    new Promise<void>((resolve) => {
      releaseAbort = resolve;
    }),
  ];
  vi.stubGlobal('fetch', (...args: Parameters<typeof harness.fetchBoard>) => {
    if (args[1]?.method === 'HEAD' && ++checks <= 2) return fail();
    if (new URL(args[0]).pathname !== '/api/bridge') return harness.fetchBoard(...args);
    const response = (gates[notices.length] ?? Promise.resolve()).then(() =>
      harness.fetchBoard(...args),
    );
    notices.push(response);
    return response;
  });
  const browser = await harness.fetchBoard(`${harness.url}/api/events`, {
    signal: AbortSignal.timeout(4000),
  });
  expect(browser.status).toBe(200);
  const reader = browser.body!.getReader();
  try {
    const prompt = 'repeated browser prompt';
    await terminal.command('Desk');
    await send('desk', prompt);
    await send('desk', '/stop');
    await waitFor(() => notices.length >= 2, 'both unverified notices are held', 2000);
    expect(terminal.sendUserMessage).not.toHaveBeenCalled();
    expect(terminal.abort).not.toHaveBeenCalled();

    await send('desk', prompt);
    await send('desk', '/stop');
    await waitFor(() => terminal.abort.mock.calls.length, 'fresh abort reaches the callback');
    expect(terminal.sendUserMessage.mock.calls).toEqual([[prompt, undefined]]);
    expect(terminal.abort).toHaveBeenCalledTimes(1);
    expect(checks).toBe(4);
    expect(await state('desk')).toMatchObject({ online: true });
    expect.soft(terminal.ui.notify.mock.calls.filter(([, level]) => level === 'warning')).toEqual([
      [expect.stringMatching(/ignored a browser prompt.*Enter the prompt here/), 'warning'],
      [
        expect.stringMatching(/ignored a browser abort.*Stop the turn from this terminal/),
        'warning',
      ],
    ]);

    // Let the older notices arrive after the fresh actions, in reverse request order.
    releaseAbort();
    await notices[1];
    releasePrompt();
    await Promise.all(notices);
    await send('desk', '/topic browser feed caught up');
    const decoder = new TextDecoder();
    let feed = '';
    while (!feed.includes('has changed the topic on channel #desk to: browser feed caught up')) {
      const part = await reader.read();
      expect(part.done).toBe(false);
      feed += decoder.decode(part.value, { stream: true });
    }
    const entries = Array.from(feed.matchAll(/^event: message\ndata: (.+)$/gm), ([, data]) =>
      JSON.parse(data!),
    );
    const stop = 'Stop requested for attached session #desk';
    const requests = entries.filter(({ text }) => text === prompt || text === stop);
    const [firstPrompt, firstStop] = requests;
    expect(requests.map(({ channel, kind, text }) => [channel, kind, text])).toEqual([
      ['desk', 'chat', prompt],
      ['desk', 'system', stop],
      ['desk', 'chat', prompt],
      ['desk', 'system', stop],
    ]);
    expect(new Set(requests.map(({ id }) => id)).size).toBe(4);
    for (const { id, requestId } of requests) expect.soft(requestId).toBe(id);
    const failures = entries.filter(({ text }) => text.includes('could not verify'));
    expect.soft(failures).toEqual([
      expect.objectContaining({
        channel: 'desk',
        kind: 'system',
        requestId: firstStop.id,
        text: expect.stringContaining('Abort ignored:'),
      }),
      expect.objectContaining({
        channel: 'desk',
        kind: 'system',
        requestId: firstPrompt.id,
        text: expect.stringContaining('Prompt ignored:'),
      }),
    ]);
    expect(entries.indexOf(failures[0])).toBeGreaterThan(entries.indexOf(requests[3]));
    expect(await messages('desk')).toEqual(entries.filter(({ channel }) => channel === 'desk'));
    expect(await messages('lobby')).toEqual(entries.filter(({ channel }) => channel === 'lobby'));
    expect(notices).toHaveLength(2);
    expect(terminal.sendUserMessage.mock.calls).toEqual([[prompt, undefined]]);
    expect(terminal.abort).toHaveBeenCalledTimes(1);
  } finally {
    releasePrompt();
    releaseAbort();
    await Promise.allSettled(notices);
    await reader.cancel().catch(() => {});
    await terminal.command('detach');
  }
});

test.each(['selected', 'unverified'])(
  'requests without IDs still check ownership (%s)',
  async (result) => {
    await setupBoard();
    await harness.startBoard();
    const fetchBoard = harness.fetchBoard;
    let checks = 0;
    const fetch = vi.spyOn(harness, 'fetchBoard').mockImplementation(async (...args) => {
      if (args[1]?.method === 'HEAD' && ++checks <= 2 && result === 'unverified') {
        throw new TypeError('injected HEAD failure');
      }
      return fetchBoard(...args);
    });
    const terminal = extension();
    let inject = true;
    wrapFirstPiStream(async (reader) => {
      if (!inject) return reader.read();
      inject = false;
      return {
        done: false,
        value: new TextEncoder().encode(
          'event: message\ndata: {"channel":"desk","kind":"chat","author":"rob","text":"unlinked"}\n\n' +
            'event: control\ndata: {"channel":"desk","action":"abort"}\n\n',
        ),
      };
    });
    try {
      await terminal.command('Desk');
      await send('desk', 'linked prompt');
      await waitFor(
        () => terminal.sendUserMessage.mock.calls.some(([text]) => text === 'linked prompt'),
        'linked prompt reaches Pi',
      );
      const warnings = terminal.ui.notify.mock.calls.filter(([, level]) => level === 'warning');
      if (result === 'selected') {
        expect(terminal.sendUserMessage.mock.calls).toEqual([
          ['unlinked', undefined],
          ['linked prompt', undefined],
        ]);
        expect(terminal.abort).toHaveBeenCalledTimes(1);
        expect(warnings).toEqual([]);
      } else {
        expect(terminal.sendUserMessage.mock.calls).toEqual([['linked prompt', undefined]]);
        expect(terminal.abort).not.toHaveBeenCalled();
        expect(warnings).toEqual([
          [
            expect.stringMatching(
              /ignored a browser prompt.*could not verify.*Enter the prompt here/,
            ),
            'warning',
          ],
          [
            expect.stringMatching(
              /ignored a browser abort.*could not verify.*Stop the turn from this terminal/,
            ),
            'warning',
          ],
        ]);
      }
      expect(checks).toBe(3);
      expect(fetch.mock.calls.some(([url]) => new URL(url).pathname === '/api/bridge')).toBe(false);
    } finally {
      await terminal.command('detach');
      fetch.mockRestore();
    }
  },
);

test('attached chat emits the exact nick and role even when the terminal human has the same name', async () => {
  await setupBoard();
  await harness.startBoard();
  const terminal = extension();
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', (...args: Parameters<typeof harness.fetchBoard>) => {
    if (new URL(args[0]).pathname === '/api/bridge')
      posts.push(JSON.parse(args[1]!.body as string));
    return harness.fetchBoard(...args);
  });
  await terminal.command('#ROB');
  const text = 'reply for @rob in #pi-freshie';
  try {
    await terminal.emit('input', { source: 'interactive', text });
    await terminal.emit('message_end', {
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    });
    const chat = (assistant: boolean) => ({ author: 'rob', kind: 'chat', assistant });
    expect(posts).toEqual([
      expect.objectContaining({ ...chat(false), channel: 'rob', message: text }),
      expect.objectContaining({ ...chat(true), channel: 'rob', message: text }),
    ]);
    expect(await chatEchoes('rob', text)).toEqual([
      expect.objectContaining({ ...chat(false), fromTerminal: true, text }),
      expect.objectContaining({ ...chat(true), fromTerminal: true, text }),
    ]);
  } finally {
    await terminal.command('detach');
  }
});

test('attached assistant text reports writing once per phase and bridges only final chat', async () => {
  await setupBoard();
  await harness.startBoard();
  const terminal = extension();
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', (...args: Parameters<typeof harness.fetchBoard>) => {
    if (new URL(args[0]).pathname === '/api/bridge')
      posts.push(JSON.parse(args[1]!.body as string));
    return harness.fetchBoard(...args);
  });
  const update = (type: string, delta = 'partial text', role = 'assistant') =>
    terminal.emit('message_update', { message: { role }, assistantMessageEvent: { type, delta } });
  const finish = (text: string) =>
    terminal.emit('message_end', {
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    });
  const owner = { channel: 'desk', attachmentId: expect.any(String) };
  const status = (status: string, busy = true) => ({ ...owner, status, busy });
  const chat = (message: string) => ({
    ...owner,
    author: 'desk',
    assistant: true,
    kind: 'chat',
    message,
  });
  try {
    await terminal.command('desk');
    await terminal.emit('agent_start');
    for (const type of ['thinking_delta', 'toolcall_delta', 'text_start', 'text_end'])
      await update(type);
    await update('text_delta', 'not from the assistant', 'toolResult');
    await update('text_delta', '');
    expect(posts).toEqual([status('thinking...')]);

    await update('text_delta');
    await update('text_delta', 'another partial');
    expect(posts).toEqual([status('thinking...'), status('writing response...')]);
    expect(await state('desk')).toMatchObject({ status: 'writing response...', busy: true });
    expect(await messages('desk')).not.toContainEqual(expect.objectContaining({ kind: 'chat' }));

    await finish('Checking the files.');
    await terminal.emit('tool_execution_start', { toolName: 'read' });
    expect(await state('desk')).toMatchObject({ status: 'tool read', busy: true });
    await update('text_delta');
    await update('text_delta');
    await finish('The files are checked.');
    await terminal.emit('agent_settled');
    expect(posts).toEqual([
      status('thinking...'),
      status('writing response...'),
      chat('Checking the files.'),
      status('tool read'),
      status('writing response...'),
      chat('The files are checked.'),
      status('idle', false),
    ]);
    expect(await state('desk')).toMatchObject({ status: 'idle', busy: false });
  } finally {
    await terminal.command('detach');
  }
});

test('attached writing follows an in-flight initial busy update', async () => {
  await setupBoard();
  await harness.startBoard();
  const terminal = extension();
  terminal.isIdle.mockReturnValue(false);
  let releaseBusy!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseBusy = resolve;
  });
  const statuses: string[] = [];
  vi.stubGlobal('fetch', async (...args: Parameters<typeof harness.fetchBoard>) => {
    if (new URL(args[0]).pathname === '/api/bridge') {
      const { status } = JSON.parse(args[1]!.body as string);
      statuses.push(status);
      if (status === 'busy') await held;
    }
    return harness.fetchBoard(...args);
  });
  const attaching = terminal.command('desk');
  try {
    await waitFor(() => statuses.includes('busy'), 'initial busy update');
    const writing = terminal.emit('message_update', {
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', delta: 'started while attaching' },
    });
    await Promise.resolve();
    expect(statuses).toEqual(['busy']);
    releaseBusy();
    await Promise.all([attaching, writing]);
    expect(statuses).toEqual(['busy', 'writing response...']);
    expect(await state('desk')).toMatchObject({ status: 'writing response...', busy: true });
  } finally {
    releaseBusy();
    await terminal.command('detach');
  }
});

test('bridge fallback and legacy chat keep distinct roles and require the matching attachment ID', async () => {
  await setupBoard();
  await harness.startBoard();
  const { channel, attachmentId } = (await harness.request('/api/attach', {
    channel: '#freshie',
  })) as { channel: string; attachmentId: string };
  const owner = { channel, attachmentId };
  const cases = [
    [{ message: 'no supplied author' }, 'freshie', true],
    [{ message: 'legacy assistant', author: 'pi-freshie' }, 'pi-freshie', true],
    [{ message: 'legacy human', author: 'rob' }, 'rob', false],
    [{ message: 'custom human', author: '@pi-guest', assistant: 'true' }, '@pi-guest', false],
    [
      { message: 'human with legacy nick', author: 'pi-freshie', assistant: false },
      'pi-freshie',
      false,
    ],
  ] as const;
  try {
    for (const [body] of cases) await harness.request('/api/bridge', { ...owner, ...body });
    await harness.request('/api/bridge', {
      ...owner,
      attachmentId: 'wrong',
      message: 'forged role',
      author: 'freshie',
      assistant: true,
    });
    expect(await messages(channel)).toEqual(
      cases.map(([{ message }, author, assistant]) =>
        expect.objectContaining({
          kind: 'chat',
          author,
          assistant,
          text: message,
          fromTerminal: true,
        }),
      ),
    );
  } finally {
    await harness.request('/api/detach', owner);
  }
});

test('bridge check notices need a selected stream for the same attachment ID', async () => {
  await setupBoard();
  await harness.startBoard();
  const { channel, attachmentId } = (await harness.request('/api/attach', { channel: 'desk' })) as {
    channel: string;
    attachmentId: string;
  };
  const staleNotice = { channel, attachmentId, unverifiedAction: 'prompt', requestId: '123-abc' };
  await harness.request('/api/bridge', staleNotice);
  expect(await messages('desk')).not.toContainEqual(
    expect.objectContaining({ text: expect.stringContaining('Prompt ignored:') }),
  );

  const replacement = extension();
  try {
    await send('lobby', '/kill desk');
    await replacement.command('Desk');
    expect(await state('desk')).toMatchObject({ online: true });
    await harness.request('/api/bridge', staleNotice);
    expect(await messages('desk')).not.toContainEqual(
      expect.objectContaining({ text: expect.stringContaining('Prompt ignored:') }),
    );
  } finally {
    await replacement.command('detach');
  }
});

test('an abandoned reservation expires without disturbing a live replacement', async () => {
  await setupBoard();
  await startClockedBoard();
  await harness.request('/api/attach', { channel: 'other' });
  await send('lobby', '/kill other');
  const live = extension();
  const next = extension();
  try {
    await live.command('other');
    const { channel, attachmentId } = (await harness.request('/api/attach', {
      channel: 'desk',
    })) as {
      channel: string;
      attachmentId: string;
    };
    expect(await state('desk')).toMatchObject({ online: false });
    await tickBoard(2999);
    expect((await state('desk'))?.status).not.toBe('detached');
    await tickBoard(1);
    expect((await state('desk'))?.status).toBe('detached');
    expect(await messages('desk')).toEqual([
      expect.objectContaining({ text: 'Terminal attachment to #desk expired before connecting.' }),
    ]);
    await next.command('Desk');
    expect(await state('desk')).toMatchObject({ type: 'attached', status: 'idle', online: true });
    const stale = await harness.fetchBoard(
      `${harness.url}/api/events?${new URLSearchParams({ channel, attachmentId })}`,
      { signal: AbortSignal.timeout(1000) },
    );
    await stale.body?.cancel();
    expect(stale.status).toBe(409);
    await send('other', 'for the still-connected terminal');
    await waitFor(() => live.sendUserMessage.mock.calls.length, 'unrelated live prompt', 1000);
    expect(live.sendUserMessage.mock.calls).toEqual([
      ['for the still-connected terminal', undefined],
    ]);
    expect(next.sendUserMessage).not.toHaveBeenCalled();
  } finally {
    await live.command('detach');
    await next.command('detach');
  }
}, 7000);

test('prompts without a selected Pi stream get visible feedback, not chat or queued delivery', async () => {
  await setupBoard();
  await harness.startBoard();
  const { channel, attachmentId } = (await harness.request('/api/attach', { channel: 'desk' })) as {
    channel: string;
    attachmentId: string;
  };
  await send('desk', 'before stream selection');
  expect(await send('lobby', '/open desk before stream via command')).toMatchObject({ ok: false });
  await send('desk', '/stop');
  await harness.request('/api/detach', { channel, attachmentId });
  await send('desk', 'while detached');
  const log = (await messages('desk')) as { kind: string; text: string }[];
  expect(log.filter(({ kind }) => kind === 'chat')).toEqual([]);
  const system = log.filter(({ kind }) => kind === 'system').map(({ text }) => text);
  expect(system.filter((text) => text.includes('Prompt not sent'))).toHaveLength(2);
  expect(system).toContainEqual(expect.stringContaining('Nothing to stop'));

  const next = extension();
  try {
    await next.command('Desk');
    await send('desk', 'after stream selection');
    await waitFor(() => next.sendUserMessage.mock.calls.length, 'live prompt', 1000);
    expect(next.sendUserMessage.mock.calls).toEqual([['after stream selection', undefined]]);
  } finally {
    await next.command('detach');
  }
});

test('idle terminal and browser event streams receive a heartbeat without logging it', async () => {
  await setupBoard();
  await harness.startBoard({ TEST_SSE_HEARTBEAT_MS: '50' });
  const { channel, attachmentId } = (await harness.request('/api/attach', { channel: 'desk' })) as {
    channel: string;
    attachmentId: string;
  };
  const params = new URLSearchParams({ channel, attachmentId });
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]);
  try {
    const terminalUrl = `${harness.url}/api/events?${params}`;
    const browserUrl = `${harness.url}/api/events`;
    const terminal = await harness.fetchBoard(terminalUrl, { signal });
    const browser = await harness.fetchBoard(browserUrl, { signal });
    await Promise.all(
      [terminal, browser].map(async (stream) => {
        expect(stream.ok).toBe(true);
        const reader = stream.body!.getReader();
        const decoder = new TextDecoder();
        let frames = '';
        while (!frames.includes(': heartbeat\n\n')) {
          const { done, value } = await reader.read();
          if (done) throw new Error('Event stream closed before its heartbeat');
          frames += decoder.decode(value, { stream: true });
        }
        expect(frames).toMatch(/^: connected\n\n[\s\S]*: heartbeat\n\n/);
      }),
    );
    expect(await messages('desk')).toEqual([
      expect.objectContaining({ kind: 'system', text: 'Terminal attached to #desk' }),
    ]);
    expect(await messages('lobby')).toEqual([
      expect.objectContaining({ kind: 'system', text: '#desk opened by rob' }),
    ]);
  } finally {
    controller.abort();
  }
});

test('losing the selected stream frees the channel for the next terminal', async () => {
  await setupBoard();
  await harness.startBoard();
  const { channel, attachmentId } = (await harness.request('/api/attach', { channel: 'desk' })) as {
    channel: string;
    attachmentId: string;
  };
  expect(await state('desk')).toMatchObject({ online: false });
  const params = new URLSearchParams({ channel, attachmentId });
  const signal = new AbortController();
  try {
    const stream = await harness.fetchBoard(`${harness.url}/api/events?${params}`, {
      signal: signal.signal,
    });
    expect(stream.ok).toBe(true);
    expect(await state('desk')).toMatchObject({ status: 'idle', online: true });
    signal.abort();
    await waitFor(async () => (await state('desk'))?.status === 'detached', 'lost stream release');
    expect(await state('desk')).toMatchObject({ online: false, busy: false });
  } finally {
    signal.abort();
  }
  const next = extension();
  try {
    await next.command('Desk');
    expect(next.ui.setStatus).toHaveBeenLastCalledWith('troutline', 'IRC #desk');
    expect(await state('desk')).toMatchObject({ status: 'idle', online: true });
  } finally {
    await next.command('detach');
  }
});

test('/kill clears the old attachment without detaching or prompting through its replacement', async () => {
  await setupBoard();
  await harness.startBoard();
  const requests = vi.spyOn(harness, 'fetchBoard');
  const old = extension();
  const replacement = extension();
  try {
    await old.command('Desk');
    await send('desk', '/stop');
    await waitFor(() => old.abort.mock.calls.length, 'abort delivered');
    expect(old.ui.setStatus).toHaveBeenLastCalledWith('troutline', 'IRC #desk');
    await send('desk', 'for the old session');
    await waitFor(() => old.sendUserMessage.mock.calls.length, 'original prompt delivered');
    await send('lobby', '/kill desk');
    expect(await state('desk')).toBeUndefined();
    await replacement.command('Desk');
    await waitFor(
      () => old.ui.notify.mock.calls.some(([text]) => text.includes('Closed #desk')),
      'closure delivered',
      1500,
    );
    expect(old.ui.setStatus).toHaveBeenLastCalledWith('troutline', undefined);
    await old.emit('session_shutdown');
    await send('desk', 'for the replacement');
    await waitFor(
      () => replacement.sendUserMessage.mock.calls.length,
      'replacement prompt delivered',
    );
    expect(old.sendUserMessage.mock.calls).toEqual([['for the old session', undefined]]);
    expect(replacement.sendUserMessage.mock.calls).toEqual([['for the replacement', undefined]]);
    expect(old.abort).toHaveBeenCalledTimes(1);
    expect(await state('desk')).toMatchObject({ type: 'attached', online: true, status: 'idle' });
    expect(requests.mock.calls.some(([url]) => String(url).endsWith('/api/detach'))).toBe(false);
  } finally {
    await old.command('off');
    await replacement.command('off');
    requests.mockRestore();
  }
});

test('loaded attached sessions are detached until Pi attaches again', async () => {
  await setupBoard();
  await fs.mkdir(harness.env.PI_TROUTLINE_DIR);
  await fs.writeFile(
    path.join(harness.env.PI_TROUTLINE_DIR, 'meta.json'),
    JSON.stringify({
      channels: {
        desk: { name: 'desk', type: 'attached', status: 'thinking...', busy: true, turnStart: 123 },
      },
    }),
  );
  await harness.startBoard();
  expect(await state('desk')).toMatchObject({
    type: 'attached',
    status: 'detached',
    online: false,
    busy: false,
    turnStart: null,
  });
  const { command, ui } = extension();
  try {
    await command('desk');
    expect(ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('Attached to #desk'),
      'info',
    );
    expect(await state('desk')).toMatchObject({
      type: 'attached',
      status: 'idle',
      online: true,
      busy: false,
    });
  } finally {
    await command('detach');
  }
});

test('a healthy foreign listener cannot receive test or /troutline mutations', async () => {
  await setupBoard();
  await harness.releasePort();
  const mutations: string[] = [];
  let advertiseIdentity = false;
  let oldProtocol = true;
  const foreign = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/api/health')
      mutations.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Connection', 'close');
    if (advertiseIdentity) res.setHeader(identityHeader, harness.env.TEST_BOARD_TOKEN);
    res.end(
      JSON.stringify({
        ok: true,
        ...(oldProtocol
          ? {
              mircHostStop: 'mirc-stop-v1:00000000-0000-0000-0000-000000000000',
              mircStoreId: boardStoreId(harness.env.PI_TROUTLINE_DIR),
            }
          : { troutlineHostStop: 'troutline-stop-v1:00000000-0000-0000-0000-000000000000' }),
      }),
    );
  });
  await fs.mkdir(harness.env.PI_TROUTLINE_DIR);
  foreign.listen(harness.port, '127.0.0.1');
  await once(foreign, 'listening');
  try {
    await expect(send('lobby', '/open unsafe')).rejects.toThrow('foreign responder');
    const { command, ui } = extension();
    await command('Desk');
    expect(ui.notify).toHaveBeenLastCalledWith(
      expect.stringMatching(/EADDRINUSE.*retry \/troutline/s),
      'error',
    );
    advertiseIdentity = true;
    await command('Desk');
    expect(ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('did not identify its troutline store'),
      'error',
    );
    await command('stop');
    expect(ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('does not support /troutline stop'),
      'warning',
    );
    // Even the current stop capability does not establish store identity.
    oldProtocol = false;
    for (const cmd of ['Desk', 'stop']) {
      await command(cmd);
      expect(ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('did not identify its troutline store'),
        'error',
      );
    }
    await expect(send('lobby', '/open unsafe')).rejects.toThrow(
      'verified test board connection closed',
    );
    expect(mutations).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => foreign.close(() => resolve()));
  }
});

async function startupNotices(channel: string) {
  const log = (await messages(channel)) as { kind: string; text: string }[];
  return log.filter((m) => m.kind === 'system' && m.text.includes('is still starting'));
}

test.each([
  ['override ENOENT', 'could not spawn worker (ENOENT)', 'Check that PI_TROUTLINE_PI'],
  ['PATH ENOENT', 'could not spawn worker (ENOENT)', 'Check that pi is executable'],
  ['missing host entry', 'worker exited before RPC ready (exit 1)', 'Check the host Pi entry'],
  ['early exit', 'worker exited before RPC ready (exit 127)', undefined],
  ['early signal', 'worker exited before RPC ready (signal SIGTERM)', undefined],
  ['reject', 'get_state was rejected', undefined],
  ['malformed', 'malformed get_state reply', undefined],
] as const)('startup diagnosis for %s', async (failure, reason, help) => {
  await setupBoard();
  const exe = path.join(harness.root, 'worker');
  const entry = path.join(harness.root, 'missing-entry.mjs');
  const wire = path.join(harness.root, 'wire');
  const gate = path.join(harness.root, 'gate');
  const correlated = failure === 'reject' || failure === 'malformed';
  if (correlated) {
    await fs.writeFile(gate, failure);
    await fs.writeFile(exe, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
      mode: 0o755,
    });
  } else if (failure === 'early exit' || failure === 'early signal') {
    const exit = failure === 'early exit' ? 'exit 127' : 'kill -TERM $$';
    await fs.writeFile(exe, `#!/bin/sh\necho fixture-private-stderr-2f6e >&2\n${exit}\n`, {
      mode: 0o755,
    });
  }
  const launch =
    failure === 'missing host entry'
      ? { PI_TROUTLINE_HOST_CLI: entry }
      : failure === 'PATH ENOENT'
        ? { PATH: harness.root }
        : { PI_TROUTLINE_PI: exe, PI_TROUTLINE_HOST_CLI: entry };
  await harness.startBoard({ ...launch, TEST_RPC_WIRE: wire, TEST_RPC_GATE: gate });
  expect(await send('lobby', '/open work fixture-unsent-5ca6')).toMatchObject({ switchTo: 'work' });
  await waitFor(async () => (await state('work'))?.status === 'startup failed', 'startup failure');
  expect(await state('work')).toMatchObject({ online: false });
  const failures = await startupFailures('work');
  expect(failures).toHaveLength(1);
  const { text } = failures[0]!;
  expect(text).toContain(reason);
  expect(text).toContain('Use /open work without a prompt to check startup.');
  expect(text).toContain('1 queued prompt was not sent. Resend it explicitly');
  expect(text).toMatch(/session file absent at launch; stderr (?:present|absent)/);
  expect(text).toMatch(/failure \+\d+ms/);
  expect(text).not.toMatch(
    /fixture-(?:unsent|private-stderr|rejected-RPC|malformed-RPC)|--session|--mode|spawnargs/,
  );
  expect(JSON.stringify(await messages('work'))).not.toContain('has joined');
  if (help) expect(text).toContain(help);
  else expect(text).not.toContain('Check the');
  if (failure === 'PATH ENOENT') {
    expect(text).toContain('PATH fallback: executable "pi"');
    expect(text).not.toContain('PI_TROUTLINE_PI');
  } else if (failure === 'missing host entry') {
    expect(text).toContain(`host Node + entry: executable ${JSON.stringify(process.execPath)}`);
    expect(text).toContain(`host entry ${JSON.stringify(entry)}`);
    expect(text).not.toMatch(/PI_TROUTLINE_PI|PATH/);
  } else {
    expect(text).toContain(`override: executable ${JSON.stringify(exe)}`);
    expect(text).not.toMatch(/host entry|PATH/);
  }
  if (failure.endsWith('ENOENT')) {
    expect(text).toContain('stderr absent');
    expect(text).not.toMatch(/spawn \+|get_state write attempted/);
  } else {
    expect(text).toMatch(/spawn \+\d+ms; get_state write attempted \+\d+ms/);
    if (correlated) {
      expect(text).toMatch(/get_state write completed locally \+\d+ms/);
      expect(text).toMatch(/first stdout \+\d+ms/);
      expect(text).toMatch(/matching get_state reply \+\d+ms/);
    } else expect(text).toMatch(/stderr present.*exit \+\d+ms/);
  }
});

test('solo browser send-to-wake is queued until the matching legacy prompt reply', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  await worker.start('work');
  const { pid } = (await worker.workerStarts())[0];
  process.kill(pid, 'SIGTERM');
  await waitFor(async () => (await state('work'))?.status === 'offline', 'saved worker offline');
  const text = 'wake a saved worker with <literal text>';
  const echo = 'fixture saw the startup prompt';
  await worker.configureCommands({
    holdStartedAck: text,
    legacyPromptAck: true,
    assistantText: echo,
  });
  const gate = worker.options.TEST_RPC_GATE;
  await fs.unlink(gate);
  const browser = await queueBrowser();
  const close = await connectBrowserFeed(browser);
  try {
    await waitFor(() => browser.run('controlsConnected && !loadingHistory'), 'browser connected');
    await submitBrowserCommand(browser, text);
    const [id] = await waitFor(async () => {
      const ids = await humanPromptIds(text);
      return ids.length && ids;
    }, 'saved prompt row');
    await waitFor(() => promptSuffix(browser, id!) === ' [queued]', 'queued before readiness');
    expect(await state('work')).toMatchObject({ online: false, queuedPromptIds: [id] });
    expect(browser.node('input').value).toBe('');
    const prompts = async () => (await worker.commands()).filter(({ type }) => type === 'prompt');
    expect(await prompts()).toEqual([]);
    await fs.writeFile(gate, 'ready');
    await waitFor(
      () => browser.node('log').children.some(({ innerHTML }) => innerHTML?.includes(echo)),
      'browser sees the run after the unrelated replies',
    );
    expect(promptSuffix(browser, id!)).toBe(' [queued]');
    expect(await state('work')).toMatchObject({ online: true, queuedPromptIds: [id] });
    expect(await prompts()).toEqual([
      {
        type: 'prompt',
        id: expect.stringMatching(/^troutline-send-/),
        message: text,
        streamingBehavior: 'steer',
      },
    ]);
    await worker.releaseReply('ack');
    await waitFor(
      () => promptSuffix(browser, id!) === undefined,
      'matching boolean receipt clears suffix',
    );
    expect(await humanPromptIds(text)).toEqual([id]);
  } finally {
    await fs.writeFile(gate, 'ready');
    await worker.releaseReply('ack');
    await close();
  }
}, 10000);

test.each(['rejection', 'missing receipt'])(
  'solo startup reports %s without replay',
  async (outcome) => {
    await setupBoard();
    const worker = await startControlWorker(undefined, undefined, false, (options) =>
      harness.startBoard({ ...options, TEST_RPC_DEADLINE_CLOCK: '1' }),
    );
    const gate = worker.options.TEST_RPC_GATE;
    await fs.unlink(gate);
    await reopenWorker('work');
    const cleared = 'discard before worker ready';
    await send('work', cleared);
    expect((await state('work'))?.queuedPromptIds).toEqual(await humanPromptIds(cleared));
    await send('work', '/stop');
    expect(await state('work')).not.toHaveProperty('queuedPromptIds');
    const text = 'dispatch after startup';
    const missing = outcome === 'missing receipt';
    await worker.configureCommands(missing ? { holdStartedAck: text } : { rejectPrompt: text });
    await send('work', text);
    await harness.request('/__test/tick/29999');
    expect((await state('work'))?.queuedPromptIds).toEqual(await humanPromptIds(text));
    await fs.writeFile(gate, 'ready');
    const prompts = async () => (await worker.commands()).filter(({ type }) => type === 'prompt');
    await waitFor(async () => (await prompts()).length === 1, 'startup write');
    if (missing) {
      expect(await control('work', 'clearQueue')).toMatchObject({ ok: true });
      await send('work', '/stop');
      expect((await state('work'))?.queuedPromptIds).toEqual(await humanPromptIds(text));
      await harness.request('/__test/tick/30000');
    }
    const expected = missing ? 'Queued prompt delivery unknown.' : 'Pi rejected a queued prompt.';
    await waitFor(async () => JSON.stringify(await messages('work')).includes(expected), expected);
    expect(await state('work')).toMatchObject({ online: true });
    expect(await state('work')).not.toHaveProperty('queuedPromptIds');
    expect(JSON.stringify(await messages('work'))).not.toContain(
      missing ? 'Pi rejected a queued prompt.' : 'Queued prompt delivery unknown.',
    );
    await worker.releaseReply('ack');
    const next = 'ordinary live prompt';
    await send('work', next);
    await waitFor(async () => (await prompts()).length === 2, 'same live pipe accepts later text');
    expect((await prompts()).map(({ message }) => message)).toEqual([text, next]);
  },
);

test('solo startup compaction hands off the queued row and accepts a legacy receipt', async () => {
  await setupBoard();
  const worker = await startUiWorker();
  const gate = worker.options.TEST_RPC_GATE;
  const text = 'held through startup compaction';
  await fs.unlink(gate);
  await worker.configureCommands({
    compacting: true,
    startupUi: [{ type: 'compaction_start' }],
    holdStartedAck: text,
    legacyPromptAck: true,
  });
  await reopenWorker('work');
  await send('work', text);
  const ids = await humanPromptIds(text);
  expect(ids).toHaveLength(1);
  expect((await state('work'))?.queuedPromptIds).toEqual(ids);
  await fs.writeFile(gate, 'ready');
  await waitFor(
    async () => (await state('work'))?.status === 'compacting',
    'compaction at readiness',
  );
  const prompts = async () => (await worker.commands()).filter(({ type }) => type === 'prompt');
  expect((await state('work'))?.queuedPromptIds).toEqual(ids);
  expect(await prompts()).toEqual([]);
  await worker.configureCommands({ holdStartedAck: text, legacyPromptAck: true });
  await emitMemberEvents((await worker.workerStarts())[0].pid, { type: 'compaction_end' });
  await waitFor(async () => (await prompts()).length === 1, 'prompt written after compaction');
  expect((await state('work'))?.queuedPromptIds).toEqual(ids);
  await worker.releaseReply('ack');
  await waitFor(async () => !(await state('work'))?.queuedPromptIds, 'legacy receipt clears row');
  expect(await state('work')).toMatchObject({ online: true });
  expect(await humanPromptIds(text)).toEqual(ids);
});

test('startup retries do not resend old prompts and flush only the ready attempt in order', async () => {
  await setupBoard();
  const wire = path.join(harness.root, 'wire');
  const gate = path.join(harness.root, 'gate');
  const startupStderr = 'fixture-stderr-on-ready-b4bf';
  await startClockedBoard({
    PI_TROUTLINE_HOST_CLI: fixture,
    TEST_RPC_WIRE: wire,
    TEST_RPC_GATE: gate,
    TEST_RPC_STARTUP_STDERR: startupStderr,
  });
  const commands = async () =>
    (await fs.readFile(wire, 'utf8').catch(() => ''))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter(
        ({ type, id }) =>
          !['get_commands', 'get_session_stats'].includes(type) &&
          (type !== 'get_state' || id === 'troutline-ready'),
      );
  const reject = async (attempt: number) => {
    await fs.writeFile(`${gate}.next`, 'reject');
    await fs.rename(`${gate}.next`, gate);
    return waitFor(async () => (await startupFailures('work'))[attempt - 1], 'failed attempt');
  };

  try {
    await send('lobby', '/open work fixture-old-first-7ad2');
    expect(await state('work')).not.toHaveProperty('queuedPromptIds');
    await send('work', 'fixture-old-second-33c5');
    expect((await state('work'))?.queuedPromptIds).toEqual(
      await humanPromptIds('fixture-old-second-33c5'),
    );
    expect((await reject(1)).text).toContain(
      '2 queued prompts were not sent. Resend them explicitly',
    );
    expect(await state('work')).toMatchObject({ online: false, status: 'startup failed' });
    expect(await state('work')).not.toHaveProperty('queuedPromptIds');
    await fs.rm(gate);

    const requests: unknown[] = [];
    const browser = await loadBrowser(async (route, init) => {
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      if (route === '/api/send') requests.push(body);
      return Response.json(await harness.request(route, body));
    });
    await browser.run("sendRaw('/open work')");
    expect(browser.run('currentChannel')).toBe('work');
    expect(await state('work')).not.toHaveProperty('startup');
    expect(browserStartupLine(browser)).toBeUndefined();
    expect(requests).toEqual([expect.objectContaining({ channel: 'lobby', text: '/open work' })]);
    expect((await reject(2)).text).not.toMatch(
      /\d+ queued prompts? (?:was|were) not sent|Resend (?:it|them) explicitly/,
    );
    expect((await commands()).map(({ type }) => type)).toEqual(['get_state', 'get_state']);
    await fs.rm(gate);

    expect(await send('lobby', '/open fresh')).toMatchObject({ switchTo: 'fresh' });
    await waitFor(async () => (await commands()).length === 3, 'fresh channel startup check');
    expect(await state('fresh')).toMatchObject({ online: false });
    const first = 'fixture-fresh-first-8eee';
    const second = 'fixture-fresh-second-96b9';
    await send('work', first);
    await send('work', second);
    await waitFor(async () => (await commands()).length === 4, 'retry startup handshake');
    await tickBoard(9999);
    expect((await state('work'))?.status).toBe('starting...');
    await tickBoard(1);
    expect(await state('work')).toMatchObject({ status: 'still starting', online: false });
    expect(await state('fresh')).toMatchObject({
      status: 'still starting',
      startup: { nick: 'fresh', elapsedMs: expect.any(Number) },
    });
    expect((await commands()).map(({ type }) => type)).toEqual(Array(4).fill('get_state'));
    await fs.writeFile(gate, 'ready');
    await waitFor(
      async () => JSON.stringify(await messages('work')).includes(`fixture received: ${second}`),
      'both fresh prompts delivered',
    );
    expect(await state('work')).toMatchObject({ online: true, status: 'idle' });
    await waitFor(
      async () => (await state('fresh'))?.online,
      'fresh channel ready without a prompt',
    );
    expect((await commands()).map(({ type, message }) => message ?? type)).toEqual([
      'get_state',
      'get_state',
      'get_state',
      'get_state',
      first,
      second,
    ]);
    expect(await messages('work')).toContainEqual(
      expect.objectContaining({ author: 'stderr', text: startupStderr }),
    );
    expect(await startupNotices('work')).toEqual([]);
    expect(await startupFailures('work')).toHaveLength(2);
  } finally {
    await send('lobby', '/kill fresh');
    await send('lobby', '/kill work');
  }
});

test('the handshake deadline distinguishes silence from uncorrelated stdout', async () => {
  await setupBoard();
  const wire = path.join(harness.root, 'wire');
  const gate = path.join(harness.root, 'gate');
  const starts = path.join(harness.root, 'starts');
  const silentSession = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'silent.pi.jsonl');
  await harness.startBoard({
    PI_TROUTLINE_HOST_CLI: fixture,
    TEST_RPC_WIRE: wire,
    TEST_RPC_GATE: gate,
    TEST_RPC_SILENT_SESSION: silentSession,
    TEST_RPC_STARTUP_TIMERS: '1',
    TEST_RPC_STARTS: starts,
  });
  await fs.writeFile(silentSession, 'fixture-session-contents-659c\n');
  const scenarios = [
    ['silent', 'no stdout observed'],
    ['mismatch', 'stdout observed, but no matching get_state reply'],
  ] as const;
  try {
    await send('lobby', '/open silent');
    await send('lobby', '/open mismatch dropped on timeout');
    const starting = await waitFor(async () => {
      const records = await workerStarts(starts);
      return records.length === 2 ? records : undefined;
    }, 'both worker launches');
    await waitFor(async () => {
      const workers = await Promise.all(scenarios.map(([name]) => state(name)));
      return workers.every((worker) => worker?.status === 'startup failed');
    }, 'both handshake timeouts');
    await waitFor(
      () => starting.every(({ pid }: { pid: number }) => !alive(pid)),
      'both workers reaped',
    );
    for (const [name, output] of scenarios) {
      expect(await state(name)).toMatchObject({ online: false });
      expect(await startupNotices(name)).toEqual([]);
      const failures = await startupFailures(name);
      expect(failures).toHaveLength(1);
      const { text } = failures[0]!;
      expect(text).toContain(`timed out after 30 seconds: ${output}`);
      expect(text).toContain(`Use /open ${name} without a prompt to check startup.`);
      expect(text).not.toMatch(
        /PI_TROUTLINE_PI|PATH|fixture-session-contents|not-the-request|wrong-command/,
      );
      if (name === 'silent') {
        expect(text).toContain('session file existed at launch');
        expect(text).not.toContain('first stdout');
      } else {
        expect(text).toContain('session file absent at launch');
        expect(text).toMatch(/first stdout \+\d+ms/);
        expect(text).toContain('1 queued prompt was not sent');
      }
    }
    expect(await fs.readFile(silentSession, 'utf8')).toBe('fixture-session-contents-659c\n');
    await fs.writeFile(gate, 'ready');
    await reopenWorker('mismatch', 'fresh after timeout');
    await waitFor(
      async () =>
        JSON.stringify(await messages('mismatch')).includes(
          'fixture received: fresh after timeout',
        ),
      'retry delivers only the fresh prompt',
    );
    const prompts = (await fs.readFile(wire, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(({ type }) => type === 'prompt');
    expect(prompts.map(({ message }) => message)).toEqual(['fresh after timeout']);
  } finally {
    for (const [name] of scenarios) await send('lobby', `/kill ${name}`);
  }
});

test('a broken normal-prompt pipe retires its live worker without replaying prompts', async () => {
  await setupBoard();
  const gate = path.join(harness.root, 'gate');
  const wire = path.join(harness.root, 'wire');
  const pidFile = path.join(harness.root, 'broken-pipe.pid');
  await fs.mkdir(harness.env.PI_TROUTLINE_DIR);
  await fs.writeFile(
    path.join(harness.env.PI_TROUTLINE_DIR, 'meta.json'),
    JSON.stringify({ channels: { work: { name: 'work', type: 'rpc', cwd: harness.cwd } } }),
  );
  await harness.startBoard({
    PI_TROUTLINE_HOST_CLI: fixture,
    TEST_RPC_GATE: gate,
    TEST_RPC_WIRE: wire,
    TEST_RPC_BROKEN_PIPE_PID: pidFile,
  });
  const status = () => state('work');
  const warnings = async () =>
    ((await messages('work')) as { kind: string; text: string }[]).filter(
      ({ kind, text }) => kind === 'system' && text.includes('disconnected'),
    );
  try {
    expect(await status()).toMatchObject({ status: 'offline', online: false });
    await send('work', 'fixture-broken-first-b366');
    const pid = await waitFor(
      async () => Number(await fs.readFile(pidFile, 'utf8').catch(() => '')),
      'closed worker input',
    );
    expect(alive(pid)).toBe(true);
    expect(await status()).toMatchObject({ status: 'starting...', online: false });
    expect(JSON.stringify(await messages('work'))).not.toContain('has joined');
    await send('work', 'fixture-broken-second-e05d');
    await fs.writeFile(gate, 'ready');
    await waitFor(
      async () => (await status())?.status === 'offline',
      'broken pipe marked offline',
      1200,
    );
    expect(await status()).toMatchObject({ online: false, controlView: null });
    expect(await status()).not.toHaveProperty('queuedPromptIds');
    await waitFor(() => !alive(pid), 'broken worker reaped', 1000);
    expect(await messages('work')).toContainEqual(
      expect.objectContaining({
        kind: 'system',
        text: 'work [pi@project] has joined #work',
        presentation: { type: 'worker-join', nick: 'work', directory: 'project', cwd: harness.cwd },
      }),
    );
    expect(await warnings()).toEqual([
      expect.objectContaining({
        text: 'work disconnected: prompt write failed: EPIPE. Prompt delivery could not be confirmed. Nothing will be replayed. Check the session before resending.',
        presentation: expect.objectContaining({ type: 'notice' }),
      }),
    ]);

    const fresh = 'fixture-pipe-retry-afe4';
    await send('work', fresh);
    await waitFor(
      async () => JSON.stringify(await messages('work')).includes(`fixture received: ${fresh}`),
      'replacement worker handled the explicit retry',
    );
    expect(await status()).toMatchObject({ online: true, status: 'idle' });
    const commands = (await fs.readFile(wire, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(
      commands.filter(({ type, id }) => type === 'get_state' && id === 'troutline-ready'),
    ).toHaveLength(1);
    expect(commands.filter(({ type }) => type === 'prompt').map(({ message }) => message)).toEqual([
      fresh,
    ]);
    expect(await warnings()).toHaveLength(1);
  } finally {
    await send('lobby', '/kill work');
    const pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => ''));
    if (pid && alive(pid)) {
      process.kill(pid, 'SIGKILL');
      await waitFor(() => !alive(pid), 'test cleanup reaped pipe worker', 1000);
    }
  }
});

test('/kill reaps a starting worker and its timers do not affect a ready replacement', async () => {
  await setupBoard();
  const exe = path.join(harness.root, 'stubborn-worker');
  const pidFile = path.join(harness.root, 'worker.pid');
  await fs.writeFile(exe, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
    mode: 0o755,
  });
  await startClockedBoard({
    PI_TROUTLINE_PI: exe,
    TEST_STUBBORN_PID: pidFile,
    TEST_RPC_WIRE: path.join(harness.root, 'wire'),
    TEST_RPC_GATE: path.join(harness.root, 'gate'),
  });
  try {
    await send('lobby', '/open stubborn');
    const pid = Number(
      await waitFor(() => fs.readFile(pidFile, 'utf8').catch(() => undefined), 'worker PID'),
    );
    expect(await state('stubborn')).toMatchObject({ status: 'starting...', online: false });
    expect(alive(pid)).toBe(true);
    await send('stubborn', '/kill');
    await waitFor(() => !alive(pid), 'starting worker exit after /kill', 1000);
    expect(await state('stubborn')).toBeUndefined();

    await fs.writeFile(path.join(harness.root, 'gate'), 'ready');
    await reopenWorker('stubborn');
    await waitFor(async () => (await state('stubborn'))?.online, 'ready replacement');
    await tickBoard(30_000); // Both original startup deadlines have elapsed.
    expect(await state('stubborn')).toMatchObject({ status: 'idle', online: true });
    expect(await startupNotices('stubborn')).toEqual([]);
    expect(await startupFailures('stubborn')).toEqual([]);
  } finally {
    await send('lobby', '/kill stubborn');
    const pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => ''));
    if (pid && alive(pid)) {
      process.kill(pid, 'SIGKILL');
      await waitFor(() => !alive(pid), 'stubborn worker cleanup', 2000);
    }
  }
});

test('a retired worker keeps its channel until close, even after exit and /kill', async () => {
  await setupBoard();
  const exe = path.join(harness.root, 'worker');
  const gate = path.join(harness.root, 'gate');
  const closeGate = path.join(harness.root, 'close-gate');
  const starts = path.join(harness.root, 'starts');
  const wire = path.join(harness.root, 'wire');
  await fs.writeFile(exe, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
    mode: 0o755,
  });
  await fs.writeFile(gate, 'reject');
  await harness.startBoard({
    PI_TROUTLINE_PI: exe,
    TEST_RPC_GATE: gate,
    TEST_RPC_HOLD_STDOUT: closeGate,
    TEST_RPC_STARTS: starts,
    TEST_RPC_WIRE: wire,
    TEST_STUBBORN_PID: path.join(harness.root, 'worker.pid'),
  });
  try {
    await send('lobby', '/open work');
    await waitFor(async () => (await state('work'))?.status === 'startup failed', 'retired worker');
    const { pid } = (await workerStarts(starts))[0]!;
    await waitFor(() => !alive(pid), 'worker exited while inherited stdout is still open');
    await send('work', 'do not queue this prompt');
    expect(await messages('work')).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining('still closing') }),
    );
    expect(await chatEchoes('work', 'do not queue this prompt')).toEqual([]);

    await send('lobby', '/kill work');
    expect(await send('lobby', '/open work and do not queue this either')).not.toHaveProperty(
      'switchTo',
    );
    const terminal = extension();
    await terminal.command('work');
    expect(terminal.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('still closing'),
      'error',
    );
    expect(await state('work')).toBeUndefined();
    expect(await workerStarts(starts)).toHaveLength(1);

    await fs.writeFile(gate, 'ready');
    await fs.writeFile(closeGate, '');
    await reopenWorker('work');
    await waitFor(async () => (await state('work'))?.online, 'replacement ready');
    expect(await fs.readFile(wire, 'utf8')).not.toContain('do not queue');
    const replacement = (await workerStarts(starts))[1]!;
    await send('lobby', '/kill work');
    await waitFor(
      () => !alive(replacement.pid),
      'SIGKILL reaps the ready child that ignores SIGTERM',
      2500,
    );
  } finally {
    await fs.writeFile(closeGate, '');
  }
});

test.each(['123', '_ops'])(
  'shared #%s routes one native prompt to one independent Pi, never from a reply',
  async (name) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
      harness.startBoard({ ...options, TEST_SESSION_TRACE: '2' }),
    );
    await worker.start('review');
    let room = await enroll(worker, name);
    const starts = await worker.workerStarts();
    expect(starts).toHaveLength(3);
    expect(starts[1].session).toBe(
      path.join(harness.env.PI_TROUTLINE_DIR, 'channels', name + '.pi.jsonl'),
    );
    expect(starts[2].session).toContain('/members/' + room.members[1]!.id + '/');
    expect(starts[2].cwd).toBe(starts[1].cwd);
    await worker.configureCommands({ assistantText: 'review: never forward this' });
    const cases = [
      [name, 'plain', 'plain'],
      [name, name.toUpperCase() + ': explicit', 'explicit'],
      ['review', ' Review: Q', 'Q'],
      [name, '\\Note: literal', 'Note: literal'],
      [name, 'https://example.com', 'https://example.com'],
      [name, 'ask review: later', 'ask review: later'],
    ];
    for (const [nick, text, payload] of cases) {
      expect(await roomSend(room, text!, nick)).toMatchObject({ ok: true, disposition: 'started' });
      await waitFor(
        async () => !(await sharedRoom(name)).members.some((m) => m.busy),
        'settled and idle',
      );
      expect(await messages(name)).toContainEqual(
        expect.objectContaining({
          targetMemberId: fenced(room, nick).memberId,
          text: payload,
          nickAtWrite: nick,
        }),
      );
    }
    const log = (await messages(name)) as { senderMemberId?: string }[];
    for (const text of [
      'Review:',
      'bad: no',
      'review: /foo',
      'review: !cmd',
      'review: inspect !{cmd}',
      '/scan',
    ])
      expect(await roomSend(room, text, 'review')).toMatchObject({ ok: false });
    for (const field of ['roomId', 'memberId', 'targetToken'])
      expect(await roomSend(room, 'review: stale', 'review', { [field]: undefined })).toMatchObject(
        { ok: false },
      );
    expect(await send('review', '/slap #' + name, (await state(name))?.controlView)).toMatchObject({
      ok: false,
    });
    expect(await messages(name)).toEqual(log);
    const prompts = (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(({ record }) => record.type === 'prompt');
    expect(
      prompts.map(({ pid, record }) => [pid, record.message, record.streamingBehavior]),
    ).toEqual(
      cases.map(([nick, , payload]) => [starts[nick === 'review' ? 2 : 1].pid, payload, 'steer']),
    );
    expect(log.filter((m: { senderMemberId?: string }) => m.senderMemberId)).toHaveLength(
      cases.length,
    );
    const staleRoom = room;
    expect(await roomSend(room, '/new review', 'review')).toMatchObject({ ok: true });
    expect(await roomSend(staleRoom, 'review: stale', 'review')).toMatchObject({ ok: false });
    room = await sharedRoom(name);
    expect(fenced(room, name)).toEqual(fenced(staleRoom, name));
    expect(await roomSend(room, '/kill --nick review', 'review')).toMatchObject({ ok: true });
    await waitFor(
      async () => (await sharedRoom(name)).members[1]?.status === 'offline',
      'guest reaped',
    );
    room = await sharedRoom(name);
    expect(await roomSend(room, '/part review', 'review')).toMatchObject({ ok: true });
    expect(await roomSend(await sharedRoom(name), '/invite REVIEW')).toEqual({ ok: true });
    const replacement = await sharedRoom(name);
    expect(replacement.members[1]!.id).not.toBe(room.members[1]!.id);
    expect(await roomSend(room, '/kill --nick review', 'review')).toMatchObject({ ok: false });
    expect(await state('review')).toMatchObject({ online: true });
  },
);

test('shared Return steers after ack with verified streaming before agent_start', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'work');
  const post = (text: string) => roomSend(room, 'review: ' + text, 'review');
  const prompts = async () => (await worker.commands()).filter(({ type }) => type === 'prompt');
  const member = async () => (await sharedRoom('work')).members[1]!;
  await worker.configureCommands({ holdStreamingStart: 'first', holdStartedAck: 'first' });

  const first = post('first');
  await waitFor(async () => (await prompts()).length === 1, 'first dispatched before receipt');
  expect(await post('before ack')).toEqual({ ok: false, error: 'busy' });
  await worker.releaseReply('ack');
  expect(await first).toEqual({ ok: true, disposition: 'started' });
  expect(await member()).toMatchObject({ status: 'idle', busy: true });

  for (const [text, preState] of [
    ['reports idle', { isStreaming: false }],
    ['different session', { sessionId: 'different' }],
    ['invalid state', { isStreaming: 'true' }],
  ] as const) {
    await worker.configureCommands({ preState });
    expect(await post(text)).toEqual({ ok: false, error: 'busy' });
    expect(await humanPromptIds(text)).toEqual([]);
  }
  expect(await prompts()).toHaveLength(1);

  await worker.configureCommands({});
  expect(await post('verified steer')).toEqual({ ok: true, disposition: 'queued' });
  expect(await member()).toMatchObject({ status: 'idle', busy: true });
  expect(await humanPromptIds('verified steer')).toHaveLength(1);
  await worker.configureCommands({ preState: { pendingMessageCount: 4 } });
  expect(await post('at capacity')).toEqual({ ok: false, error: 'capacity' });
  expect(
    (await prompts()).map(({ message, streamingBehavior }) => [message, streamingBehavior]),
  ).toEqual([
    ['first', 'steer'],
    ['verified steer', 'steer'],
  ]);
  await worker.releaseReply('start');
  await waitFor(async () => (await member()).status === 'thinking...', 'delayed agent_start');
});

test('shared reservations cover settled before ack, explicit queues, and unknown pipe outcomes', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'work');
  const post = (text: string) => roomSend(room, 'review: ' + text, 'review');
  await worker.configureCommands({ settleBeforeAck: 'second', breakAfterDispatch: 'lost' });
  expect(await roomSend(room, 'sibling', 'work')).toMatchObject({ ok: true });
  const second = post('second');
  await waitFor(
    async () => (await chatEchoes('work', 'fixture received: second', 'review')).length === 1,
    'reply before ack',
  );
  expect(await post('no duplicate')).toMatchObject({ ok: false, error: 'busy' });
  await worker.releaseReply('ack');
  expect(await second).toMatchObject({ ok: true });
  expect(await post('hold run')).toMatchObject({ ok: true });
  const queue = (action: string, text?: string) =>
    harness.request('/api/control', { channel: 'work', ...fenced(room, 'review'), action, text });
  expect(await post('plain native steer')).toEqual({ ok: true, disposition: 'queued' });
  for (const action of ['steer', 'followUp', 'followUp'])
    expect(await queue(action, 'manual')).toMatchObject({ ok: true, disposition: 'queued' });
  expect(await post('overflow')).toEqual({ ok: false, error: 'capacity' });
  expect(await queue('steer', 'overflow')).toMatchObject({ ok: false, error: 'capacity' });
  expect(await queue('clearQueue')).toEqual({ ok: true, steering: 2, followUp: 2 });
  expect(await roomSend(room, '/stop review', 'review')).toMatchObject({ ok: true });
  await waitFor(async () => !(await sharedRoom('work')).members[1]!.busy, 'abort settled');
  expect(await post('lost')).toMatchObject({ ok: false, error: 'unknown' });
  expect(await humanPromptIds('lost')).toEqual([]);
  expect(await post('no duplicate')).toMatchObject({ ok: false });
  expect((await worker.commands()).filter((r) => r.message === 'lost')).toHaveLength(1);
  expect(
    (await worker.commands()).filter((r) => ['no duplicate', 'overflow'].includes(r.message)),
  ).toEqual([]);
});

test('/followup and /clearqueue use the exact shared member and view without aborting the turn', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_SESSION_TRACE: '2' }),
  );
  const room = await enroll(worker, 'work');
  const [primary, guest] = room.members;
  const [primaryStart, guestStart] = await worker.workerStarts();
  const member = async () => (await sharedRoom('work')).members[1]!;
  let rejectClearAsPending = false;
  const browser = await loadBrowser((route, init) => {
    if (route === '/api/send' && rejectClearAsPending)
      return Promise.resolve(Response.json({ ok: false, error: 'pending' }));
    return harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
  }, 'work');
  browser.event('channels', await harness.request('/api/channels'));
  const submit = (text: string) => submitBrowserCommand(browser, text);
  const notice = browser.node('controlResult');
  const target = { view: guest!.controlView, generation: guest!.generation };
  const clear = '/clearqueue review';
  await submit('/followup review: idle attempt');
  expect(notice.textContent).toBe('The member must be busy to queue a follow-up.');
  expect(browser.node('input').value).toBe('/followup review: idle attempt');
  expect(await roomSend(room, 'hold run', 'work')).toMatchObject({ ok: true });
  expect(await roomSend(room, 'review: hold run', 'review')).toMatchObject({ ok: true });
  await waitFor(
    async () => (await sharedRoom('work')).members.every((m) => m.status === 'thinking...'),
    'both members busy',
  );
  for (const command of ['/session review', '/followup review: wrong', clear]) {
    expect(
      await roomSend(room, command, 'work', {
        view: primary!.controlView,
        generation: primary!.generation,
      }),
    ).toEqual({ ok: false, error: 'stale' });
    for (const view of ['old view', undefined])
      expect(await roomSend(room, command, 'review', { ...target, view })).toEqual({
        ok: false,
        error: 'disconnected',
      });
  }
  for (const generation of ['old generation', undefined]) {
    for (const command of ['/session review', clear])
      expect(await roomSend(room, command, 'review', { ...target, generation })).toEqual({
        ok: false,
        error: 'stale',
      });
  }
  expect(await roomSend(room, '/followup review:', 'review', target)).toEqual({
    ok: false,
    error: 'Usage: /followup [nick:] <text>',
  });
  await submit('/session review');
  await submit('/followup default follow-up');
  expect(notice.textContent).toBe('Pi queued the follow-up.');
  await submit('/followup ReViEw: after the turn');
  expect(notice.textContent).toBe('Pi queued the follow-up.');
  await submit(clear);
  expect(notice.textContent).toBe('Cleared 0 steering and 1 follow-up messages.');
  expect(browser.node('input').value).toBe('');
  rejectClearAsPending = true;
  const pending = submit(clear);
  expect(notice.textContent).toBe('');
  await pending;
  expect(notice.textContent).toBe('Another session action is still running.');
  expect(browser.node('input').value).toBe(clear);
  expect((await member()).status).toBe('thinking...');
  expect((await sharedRoom('work')).members[0]?.status).toBe('thinking...');
  expect(await humanPromptIds('after the turn')).toHaveLength(1);
  const wire = (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(
    wire
      .filter(({ record }) => ['prompt', 'clear_queue', 'abort'].includes(record.type))
      .map(({ pid, record }) => [pid, record.type, record.streamingBehavior, record.message]),
  ).toEqual([
    [primaryStart.pid, 'prompt', 'steer', 'hold run'],
    [guestStart.pid, 'prompt', 'steer', 'hold run'],
    [primaryStart.pid, 'prompt', 'followUp', 'default follow-up'],
    [guestStart.pid, 'prompt', 'followUp', 'after the turn'],
    [guestStart.pid, 'clear_queue', undefined, undefined],
  ]);
});

test.each(['accepted', 'rejected', 'timed out'] as const)(
  '/followup writes history only on acceptance and keeps an unconfirmed draft (%s)',
  async (outcome) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
      harness.startBoard({ ...options, TEST_RPC_UI: '1', TEST_RPC_DEADLINE_CLOCK: '1' }),
    );
    const room = await enroll(worker, 'work');
    const { pid } = (await worker.workerStarts())[1]!;
    const member = async () => (await sharedRoom('work')).members[1]!;
    expect(await roomSend(room, 'review: hold run', 'review')).toMatchObject({ ok: true });
    await waitFor(async () => (await member()).status === 'thinking...', 'guest busy');
    const text = 'follow-up draft';
    const command = `/followup review: ${text}`;
    await worker.configureCommands({ holdPrompt: true, rejectPrompt: text });
    const browser = await queueBrowser();
    browser.event('channels', await harness.request('/api/channels'));
    const submitted = submitBrowserCommand(browser, command);
    const attempts = async () => (await worker.commands()).filter((r) => r.message === text);
    await waitFor(async () => (await attempts()).length === 1, 'follow-up dispatched');
    expect(await humanPromptIds(text)).toEqual([]);
    if (outcome === 'rejected') {
      // The fixture rejects this text if the current turn ends before admission.
      await emitMemberEvents(pid, { type: 'agent_settled' });
      await waitFor(async () => (await member()).status === 'idle', 'turn ends before admission');
    }
    if (outcome === 'timed out') await harness.request('/__test/tick/11000');
    else await worker.releaseReply('prompt');
    await submitted;
    const accepted = outcome === 'accepted';
    expect(browser.node('input').value).toBe(accepted ? '' : command);
    expect(browser.node('controlResult').textContent).toBe(
      accepted
        ? 'Pi queued the follow-up.'
        : outcome === 'rejected'
          ? 'Pi rejected the prompt.'
          : 'Delivery unknown. Check this Pi session before resending.',
    );
    expect(await humanPromptIds(text)).toHaveLength(accepted ? 1 : 0);
    if (outcome === 'timed out') {
      await waitFor(async () => (await member()).status === 'offline', 'unconfirmed worker closes');
      const offline = await sharedRoom('work');
      expect(await roomSend(offline, '/open --nick review', 'review')).toEqual({ ok: true });
      await waitFor(async () => (await member()).online, 'replacement ready');
      expect(await humanPromptIds(text)).toEqual([]);
    }
    expect(await attempts()).toHaveLength(1);
  },
);

test('/clearqueue reports unknown after dispatch to a worker that closes', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_SESSION_TRACE: '2' }),
  );
  const room = await enroll(worker, 'work');
  const guest = room.members[1]!;
  await worker.configureCommands({ holdStart: 'held turn' });
  // Pi acknowledges the prompt, then pauses before it reads the next RPC.
  expect(await roomSend(room, 'review: held turn', 'review')).toMatchObject({ ok: true });
  const clear = () =>
    roomSend(room, '/clearqueue review', 'review', {
      view: guest.controlView,
      generation: guest.generation,
    });
  const dispatched = clear();
  await waitFor(async () => {
    const wire = await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8');
    return wire.includes('"type":"clear_queue"');
  }, 'queue clear written before worker closes');
  expect(await roomSend(room, '/kill --nick review', 'review')).toEqual({ ok: true });
  expect(await dispatched).toEqual({ ok: false, error: 'unknown' });
  const offline = await waitFor(async () => {
    const current = await sharedRoom('work');
    return current.members[1]?.status === 'offline' && current;
  }, 'guest closes');
  expect(await roomSend(offline, '/open --nick review', 'review')).toEqual({ ok: true });
  await waitFor(async () => (await sharedRoom('work')).members[1]?.online, 'replacement ready');
  expect(await clear()).toEqual({ ok: false, error: 'stale' });
  const wire = await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8');
  expect(wire.match(/"type":"clear_queue"/g)).toHaveLength(1);
});

test.each([false, true])(
  'shared plain text lets Pi choose admission when a busy snapshot (%s) reverses',
  async (startedBusy) => {
    await setupBoard();
    const worker = await startUiWorker();
    const room = await enroll(worker, 'work');
    const { pid } = (await worker.workerStarts())[1];
    const member = async () => (await sharedRoom('work')).members[1]!;
    const reads = async () =>
      (await worker.commands()).filter((r) => r.type === 'get_state').length;
    if (startedBusy) {
      await emitMemberEvents(pid, { type: 'agent_start' });
      await waitFor(async () => (await member()).busy, 'member starts a run');
    }
    await worker.configureCommands({ holdState: true });
    const before = await reads();
    const sent = roomSend(room, 'review: racing status', 'review');
    const checking = waitFor(async () => (await reads()) > before, 'prompt state snapshot held');
    expect(await Promise.race([sent, checking.then(() => 'checking')])).toBe('checking');
    await emitMemberEvents(pid, { type: startedBusy ? 'agent_settled' : 'agent_start' });
    await waitFor(async () => (await member()).busy !== startedBusy, 'member status reverses');
    await worker.releaseReply('state-reply');
    expect(await sent).toEqual({ ok: true, disposition: startedBusy ? 'started' : 'queued' });
    expect((await worker.commands()).filter((r) => r.type === 'prompt')).toEqual([
      {
        id: expect.stringMatching(/^troutline-control-/),
        type: 'prompt',
        message: 'racing status',
        streamingBehavior: 'steer',
      },
    ]);
  },
);

test.each(['before', 'uncertain', 'after-sync'])(
  'shared metadata %s fault never starts the invitee; restart reads only durable membership',
  async (stage) => {
    await setupBoard();
    const fault = path.join(harness.root, 'fault');
    const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
      harness.startBoard({ ...options, TEST_STORE_FAULT: fault }),
    );
    await worker.start('work');
    const metaFile = path.join(harness.env.PI_TROUTLINE_DIR, 'meta.json');
    const old = await fs.readFile(metaFile);
    const primary = (await state('work'))!;
    const waiting: Promise<unknown>[] = [];
    if (stage === 'uncertain') {
      const health = await watchHealth();
      for (const [route, body] of [
        ['/api/send', { channel: 'lobby', text: '/topic delayed' }],
        ['/api/send', { channel: 'lobby', text: '/open ghost' }],
        ['/api/attach', { channel: 'late', troutlineStoreId: health.troutlineStoreId }],
      ] as const) {
        waiting.push(
          harness
            .fetchBoard(harness.url + route, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-test-delay': 'yes' },
              body: JSON.stringify(body),
            })
            .then((r) => r.json())
            .catch(() => undefined),
        );
      }
      await waitFor(
        async () => (await fs.readFile(fault + '.waiting', 'utf8').catch(() => '')).length === 3,
        'legacy uploads held',
      );
    }
    await fs.writeFile(fault, 'meta.json:' + stage);
    const result = await harness
      .request('/api/send', {
        channel: 'work',
        text: '/invite review',
        view: primary.controlView,
        generation: primary.generation,
      })
      .catch(() => undefined);
    expect(result ?? {}).not.toMatchObject({ ok: true });
    await Promise.all(waiting);
    if (stage === 'before') {
      expect(await fs.readFile(metaFile)).toEqual(old);
      expect(await state('work')).not.toHaveProperty('members');
      expect(await state('work')).toMatchObject({ online: true });
      worker.board.child.kill('SIGTERM');
    }
    await worker.board.closed;
    await worker.reap();
    expect(await worker.workerStarts()).toHaveLength(1);
    await fs.unlink(fault);
    await harness.startBoard(worker.options);
    if (stage === 'before') expect(await state('work')).not.toHaveProperty('members');
    else {
      const room = await sharedRoom('work');
      expect(room.members.map((m) => [m.nick, m.status])).toEqual([
        ['work', 'offline'],
        ['review', 'offline'],
      ]);
      expect(await state('ghost')).toBeUndefined();
      expect(await state('late')).toBeUndefined();
      expect(await state('lobby')).not.toMatchObject({ topic: 'delayed' });
    }
    expect(await worker.workerStarts()).toHaveLength(1);
  },
);

test('shared uncertain selection stops the managed owner, other workers and pending target writes', async () => {
  await setupBoard();
  const source = await watchSourceCopy();
  const fault = path.join(harness.root, 'fault');
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    source.start({ ...options, TEST_STORE_FAULT: fault }),
  );
  const room = await enroll(worker, 'work');
  await waitFor(
    async () =>
      (await sharedRoom('work')).members.every(
        (m) => (m as SharedMember & { sessionSettings: boolean }).sessionSettings,
      ),
    'version verified',
  );
  const pending = harness
    .fetchBoard(harness.url + '/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-delay': '1' },
      body: JSON.stringify({ channel: 'work', text: 'delayed primary', ...fenced(room, 'work') }),
    })
    .then((r) => r.json())
    .catch(() => undefined);
  await waitFor(() => fs.stat(fault + '.waiting').catch(() => false), 'target upload held');
  await fs.writeFile(fault, 'active.json:uncertain');
  expect(
    await roomSend(room, '/new review', 'review').catch(() => ({ ok: false })),
  ).not.toMatchObject({ ok: true });
  await pending;
  await worker.board.closed;
  await worker.reap();
  expect((await worker.commands()).some((c) => c.message === 'delayed primary')).toBe(false);
  await fs.unlink(fault);
  await harness.startBoard(worker.options);
  const restored = await sharedRoom('work');
  expect(restored.members[1]!.generation).not.toBeNull();
  expect(restored.members.every((m) => !m.online)).toBe(true);
  expect(JSON.stringify(await messages('work'))).not.toMatch(
    /delayed primary|started a fresh conversation/,
  );
});

test('shared capacity includes starting and closing workers, duplicates never launch, and closed rooms reopen only offline', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_STUBBORN_PID: path.join(harness.root, 'stubborn') }),
  );
  let a = await enroll(worker, 'first');
  let b = await enroll(worker, 'second');
  await worker.start('outsider');
  const old = (await state('outsider'))!;
  const outsider = () =>
    harness.request('/api/send', {
      channel: 'outsider',
      text: '/invite help',
      view: old.controlView,
      generation: null,
    });
  const gate = path.join(harness.root, 'gate');
  await fs.unlink(gate);
  expect(await roomSend(a, '/invite left')).toMatchObject({ ok: true });
  expect(await roomSend(b, '/invite right')).toMatchObject({ ok: true });
  expect(await roomSend(await sharedRoom('first'), '/invite extra')).toMatchObject({
    ok: false,
    error: 'capacity',
  });
  await fs.writeFile(gate, 'ready');
  const ready = (name: string) =>
    waitFor(async () => {
      const r = await sharedRoom(name);
      return r.members.every((m) => m.online) && r;
    }, 'members online');
  a = await ready('first');
  b = await ready('second');
  expect(await roomSend(a, '/invite extra')).toMatchObject({ ok: true });
  await ready('first');
  expect(await roomSend(b, '/invite extra')).toMatchObject({ ok: true });
  a = await ready('first');
  b = await ready('second');
  const starts = await worker.workerStarts();
  expect(await roomSend(a, '/invite ReView')).toMatchObject({
    ok: false,
    error: 'Already a member.',
  });
  expect(await roomSend(a, '/invite fifth')).toMatchObject({ ok: false, error: 'capacity' });
  expect(await outsider()).toMatchObject({ ok: false, error: 'capacity' });
  expect(await roomSend(a, '/kill --nick review', 'review')).toMatchObject({ ok: true });
  a = await sharedRoom('first');
  expect(a.members.find((m) => m.nick === 'review')).toMatchObject({ status: 'closing' });
  expect(await roomSend(a, '/open --nick review', 'review')).toMatchObject({ ok: false });
  expect(await roomSend(a, '/part review', 'review')).toMatchObject({ ok: false });
  expect(await roomSend(a, '/kill', undefined, { confirm: true })).toMatchObject({ ok: false });
  for (const m of a.members.filter((m) => m.nick !== 'review'))
    await roomSend(await sharedRoom('first'), '/kill --nick ' + m.nick, m.nick);
  await waitFor(
    async () => (await sharedRoom('first')).members.every((m) => m.status === 'offline'),
    'all member closes',
  );
  expect(await send('lobby', '/kill first')).toMatchObject({ ok: false });
  expect(await roomSend(a, '/kill', undefined, { confirm: true })).toEqual({
    ok: true,
    switchTo: 'lobby',
  });
  const closed = await sharedRoom('first');
  expect(closed.closed).toBe(true);
  await expect(harness.request('/api/attach', { channel: 'first' })).rejects.toThrow();
  expect(await harness.request('/api/send', { text: '/open first', ...fenced(a) })).toMatchObject({
    ok: false,
  });
  expect(
    await harness.request('/api/send', { text: '/open first', ...fenced(closed) }),
  ).toMatchObject({ ok: true, switchTo: 'first' });
  expect((await sharedRoom('first')).members.map((m) => m.id)).toEqual(a.members.map((m) => m.id));
  expect(await worker.workerStarts()).toEqual(starts);
  worker.board.child.kill('SIGTERM');
  await worker.board.closed;
  await worker.reap();
  await harness.startBoard(worker.options);
  for (const name of ['first', 'second'])
    expect((await sharedRoom(name)).members.every((m) => m.status === 'offline')).toBe(true);
}, 15000);

async function addOpenAllGuests(room: SharedRoom, ...nicks: string[]) {
  for (const nick of nicks) {
    expect(await roomSend(room, `/invite ${nick}`)).toEqual({ ok: true });
    room = await waitFor(async () => {
      const current = await sharedRoom(room.name);
      return current.members.every((m) => m.online && m.sessionSettings) && current;
    }, `${nick} is ready`);
  }
  return room;
}

const openAll = '/open --nick *';

test('the shared browser composer opens all four saved workers in one request without replay', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  let room = await addOpenAllGuests(await enroll(worker, 'patch'), 'left', 'right');
  const original = await worker.workerStarts();
  await worker.configureCommands({ freshHeader: {} });
  const selections = [];
  for (const [i, { nick }] of room.members.entries()) {
    expect(await roomSend(room, `/new ${nick}`, nick)).toMatchObject({ ok: true });
    const dir = path.join(path.dirname(original[i].session), `${i ? 'member' : nick}.sessions`);
    const active = JSON.parse(await fs.readFile(path.join(dir, 'active.json'), 'utf8'));
    selections.push(path.join(dir, active.basename));
  }
  room = await sharedRoom('patch');
  expect(await roomSend(room, 'remember this', 'patch')).toMatchObject({ ok: true });
  const other = await stopRoomMembers(await enroll(worker, 'other'));
  room = await stopRoomMembers(room);
  const initialStarts = (await worker.workerStarts()).length;
  const posts: Record<string, unknown>[] = [];
  const browser = await loadBrowser((route, init) => {
    if (route === '/api/send') posts.push(JSON.parse(String(init?.body)));
    return harness.fetchBoard(harness.url + route, {
      ...init,
      signal: AbortSignal.timeout(8000),
    } as Parameters<typeof harness.fetchBoard>[1]);
  }, 'patch');
  const close = await connectBrowserFeed(browser);
  const gate = worker.options.TEST_RPC_GATE;
  const enter = (text: string) => {
    browser.node('input').value = text;
    browser.run('updateDraft()'); // The composer's inline oninput handler.
    return browser.run('handleSubmit(event)', { event: new Event('submit', { cancelable: true }) });
  };
  const logHas = (text: string) =>
    browser.node('log').children.some((r) => r.innerHTML?.includes(text));
  try {
    await waitFor(() => browser.run('controlsConnected && !loadingHistory'), 'composer connected');
    await fs.unlink(gate);
    const submitting = enter(openAll);
    await waitFor(
      async () => (await worker.workerStarts()).length >= initialStarts + 2,
      'two launches',
    );
    expect(posts).toEqual([
      expect.objectContaining({ channel: 'patch', text: openAll, ...fenced(room) }),
    ]);
    expect(posts[0]).not.toHaveProperty('memberId');
    expect(posts[0]).not.toHaveProperty('targetToken');
    expect(browser.node('recipient').textContent).toBe('Opening offline members in #patch');
    const starting = await sharedRoom('patch');
    expect(starting.members.map((m) => m.status)).toEqual([
      'starting...',
      'starting...',
      'offline',
      'offline',
    ]);
    expect(await roomSend(starting, openAll)).toMatchObject({
      ok: false,
      error: expect.stringContaining('already'),
    });
    expect(await roomSend(starting, '/open --nick review', 'review')).toEqual({ ok: true });
    expect(await roomSend(starting, '/open --nick left', 'left')).toEqual({
      ok: false,
      error: 'capacity',
    });
    expect(
      await roomSend(starting, 'left: no waitlist', 'left', {
        generation: starting.members[2]!.generation,
      }),
    ).toEqual({ ok: false, error: 'capacity' });
    expect(await worker.workerStarts()).toHaveLength(initialStarts + 2);
    await fs.writeFile(gate, 'ready');
    await submitting;
    await waitFor(
      async () => (await sharedRoom('patch')).members.every((m) => m.online),
      'four workers ready',
    );
    expect(browser.node('input').value).toBe('');
    expect(browser.storage.get('pi_troutline_channel')).toBe('patch');
    expect(logHas('Started reopening: patch, review, left, right.')).toBe(true);
    expect(
      (await worker.workerStarts())
        .slice(initialStarts)
        .map((s) => s.session)
        .sort(),
    ).toEqual(selections.sort());
    expect(await sharedRoom('other')).toEqual(other);

    await enter(openAll);
    expect(logHas('No offline members to reopen.')).toBe(true);
    expect(await worker.workerStarts()).toHaveLength(initialStarts + 4);
    await enter('/kill --nick *');
    expect(posts).toHaveLength(2);
    expect(browser.node('controlResult').textContent).toMatch(/Unknown member/);

    const ready = await sharedRoom('patch');
    expect(await roomSend(ready, '/kill --nick review', 'review')).toEqual({ ok: true });
    const offline = await waitFor(async () => {
      const current = await sharedRoom('patch');
      return current.members[1]?.status === 'offline' && current;
    }, 'review exits');
    await waitFor(
      () => browser.run('currentRoom().members[1].targetToken') === offline.members[1]!.targetToken,
      'browser sees review exit',
    );
    await enter('/open --nick review');
    expect(posts.at(-1)).toMatchObject({
      text: '/open --nick review',
      ...fenced(offline, 'review'),
    });
    await waitFor(async () => (await sharedRoom('patch')).members[1]?.online, 'named worker ready');
    expect(await worker.workerStarts()).toHaveLength(initialStarts + 5);
    const prompts = (await worker.commands()).filter((c) => c.type === 'prompt');
    expect(prompts.map((c) => c.message)).toEqual(['remember this']);
  } finally {
    await fs.writeFile(gate, 'ready');
    await close();
  }
}, 15000);

test.each(['kill', 'part', 'close'])(
  'shared open-all does not undo %s while waiting for a startup slot',
  async (action) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    const target = await stopRoomMembers(await enroll(worker, 'target'));
    const busy = await stopRoomMembers(await enroll(worker, 'busy'));
    const count = (await worker.workerStarts()).length;
    expect(await send('lobby', openAll)).toMatchObject({ ok: false });
    expect(await roomSend(target, openAll, undefined, { revision: target.revision - 1 })).toEqual({
      ok: false,
      error: 'stale',
    });
    expect(await roomSend(target, openAll, undefined, { roomId: busy.roomId })).toEqual({
      ok: false,
      error: 'stale',
    });
    expect(await roomSend(target, '/open --nick * prompt')).toMatchObject({ ok: false });
    expect(await roomSend(target, '/kill --nick *', 'review')).toMatchObject({ ok: false });
    expect(await worker.workerStarts()).toHaveLength(count);
    const gate = worker.options.TEST_RPC_GATE;
    await fs.unlink(gate);
    for (const { nick } of busy.members) {
      expect(await roomSend(busy, `/open --nick ${nick}`, nick)).toEqual({ ok: true });
    }
    const requests = [0, 1].map(() =>
      harness
        .fetchBoard(harness.url + '/api/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channel: target.name, text: openAll, ...fenced(target) }),
          signal: AbortSignal.timeout(8000),
        })
        .then((r) => r.json()),
    );
    const duplicate = await Promise.race(
      requests.map((request, i) => request.then((result) => ({ result, i }))),
    );
    expect(duplicate.result).toMatchObject({
      ok: false,
      error: expect.stringContaining('already'),
    });
    const opening = requests[1 - duplicate.i];

    if (action === 'kill') {
      expect(await roomSend(target, '/kill --nick review', 'review')).toEqual({ ok: true });
    } else if (action === 'part') {
      expect(await roomSend(target, '/part review', 'review')).toEqual({ ok: true });
    } else {
      expect(await roomSend(target, '/kill', undefined, { confirm: true })).toEqual({
        ok: true,
        switchTo: 'lobby',
      });
      const closed = await sharedRoom('target');
      expect(closed.closed).toBe(true);
      expect(await roomSend(closed, openAll)).toEqual({ ok: false, error: 'stale' });
      expect(
        await harness.request('/api/send', {
          channel: 'lobby',
          text: '/open target',
          ...fenced(closed),
        }),
      ).toEqual({ ok: true, switchTo: 'target' });
    }
    if (action === 'kill') await fs.writeFile(gate, 'ready');
    expect(await opening).toMatchObject({
      ok: true,
      openAll: {
        started: action === 'kill' ? ['target'] : [],
        blocked: expect.arrayContaining([
          { nick: 'review', reason: action === 'kill' ? 'canceled by /kill' : 'room changed' },
        ]),
      },
    });
    await fs.writeFile(gate, 'ready');
    await waitFor(
      async () => (await sharedRoom('busy')).members.every((m) => m.online),
      'other workers ready',
    );
    if (action === 'kill') {
      await waitFor(
        async () => (await sharedRoom('target')).members[0]?.online,
        'target primary ready',
      );
    }
    expect(await worker.workerStarts()).toHaveLength(count + (action === 'kill' ? 3 : 2));
    const current = await sharedRoom('target');
    expect(current.members.slice(1).every((m) => m.status === 'offline')).toBe(true);
    expect(current.members).toHaveLength(action === 'part' ? 1 : 2);
  },
);

test('shared open-all reports partial starts and counts closing workers against the eight-worker limit', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_STUBBORN_PID: path.join(harness.root, 'stubborn') }),
  );
  const target = await stopRoomMembers(await enroll(worker, 'target'));
  await addOpenAllGuests(await enroll(worker, 'first'), 'left', 'right');
  await addOpenAllGuests(await enroll(worker, 'second'), 'third');
  const starts = (await worker.workerStarts()).length;
  expect(await roomSend(target, openAll)).toEqual({
    ok: true,
    openAll: {
      started: ['target'],
      blocked: [{ nick: 'review', reason: 'worker limit reached' }],
    },
  });
  const ready = await waitFor(async () => {
    const current = await sharedRoom('target');
    return current.members[0]?.online && current;
  }, 'target primary ready');
  expect(await roomSend(ready, '/kill --nick target', 'target')).toEqual({ ok: true });
  const closing = await sharedRoom('target');
  expect(closing.members[0]?.status).toBe('closing');
  expect(await roomSend(closing, 'wait for close', 'target')).toEqual({
    ok: false,
    error: 'closing',
  });
  expect(await roomSend(closing, 'review: count the closing child', 'review')).toEqual({
    ok: false,
    error: 'capacity',
  });
  expect(await roomSend(closing, openAll)).toEqual({
    ok: true,
    openAll: {
      started: [],
      blocked: [
        { nick: 'target', reason: 'still closing' },
        { nick: 'review', reason: 'worker limit reached' },
      ],
    },
  });
  expect(await worker.workerStarts()).toHaveLength(starts + 1);
});

test('shared worker-ui, controls, and delayed registry reads never use another member or a new conversation', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.configureCommands({ commands: [{ name: 'Inspect', source: 'extension' }] });
  const room = await enroll(worker, 'work');
  const primary = room.members[0]!,
    secondary = room.members[1]!;
  const request = (route: string, body: object, headers = {}) =>
    harness.fetchBoard(harness.url + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const sendBody = { channel: 'work', text: 'Review: stale', ...fenced(room, 'review') };
  for (const [headers, status] of [
    [{ Origin: 'http://elsewhere.invalid' }, 403],
    [{ 'Content-Type': 'text/plain' }, 415],
  ] as const)
    expect((await request('/api/send', sendBody, headers)).status).toBe(status);
  for (const body of [
    { ...sendBody, text: 'a'.repeat(32769) },
    { ...sendBody, pad: 'a'.repeat(65536) },
  ])
    expect((await request('/api/send', body)).status).toBe(413);
  const ui = {
    channel: 'work',
    view: secondary.controlView!,
    generation: secondary.generation ?? '',
    ...fenced(room, 'review'),
    revision: String(secondary.uiRevision),
  };
  const uiRead = (input: object) =>
    harness.fetchBoard(
      harness.url + '/api/worker-ui?' + new URLSearchParams(input as Record<string, string>),
    );
  expect((await uiRead(ui)).status).toBe(200);
  expect((await uiRead({ ...ui, ...fenced(room, 'work') })).status).toBe(409);
  expect((await uiRead({ ...ui, targetToken: '' })).status).toBe(409);
  for (const field of ['roomId', 'memberId', 'targetToken']) {
    expect(
      (
        await request('/api/control', {
          channel: 'work',
          action: 'clearQueue',
          ...fenced(room, 'review'),
          [field]: undefined,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request('/api/worker-ui', {
          ...ui,
          generation: null,
          token: 'dialog',
          answer: { cancelled: true },
          [field]: undefined,
        })
      ).status,
    ).toBe(409);
  }
  await worker.configureCommands({
    commands: [{ name: 'Inspect', source: 'extension' }],
    hold: true,
  });
  const before = (await worker.commands()).filter((r) => r.type === 'get_commands').length;
  const delayed = roomSend(room, '/Inspect', 'work');
  await waitFor(
    async () => (await worker.commands()).filter((r) => r.type === 'get_commands').length > before,
    'registry lookup held',
  );
  expect(await roomSend(room, '/new work', 'work')).toMatchObject({ ok: true });
  await worker.releaseReply('commands-reply');
  expect(await delayed).toMatchObject({ ok: false });
  expect((await worker.commands()).some((r) => r.type === 'prompt')).toBe(false);
  expect((await uiRead({ ...ui, ...fenced(room, 'work'), view: primary.controlView })).status).toBe(
    409,
  );
  expect((await uiRead(ui)).status).toBe(200);
});

test('shared prompt preflight can lose its member, but a lost HTTP receipt does not release or replay a dispatched prompt', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  let room = await enroll(worker, 'work');
  await worker.configureCommands({ holdState: true });
  const states = async () => (await worker.commands()).filter((r) => r.type === 'get_state').length;
  const before = await states();
  const stale = roomSend(room, 'review: old', 'review');
  await waitFor(async () => (await states()) > before, 'preflight held');
  expect(await roomSend(room, '/kill --nick review', 'review')).toMatchObject({ ok: true });
  expect(await stale).toEqual({ ok: false, error: 'stale' });
  expect(await chatEchoes('work', 'old')).toEqual([]);
  expect((await worker.commands()).filter((r) => r.type === 'prompt')).toEqual([]);
  await waitFor(
    async () => (await sharedRoom('work')).members[1]!.status === 'offline',
    'old child closed',
  );
  await worker.releaseReply('state-reply');
  await worker.configureCommands({ holdStart: 'one turn' });
  room = await sharedRoom('work');
  expect(await roomSend(room, '/open --nick review', 'review')).toMatchObject({ ok: true });
  await waitFor(async () => (await sharedRoom('work')).members[1]!.online, 'guest reopened');
  room = await sharedRoom('work');
  // Delay the actual ack as well as the first event so the HTTP client goes away first.
  await worker.configureCommands({ holdPrompt: true, holdStart: 'one turn' });
  const client = new AbortController();
  const gone = harness
    .fetchBoard(harness.url + '/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'work',
        text: 'review: one turn',
        ...fenced(room, 'review'),
      }),
      signal: client.signal,
    })
    .catch(() => undefined);
  await waitFor(
    async () => (await worker.commands()).some((c) => c.message === 'one turn'),
    'prompt reached Pi',
  );
  client.abort();
  await gone;
  expect(await roomSend(room, 'review: duplicate', 'review')).toMatchObject({
    ok: false,
    error: 'busy',
  });
  await worker.releaseReply('prompt');
  await worker.releaseReply('start');
  await waitFor(
    async () => (await chatEchoes('work', 'fixture received: one turn', 'review')).length,
    'single reply',
  );
  expect(
    (await worker.commands()).filter((r) => r.type === 'prompt').map((r) => r.message),
  ).toEqual(['one turn']);
  await waitFor(async () => !(await sharedRoom('work')).members[1]?.busy, 'first turn settled');
  await fs.rm(path.join(harness.root, 'gate.prompt'));
  const dispatched = roomSend(room, 'review: after dispatch', 'review');
  await waitFor(
    async () => (await worker.commands()).some((r) => r.message === 'after dispatch'),
    'second prompt reached Pi',
  );
  expect(await roomSend(room, '/kill --nick review', 'review')).toMatchObject({ ok: true });
  expect(await dispatched).toEqual({ ok: false, error: 'unknown' });
});

test('exact /session opens only that waiting member and keeps the primary bar in BitchX and irssi', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (opts) =>
    harness.startBoard({ ...opts, TEST_RPC_UI: '1', TEST_SESSION_TRACE: '2' }),
  );
  await worker.configureCommands({ contextUsage: { percent: 25.4, contextWindow: 500_000 } });
  const room = await enroll(worker, 'work');
  const [primary, guest] = await worker.workerStarts();
  await waitFor(
    async () => (await sharedRoom('work')).members[0]?.readout?.contextUsage?.percent === 25.4,
    'primary context reported',
  );
  await worker.configureCommands({ contextUsage: { percent: 92, contextWindow: 10_000 } });
  expect(
    await control('work', 'model', {
      ...fenced(room, 'review'),
      provider: 'review-provider',
      modelId: 'review-model',
    }),
  ).toEqual({ ok: true });
  await waitFor(
    async () => (await sharedRoom('work')).members[1]?.readout?.contextUsage?.percent === 92,
    'distinct guest readout',
  );
  const status = (statusText: string) =>
    uiRecord('feedback', 'setStatus', { statusKey: 'status', statusText });
  const dialog = (title: string) =>
    uiRecord('same-native-id', 'confirm', { title, message: 'Confirm?' });
  await emitMemberEvents(primary.pid, status('Primary status'), dialog('Primary dialog'));
  await emitMemberEvents(guest.pid, status('Review status'), dialog('Review dialog'));
  await waitFor(
    async () => (await sharedRoom('work')).members.every((m) => m.waiting),
    'both dialogs',
  );
  const receipt = submitGate();
  const inspect = '/SeSsIoN ReViEw';
  const browser = await loadBrowser(async (route, init) => {
    const res = await harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
    if (route === '/api/send' && JSON.parse(String(init?.body)).text === inspect)
      await receipt.promise;
    return res;
  }, 'work');
  const { event, node, run } = browser;
  const sync = async () => event('channels', await harness.request('/api/channels'));
  const trace = async () =>
    (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            pid: number;
            entry?: string;
            record: { type: string; message?: string; id?: string; confirmed?: boolean };
          },
      );
  const writes = async () =>
    (await trace()).filter(({ entry, record }) => !entry && !record.type.startsWith('get_'));
  const primaryBar = ['[M:hidden-model(+off)]', '[P:hidden-provider]', '[Ctx:25.4%/500k]'];
  const expectBitchxPrimary = () => {
    expect(
      ['bitchxModel', 'bitchxProvider', 'bitchxContext'].map((id) => node(id).textContent),
    ).toEqual(primaryBar);
    expect(node('bitchxState').textContent).toBe('[State: idle]');
  };
  const marker = () => node('bitchxWindows').children.find((button) => button.value === '!work');
  await sync();
  const slot = node('workerUiDialog');
  await waitFor(() => slot.textContent.includes('Primary dialog'), 'default primary dialog');
  expect(marker()?.getAttribute('aria-label')).toBe('Open Pi reply in #work / work');
  expect(node('extensionStatus').textContent).toBe('[Primary status]');
  expectBitchxPrimary();

  const before = await writes();
  const history = await messages('work');
  await submitBrowserCommand(browser, '/session rev');
  expect(node('controlResult').textContent).toBe('Unknown member: rev.');
  await submitBrowserCommand(browser, '/session review work');
  expect(node('controlResult').textContent).toBe('Use an exact local nick.');
  expect(slot.textContent).toContain('Primary dialog');
  const primaryForm = run('uiForm');
  const pending = submitBrowserCommand(browser, inspect);
  try {
    await waitFor(
      () => slot.textContent.includes('Review dialog'),
      'exact guest dialog before status receipt',
    );
    expect(node('controlResult').textContent).not.toContain('review: Thinking:');
  } finally {
    receipt.resolve();
    await pending;
  }
  expect(node('controlResult').textContent).toMatch(/^review: Thinking: off · /);
  expect(slot.textContent).not.toContain('Primary dialog');
  expect(node('workerUiHeading').textContent).toContain('#work / review');
  expectBitchxPrimary();
  expect(node('extensionStatus').textContent).toBe('[Primary status]');

  run("applyTheme('irssi')");
  expect(node('statusLine').textContent).toContain('[idle]');
  expect(node('sessionReadout').textContent).toBe(primaryBar.join(' '));
  expect(node('extensionStatus').textContent).toBe('[Primary status]');
  const guestForm = slot.children[0];
  const revision = (await sharedRoom('work')).members[0]!.uiRevision;
  await emitMemberEvents(primary.pid, status('Primary status updated'));
  await waitFor(
    async () => (await sharedRoom('work')).members[0]!.uiRevision > revision,
    'primary update',
  );
  await sync();
  await waitFor(
    () => node('extensionStatus').textContent === '[Primary status updated]',
    'passive status while answering guest',
  );
  expect(slot.children[0]).toBe(guestForm);
  run("applyTheme('bitchx')");
  expectBitchxPrimary();
  expect(node('extensionStatus').textContent).toBe('[Primary status updated]');

  await run('submitWorkerUi(old,{confirmed:true})', { old: primaryForm });
  expect(await writes()).toEqual(before);
  await run('submitWorkerUi(uiForm,{confirmed:true})');
  await sync();
  expect(slot.children).toEqual([]);
  expect(node('workerUiResult').textContent).toBe('Reply sent.');
  expect(marker()?.getAttribute('aria-label')).toBe('Open Pi reply in #work / work');
  expect((await sharedRoom('work')).members.map((m) => m.waiting)).toEqual([true, false]);
  const reply = (pid: number, confirmed: boolean) => ({
    pid,
    record: { type: 'extension_ui_response', id: 'same-native-id', confirmed },
  });
  expect((await writes()).slice(before.length)).toEqual([reply(guest.pid, true)]);
  await submitBrowserCommand(browser, '/session review');
  expect(node('controlResult').textContent).toMatch(/^review: Thinking:/);
  expect(slot.children).toEqual([]); // An idle guest inspection never falls through to the waiting primary.
  expect(await messages('work')).toEqual(history);

  await marker()?.onclick?.();
  await waitFor(() => slot.textContent.includes('Primary dialog'), 'remaining primary request');
  await run('submitWorkerUi(uiForm,{confirmed:false})');
  await sync();
  expect(marker()).toBeUndefined();
  expect((await writes()).slice(before.length)).toEqual([
    reply(guest.pid, true),
    reply(primary.pid, false),
  ]);
  await submitBrowserCommand(browser, 'default chat');
  await submitBrowserCommand(browser, 'REVIEW: explicit chat');
  expect(
    (await writes())
      .filter(({ record }) => record.type === 'prompt')
      .map(({ pid, record }) => [pid, record.message]),
  ).toEqual([
    [primary.pid, 'default chat'],
    [guest.pid, 'explicit chat'],
  ]);
});

test('an enrollment fence explains a rejected browser /open and keeps the draft', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.start('work');
  const { controlView: view, generation } = (await state('work'))!;
  const { node, run, event } = await loadBrowser((route, init) =>
    harness.fetchBoard(harness.url + route, init as Parameters<typeof harness.fetchBoard>[1]),
  );
  event('channels', await harness.request('/api/channels'));
  await waitFor(() => run('controlsConnected && !loadingHistory'), 'lobby loaded');
  const before = (await worker.commands()).length;
  await worker.configureCommands({ holdState: true });
  const invite = harness.request('/api/send', {
    channel: 'work',
    text: '/invite review',
    view,
    generation,
  });
  try {
    await waitFor(
      async () => (await worker.commands()).slice(before).some(({ type }) => type === 'get_state'),
      'enrollment preflight reached Pi',
    );
    const draft = '/open work';
    node('input').value = draft;
    run('updateDraft()');
    await run('handleSubmit(event)', { event: { preventDefault() {} } });
    expect(node('controlResult').textContent).toBe(
      'A member is being added. Wait for the invite to finish, then try again.',
    );
    expect(node('input').value).toBe(draft);
    expect(run('currentChannel')).toBe('lobby');
    expect(await send('work', 'Do not deliver during enrollment', view)).toEqual({
      ok: false,
      error: 'enrolling',
    });
    expect(await send('lobby', '/kill work')).toEqual({ ok: false, error: 'enrolling' });
    expect((await worker.commands()).slice(before).some(({ type }) => type === 'prompt')).toBe(
      false,
    );
  } finally {
    await worker.releaseReply('state-reply');
    expect(await invite).toEqual({ ok: true });
  }
});

test('shared enrollment checks the headed primary and restart resumes only the requested guest in a replacement directory', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const cwd = path.join(harness.root, 'bound');
  await fs.mkdir(cwd);
  await send('lobby', `/open patch --cwd "${cwd}"`);
  await waitFor(async () => (await state('patch'))?.online, 'primary');
  const first = (await state('patch'))!;
  const initial = (await worker.workerStarts())[0];
  const invite = () =>
    harness.request('/api/send', {
      channel: 'patch',
      text: '/invite review',
      view: first.controlView,
      generation: first.generation,
    });
  await fs.writeFile(
    initial.session,
    JSON.stringify({ type: 'session', id: 'other', cwd: harness.cwd }) + '\n',
  );
  expect(await invite()).toMatchObject({ ok: false });
  expect(await state('patch')).not.toHaveProperty('roomId');
  expect(await worker.workerStarts()).toHaveLength(1);
  await fs.unlink(initial.session);
  const gate = path.join(harness.root, 'gate');
  await fs.writeFile(gate, 'reject');
  expect(await invite()).toEqual({ ok: true });
  await waitFor(
    async () => (await sharedRoom('patch')).members[1]!.status === 'startup failed',
    'guest failed and reaped',
  );
  let room = await sharedRoom('patch');
  const originalId = room.members[1]!.id;
  expect(await roomSend(room, '/followup review: no start', 'review')).toEqual({
    ok: false,
    error: 'offline',
  });
  expect(await worker.workerStarts()).toHaveLength(2);
  await fs.writeFile(gate, 'ready');
  expect(await roomSend(room, '/open --nick review', 'review')).toEqual({ ok: true });
  await waitFor(async () => {
    const member = (await sharedRoom('patch')).members[1] as SharedMember & {
      sessionSettings: boolean;
    };
    return member.online && member.sessionSettings;
  }, 'guest retry ready');
  room = await sharedRoom('patch');
  await worker.configureCommands({ freshHeader: {} });
  const switched = (await roomSend(room, '/new review', 'review')) as {
    ok: boolean;
    generation: string;
  };
  expect(switched.ok).toBe(true);
  worker.board.child.kill('SIGTERM');
  await worker.board.closed;
  await worker.reap();
  await fs.rename(cwd, cwd + '.saved');
  await harness.startBoard(worker.options);
  room = await sharedRoom('patch');
  expect(room.members[1]).toMatchObject({
    id: originalId,
    generation: switched.generation,
    status: 'offline',
  });
  const starts = await worker.workerStarts();
  const probes = await worker.probeStarts();
  for (const redirected of [false, true]) {
    if (redirected) await fs.symlink(cwd + '.saved', cwd);
    expect(await roomSend(room, openAll)).toEqual({
      ok: true,
      openAll: {
        started: [],
        blocked: ['patch', 'review'].map((nick) => ({
          nick,
          reason: 'could not open the saved worker',
        })),
      },
    });
    expect(await roomSend(room, '/open --nick review', 'review')).toMatchObject({ ok: false });
    expect(
      await roomSend(room, 'review: no directory fallback', 'review', {
        generation: switched.generation,
      }),
    ).toEqual({ ok: false, error: 'Could not open the saved worker.' });
    expect((await sharedRoom('patch')).members[1]!.status).toBe('startup failed');
    const log = (await messages('patch')) as { text: string }[];
    expect(log.at(-1)).toMatchObject({
      text: expect.stringContaining(
        `cannot use saved working directory ${cwd}. No worker was started.`,
      ),
    });
    expect(await worker.workerStarts()).toEqual(starts);
    expect(await worker.probeStarts()).toEqual(probes);
  }
  await fs.unlink(cwd);
  await fs.mkdir(cwd);
  expect((await fs.stat(cwd, { bigint: true })).ino).not.toBe(
    (await fs.stat(cwd + '.saved', { bigint: true })).ino,
  );
  room = await sharedRoom('patch');
  expect(await roomSend(room, '/open --nick review', 'review')).toEqual({ ok: true });
  await waitFor(async () => (await sharedRoom('patch')).members[1]!.online, 'only guest reopened');
  const paths = await worker.workerStarts();
  expect(paths).toHaveLength(starts.length + 1);
  const reopened = paths.at(-1);
  expect(reopened.cwd).toBe(cwd);
  const active = JSON.parse(
    await fs.readFile(path.join(path.dirname(reopened.session), 'active.json'), 'utf8'),
  );
  expect(active.generation).toBe(switched.generation);
  expect(active.basename).toBe(path.basename(reopened.session));
  room = await sharedRoom('patch');
  expect(room.members[0]!.online).toBe(false);
  expect(room.members[1]!.generation).toBe(switched.generation);
  expect((await worker.commands()).some((c) => c.type === 'prompt')).toBe(false);

  // A live worker must still use the same directory it launched in for session actions.
  const newSessions = async () => (await worker.commands()).filter((c) => c.type === 'new_session');
  const before = await newSessions();
  await fs.rename(cwd, cwd + '.reopened');
  await fs.mkdir(cwd);
  expect(await roomSend(room, '/new review', 'review')).toEqual({
    ok: false,
    error: 'Cannot verify the saved conversation or its working directory. Nothing was switched.',
  });
  expect(await newSessions()).toEqual(before);
  expect((await sharedRoom('patch')).members[1]!.generation).toBe(switched.generation);
});

test('shared restart ignores a stale saved device number without rewriting metadata', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const original = await enroll(worker, 'patch');
  worker.board.child.kill('SIGTERM');
  await worker.board.closed;
  await worker.reap();

  const metaFile = path.join(harness.env.PI_TROUTLINE_DIR, 'meta.json');
  const meta = JSON.parse(await fs.readFile(metaFile, 'utf8'));
  const shared = meta.channels.patch.shared;
  const { dev, ino } = await fs.stat(harness.cwd, { bigint: true });
  expect(shared.cwd).toBe(harness.cwd);
  expect(shared.cwdId).toBe(`${dev}:${ino}`);
  shared.cwdId = `${dev + 1n}:${ino}`;
  const metadata = JSON.stringify(meta, null, 2) + '\n';
  await fs.writeFile(metaFile, metadata);

  const starts = await worker.workerStarts();
  await harness.startBoard(worker.options);
  const room = await sharedRoom('patch');
  expect(room.members[1]).toMatchObject({ id: original.members[1]!.id, status: 'offline' });
  expect(await worker.workerStarts()).toEqual(starts);
  expect(await roomSend(room, '/open --nick review', 'review')).toEqual({ ok: true });
  await waitFor(async () => (await sharedRoom('patch')).members[1]!.online, 'guest reopened');
  const reopened = await worker.workerStarts();
  expect(reopened).toHaveLength(starts.length + 1);
  expect(reopened.at(-1)).toMatchObject({ cwd: harness.cwd, session: starts[1].session });
  expect((await sharedRoom('patch')).members[0]!.online).toBe(false);
  expect((await worker.commands()).some((c) => c.type === 'prompt')).toBe(false);
  expect(await fs.readFile(metaFile, 'utf8')).toBe(metadata);
});

test('shared invites and reopens reject a replacement directory until the old primary closes', async () => {
  await setupBoard();
  const closeGate = path.join(harness.root, 'close-gate');
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_RPC_HOLD_STDOUT: closeGate }),
  );
  try {
    let room = await enroll(worker, 'patch');
    expect(await roomSend(room, '/kill --nick review', 'review')).toEqual({ ok: true });
    await waitFor(
      async () => (await sharedRoom('patch')).members[1]!.status === 'offline',
      'guest closed',
    );
    const starts = await worker.workerStarts();
    const probes = await worker.probeStarts();
    const metaFile = path.join(harness.env.PI_TROUTLINE_DIR, 'meta.json');
    const metadata = await fs.readFile(metaFile, 'utf8');
    await fs.rename(harness.cwd, harness.cwd + '.old');
    await fs.mkdir(harness.cwd);

    const expectBlocked = async (hint: string) => {
      const room = await sharedRoom('patch');
      expect(await roomSend(room, '/invite audit')).toMatchObject({
        ok: false,
        error: expect.stringContaining(hint),
      });
      expect((await sharedRoom('patch')).members.map((m) => m.nick)).toEqual(['patch', 'review']);
      expect(await roomSend(room, '/open --nick review', 'review')).toMatchObject({ ok: false });
      const log = (await messages('patch')) as { text: string }[];
      expect(log.at(-1)?.text).toContain(hint);
      expect(await worker.workerStarts()).toEqual(starts);
      expect(await worker.probeStarts()).toEqual(probes);
      expect(await fs.readFile(metaFile, 'utf8')).toBe(metadata);
    };
    await expectBlocked('Stop patch with /kill --nick patch');

    room = await sharedRoom('patch');
    expect(room.members[0]!.online).toBe(true);
    expect(await roomSend(room, '/kill --nick patch', 'patch')).toEqual({ ok: true });
    await waitFor(() => !alive(starts[0].pid), 'primary exited with inherited stdout still open');
    expect((await sharedRoom('patch')).members[0]!.status).toBe('closing');
    await expectBlocked('Wait for patch to finish closing.');

    await fs.writeFile(closeGate, '');
    await waitFor(
      async () => (await sharedRoom('patch')).members[0]!.status === 'offline',
      'primary closed',
    );
    room = await sharedRoom('patch');
    expect(await roomSend(room, '/open --nick review', 'review')).toEqual({ ok: true });
    await waitFor(async () => (await sharedRoom('patch')).members[1]!.online, 'guest reopened');
    const reopened = await worker.workerStarts();
    expect(reopened).toHaveLength(starts.length + 1);
    expect(reopened.at(-1)).toMatchObject({ cwd: harness.cwd, session: starts[1].session });
    expect(await fs.readFile(metaFile, 'utf8')).toBe(metadata);
  } finally {
    await fs.writeFile(closeGate, '');
  }
});

test.each(['notice append', 'worker start'])(
  'shared invite reports committed offline membership after failed %s',
  async (failure) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    await worker.start('patch');
    let result;
    const browser = await loadBrowser(async (route, init) => {
      const response = await harness.fetchBoard(
        harness.url + route,
        init as Parameters<typeof harness.fetchBoard>[1],
      );
      if (route === '/api/send') {
        result = await response.clone().json();
        browser.event('channels', await harness.request('/api/channels'));
      }
      return response;
    }, 'patch');
    browser.event('channels', await harness.request('/api/channels'));
    const log = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'patch.jsonl');
    const memberDir = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'members');
    if (failure === 'worker start') await fs.writeFile(memberDir, 'not a directory');
    else {
      await fs.rename(log, log + '.saved');
      await fs.mkdir(log);
    }
    browser.node('input').value = '/invite review';
    browser.run('updateDraft()');
    await browser.run('handleSubmit({preventDefault(){}})');
    if (failure === 'worker start') await fs.unlink(memberDir);
    else {
      await fs.rmdir(log);
      await fs.rename(log + '.saved', log);
    }
    const room = await sharedRoom('patch');
    expect(room.members[1]).toMatchObject({
      nick: 'review',
      online: false,
      status: failure === 'worker start' ? 'startup failed' : 'offline',
    });
    expect(await roomSend(room, '/invite review')).toMatchObject({
      ok: false,
      error: 'Already a member.',
    });
    expect(await worker.workerStarts()).toHaveLength(1);
    worker.board.child.kill('SIGTERM');
    await worker.board.closed;
    await worker.reap();
    await harness.startBoard(worker.options);
    expect((await sharedRoom('patch')).members[1]).toMatchObject({
      id: room.members[1]!.id,
      status: 'offline',
    });
    expect(result).toMatchObject({
      ok: false,
      inviteCommitted: true,
      error: expect.stringMatching(
        failure === 'worker start'
          ? /review.*(member|enrolled).*offline.*\/open --nick review/i
          : /review.*(member|enrolled).*offline.*notice.*\/open --nick review/i,
      ),
    });
    expect(
      browser.node('recipient').textContent + browser.node('controlResult').textContent,
    ).toContain('/open --nick review');
  },
);

test('unmarked chunked sends have a finite ceiling and retain larger legacy inputs', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'patch');
  const post = (body: string) =>
    harness.fetchBoard(harness.url + '/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
      body,
    });
  const keep = 'é'.repeat(40000);
  expect(
    await (await post(JSON.stringify({ channel: 'lobby', text: '/topic ' + keep }))).json(),
  ).toMatchObject({ ok: true });
  expect(await state('lobby')).toMatchObject({ topic: keep });
  const shared = { channel: 'patch', text: 'review: overflow', ...fenced(room, 'review') };
  const rows = await messages('patch');
  expect((await post(JSON.stringify({ ...shared, pad: keep }))).status).toBe(413);
  const pad = 'x'.repeat(8 * 1024 * 1024);
  expect((await post(JSON.stringify({ ...shared, pad }).slice(0, -1))).status).toBe(413);
  expect(
    (await post(JSON.stringify({ channel: 'lobby', text: '/topic rejected', pad }))).status,
  ).toBe(413);
  expect(await state('lobby')).toMatchObject({ topic: keep });
  expect(await messages('patch')).toEqual(rows);
  expect((await worker.commands()).some((c) => c.type === 'prompt')).toBe(false);
});
