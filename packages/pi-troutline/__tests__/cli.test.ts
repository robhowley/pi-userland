import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { HostControl } from '../server/contracts.mjs';
import { openFromCli } from '../server/host-client.mjs';
import { alive, cliScript, harness, openFrom, setupBoard } from './board-fixture.ts';
import { boardScript, waitFor } from './harness.mjs';

test.each([
  { args: ['--help'], code: 0 },
  { args: ['-h'], code: 0 },
  { args: ['--unknown'], code: 2 },
  { args: ['--hot-reload', '--portless', '--unknown'], code: 2 },
  { args: ['--help', 'project'], code: 2 },
  { args: ['--portless', '--portless'], code: 2 },
  { args: ['--portless', 'open'], code: 2 },
  { args: ['open', '--portless'], code: 2 },
  { args: ['--hot-reload', '--hot-reload'], code: 2 },
  { args: ['--hot-reload', 'open'], code: 2 },
  { args: ['open', '--hot-reload'], code: 2 },
  { args: ['open', 'project', 'extra'], code: 2 },
  { args: ['open', 'project', '--portless'], code: 2 },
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
  await expect(fs.stat(harness.env.PI_TROUTLINE_DIR)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('troutline starts in the caller directory without watching despite the old environment variable', async () => {
  await setupBoard(cliScript);
  const board = await harness.startBoard({
    PI_TROUTLINE_HOT_RELOAD: '1',
    PI_TROUTLINE_PI: path.join(harness.root, 'missing-pi'),
  });
  try {
    const c = await harness.chord();
    try {
      expect(c.board.channels.value[0]).toMatchObject({ cwd: await fs.realpath(harness.cwd) });
      for (const name of ['hot-reload.json', 'portless.sock'])
        await expect(fs.stat(path.join(harness.env.PI_TROUTLINE_DIR, name))).rejects.toMatchObject({
          code: 'ENOENT',
        });
      expect(await fs.readFile(harness.env.TEST_BOARD_PID, 'utf8')).toBe(String(board.child.pid));
    } finally {
      await c.close();
    }
  } finally {
    board.child.kill('SIGINT');
    await board.closed;
  }
  await expect(harness.fetchBoard(harness.url)).rejects.toThrow();
});

test('troutline open allocates a fresh name per literal cwd and refuses collisions', async () => {
  await setupBoard();
  await harness.configureLocalProvider();
  await harness.startBoard();
  const c = await harness.chord();
  try {
    const one = path.join(harness.root, 'Road "trip"'),
      two = path.join(harness.root, "Road 'trip'");
    await fs.mkdir(one);
    await fs.mkdir(two);
    const launch = async (cwd: string, name?: string) => {
      const cli = openFrom(cwd, { NODE_OPTIONS: '' }, name);
      return { code: await cli.closed, output: cli.stdout(), error: cli.stderr() };
    };
    for (const [cwd, name] of [
      [one, 'road-trip'],
      [two, 'road-trip-2'],
    ] as const) {
      const res = await launch(cwd);
      expect(res.code, res.error).toBe(0);
      expect(res.output).toContain('Opened #' + name + ': ' + harness.url + '/_chord/invite#');
      await waitFor(
        () => c.board.channels.value.some((r) => r.name === name && r.online && r.cwd === cwd),
        'native worker at requested cwd',
      );
    }
    const named = await launch(two, '#My--Review_1-');
    expect(named.code, named.error).toBe(0);
    expect(named.output).toContain('#my-review_1');
    const before = c.board.channels.value.map((r) => r.name);
    for (const name of [
      'MY-REVIEW_1',
      'Lobby',
      'Constructor',
      '',
      '#_hidden',
      'bad name',
      'a'.repeat(65),
    ]) {
      const refused = await launch(one, name);
      expect(refused.code, name).toBe(1);
      expect(refused.output).toBe('');
    }
    expect(c.board.channels.value.map((r) => r.name)).toEqual(before);
    const history = await c.transcript('road-trip');
    expect(history.rows.value.every((r) => r.kind === 'system')).toBe(true);
  } finally {
    await c.close();
  }
}, 15000);

test('concurrent cold CLI opens allocate two names on the winning loopback board', async () => {
  await setupBoard();
  await harness.configureLocalProvider();
  await harness.releasePort();
  const gate = path.join(harness.root, 'bind-gate'),
    long = path.join(harness.root, 'p'.repeat(80));
  await fs.mkdir(long);
  const first = harness.launch(process.execPath, [boardScript], { TEST_BIND_GATE: gate });
  first.child.stdout.resume();
  try {
    await waitFor(() => fs.stat(gate + '.waiting').catch(() => false), 'winner in bind');
    const calls = [0, 1].map((i) =>
      openFrom(long, {
        TEST_CHORD_CLIENT: '1',
        TEST_BOARD_PID: path.join(harness.root, 'candidate-' + i),
      }),
    );
    const pids = await Promise.all(
      calls.map((_, i) =>
        waitFor(
          async () =>
            Number(
              await fs.readFile(path.join(harness.root, 'candidate-' + i), 'utf8').catch(() => ''),
            ),
          'cold candidate',
        ),
      ),
    );
    await waitFor(() => pids.every((pid) => !alive(pid)), 'losing candidates exit');
    expect(calls.every((c) => c.child.exitCode === null)).toBe(true);
    await fs.writeFile(gate, '');
    await Promise.all(calls.map(async (c) => expect(await c.closed, c.stderr()).toBe(0)));
    const c = await harness.chord();
    try {
      expect(c.board.channels.value.map((r) => r.name).sort()).toEqual(
        ['lobby', 'p'.repeat(64), 'p'.repeat(62) + '-2'].sort(),
      );
    } finally {
      await c.close();
    }
    expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
      '127.0.0.1:' + harness.port + '\n',
    );
  } finally {
    await fs.writeFile(gate, '');
    first.child.kill('SIGTERM');
    await first.closed;
  }
}, 15000);

test('troutline open refuses another store on the selected port without mutating either', async () => {
  await setupBoard();
  await harness.startBoard();
  const c = await harness.chord();
  try {
    const other = path.join(harness.root, 'other');
    await fs.mkdir(other);
    const cli = openFrom(harness.cwd, { PI_TROUTLINE_DIR: other, NODE_OPTIONS: '' }, 'wrong');
    expect(await cli.closed).toBe(1);
    expect(cli.stdout()).toBe('');
    expect(await fs.readdir(other)).toEqual([]);
    expect(c.board.channels.value.map((r) => r.name)).toEqual(['lobby']);
  } finally {
    await c.close();
  }
});

test.each(['unavailable', 'cancelled', 'deadline_exceeded'])(
  'a lost Chord open receipt (%s) is not replayed',
  async (code) => {
    const open = vi.fn(async () => {
      throw Object.assign(Error('connection lost'), { code });
    });
    const client = {
      host: { get: async () => ({ open }) },
      context: () => ({}),
      browserUrl: vi.fn(),
    };
    await expect(openFromCli(client, '/cwd', 'custom')).rejects.toThrow('Check the board');
    expect(open.mock.calls).toEqual([[{ cwd: '/cwd', name: 'custom' }, {}]]);
    expect(client.browserUrl).not.toHaveBeenCalled();
  },
);
test('an unavailable host capability never dispatches an open; a missing sign-in cannot undo it', async () => {
  const refused = {
    host: {
      get: async () => {
        throw Error('No host control');
      },
    },
    context: () => ({}),
    browserUrl: vi.fn(),
  };
  await expect(openFromCli(refused, '/cwd')).rejects.toThrow('No host control');
  const open = vi.fn(async () => 'room');
  await expect(
    openFromCli(
      {
        ...refused,
        host: { get: async () => ({ open }) },
        browserUrl: async () => {
          throw Error('closed');
        },
      },
      '/cwd',
    ),
  ).rejects.toThrow('Opened #room');
  expect(open).toHaveBeenCalledOnce();
});

test('host open returns a signed loopback invitation while native startup UI is pending', async () => {
  await setupBoard();
  await harness.configureLocalProvider();
  const cwd = path.join(harness.root, 'startup-dir');
  await fs.mkdir(cwd);
  await harness.startBoard();
  const c = await harness.chord();
  try {
    const cli = openFrom(cwd, { NODE_OPTIONS: '' });
    expect(await cli.closed, cli.stderr()).toBe(0);
    expect(cli.stdout()).toContain(harness.url + '/_chord/invite#');
    await waitFor(
      () =>
        c.board.channels.value.find(
          (r) =>
            r.name === 'startup-dir' && 'waiting' in r && r.waiting && 'startup' in r && r.startup,
        ),
      'worker exposes startup UI',
    );
  } finally {
    await c.close();
  }
}, 10000);

test('host open validates paths and names before allocating a channel', async () => {
  await setupBoard();
  await harness.startBoard();
  const c = await harness.chord();
  try {
    const ref = await c.host.get(HostControl, {}, c.ctx);
    for (const cwd of ['relative', path.join(harness.root, 'missing'), 'x'.repeat(32768)])
      for (const name of [undefined, 'explicit']) {
        await expect(ref.open({ cwd, ...(name ? { name } : {}) }, c.ctx)).rejects.toThrow();
      }
    expect(c.board.channels.value.map((r) => r.name)).toEqual(['lobby']);
  } finally {
    await c.close();
  }
});

test('committed channel survives a worker startup failure and reopens in the original cwd', async () => {
  await setupBoard();
  await harness.configureLocalProvider();
  await harness.startBoard();
  const c = await harness.chord(),
    cwd = path.join(harness.root, 'Constructor');
  await fs.mkdir(cwd);
  try {
    const sessions = path.join(harness.env.PI_TROUTLINE_DIR, 'sessions');
    await fs.writeFile(sessions, 'fixture blocks session directory');
    const host = await c.host.get(HostControl, {}, c.ctx);
    expect(await host.open({ cwd }, c.ctx)).toBe('constructor-2');
    const lines = await c.transcript('constructor-2');
    await waitFor(
      () => lines.rows.value.some((r) => r.text.includes('failed to start')),
      'durable failure notice',
    );
    await fs.unlink(sessions);
    expect(await c.send({ channel: 'lobby', text: '/open constructor-2' })).toMatchObject({
      ok: true,
    });
    await waitFor(
      () =>
        c.board.channels.value.some((r) => r.name === 'constructor-2' && r.online && r.cwd === cwd),
      'native retry in committed cwd',
    );
  } finally {
    await c.close();
  }
}, 10000);
