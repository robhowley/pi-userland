import { once } from 'node:events';
import { closeSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { boardStoreId } from '../server/board-location.mjs';
import { acquireBoardLock } from '../server/board-lock.mjs';
import { requestWatch } from '../server/watch-control.mjs';
import { identityHeader } from './board-fetch.cjs';
import {
  alive,
  cliScript,
  control,
  expectNoBonjour,
  extension,
  harness,
  lan,
  messages,
  registrations,
  reopenWorker,
  send,
  setupBoard,
  startControlWorker,
  startupFailures,
  state,
  workerStarts,
} from './board-fixture.ts';
import { boardScript, waitFor } from './harness.mjs';
import {
  expectNewWatchBoard,
  openFixture,
  openFrom,
  waitForOnline,
  watchDir,
  watchHealth,
  watchOwner,
  watchSourceCopy,
} from './watch-fixture.ts';

async function watchDisconnect() {
  const browser = await harness.fetchBoard(`${harness.url}/api/events`, {
    signal: AbortSignal.timeout(8000),
  });
  return { ended: browser.text() };
}

test.each([
  { args: ['--help'], code: 0 },
  { args: ['-h'], code: 0 },
  { args: ['--unknown'], code: 2 },
  { args: ['--help', 'project'], code: 2 },
  { args: ['--portless', '--portless'], code: 2 },
  { args: ['--portless', 'open'], code: 2 },
  { args: ['open', '--portless'], code: 2 },
  { args: ['--hot-reload', '--hot-reload'], code: 2 },
  { args: ['--hot-reload', 'open'], code: 2 },
  { args: ['open', '--hot-reload'], code: 2 },
  { args: ['open', 'project', 'extra'], code: 2 },
  { args: ['open', '--name'], code: 2 },
])('troutline $args prints usage without starting the board', async ({ args, code }) => {
  await setupBoard(cliScript);
  const { child, closed, stderr } = harness.launch(process.execPath, [cliScript, ...args], {
    PI_TROUTLINE_PORT: 'invalid',
  });
  let stdout = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
  });
  await closed;
  expect(child.exitCode).toBe(code);
  expect(code === 0 ? stdout : stderr()).toContain('troutline open [name]');
  await expect(fs.stat(watchDir())).rejects.toMatchObject({ code: 'ENOENT' });
});

test('troutline starts in the caller directory without watching despite the old environment variable', async () => {
  await setupBoard(cliScript);
  const board = await harness.startBoard({
    PI_TROUTLINE_HOT_RELOAD: '1',
    PI_TROUTLINE_PI: path.join(harness.root, 'missing-pi'),
  });
  try {
    expect(await state('lobby')).toMatchObject({ cwd: await fs.realpath(harness.cwd) });
    expect(await watchOwner()).toBe(false);
  } finally {
    board.child.kill('SIGINT');
    await board.closed;
  }
  await expect(watchHealth()).rejects.toThrow();
});

function stopThroughHost(health: Awaited<ReturnType<typeof watchHealth>>) {
  return harness.fetchBoard(`${harness.url}/api/host/stop`, {
    method: 'POST',
    headers: { 'X-Troutline-Host-Stop': health.troutlineHostStop },
    signal: AbortSignal.timeout(8000),
  });
}

const portlessSocket = () => path.join(watchDir(), 'portless.sock');

function portlessRequest(route: string, headers: http.OutgoingHttpHeaders = {}, method = 'GET') {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        socketPath: portlessSocket(),
        path: route,
        method,
        headers: { Host: 'troutline.local', ...headers },
        signal: AbortSignal.timeout(1000),
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8').on('data', (chunk) => (body += chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject).end();
  });
}

async function startPortless(changes: NodeJS.ProcessEnv = {}) {
  await harness.releasePort();
  const board = harness.launch(process.execPath, [cliScript, '--portless'], {
    TEST_BONJOUR: 'missing',
    ...changes,
  });
  let stdout = '';
  board.child.stdout!.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  await waitFor(() => {
    if (board.child.exitCode !== null) throw new Error(`Board exited: ${board.stderr()}`);
    return watchHealth().catch(() => undefined);
  }, 'portless board health');
  return { ...board, stdout: () => stdout };
}

test('troutline --portless rejects LAN before touching the store or binding', async () => {
  await setupBoard(cliScript);
  const board = harness.launch(process.execPath, [cliScript, '--hot-reload', '--portless'], {
    PI_TROUTLINE_LAN_BIND: lan,
  });
  expect(await board.closed).toBe(2);
  expect(board.stderr()).toContain('--portless cannot be used with PI_TROUTLINE_LAN_BIND');
  await expect(fs.stat(watchDir())).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.stat(harness.env.TEST_BOARD_BINDS)).rejects.toMatchObject({ code: 'ENOENT' });
  await expectNoBonjour();
});

test('portless serves the physical store socket without granting host controls or changing Pi TCP', async () => {
  await setupBoard(cliScript);
  const alias = path.join(harness.root, 'alias');
  await fs.mkdir(watchDir());
  await fs.symlink(watchDir(), alias);
  const flagged = await startPortless({ PI_TROUTLINE_DIR: alias, PI_TROUTLINE_LAN_BIND: '' });
  expect(flagged.stdout()).toContain(`troutline portless socket: ${portlessSocket()}`);
  expect(flagged.stdout()).toContain('http://troutline.local requires separately configured Caddy');
  const socket = await fs.lstat(portlessSocket());
  expect(socket.isSocket()).toBe(true);
  expect(socket.mode & 0o777).toBe(0o600);
  expect((await registrations())[0]?.args).toEqual([
    '-lo',
    '-P',
    'troutline',
    '_http._tcp',
    'local',
    '80',
    'troutline.local.',
    '127.0.0.1',
  ]);
  expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
    `127.0.0.1:${harness.port}\n`,
  );
  const html = await portlessRequest('/');
  expect(html.status).toBe(200);
  expect(html.body).toContain('<title>troutline</title>');
  const health = await watchHealth();
  const forged = {
    Host: `127.0.0.1:${harness.port}`,
    'X-Forwarded-For': '127.0.0.1',
    'X-Troutline-Host-Stop': health.troutlineHostStop,
  };
  const denied = await portlessRequest('/api/health', forged);
  expect(denied.status).toBe(403);
  expect(denied.body).not.toContain(health.troutlineStoreId);
  expect(denied.body).not.toContain(health.troutlineHostStop);
  for (const route of ['/api/host/open', '/api/host/open-named', '/api/host/stop']) {
    expect((await portlessRequest(route, forged, 'POST')).status).toBe(403);
  }

  const terminal = extension();
  await terminal.command('portless-pi');
  expect(terminal.ui.notify).toHaveBeenLastCalledWith(
    `Attached to #portless-pi → ${harness.url}`,
    'info',
  );
  await terminal.command('stop');
  expect(terminal.ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining('Stopped the troutline board'),
    'info',
  );
  await expect(fs.lstat(portlessSocket())).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await flagged.closed).toBe(0);
  const normal = await harness.startBoard({ TEST_BONJOUR: 'missing' });
  expect(await watchHealth()).toMatchObject({ troutlineStoreId: health.troutlineStoreId });
  await expect(portlessRequest('/')).rejects.toMatchObject({ code: 'ENOENT' });
  normal.child.kill('SIGINT');
  await normal.closed;
  expect((await registrations()).map(({ args }) => args[5])).toEqual(['80', String(harness.port)]);
});

test('portless removes its crashed socket only on the next flagged launch', async () => {
  await setupBoard(cliScript);
  const flagged = await startPortless();
  flagged.child.kill('SIGKILL');
  await flagged.closed;
  const stale = await fs.lstat(portlessSocket());
  expect(stale.isSocket()).toBe(true);
  const normal = await harness.startBoard();
  expect((await fs.lstat(portlessSocket())).ino).toBe(stale.ino);
  await expect(portlessRequest('/')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  normal.child.kill('SIGINT');
  await normal.closed;
  const restarted = await startPortless();
  expect((await portlessRequest('/')).status).toBe(200);
  restarted.child.kill('SIGINT');
  await restarted.closed;
  await expect(fs.lstat(portlessSocket())).rejects.toMatchObject({ code: 'ENOENT' });
});

test.each(['file', 'symlink', 'live socket', 'long path'] as const)(
  'portless fails closed for a %s without replacing it',
  async (kind) => {
    await setupBoard(cliScript);
    await harness.releasePort();
    const dir = kind === 'long path' ? path.join(watchDir(), 'é'.repeat(65)) : watchDir();
    await fs.mkdir(dir, { recursive: true });
    const socket = portlessSocket();
    const target = path.join(watchDir(), 'target');
    let live: net.Server | undefined;
    if (kind === 'file') await fs.writeFile(socket, 'preserve');
    if (kind === 'symlink') {
      await fs.writeFile(target, 'preserve');
      await fs.symlink(target, socket);
    }
    if (kind === 'live socket') {
      live = net.createServer((peer) => peer.destroy()).listen(socket);
      await once(live, 'listening');
    }
    try {
      const board = harness.launch(process.execPath, [cliScript, '--portless'], {
        PI_TROUTLINE_DIR: dir,
      });
      expect(await board.closed).toBe(1);
      await expect(watchHealth()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
      await expectNoBonjour();
      if (kind === 'long path') {
        expect(board.stderr()).toContain('Portless socket path exceeds');
        expect((await fs.readdir(dir)).sort()).toEqual(['board.lock', 'channels']);
      } else if (kind === 'live socket') {
        expect(board.stderr()).toContain('Portless socket is already listening');
        expect((await fs.lstat(socket)).isSocket()).toBe(true);
      } else {
        expect(board.stderr()).toContain('not a socket owned by this user');
        expect(await fs.readFile(socket, 'utf8')).toBe('preserve');
        expect((await fs.lstat(socket)).isSymbolicLink()).toBe(kind === 'symlink');
      }
    } finally {
      if (live) await new Promise<void>((resolve) => live.close(() => resolve()));
    }
  },
);

test.each([
  ['--portless', '--hot-reload'],
  ['--hot-reload', '--portless'],
])(
  'troutline %s %s replaces the socket listener on reload and removes it on stop',
  async (first, second) => {
    await setupBoard();
    const source = await watchSourceCopy();
    const watch = await source.start({ TEST_BONJOUR: 'missing' }, [first, second]);
    const old = await watchHealth();
    try {
      expect((await portlessRequest('/')).status).toBe(200);
      await source.title('portless replacement');
      await expectNewWatchBoard(old, 'portless replacement');
      expect((await portlessRequest('/')).body).toContain('<title>portless replacement</title>');
      expect((await registrations()).map(({ args }) => args[5])).toEqual(['80', '80']);
      expect(await (await stopThroughHost(await watchHealth())).json()).toMatchObject({
        stopped: expect.any(String),
      });
      expect(await watch.closed).toBe(0);
      await expect(fs.lstat(portlessSocket())).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await watchOwner(true).catch(() => false);
    }
  },
);

test('troutline open binds fresh cold and warm channels to literal caller directories', async () => {
  await setupBoard();
  const launch = await openFixture();
  const cold = path.join(harness.root, 'Road "trip"');
  const warm = path.join(harness.root, "Road 'trip'");
  await fs.mkdir(cold);
  await fs.mkdir(warm);
  await harness.releasePort();

  const first = openFrom(cold, launch);
  expect(await first.closed, first.stderr()).toBe(0);
  expect(first.stdout()).toContain(`Created #road-trip at ${harness.url}`);
  await waitForOnline('road-trip');
  expect(await watchOwner()).toBe(false);
  const health = await watchHealth();
  const channels = path.join(watchDir(), 'channels');
  await fs.writeFile(path.join(channels, 'road-trip-2.jsonl'), 'past transcript\n');
  await fs.writeFile(path.join(channels, 'road-trip-3.pi.jsonl'), 'past Pi context\n');
  await fs.mkdir(path.join(channels, 'road-trip-4.sessions'));
  await fs.writeFile(path.join(channels, 'road-trip-4.sessions', 'active.json'), 'past selection');

  const second = openFrom(warm, { PI_TROUTLINE_PI: path.join(harness.root, 'not-the-warm-pi') });
  expect(await second.closed, second.stderr()).toBe(0);
  expect(second.stdout()).toContain(`Created #road-trip-5 at ${harness.url}`);
  await waitForOnline('road-trip-5');
  expect(await watchHealth()).toEqual(health);
  expect(await workerStarts(launch.TEST_RPC_STARTS)).toMatchObject([
    { cwd: cold, session: path.join(channels, 'road-trip.pi.jsonl') },
    { cwd: warm, session: path.join(channels, 'road-trip-5.pi.jsonl') },
  ]);

  expect((await stopThroughHost(health)).ok).toBe(true);
  await harness.startBoard(launch);
  await reopenWorker('road-trip-5');
  await waitForOnline('road-trip-5');
  await send('road-trip-5', '/kill');
  await reopenWorker('road-trip-5');
  await waitForOnline('road-trip-5');
  expect((await workerStarts(launch.TEST_RPC_STARTS)).map(({ cwd }) => cwd)).toEqual([
    cold,
    warm,
    warm,
    warm,
  ]);
  expect(await fs.readFile(launch.TEST_RPC_WIRE, 'utf8')).not.toContain('"type":"prompt"');
});

test('troutline open with a name uses the caller directory and refuses to change taken channels', async () => {
  await setupBoard();
  const launch = await openFixture();
  const cwd = path.join(harness.root, 'Review "work"');
  await fs.mkdir(cwd);
  await harness.startBoard(launch);

  const first = openFrom(cwd, {}, '#My--Review_1-');
  expect(await first.closed, first.stderr()).toBe(0);
  expect(first.stdout()).toContain(`Created #my-review_1 at ${harness.url}`);
  await waitForOnline('my-review_1');
  expect(await state('my-review_1')).toMatchObject({ type: 'rpc', cwd });
  const channels = path.join(watchDir(), 'channels');
  const starts = await workerStarts(launch.TEST_RPC_STARTS);
  expect(starts).toMatchObject([{ cwd, session: path.join(channels, 'my-review_1.pi.jsonl') }]);

  const saved = path.join(channels, 'saved.pi.jsonl');
  await fs.writeFile(saved, 'past context\n');
  const metaFile = path.join(watchDir(), 'meta.json');
  const before = await fs.readFile(metaFile, 'utf8');
  const lobby = await messages('lobby');
  const files = (await fs.readdir(channels)).sort();
  for (const [name, message] of [
    ['MY-REVIEW_1', '#my-review_1 is already in use'],
    ['Lobby', '#lobby is already in use'],
    ['Constructor', '#constructor is already in use'],
    ['Saved', '#saved is already in use'],
    ['', 'Use 1 to 64'],
    ['#_hidden', 'Use 1 to 64'],
    ['bad name', 'Use 1 to 64'],
    ['a'.repeat(65), 'Use 1 to 64'],
  ]) {
    const cli = openFrom(harness.cwd, {}, name);
    expect(await cli.closed).toBe(1);
    expect(cli.stderr()).toContain(message);
    expect(cli.stdout()).toBe('');
  }
  expect(await fs.readFile(metaFile, 'utf8')).toBe(before);
  expect(await messages('lobby')).toEqual(lobby);
  expect((await fs.readdir(channels)).sort()).toEqual(files);
  expect(await fs.readFile(saved, 'utf8')).toBe('past context\n');
  expect(await workerStarts(launch.TEST_RPC_STARTS)).toEqual(starts);
});

test('overlapping cold troutline open calls survive the losing candidate exiting before bind', async () => {
  await setupBoard();
  const launch = await openFixture();
  const bindGate = path.join(harness.root, 'bind-gate');
  const losingPid = path.join(harness.root, 'losing-board.pid');
  const longName = 'p'.repeat(80);
  const cwd = path.join(harness.root, longName);
  await fs.mkdir(cwd);
  await harness.releasePort();

  const first = openFrom(cwd, { ...launch, TEST_BIND_GATE: bindGate });
  try {
    await waitFor(() => fs.stat(`${bindGate}.waiting`).catch(() => undefined), 'first bind held');
    await expect(watchHealth()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    const second = openFrom(cwd, { ...launch, TEST_BOARD_PID: losingPid });
    const pid = await waitFor(
      async () => Number(await fs.readFile(losingPid, 'utf8').catch(() => '')),
      'second launch attempted',
    );
    await waitFor(() => !alive(pid), 'second candidate exited before releasing the winning bind');
    expect(second.child.exitCode).toBeNull();
    await fs.writeFile(bindGate, 'go');
    expect(await first.closed, first.stderr()).toBe(0);
    expect(await second.closed, second.stderr()).toBe(0);
    const names = ['p'.repeat(64), `${'p'.repeat(62)}-2`];
    expect(first.stdout() + second.stdout()).toContain(`Created #${names[0]} at ${harness.url}`);
    expect(first.stdout() + second.stdout()).toContain(`Created #${names[1]} at ${harness.url}`);
    await Promise.all(names.map(waitForOnline));
    expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
      `127.0.0.1:${harness.port}\n`,
    );
  } finally {
    await fs.writeFile(bindGate, 'go');
  }
}, 10000);

test('troutline open refuses a board on the selected port with a different store', async () => {
  await setupBoard();
  await harness.startBoard({ PI_TROUTLINE_DIR: path.join(harness.root, 'other-store') });
  await fs.mkdir(watchDir());
  const health = await watchHealth();
  const cli = openFrom(harness.cwd);
  expect(await cli.closed).toBe(1);
  expect(cli.stderr()).toContain('different troutline store');
  expect(await watchHealth()).toEqual(health);
  expect(await fs.readdir(watchDir())).toEqual([]);
  expect(await harness.request('/api/channels')).toMatchObject([{ name: 'lobby' }]);
});

test('troutline open only sends one POST, and distinguishes an old board from an uncertain receipt', async () => {
  await setupBoard();
  await harness.releasePort();
  await fs.mkdir(watchDir());
  const storeId = boardStoreId(watchDir());
  let mode = 'foreign';
  const gets: string[] = [];
  const posts: unknown[] = [];
  const listener = http.createServer(async (req, res) => {
    res.setHeader(identityHeader, harness.env.TEST_BOARD_TOKEN);
    if (req.method === 'GET') {
      gets.push(req.url ?? '');
      if (mode === 'redirect') {
        res.writeHead(302, { Location: `${harness.url}/never-follow` }).end();
        return;
      }
      res.end(
        JSON.stringify({ ok: true, troutlineStoreId: mode === 'foreign' ? undefined : storeId }),
      );
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    posts.push({ route: req.url, body: JSON.parse(body) });
    if (mode === 'old') res.writeHead(404).end('Not found');
    else res.destroy();
  });
  listener.listen(harness.port, '127.0.0.1');
  await once(listener, 'listening');
  try {
    for (const [scenario, message, count, name] of [
      ['foreign', 'listener did not identify its troutline board', 0],
      ['redirect', 'HTTP 302', 0],
      ['old', 'Upgrade and stop the existing board manually', 1],
      ['old', 'Upgrade and stop the existing board manually', 1, 'Custom'],
      ['lost', 'Check the board', 1],
    ] as const) {
      mode = scenario;
      posts.length = 0;
      const cli = openFrom(harness.cwd, {}, name);
      expect(await cli.closed).toBe(1);
      expect(cli.stderr()).toContain(message);
      expect(posts).toEqual(
        Array(count).fill({
          route: name === undefined ? '/api/host/open' : '/api/host/open-named',
          body: { cwd: harness.cwd, troutlineStoreId: storeId, ...(name && { name }) },
        }),
      );
      expect(gets.every((route) => route === '/api/health')).toBe(true);
      expect(await fs.readdir(watchDir())).toEqual([]);
    }
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

test('troutline open reuses a watched board and never replaces its offline owner', async () => {
  await setupBoard();
  const launch = await openFixture();
  const source = await watchSourceCopy();
  const watch = await source.start(launch);
  try {
    const health = await watchHealth();
    const warm = openFrom(harness.cwd);
    expect(await warm.closed, warm.stderr()).toBe(0);
    await waitForOnline('project');
    expect(await watchHealth()).toEqual(health);
    const original = await fs.readFile(path.join(source.dir, 'board.mjs'), 'utf8');
    await source.replace(
      'board.mjs',
      original.replace(
        'async function startBoard(expectedStoreId) {',
        'async function startBoard(expectedStoreId) {\n  throw new Error("fixture offline watcher");',
      ),
    );
    await waitFor(() => watch.stderr().includes('board did not start'), 'watcher offline');
    expect(await watchOwner()).toBe(true);
    const pid = await fs.readFile(harness.env.TEST_BOARD_PID, 'utf8');
    const offline = openFrom(harness.cwd, launch);
    expect(await offline.closed).toBe(1);
    expect(offline.stderr()).toContain('The hot reload owner is running, but the board is offline');
    expect(await fs.readFile(harness.env.TEST_BOARD_PID, 'utf8')).toBe(pid);
    expect(await watchOwner()).toBe(true);
    await expect(watchHealth()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  } finally {
    await watchOwner(true).catch(() => false);
  }
}, 12000);

test('troutline open reports first worker startup and the verified Bonjour URL', async () => {
  await setupBoard();
  const launch = await openFixture();
  await fs.rm(launch.TEST_RPC_GATE);
  await harness.startBoard({ ...launch, TEST_BONJOUR: 'running' });

  for (const [name, channel] of [
    [undefined, 'project'],
    ['Pi-Review', 'pi-review'],
  ] as const) {
    const cli = openFrom(harness.cwd, {}, name);
    expect(await cli.closed, cli.stderr()).toBe(0);
    expect(cli.stdout()).toContain(
      `Created #${channel} at http://troutline.local:${harness.port}. Pi worker start requested.`,
    );
    expect(await state(channel)).toMatchObject({
      online: false,
      status: 'starting...',
      startup: { nick: channel, elapsedMs: expect.any(Number) },
    });
    expect(await messages(channel)).toEqual([]);
  }
});

test('host open rejects unsafe requests before allocating a channel', async () => {
  await setupBoard();
  await harness.startBoard({ TEST_LAN_IP: lan });
  const { troutlineStoreId } = await watchHealth();
  const valid = { cwd: harness.cwd, troutlineStoreId };
  for (const [status, body, headers] of [
    [403, valid, { Origin: harness.url }],
    [403, valid, { Host: `127.0.0.1:${harness.port}`, 'X-Test-Remote': '1' }],
    [415, valid, { 'Content-Type': 'text/plain' }],
    [409, { ...valid, troutlineStoreId: 'wrong' }, {}],
    [400, { ...valid, cwd: 'relative' }, {}],
    [400, { ...valid, cwd: path.join(harness.root, 'missing') }, {}],
    [413, { ...valid, cwd: 'x'.repeat(32768) }, { 'Transfer-Encoding': 'chunked' }],
  ] as const) {
    for (const [action, name] of [
      ['open', undefined],
      ['open-named', 'custom'],
    ]) {
      const res = await harness.fetchBoard(`${harness.url}/api/host/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
        body: JSON.stringify({ ...body, name }),
        signal: AbortSignal.timeout(1000),
      });
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ ok: false });
    }
  }
  expect(await harness.request('/api/channels')).toMatchObject([{ name: 'lobby' }]);
  await expect(fs.stat(path.join(watchDir(), 'meta.json'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

test('troutline open confirms a commit despite notice and worker startup failures', async () => {
  await setupBoard();
  const launch = await openFixture('reject');
  const preload = path.join(harness.root, 'throw-spawn.cjs');
  const cwd = path.join(harness.root, 'Constructor');
  await fs.mkdir(cwd);
  await fs.writeFile(
    preload,
    `const cp = require('node:child_process');
const spawn = cp.spawn;
cp.spawn = (command, args, options) => {
  if (args.includes('rpc') && options.cwd === ${JSON.stringify(cwd)}) throw new Error('fixture spawn failure');
  return spawn(command, args, options);
};
require('node:module').syncBuiltinESMExports();
`,
  );
  await harness.startBoard({
    ...launch,
    NODE_OPTIONS: `${harness.env.NODE_OPTIONS} --require ${JSON.stringify(preload)}`,
  });
  await fs.mkdir(path.join(watchDir(), 'channels', 'lobby.jsonl'));

  const immediate = openFrom(cwd);
  expect(await immediate.closed).toBe(1);
  expect(immediate.stderr()).toContain(`Created #constructor-2 at ${harness.url}`);
  expect(immediate.stderr()).toContain('retry with /open constructor-2');
  expect(await state('constructor-2')).toMatchObject({ status: 'startup failed' });

  const asyncFailure = openFrom(harness.cwd);
  expect(await asyncFailure.closed, asyncFailure.stderr()).toBe(0);
  expect(asyncFailure.stdout()).toContain('Pi worker start requested');
  await waitFor(
    async () => (await state('project'))?.status === 'startup failed',
    'worker fails later',
  );
  expect(await startupFailures('project')).toHaveLength(1);
  await fs.writeFile(launch.TEST_RPC_GATE, 'ready');
  await reopenWorker('project');
  await waitForOnline('project');
  expect((await workerStarts(launch.TEST_RPC_STARTS)).map((start) => start.cwd)).toEqual([
    harness.cwd,
    harness.cwd,
  ]);
  expect(JSON.parse(await fs.readFile(path.join(watchDir(), 'meta.json'), 'utf8')).rpcCwds).toEqual(
    {
      'constructor-2': cwd,
      project: harness.cwd,
    },
  );
});

test.each([
  ['missing', {}, false, undefined],
  ['false', { 'pi-troutline': { hotReload: false } }, false, undefined],
  ['string true', { 'pi-troutline': { hotReload: 'true' } }, false, undefined],
  ['true with script override', { 'pi-troutline': { hotReload: true } }, false, boardScript],
  ['true', { 'pi-troutline': { hotReload: true } }, true, undefined],
  ['old troutline key', { troutline: { hotReload: true } }, false, undefined],
  ['old mirc key', { mirc: { hotReload: true } }, false, undefined],
] as const)('hot reload setting: %s', async (_label, settings, watching, override) => {
  await setupBoard();
  await harness.releasePort();
  const getSettings = vi.fn(() => settings);
  const terminal = extension(getSettings, { PI_TROUTLINE_SCRIPT: override });
  try {
    await terminal.command('desk');
    expect(terminal.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining('Attached'),
      'info',
    );
    expect(await watchOwner()).toBe(watching);
    const health = await watchHealth();
    getSettings.mockClear();
    await terminal.command('desk');
    expect(getSettings).not.toHaveBeenCalled();
    expect(await watchHealth()).toEqual(health);
    await terminal.command('stop');
    expect(terminal.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('Stopped'), 'info');
    expect(await watchOwner()).toBe(false);
    await expect(watchHealth()).rejects.toThrow();
  } finally {
    if (watching) await watchOwner(true).catch(() => false);
  }
});

test('watch reloads atomic source saves once, ignores assets, and keeps serving on a bad import', async () => {
  await setupBoard();
  const source = await watchSourceCopy();
  const watch = await source.start();
  const old = await watchHealth();
  try {
    const recordPath = path.join(watchDir(), 'hot-reload.json');
    const record = await fs.stat(recordPath);
    expect(record.mode & 0o777).toBe(0o600);
    const { socketPath } = JSON.parse(await fs.readFile(recordPath, 'utf8'));
    expect((await fs.stat(path.dirname(socketPath))).mode & 0o777).toBe(0o700);
    const denied = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          path: '/stop',
          method: 'POST',
          headers: {
            'X-Troutline-Watch': 'wrong nonce',
            'X-Troutline-Port': harness.port,
            'X-Troutline-Store': old.troutlineStoreId,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject).end();
    });
    expect(denied).toBe(403);
    expect(await requestWatch(watchDir(), harness.port + 1, old.troutlineStoreId, true)).toBe(
      false,
    );
    expect(await requestWatch(watchDir(), harness.port, 'different store', true)).toBe(false);
    await send('lobby', '/topic preserve this history');
    await source.replace('favicon.png', 'new icon');
    await source.replace('unrelated.mjs', 'this is not JavaScript');
    await delay(650);
    expect(await watchHealth()).toEqual(old);
    const icon = await harness.fetchBoard(`${harness.url}/favicon.png`);
    expect(await icon.text()).toBe('new icon');

    const good = await fs.readFile(path.join(source.dir, 'board-location.mjs'), 'utf8');
    await source.replace('board-location.mjs', `${good}\nexport const = ;`);
    await waitFor(() => watch.stderr().includes('source did not load'), 'failed import');
    await delay(650);
    expect(watch.stderr().match(/source did not load/g)).toHaveLength(1);
    expect(await watchHealth()).toEqual(old);
    await source.replace('board-location.mjs', good);
    await source.title('intermediate');
    await delay(40);
    await source.title('latest');
    await expectNewWatchBoard(old, 'latest');
    expect(await messages('lobby')).toContainEqual(
      expect.objectContaining({
        text: 'rob has changed the topic on channel #lobby to: preserve this history',
      }),
    );
    expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
      `127.0.0.1:${harness.port}\n`.repeat(2),
    );

    expect(await watchOwner(true)).toBe(true);
    expect(await watch.closed).toBe(0);
  } finally {
    await watchOwner(true).catch(() => false);
  }
}, 10000);

test('watch waits for accepted work and verified terminal idle, then keeps an edit made during drain', async () => {
  await setupBoard();
  const source = await watchSourceCopy();
  const pidFile = path.join(harness.root, 'rpc.pid');
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    source.start({ ...options, TEST_STUBBORN_PID: pidFile }),
  );
  const old = await watchHealth();
  const terminal = extension();
  try {
    await fs.unlink(worker.options.TEST_RPC_GATE);
    await worker.configureCommands({ holdPrompt: true, holdControls: true, pending: 1 });
    await send('lobby', '/open work hold run');
    await source.title('queued');
    const stays = async () => {
      await delay(475);
      expect(await watchHealth()).toEqual(old);
    };
    await stays(); // Worker hasn't answered startup get_state.
    await fs.writeFile(worker.options.TEST_RPC_GATE, 'ready');
    await waitFor(
      async () => (await worker.commands()).some((c) => c.type === 'prompt'),
      'queued prompt',
    );
    await stays(); // The prompt still has no reply.
    await worker.releaseReply('prompt');
    await waitFor(async () => (await state('work'))?.status === 'thinking...', 'busy RPC worker');
    await stays();
    await send('work', '/stop');
    await waitFor(async () => (await state('work'))?.status === 'idle', 'settled RPC worker');
    await stays(); // Local idle is not enough while live get_state reports a queue.
    terminal.hasPendingMessages.mockReturnValue(true);
    await terminal.command('desk');
    await worker.configureCommands({ holdControls: true });
    const compact = control('work', 'compact');
    await waitFor(
      async () => (await worker.commands()).some((c) => c.type === 'compact'),
      'pending compact',
    );
    terminal.hasPendingMessages.mockReturnValue(false);
    await stays();
    terminal.hasPendingMessages.mockReturnValue(true);
    await worker.releaseReply('compact');
    expect(await compact).toEqual({ ok: true });
    await stays(); // The attachment's terminal queue is invisible to its cached board status.

    const { ended } = await watchDisconnect();
    terminal.hasPendingMessages.mockReturnValue(false);
    expect(await ended).toContain(': connected');
    await expect(watchHealth()).rejects.toThrow();
    await source.title('edited during drain');
    await expectNewWatchBoard(old, 'edited during drain');
    expect(await state('work')).toMatchObject({ status: 'offline', online: false });
    expect(await state('desk')).toMatchObject({ status: 'detached', online: false });
    expect(await worker.workerStarts()).toHaveLength(1);
    await worker.start('work');
    expect((await worker.commands()).filter((c) => c.type === 'prompt')).toHaveLength(1);
    await terminal.command('desk');
    expect(await state('desk')).toMatchObject({ online: true });
  } finally {
    await watchOwner(true).catch(() => false);
  }
}, 14000);

test('the existing host stop cancels a reload queued behind a busy worker', async () => {
  await setupBoard();
  const source = await watchSourceCopy();
  const worker = await startControlWorker(undefined, undefined, false, source.start);
  try {
    await worker.start('work');
    await send('work', 'hold run');
    await waitFor(async () => (await state('work'))?.status === 'thinking...', 'busy RPC worker');
    const old = await watchHealth();
    await source.title('queued before stop');
    await delay(650);
    expect(await watchHealth()).toEqual(old);
    const stopped = await harness.fetchBoard(`${harness.url}/api/host/stop`, {
      method: 'POST',
      headers: { 'X-Troutline-Host-Stop': old.troutlineHostStop },
    });
    expect(await stopped.json()).toEqual({ stopped: old.troutlineHostStop });
    expect(await worker.board.closed).toBe(0);
    expect(await watchOwner()).toBe(false);
    await expect(watchHealth()).rejects.toThrow();
  } finally {
    await watchOwner(true).catch(() => false);
  }
}, 8000);

test('host stop acknowledges only after a loading standby and watch lock are gone', async () => {
  await setupBoard();
  const source = await watchSourceCopy();
  const owner = await source.start();
  const health = await watchHealth();
  const { socketPath } = JSON.parse(
    await fs.readFile(path.join(watchDir(), 'hot-reload.json'), 'utf8'),
  );
  const importing = path.join(harness.root, 'importing');
  const release = path.join(harness.root, 'release-import');
  try {
    const good = await fs.readFile(path.join(source.dir, 'board-location.mjs'), 'utf8');
    await source.replace(
      'board-location.mjs',
      `${good}
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
writeFileSync(${JSON.stringify(importing)}, '1');
while (!existsSync(${JSON.stringify(release)})) await sleep(15);
`,
    );
    await waitFor(() => fs.stat(importing).catch(() => undefined), 'standby in module import');
    let acknowledged = false;
    const httpStop = harness
      .fetchBoard(`${harness.url}/api/host/stop`, {
        method: 'POST',
        headers: { 'X-Troutline-Host-Stop': health.troutlineHostStop },
        signal: AbortSignal.timeout(8000),
      })
      .then(async (res) => {
        const receipt = await res.json();
        acknowledged = true;
        return receipt;
      });
    void httpStop.catch(() => {});
    await waitFor(
      async () => !(await watchHealth().catch(() => undefined)),
      'old listeners closed',
    );
    const socketStop = watchOwner(true);
    void socketStop.catch(() => {});
    await delay(200);
    expect(acknowledged).toBe(false);

    await fs.writeFile(release, '1');
    expect(await httpStop).toEqual({ stopped: health.troutlineHostStop });
    closeSync(acquireBoardLock(watchDir()));
    closeSync(acquireBoardLock(watchDir(), 'hot-reload.lock'));
    await expect(fs.stat(path.dirname(socketPath))).rejects.toMatchObject({ code: 'ENOENT' });
    const restarted = await source.start();
    expect(await socketStop).toBe(true);
    expect((await watchHealth()).troutlineHostStop).not.toBe(health.troutlineHostStop);
    expect(await owner.closed).toBe(0);
    expect(await watchOwner(true)).toBe(true);
    expect(await restarted.closed).toBe(0);
  } finally {
    await fs.writeFile(release, '1');
    await watchOwner(true).catch(() => false);
  }
}, 12000);

test.each(['SIGTERM', 'stalled board'] as const)(
  'watch stop confirms only a drained board: %s',
  async (mode) => {
    await setupBoard();
    const source = await watchSourceCopy();
    const release = path.join(harness.root, 'release-worker');
    const worker = await startControlWorker(undefined, undefined, false, (options) =>
      source.start({ ...options, TEST_RPC_CRASH_GATE: release }),
    );
    let boardPid: number | undefined;
    let workerPid: number | undefined;
    try {
      await worker.start('work');
      boardPid = Number(await fs.readFile(harness.env.TEST_BOARD_PID, 'utf8'));
      workerPid = (await worker.workerStarts())[0].pid;
      if (mode === 'SIGTERM') {
        worker.board.child.kill('SIGTERM');
        expect(await worker.board.closed).toBe(0);
        expect(alive(workerPid!)).toBe(false);
        closeSync(acquireBoardLock(watchDir()));
      } else {
        process.kill(boardPid, 'SIGSTOP');
        const terminal = extension();
        await terminal.command('stop');
        expect(terminal.ui.notify).toHaveBeenLastCalledWith(
          expect.stringContaining('Hot reload shutdown was not confirmed'),
          'error',
        );
        expect(await worker.board.closed).toBe(1);
        expect(alive(workerPid!)).toBe(true);
        expect(() => closeSync(acquireBoardLock(watchDir()))).toThrow(/store is already in use/);
      }
      expect(alive(boardPid)).toBe(false);
      expect(await watchOwner()).toBe(false);
      closeSync(acquireBoardLock(watchDir(), 'hot-reload.lock'));
      await expect(watchHealth()).rejects.toThrow();
    } finally {
      await fs.writeFile(release, '1');
      if (boardPid && alive(boardPid)) process.kill(boardPid, 'SIGCONT');
      await watchOwner(true).catch(() => false);
      if (workerPid) await waitFor(() => !alive(workerPid!), 'fixture worker exit');
      closeSync(acquireBoardLock(watchDir()));
    }
  },
  12000,
);

test.each(['stop', 'foreign listener', 'replaced store'] as const)(
  'watch handoff with no listener: %s',
  async (action) => {
    await setupBoard();
    const source = await watchSourceCopy();
    const worker = await startControlWorker(undefined, undefined, false, (options) =>
      source.start({ ...options, TEST_STUBBORN_PID: path.join(harness.root, 'rpc.pid') }),
    );
    try {
      const old = await watchHealth();
      await worker.start('work');
      const { ended } = await watchDisconnect();
      await source.title('queued');
      expect(await ended).toContain(': connected');
      await expect(watchHealth()).rejects.toThrow();
      expect(await watchOwner()).toBe(true);
      if (action === 'foreign listener') {
        const mutations: string[] = [];
        const foreign = http.createServer((req, res) => {
          if (req.method !== 'GET') mutations.push(req.url!);
          res.end('foreign');
        });
        foreign.listen(harness.port, '127.0.0.1');
        await once(foreign, 'listening');
        try {
          await waitFor(
            () => worker.board.stderr().includes('EADDRINUSE'),
            'failed replacement bind',
          );
          expect(mutations).toEqual([]);
        } finally {
          await new Promise<void>((resolve) => foreign.close(() => resolve()));
        }
      } else if (action === 'replaced store') {
        const displaced = path.join(harness.root, 'displaced-store');
        await fs.rename(watchDir(), displaced);
        await fs.mkdir(watchDir());
        try {
          await waitFor(
            () => worker.board.stderr().includes('hot reload store changed'),
            'unexpected store',
          );
          expect(await fs.readdir(watchDir())).toEqual([]);
        } finally {
          await fs.rmdir(watchDir());
          await fs.rename(displaced, watchDir());
        }
      }
      if (action !== 'stop') {
        await delay(600);
        await expect(watchHealth()).rejects.toThrow();
        expect(await watchOwner()).toBe(true);
        await source.title('recovered');
        await expectNewWatchBoard(old, 'recovered');
        // Fail a later candidate during startup rather than import and stop with no HTTP board.
        const original = await fs.readFile(path.join(source.dir, 'board.mjs'), 'utf8');
        const failing = original.replace(
          '  if (managed) physicalDir = openStore(expectedStoreId);',
          "  if (managed) throw new Error('fixture startup failure');\n$&",
        );
        expect(failing !== original, 'managed startup injection did not match').toBe(true);
        await source.replace('board.mjs', failing);
        await waitFor(
          () => worker.board.stderr().includes('fixture startup failure'),
          'failed replacement startup',
        );
        await expect(watchHealth()).rejects.toThrow();
      }
      // This edit must not resurrect either an in-flight or a failed replacement.
      await source.title('must not start');
      const terminal = extension();
      await terminal.command('stop');
      expect(terminal.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Stopped'),
        'info',
      );
      expect(await worker.board.closed).toBe(0);
      expect(await watchOwner()).toBe(false);
      await expect(watchHealth()).rejects.toThrow();
      closeSync(acquireBoardLock(watchDir()));
    } finally {
      await watchOwner(true).catch(() => false);
    }
  },
  12000,
);
