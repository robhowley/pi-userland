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
  const emit = (event: string, payload?: unknown) =>
    on.mock.calls.find(([name]) => name === event)![1](payload, ctx);
  return { command: (args: string) => handler(args, ctx), ui, emit, sendUserMessage, abort };
}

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

test('/mirc reports a board bind failure, then starts, attaches and detaches on retry', async () => {
  harness = await setup();
  const { command, ui, emit, sendUserMessage } = extension();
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
  await emit('input', { source: 'interactive', text: 'terminal echo' });
  expect(await messages('project')).toContainEqual(
    expect.objectContaining({ author: 'rob', text: 'terminal echo', fromTerminal: true }),
  );
  await emit('agent_start');
  expect(await state('project')).toMatchObject({ status: 'thinking...', busy: true, online: true });
  await emit('agent_settled');
  expect(await state('project')).toMatchObject({ status: 'idle', busy: false, online: true });
  await send('project', 'from browser');
  await waitFor(() => sendUserMessage.mock.calls.length, 'browser input forwarded');
  expect(sendUserMessage.mock.calls).toEqual([['from browser', undefined]]);
  await command('detach');
  expect(await state('project')).toMatchObject({ status: 'detached', online: false });
  expect(ui.notify).toHaveBeenLastCalledWith('Detached from #project', 'info');
  await command('Desk');
  expect(await state('desk')).toMatchObject({ type: 'attached', online: true });
  await emit('session_shutdown');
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
  await send('lobby', '/new work initial worker prompt');
  try {
    await waitFor(
      async () =>
        JSON.stringify(await messages('work')).includes('fixture received: initial worker prompt'),
      'worker replies to the /new prompt',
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
    expect(commands.map(({ type }) => type)).toEqual(['get_state', 'prompt', 'prompt']);
  } finally {
    await command('detach');
    await send('work', '/kill');
  }
});

test('a second terminal cannot take a live channel and can reuse it after owner detach', async () => {
  harness = await setup();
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
    expect(other.ui.setStatus).toHaveBeenLastCalledWith('mirc', 'IRC #desk');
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
  harness = await setup();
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
    expect(old.ui.setStatus).toHaveBeenLastCalledWith('mirc', 'IRC #desk');
    await send('lobby', '/kill desk');
    await replacement.command('Desk');
    expect(await state('desk')).toMatchObject({ status: 'idle', online: true });
    expect(old.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining('Closed #desk'), 'info');

    await old.emit('input', { source: 'interactive', text: 'old terminal echo' });
    await old.emit('agent_start');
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
  harness = await setup();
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
    expect(terminal.ui.setStatus).toHaveBeenLastCalledWith('mirc', 'IRC #desk');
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
  harness = await setup();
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
    expect(replacement.ui.setStatus).toHaveBeenLastCalledWith('mirc', 'IRC #desk');
    expect(old.ui.setStatus).toHaveBeenLastCalledWith('mirc', 'IRC #desk');

    oldStream.release();
    await waitFor(
      () => old.ui.notify.mock.calls.some(([text]) => text.includes('Closed #desk')),
      'the killed terminal processes close',
    );
    expect(old.ui.setStatus).toHaveBeenLastCalledWith('mirc', undefined);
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

test('a local reattach supersedes a prompt whose board confirmation is in flight', async () => {
  harness = await setup();
  await harness.startBoard();
  const terminal = extension();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let confirmation: Response | undefined;
  vi.stubGlobal('fetch', async (...args: Parameters<typeof harness.fetchBoard>) => {
    const res = await harness.fetchBoard(...args);
    if (args[1]?.method === 'HEAD' && !confirmation) {
      confirmation = res;
      await held;
    }
    return res;
  });
  try {
    await terminal.command('Desk');
    await send('desk', 'confirmed before local reattach');
    const res = await waitFor(() => confirmation, 'board confirms the old stream');
    expect(res.status).toBe(200);
    await terminal.command('Desk');
    expect(terminal.ui.setStatus).toHaveBeenLastCalledWith('mirc', 'IRC #desk');
    release();

    await send('desk', 'for the new local attachment');
    await waitFor(() => terminal.sendUserMessage.mock.calls.length, 'new local prompt');
    expect(terminal.sendUserMessage.mock.calls).toEqual([
      ['for the new local attachment', undefined],
    ]);
  } finally {
    release();
    await terminal.command('detach');
  }
});

test('an abandoned reservation expires without disturbing a live replacement', async () => {
  harness = await setup();
  await harness.startBoard();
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
    await waitFor(
      async () => (await state('desk'))?.status === 'detached',
      'abandoned reservation to be released',
      5000,
    );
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
  harness = await setup();
  await harness.startBoard();
  const { channel, attachmentId } = (await harness.request('/api/attach', { channel: 'desk' })) as {
    channel: string;
    attachmentId: string;
  };
  await send('desk', 'before stream selection');
  expect(await send('lobby', '/new desk before stream via command')).toMatchObject({
    switchTo: 'desk',
  });
  await send('desk', '/stop');
  await harness.request('/api/detach', { channel, attachmentId });
  await send('desk', 'while detached');
  const log = (await messages('desk')) as { kind: string; text: string }[];
  expect(log.filter(({ kind }) => kind === 'chat')).toEqual([]);
  const system = log.filter(({ kind }) => kind === 'system').map(({ text }) => text);
  expect(system.filter((text) => text.includes('Prompt not sent'))).toHaveLength(3);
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

test('losing the selected stream frees the channel for the next terminal', async () => {
  harness = await setup();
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
    expect(next.ui.setStatus).toHaveBeenLastCalledWith('mirc', 'IRC #desk');
    expect(await state('desk')).toMatchObject({ status: 'idle', online: true });
  } finally {
    await next.command('detach');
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
