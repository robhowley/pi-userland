import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, test, vi } from 'vitest';
import mirc from '../extensions/mirc/index.ts';
import { identityHeader } from './board-fetch.cjs';
import { setup, waitFor } from './harness.mjs';

let harness: Awaited<ReturnType<typeof setup>>;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await harness?.cleanup();
});

const fixture = fileURLToPath(new URL('./rpc-fixture.mjs', import.meta.url));
const messages = (channel: string) => harness.request(`/api/messages?channel=${channel}`);
async function state(name: string) {
  const list = (await harness.request('/api/channels')) as { name: string; status: string }[];
  return list.find((c) => c.name === name);
}
const send = (channel: string, text: string) => harness.request('/api/send', { channel, text });

function extension() {
  for (const [key, value] of Object.entries(harness.env)) vi.stubEnv(key, value);
  vi.stubEnv('PI_BOARD_SCRIPT', undefined);
  vi.stubGlobal('fetch', harness.fetchBoard);
  const registerCommand = vi.fn<ExtensionAPI['registerCommand']>();
  const on = vi.fn();
  const sendUserMessage = vi.fn();
  const abort = vi.fn();
  mirc({ registerCommand, on, sendUserMessage } as unknown as ExtensionAPI);
  expect(registerCommand.mock.calls.map(([name]) => name)).toEqual(['mirc']);
  const handler = registerCommand.mock.calls[0]![1].handler;
  const ui = { notify: vi.fn(), setStatus: vi.fn() };
  const ctx = {
    cwd: harness.cwd,
    ui,
    isIdle: () => true,
    abort,
  } as unknown as ExtensionCommandContext;
  return { command: (args: string) => handler(args, ctx), ui, on, sendUserMessage, abort };
}

test('/mirc reports a board bind failure, then starts, attaches and detaches on retry', async () => {
  harness = await setup();
  const { command, ui, on, sendUserMessage } = extension();
  await command('help');
  expect(ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('/mirc detach'), 'info');
  expect(await fs.stat(harness.env.TEST_BOARD_PID).catch(() => undefined)).toBeUndefined();
  await command('Desk');
  expect(ui.notify).toHaveBeenLastCalledWith(
    expect.stringMatching(/mPiRC board did not start.*EADDRINUSE.*retry \/mirc/s),
    'error',
  );
  await harness.releasePort();
  await command('');
  expect(ui.notify).toHaveBeenLastCalledWith(
    expect.stringContaining('Attached to #project'),
    'info',
  );
  expect(await state('project')).toMatchObject({ type: 'attached', status: 'idle', online: true });
  await harness.request('/api/bridge', {
    channel: 'project',
    author: 'rob',
    message: 'terminal echo',
  });
  await send('project', 'from browser');
  await waitFor(() => sendUserMessage.mock.calls.length, 'browser input forwarded');
  expect(sendUserMessage.mock.calls).toEqual([['from browser', undefined]]);
  await command('detach');
  expect(await state('project')).toMatchObject({ status: 'detached', online: false });
  expect(ui.notify).toHaveBeenLastCalledWith('Detached from #project', 'info');
  await command('Desk');
  expect(await state('desk')).toMatchObject({ type: 'attached', online: true });
  const [shutdown] = on.mock.calls.find(([event]) => event === 'session_shutdown')!.slice(1);
  await shutdown();
  expect(await state('desk')).toMatchObject({ status: 'detached', online: false });
});

test('/mirc cannot replace the lobby or a running RPC worker', async () => {
  harness = await setup();
  const exe = path.join(harness.root, 'worker');
  const wire = path.join(harness.root, 'wire');
  const gate = path.join(harness.root, 'gate');
  await fs.writeFile(exe, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
    mode: 0o755,
  });
  await fs.writeFile(gate, 'ready');
  await harness.startBoard({ PI_BOARD_PI: exe, TEST_RPC_WIRE: wire, TEST_RPC_GATE: gate });
  const { command, ui } = extension();
  await send('lobby', '/new work');
  try {
    await waitFor(async () => (await state('work'))?.status === 'idle', 'worker ready');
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
    expect(commands.map(({ type }) => type)).toEqual(['get_state', 'prompt']);
  } finally {
    await command('detach');
    await send('work', '/kill');
  }
});

test('/kill clears the old attachment without detaching or prompting through its replacement', async () => {
  harness = await setup();
  await harness.startBoard();
  const requests = vi.spyOn(harness, 'fetchBoard');
  const old = extension();
  const replacement = extension();
  try {
    await old.command('Desk');
    await send('desk', '/stop');
    await waitFor(() => old.abort.mock.calls.length, 'abort delivered');
    expect(old.ui.setStatus).toHaveBeenLastCalledWith('mirc', 'IRC #desk');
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
    expect(old.ui.setStatus).toHaveBeenLastCalledWith('mirc', undefined);
    const [, shutdown] = old.on.mock.calls.find(([event]) => event === 'session_shutdown')!;
    await shutdown();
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
  harness = await setup();
  await fs.mkdir(harness.env.PI_BOARD_DIR);
  await fs.writeFile(
    path.join(harness.env.PI_BOARD_DIR, 'meta.json'),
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

test('a healthy foreign listener cannot receive test or /mirc mutations', async () => {
  harness = await setup();
  await harness.releasePort();
  const mutations: string[] = [];
  let advertiseIdentity = false;
  const foreign = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/api/health')
      mutations.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Connection', 'close');
    if (advertiseIdentity) res.setHeader(identityHeader, harness.env.TEST_BOARD_TOKEN);
    res.end(JSON.stringify({ ok: true, channel: 'desk' }));
  });
  foreign.listen(harness.port, '127.0.0.1');
  await once(foreign, 'listening');
  try {
    await expect(send('lobby', '/new unsafe')).rejects.toThrow('foreign responder');
    const { command, ui } = extension();
    await command('Desk');
    expect(ui.notify).toHaveBeenLastCalledWith(
      expect.stringMatching(/EADDRINUSE.*retry \/mirc/s),
      'error',
    );
    // Even a matching probe must not permit a mutation over a replacement connection.
    advertiseIdentity = true;
    await expect(send('lobby', '/new unsafe')).rejects.toThrow(
      'verified test board connection closed',
    );
    expect(mutations).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => foreign.close(() => resolve()));
  }
});

test.each(['missing executable', 'exit before handshake', 'RPC rejected'] as const)(
  'worker stays offline after %s and can recover on the same board',
  async (failure) => {
    harness = await setup();
    const exe = path.join(harness.root, 'worker');
    const wire = path.join(harness.root, 'wire');
    const gate = path.join(harness.root, 'gate');
    const fixtureScript = `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`;
    const install = (content = fixtureScript) => fs.writeFile(exe, content, { mode: 0o755 });
    if (failure === 'exit before handshake')
      await install('#!/bin/sh\necho "fixture startup diagnostic" >&2\nexit 127\n');
    if (failure === 'RPC rejected') {
      await install();
      await fs.writeFile(gate, 'reject');
    }
    await harness.startBoard({ PI_BOARD_PI: exe, TEST_RPC_WIRE: wire, TEST_RPC_GATE: gate });
    expect(await send('lobby', '/new work unsent')).toMatchObject({ switchTo: 'work' });
    await waitFor(
      async () => (await state('work'))?.status === 'startup failed',
      'startup failure',
    );
    expect(await state('work')).toMatchObject({ online: false });
    const failed = JSON.stringify(await messages('work'));
    expect(failed).not.toContain('has joined');
    expect(failed).toContain('Queued messages were not sent');
    expect(failed).toContain('send a message to retry');
    expect(failed).toContain(
      {
        'missing executable': 'ENOENT',
        'exit before handshake': 'exit 127',
        'RPC rejected': 'fixture rejected get_state',
      }[failure],
    );
    if (failure === 'exit before handshake') expect(failed).toContain('fixture startup diagnostic');
    await install();
    await fs.rm(gate, { force: true });
    await fs.rm(wire, { force: true });
    await send('work', 'resubmitted ☎');
    const hello = await waitFor(
      () => fs.readFile(wire, 'utf8').catch(() => undefined),
      'outbound get_state',
    );
    expect(JSON.parse(hello.trim())).toMatchObject({ type: 'get_state' });
    expect(await state('work')).toMatchObject({ status: 'starting...', online: false });
    expect(JSON.stringify(await messages('work'))).not.toContain('has joined');
    await fs.writeFile(gate, 'ready');
    await waitFor(
      async () =>
        JSON.stringify(await messages('work')).includes('fixture received: resubmitted ☎'),
      'fixture reply',
    );
    expect(await state('work')).toMatchObject({ online: true, status: 'idle' });
    const commands = (await fs.readFile(wire, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(commands.map((r) => r.type)).toEqual(['get_state', 'prompt']);
    expect(commands[1].message).toBe('resubmitted ☎');
    await send('work', '/kill');
  },
);

test('a live child that never answers the matching handshake times out offline', async () => {
  harness = await setup();
  const exe = path.join(harness.root, 'silent-worker');
  const wire = path.join(harness.root, 'wire');
  const gate = path.join(harness.root, 'gate');
  await fs.writeFile(exe, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
    mode: 0o755,
  });
  await harness.startBoard({ PI_BOARD_PI: exe, TEST_RPC_WIRE: wire, TEST_RPC_GATE: gate });
  await send('lobby', '/new silent');
  await waitFor(() => fs.readFile(wire, 'utf8').catch(() => undefined), 'outbound get_state');
  expect(await state('silent')).toMatchObject({ status: 'starting...', online: false });
  await waitFor(
    async () => (await state('silent'))?.status === 'startup failed',
    'handshake timeout',
    12_000,
  );
  expect(await state('silent')).toMatchObject({ online: false });
  expect(JSON.stringify(await messages('silent'))).toContain(
    'no get_state response within 10 seconds',
  );
}, 15_000);

test('/kill reaps a starting worker that ignores SIGTERM', async () => {
  harness = await setup();
  const exe = path.join(harness.root, 'stubborn-worker');
  const pidFile = path.join(harness.root, 'worker.pid');
  await fs.writeFile(exe, `#!/bin/sh\nexec '${process.execPath}' '${fixture}' "$@"\n`, {
    mode: 0o755,
  });
  await harness.startBoard({
    PI_BOARD_PI: exe,
    TEST_STUBBORN_PID: pidFile,
    TEST_RPC_WIRE: path.join(harness.root, 'wire'),
    TEST_RPC_GATE: path.join(harness.root, 'gate'),
  });
  function alive(pid: number) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw err;
    }
  }
  try {
    await send('lobby', '/new stubborn');
    const pid = Number(
      await waitFor(() => fs.readFile(pidFile, 'utf8').catch(() => undefined), 'worker PID'),
    );
    expect(await state('stubborn')).toMatchObject({ status: 'starting...', online: false });
    expect(alive(pid)).toBe(true);
    await send('stubborn', '/kill');
    await waitFor(() => !alive(pid), 'starting worker exit after /kill', 1000);
    expect(await state('stubborn')).toBeUndefined();
  } finally {
    const pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => ''));
    if (pid && alive(pid)) {
      process.kill(pid, 'SIGKILL');
      await waitFor(() => !alive(pid), 'stubborn worker cleanup', 2000);
    }
  }
});

test('default header and all skins ship with the original LAN plus loopback listener requests', async () => {
  harness = await setup();
  const lan = '192.0.2.10';
  await harness.startBoard({ TEST_LAN_IP: lan });
  expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
    `${lan}:${harness.port}\n127.0.0.1:${harness.port}\n`,
  );
  expect(await harness.request('/api/health')).toMatchObject({
    lanUrl: `http://${lan}:${harness.port}`,
  });
  const html = await (
    await harness.fetchBoard(`${harness.url}/`, { signal: AbortSignal.timeout(1000) })
  ).text();
  expect(html).toMatch(
    /<body data-theme="default">[\s\S]*<header class="startup">[\s\S]*░▒▓<\/span>mPiRC/,
  );
  expect([...html.matchAll(/<option value="([a-z]+)">/g)].map((match) => match[1])).toEqual([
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
  ]);
});
