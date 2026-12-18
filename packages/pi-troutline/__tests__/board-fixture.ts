import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, vi } from 'vitest';
import troutline from '../extensions/troutline/index.ts';
import { type SessionReadout } from '../server/control-protocol.mjs';
import { rpcLauncher, setup, waitFor } from './harness.mjs';

// Tests in a file run serially. Vitest isolates this binding between files.
export let harness: Awaited<ReturnType<typeof setup>>;

export async function setupBoard(script?: string) {
  harness = await setup(script);
}

// The unpacked 1.2 dev module has an unstamped VERSION. The real installed
// host export is covered by the packed smoke.
vi.mock('@earendil-works/pi-coding-agent', () => ({ VERSION: '1.2.0' }));

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await harness?.cleanup();
});

export const cliScript = fileURLToPath(new URL('../server/cli.mjs', import.meta.url));

export const fixture = fileURLToPath(new URL('./rpc-fixture.mjs', import.meta.url));

export const messages = (channel: string) => harness.request(`/api/messages?channel=${channel}`);

export async function state(name: string) {
  const list = (await harness.request('/api/channels')) as {
    name: string;
    status: string;
    online: boolean;
    controlView: string | null;
    sessionSettings: boolean;
    generation?: string | null;
    conversationId?: string;
    slashNames: string[];
    readout: SessionReadout | null;
    startup?: { id: string; nick: string; elapsedMs: number };
    queuedPromptIds?: string[];
    waiting?: boolean;
    uiRevision?: number;
    newSessionWait?: number;
  }[];
  return list.find((c) => c.name === name);
}

export const send = (channel: string, text: string, view?: string | null) =>
  harness.request('/api/send', { channel, text, view });

export function reopenWorker(channel: string, prompt = '') {
  return waitFor(async () => {
    const result = (await send('lobby', `/open ${channel} ${prompt}`)) as { switchTo?: string };
    return result.switchTo === channel;
  }, `${channel} can reopen`);
}

export async function control(
  channel: string,
  action: string,
  args: Record<string, unknown> = {},
  signal = AbortSignal.timeout(7000),
) {
  const view = (await state(channel))?.controlView;
  const res = await harness.fetchBoard(`${harness.url}/api/control`, {
    method: 'POST',
    body: JSON.stringify({ channel, view, action, ...args }),
    signal,
    headers: { 'Content-Type': 'application/json' },
  });
  return res.json() as Promise<{ ok: boolean; error?: string }>;
}

export function extension(
  getSettings?: () => unknown,
  overrides: NodeJS.ProcessEnv = {},
  cwd = harness.cwd,
) {
  for (const [key, value] of Object.entries({ ...harness.env, ...overrides }))
    vi.stubEnv(key, value);
  vi.stubEnv('PI_TROUTLINE_SCRIPT', overrides['PI_TROUTLINE_SCRIPT']);
  vi.stubGlobal('fetch', harness.fetchBoard);
  const registerCommand = vi.fn<ExtensionAPI['registerCommand']>();
  const on = vi.fn();
  const sendUserMessage = vi.fn();
  const abort = vi.fn();
  const isIdle = vi.fn(() => true);
  const hasPendingMessages = vi.fn(() => false);
  const getThinkingLevel = vi.fn(() => 'off');
  const getModel = vi.fn<() => { provider: string; id: string; baseUrl?: string } | undefined>();
  const getContextUsage = vi.fn<ExtensionCommandContext['getContextUsage']>();
  const setThinkingLevel = vi.fn();
  const setSessionName = vi.fn();
  const find = vi.fn();
  const setModel = vi.fn();
  const compact = vi.fn<ExtensionCommandContext['compact']>();
  troutline({
    registerCommand,
    on,
    sendUserMessage,
    setSessionName,
    setThinkingLevel,
    getThinkingLevel,
    setModel,
    getSettings,
  } as unknown as ExtensionAPI);
  expect(registerCommand.mock.calls.map(([name]) => name)).toEqual(['troutline']);
  const handler = registerCommand.mock.calls[0]![1].handler;
  const ui = { notify: vi.fn(), setStatus: vi.fn() };
  const ctx = {
    cwd,
    mode: 'tui',
    ui,
    isIdle,
    abort,
    compact,
    getContextUsage,
    modelRegistry: { find },
    get model() {
      return getModel();
    },
    hasPendingMessages,
  } as unknown as ExtensionCommandContext;
  const emit = (event: string, payload?: unknown) =>
    on.mock.calls.find(([name]) => name === event)![1](payload, ctx);
  return {
    command: (args: string) => handler(args, ctx),
    ui,
    emit,
    sendUserMessage,
    abort,
    isIdle,
    hasPendingMessages,
    compact,
    find,
    setModel,
    setSessionName,
    setThinkingLevel,
    getThinkingLevel,
    getModel,
    getContextUsage,
  };
}

export const lan = '192.0.2.25';

export async function registrations() {
  const log = await fs.readFile(harness.env.TEST_BONJOUR_LOG, 'utf8');
  return log
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { args: string[]; pid?: number });
}

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

export async function expectNoBonjour() {
  await expect(fs.stat(harness.env.TEST_BONJOUR_LOG)).rejects.toMatchObject({ code: 'ENOENT' });
}

export async function startupFailures(channel: string) {
  const log = (await messages(channel)) as { kind: string; text: string }[];
  return log.filter((m) => m.kind === 'system' && m.text.includes('failed to start:'));
}

export async function workerStarts(file: string) {
  return (await fs.readFile(file, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { pid: number; cwd: string; session: string });
}

export function startupAndActions(records: { type: string; id?: string }[], ...omit: string[]) {
  return records
    .filter(
      ({ type, id }) => !omit.includes(type) && (type !== 'get_state' || id === 'troutline-ready'),
    )
    .map(({ type }) => type);
}

export async function startControlWorker(
  version?: string,
  probes?: string[],
  usePath = false,
  startBoard = harness.startBoard,
) {
  const exe = path.join(harness.root, usePath ? 'pi' : 'worker');
  const gate = path.join(harness.root, 'gate');
  const wire = path.join(harness.root, 'wire');
  const starts = path.join(harness.root, 'starts');
  await fs.symlink(rpcLauncher, exe);
  await fs.writeFile(gate, 'ready');
  await Promise.all([fs.writeFile(wire, ''), fs.writeFile(starts, '')]);
  const options = {
    PI_TROUTLINE_PI: usePath ? undefined : exe,
    PATH: usePath ? '..:/usr/bin:/bin' : harness.env.PATH,
    TEST_RPC_GATE: gate,
    TEST_RPC_WIRE: wire,
    TEST_RPC_VERSION: version,
    TEST_RPC_PROBES: probes?.join(','),
    TEST_RPC_STARTS: starts,
    TEST_FAIL_SELECTION_RENAME: path.join(harness.root, 'fail-rename'),
  };
  const board = await startBoard(options);
  const start = async (name: string) => {
    await reopenWorker(name);
    await waitFor(async () => (await state(name))?.controlView, `${name} ready`);
  };
  const records = async (file: string) =>
    (await fs.readFile(file, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const trace = () => records(wire);
  const probeStarts = async () => (await trace()).filter(({ type }) => type === 'probe-start');
  const workerStarts = () => records(starts);
  return {
    exe,
    board,
    options,
    start,
    trace,
    probeStarts,
    workerStarts,
    commands: async () => (await trace()).filter(({ type }) => !type.startsWith('probe-')),
    async reap() {
      const starts = [...(await probeStarts()), ...(await workerStarts())];
      for (const { pid } of starts) await waitFor(() => !alive(pid), 'fixture exit');
    },
    async configureCommands(config: object) {
      const file = `${gate}.commands`;
      await fs.writeFile(`${file}.tmp`, JSON.stringify(config));
      await fs.rename(`${file}.tmp`, file);
    },
    releaseReply: (marker = 'reply') => fs.writeFile(`${gate}.${marker}`, ''),
  };
}

export const startClockedBoard = (options = {}) =>
  harness.startBoard({ ...options, TEST_RPC_DEADLINE_CLOCK: '1' });

export const tickBoard = (ms: number) => harness.request(`/__test/tick/${ms}`);

export type SharedMember = {
  id: string;
  nick: string;
  status: string;
  online: boolean;
  targetToken: string;
  conversationId?: string;
  generation: string | null;
  busy: boolean;
  waiting: boolean;
  controlView: string | null;
  sessionCommands: boolean;
  sessionSettings: boolean;
  uiRevision: number;
  readout: SessionReadout | null;
};

export type SharedRoom = {
  name: string;
  roomId: string;
  revision: number;
  defaultMemberId: string;
  closed: boolean;
  members: SharedMember[];
};

export async function sharedRoom(name: string) {
  return ((await harness.request('/api/channels')) as SharedRoom[]).find((c) => c.name === name)!;
}

export function fenced(room: SharedRoom, nick?: string) {
  const m = room.members.find((m) => m.nick === nick);
  return {
    roomId: room.roomId,
    revision: room.revision,
    ...(m && { memberId: m.id, targetToken: m.targetToken }),
  };
}

export const roomSend = (room: SharedRoom, text: string, nick?: string, extra = {}) =>
  harness.request('/api/send', { channel: room.name, text, ...fenced(room, nick), ...extra });

export async function enroll(
  worker: Awaited<ReturnType<typeof startControlWorker>>,
  name: string,
  sessionCommandsFor?: string,
): Promise<SharedRoom> {
  await worker.start(name);
  const old = (await state(name))!;
  expect(
    await harness.request('/api/send', {
      channel: name,
      text: '/invite Review',
      view: old.controlView,
      generation: old.generation,
    }),
  ).toEqual({ ok: true });
  return waitFor(
    async () => {
      const room = await sharedRoom(name);
      return (
        room.members.every((m) => m.online) &&
        (sessionCommandsFor === undefined ||
          room.members.some((m) => m.nick === sessionCommandsFor && m.sessionCommands)) &&
        room
      );
    },
    sessionCommandsFor === undefined
      ? 'both Pi processes ready'
      : `both Pi processes ready and ${sessionCommandsFor} supports session commands`,
  );
}

export async function stopRoomMembers(room: SharedRoom) {
  for (const { nick } of room.members) {
    expect(await roomSend(room, `/kill --nick ${nick}`, nick)).toEqual({ ok: true });
  }
  return waitFor(async () => {
    const current = await sharedRoom(room.name);
    return current.members.every((m) => m.status === 'offline') && current;
  }, `${room.name} members exited`);
}

export async function submitFresh(view: string | null, generation?: string | null) {
  return (
    await harness.fetchBoard(`${harness.url}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ channel: 'work', text: '/new', view, generation }),
    })
  ).json() as Promise<{ ok: boolean; generation?: string; error?: string }>;
}

export const uiRecord = (id: string, method: string, fields: object = {}) => ({
  type: 'extension_ui_request',
  id,
  method,
  ...fields,
});

export async function emitWorkerUi(gate: string, ...events: object[]) {
  await fs.writeFile(`${gate}.ui.tmp`, JSON.stringify(events));
  await fs.rename(`${gate}.ui.tmp`, `${gate}.ui`);
  await waitFor(async () => !(await fs.stat(`${gate}.ui`).catch(() => null)), 'fixture sent UI');
}

export async function startUiWorker(startBoard = harness.startBoard) {
  return startControlWorker('1.9.0', undefined, false, (env) =>
    startBoard({ ...env, TEST_RPC_UI: '1' }),
  );
}

export type ChoiceReply = {
  ok: boolean;
  choices: { value: string; label: string }[];
  error?: string;
  generation?: string;
};

export const privateCommand = (
  channel: Pick<
    NonNullable<Awaited<ReturnType<typeof state>>>,
    'name' | 'controlView' | 'generation'
  >,
  text: string,
  choice?: string,
) =>
  harness.request('/api/send', {
    channel: channel.name,
    view: channel.controlView,
    generation: channel.generation,
    text,
    choice,
  });

export async function chatEchoes(channel: string, text: string, author = 'rob') {
  const log = (await messages(channel)) as { kind: string; author: string; text: string }[];
  return log.filter(
    (entry) => entry.kind === 'chat' && entry.author === author && entry.text === text,
  );
}

export const registered = (name: string) => ({ source: 'extension', name });

type SettingsReply = {
  ok: boolean;
  error?: string;
  choices?: { value: string; label: string; current: boolean }[];
};

export async function pickSettings(
  body: { channel: string; text: string; [key: string]: unknown },
  options: Parameters<typeof harness.fetchBoard>[1] = {},
) {
  const reply = await harness.fetchBoard(`${harness.url}/api/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: harness.url },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
    ...options,
  });
  return { status: reply.status, data: (await reply.json()) as SettingsReply };
}

export async function humanPromptIds(text: string) {
  const rows = (await messages('work')) as {
    id: string;
    kind: string;
    author: string;
    text: string;
  }[];
  return rows
    .filter((row) => row.kind === 'chat' && row.author === 'rob' && row.text === text)
    .map(({ id }) => id);
}

export async function emitMemberEvents(pid: number, ...events: object[]) {
  const file = path.join(harness.root, `gate.ui-${pid}`);
  await fs.writeFile(file + '.tmp', JSON.stringify(events));
  await fs.rename(file + '.tmp', file);
}
