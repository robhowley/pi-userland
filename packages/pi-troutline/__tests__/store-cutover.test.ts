import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, expect, test } from 'vitest';
import { boardStoreId } from '../server/board-location.mjs';
import { boardScript, setup, waitFor } from './harness.mjs';

const BASE = '9e8c6987df91e76be36e97e0318cf76695f9cb62';
const timestamp = '2026-01-03T12:00:00.000Z';
const packageDir = fileURLToPath(new URL('..', import.meta.url));
const piCli = path.join(
  packageDir,
  'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
);
const jsonl = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
const hash = (contents: Buffer) => createHash('sha256').update(contents).digest('hex');
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

type Harness = Awaited<ReturnType<typeof setup>>;
type Board = Awaited<ReturnType<Harness['startBoard']>>;
const harnesses: Harness[] = [];

async function newHarness(script = boardScript) {
  const harness = await setup(script);
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of harnesses.splice(0).reverse()) await harness.cleanup();
});

async function seedV0(harness: Harness) {
  const dir = harness.env.PI_TROUTLINE_DIR;
  await fs.mkdir(dir, { mode: 0o700 });
  const zetaCwd = path.join(harness.cwd, 'legacy project');
  const savedCwd = path.join(harness.cwd, 'selected project');
  for (const cwd of [zetaCwd, savedCwd]) await fs.mkdir(cwd);
  const channels = [
    { name: 'lobby', type: 'lobby', cwd: harness.cwd, topic: 'Synthetic lobby' },
    { name: 'zeta', type: 'rpc', cwd: zetaCwd, topic: 'Original primary' },
    { name: 'desk', type: 'attached', cwd: harness.cwd, topic: 'Terminal checkout' },
    { name: '_saved', type: 'rpc', cwd: savedCwd, topic: 'Selected conversation' },
    { name: 'empty', type: 'rpc', cwd: harness.cwd, topic: 'Selected but not materialized' },
  ].map((channel, i) => ({ ...channel, id: `10000000-0000-4000-8000-00000000000${i}` }));
  const meta = {
    channels: Object.fromEntries(
      channels.map((channel) => [
        channel.name,
        channel.type === 'lobby'
          ? channel
          : { ...channel, status: 'thinking...', busy: true, turnStart: 123 },
      ]),
    ),
    rpcCwds: { zeta: zetaCwd, _saved: savedCwd, retired: zetaCwd },
  };
  const work = [
    { name: 'zeta', file: 'channels/zeta.pi.jsonl', cwd: zetaCwd, generation: null },
    {
      name: '_saved',
      file: 'channels/_saved.sessions/chosen.jsonl',
      cwd: savedCwd,
      generation: '20000000-0000-4000-8000-000000000001',
    },
    {
      name: 'empty',
      file: 'channels/empty.sessions/unwritten.jsonl',
      cwd: harness.cwd,
      generation: '20000000-0000-4000-8000-000000000002',
    },
  ].map((worker, i) => ({
    ...worker,
    id: i === 2 ? null : `30000000-0000-4000-8000-00000000000${i}`,
    messages:
      i === 2 ? [] : [{ role: 'user', content: `Synthetic Pi context ${i}`, timestamp: 123 }],
  }));
  const logs = channels.map(({ name }, i) => ({
    name,
    rows: [
      {
        id: `legacy-join-${i}`,
        ts: timestamp,
        channel: name,
        kind: 'system',
        author: 'system',
        text: `@pi-${name} [pi@project] has joined #${name}`,
      },
      {
        id: `legacy-chat-${i}`,
        ts: timestamp,
        channel: name,
        kind: 'chat',
        author: `@pi-${name}`,
        text: 'Synthetic board-only history · café',
        assistant: true,
        ...(name === 'desk' ? { fromTerminal: true } : {}),
      },
    ],
  }));

  async function write(file: string, data: string) {
    const target = path.join(dir, file);
    const parent = path.dirname(target);
    await fs.mkdir(parent, { recursive: true, mode: parent.endsWith('.sessions') ? 0o700 : 0o755 });
    await fs.writeFile(target, data, { mode: 0o600 });
  }
  async function writePi(file: string, cwd: string, id: string, message: unknown) {
    await write(
      file,
      jsonl([
        { type: 'session', version: 3, id, timestamp, cwd },
        { type: 'message', id: 'ac235981', parentId: null, timestamp, message },
        {
          type: 'thinking_level_change',
          id: 'ac235982',
          parentId: 'ac235981',
          timestamp,
          thinkingLevel: 'off',
        },
      ]),
    );
  }
  await write('meta.json', `${JSON.stringify(meta, null, 2)}\n`);
  await write('board.lock', '');
  for (const log of logs) await write(`channels/${log.name}.jsonl`, jsonl(log.rows));
  for (const { file, cwd, id, messages, generation } of work) {
    if (id) await writePi(file, cwd, id, messages[0]);
    if (generation) {
      await write(
        path.join(path.dirname(file), 'active.json'),
        `${JSON.stringify({ basename: path.basename(file), cwd, generation }, null, 2)}\n`,
      );
    }
  }
  // These inactive files must not be selected, dropped from backup, or rewritten.
  for (const [name, cwd, i] of [
    ['_saved', savedCwd, 0],
    ['empty', harness.cwd, 1],
    ['retired', zetaCwd, 2],
  ] as const) {
    await writePi(`channels/${name}.pi.jsonl`, cwd, `40000000-0000-4000-8000-00000000000${i}`, {
      role: 'user',
      content: `Synthetic inactive context: ${name}`,
      timestamp: 456,
    });
  }
  return { dir, channels, meta, logs, work, write };
}

type Fixture = Awaited<ReturnType<typeof seedV0>>;

async function manifest(root: string) {
  const entries: Record<string, { type: string; mode: number; size?: number; digest?: string }> =
    {};
  async function visit(relative: string) {
    const file = path.join(root, relative);
    const stat = await fs.lstat(file);
    const mode = stat.mode & 0o777;
    if (stat.isDirectory()) {
      entries[relative] = { type: 'directory', mode };
      for (const name of await fs.readdir(file)) await visit(path.join(relative, name));
    } else if (stat.isFile()) {
      entries[relative] = {
        type: 'file',
        mode,
        size: stat.size,
        digest: hash(await fs.readFile(file)),
      };
    } else {
      throw new Error(`Unexpected fixture entry type: ${relative}`);
    }
  }
  await visit('.');
  return entries;
}

async function launchEnv(harness: Harness, dir = harness.env.PI_TROUTLINE_DIR) {
  const starts = path.join(harness.root, 'store-worker-starts.jsonl');
  const preload = path.join(harness.root, 'store-worker-offline.cjs');
  const worker = path.join(harness.root, 'store-worker');
  await fs.writeFile(
    preload,
    `const fs = require('node:fs');
const deny = () => { throw new Error('Store proof workers cannot access the network'); };
// Deny socket access even below the existing harness fetch guard.
require('node:net').Socket.prototype.connect = deny;
require('node:dgram').createSocket = deny;
fs.appendFileSync(${JSON.stringify(starts)}, JSON.stringify({
  pid: process.pid, cwd: process.cwd(), version: process.argv.includes('--version')
}) + '\\n');\n`,
  );
  await fs.writeFile(
    worker,
    `#!/bin/sh\nexec ${quote(process.execPath)} --require ${quote(preload)} ${quote(piCli)} --offline --no-extensions --no-skills --no-prompt-templates --no-themes --no-context-files "$@"\n`,
    { mode: 0o700 },
  );
  return { PI_TROUTLINE_DIR: dir, PI_TROUTLINE_PI: worker, TEST_SESSION_TRACE: '1', starts };
}

async function readJsonl<T>(file: string): Promise<T[]> {
  const text = await fs.readFile(file, 'utf8').catch((err) => {
    if (err.code !== 'ENOENT') throw err;
    return '';
  });
  return text
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

type WorkerStart = { pid: number; cwd: string; version: boolean };
type Wire = {
  pid: number;
  record: {
    id: string;
    type: string;
    command?: string;
    success?: boolean;
    data?: { sessionId?: string; sessionFile?: string; messages?: unknown[] };
  };
};

type Channel = { name: string; type: string; online: boolean; generation?: string | null };
const send = (harness: Harness, channel: string, text: string) =>
  harness.request('/api/send', { channel, text });
const messages = (harness: Harness, name: string) =>
  harness.request(`/api/messages?channel=${encodeURIComponent(name)}`);
const channelList = (harness: Harness) => harness.request('/api/channels') as Promise<Channel[]>;

async function stop(harness: Harness, board: Board) {
  if (board.child.exitCode !== null || board.child.signalCode !== null) return;
  const { troutlineHostStop } = (await harness.request('/api/health')) as {
    troutlineHostStop: string;
  };
  const res = await harness.fetchBoard(`${harness.url}/api/host/stop`, {
    method: 'POST',
    headers: { 'x-troutline-host-stop': troutlineHostStop },
    signal: AbortSignal.timeout(3000),
  });
  expect(await res.json()).toEqual({ stopped: troutlineHostStop });
  expect(await board.closed).toBe(0);
}

async function assertOffline(harness: Harness, fixture: Fixture, starts: string) {
  const rooms = await channelList(harness);
  expect(rooms.map(({ name }) => name)).toEqual(fixture.channels.map(({ name }) => name));
  for (const [i, channel] of fixture.channels.entries()) {
    expect(rooms[i]).toMatchObject({ ...channel, online: channel.type === 'lobby' });
    expect(rooms[i]).not.toHaveProperty('members');
    if (channel.type !== 'lobby') {
      expect(rooms[i]).toMatchObject({
        busy: false,
        turnStart: null,
        status: channel.type === 'attached' ? 'detached' : 'offline',
      });
    }
  }
  for (const { name, generation } of fixture.work) {
    expect(rooms.find((room) => room.name === name)?.generation).toBe(generation);
  }
  for (const { name, rows } of fixture.logs)
    expect(isDeepStrictEqual(await messages(harness, name), rows), `${name} history`).toBe(true);
  expect((await readJsonl(starts)).length).toBe(0);
  expect((await readJsonl(harness.env.TEST_PI_WIRE)).length).toBe(0);
}

async function reopenPrimaries(harness: Harness, fixture: Fixture, dir: string, starts: string) {
  const wire = () => readJsonl<Wire>(harness.env.TEST_PI_WIRE);
  for (const { name, file, cwd, id, messages: expected, generation } of fixture.work) {
    expect(await send(harness, 'lobby', `/open #${name}`)).toMatchObject({
      ok: true,
      switchTo: name,
    });
    await waitFor(
      async () => {
        const room = (await channelList(harness)).find((room) => room.name === name);
        return room?.online && room.generation === generation;
      },
      `${name} ready at the saved generation`,
      7000,
    );
    const ready = (await wire()).find(
      ({ record }) =>
        record.command === 'get_state' && record.data?.sessionFile === path.join(dir, file),
    );
    expect(ready?.record.success, `${name} real Pi state reply`).toBe(true);
    expect(ready?.record.data?.sessionId).toEqual(id ?? expect.any(String));
    expect((await readJsonl<WorkerStart>(starts)).find((row) => row.pid === ready?.pid)).toEqual({
      pid: ready?.pid,
      cwd,
      version: false,
    });
    const { record } = await waitFor(
      async () =>
        (await wire()).find(
          (row) =>
            row.pid === ready?.pid &&
            row.record.command === 'get_messages' &&
            row.record.id === `proof-${ready?.record.id}`,
        ),
      `${name} real Pi history reply`,
    );
    expect(record.success).toBe(true);
    expect(isDeepStrictEqual(record.data?.messages, expected), `${name} Pi history`).toBe(true);
  }
  await expect(
    fs.stat(path.join(dir, 'channels/empty.sessions/unwritten.jsonl')),
  ).rejects.toMatchObject({
    code: 'ENOENT',
  });
}

async function assertLegacyAttachment(harness: Harness, fixture: Fixture) {
  const { channel, attachmentId } = (await harness.request('/api/attach', {
    channel: 'desk',
    cwd: harness.cwd,
    topic: 'Terminal checkout',
  })) as { channel: string; attachmentId: string };
  expect(channel).toBe('desk');
  expect(attachmentId).toEqual(expect.any(String));
  const owner = { channel, attachmentId };
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]);
  try {
    const url = `${harness.url}/api/events?${new URLSearchParams(owner)}`;
    const stream = await harness.fetchBoard(url, { signal });
    expect(stream.status).toBe(200);
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect(
      (await harness.fetchBoard(url, { method: 'HEAD', signal })).headers.get('x-troutline-stream'),
    ).toBe('selected');
    expect((await channelList(harness)).find((room) => room.name === channel)).toMatchObject({
      type: 'attached',
      online: true,
    });
    expect(await send(harness, 'lobby', '/open #desk')).toMatchObject({ ok: false });
    const text = 'review: literal terminal input, not a member address';
    expect(await send(harness, channel, text)).toMatchObject({ ok: true });
    const event = /event: message\ndata: ([^\n]+)\n\n/;
    let frames = '';
    while (!event.test(frames)) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('Attachment stream ended before the browser prompt');
      frames += chunk.value;
    }
    const prompt = JSON.parse(event.exec(frames)![1]!);
    expect(
      isDeepStrictEqual([prompt.channel, prompt.text, prompt.assistant], [channel, text, false]),
    ).toBe(true);
    const replyText = 'Synthetic reply through the v0 bridge';
    await harness.request('/api/bridge', { ...owner, author: 'pi-desk', message: replyText });
    const rows = (await messages(harness, channel)) as unknown[];
    const historical = fixture.logs.find(({ name }) => name === channel)!.rows;
    expect(
      isDeepStrictEqual(rows.slice(0, historical.length), historical),
      'terminal history prefix',
    ).toBe(true);
    const reply = rows.at(-1) as {
      text: string;
      fromTerminal: boolean;
      assistant: boolean;
      author: string;
    };
    expect(reply.text === replyText, 'terminal reply text').toBe(true);
    expect([reply.fromTerminal, reply.assistant, reply.author]).toEqual([true, true, 'pi-desk']);
    await harness.request('/api/detach', owner);
    expect((await channelList(harness)).find((room) => room.name === channel)).toMatchObject({
      type: 'attached',
      status: 'detached',
      online: false,
    });
  } finally {
    abort.abort();
  }
}

async function exercise(
  harness: Harness,
  fixture: Fixture,
  dir: string,
  action?: 'attach' | 'topic',
) {
  const before = await manifest(dir);
  const { starts, ...env } = await launchEnv(harness, dir);
  const board = await harness.startBoard(env);
  try {
    expect(await harness.request('/api/health')).toMatchObject({
      troutlineStoreId: boardStoreId(dir),
    });
    await assertOffline(harness, fixture, starts);
    expect(await manifest(dir)).toEqual(before);
    if (action === 'attach') await assertLegacyAttachment(harness, fixture);
    if (action === 'topic') {
      // Force an ordinary metadata commit on the candidate clone, not on the baseline restore.
      const topic = 'Synthetic candidate-only topic';
      expect(await send(harness, 'zeta', `/topic ${topic}`)).toMatchObject({ ok: true });
      const meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf8'));
      expect(meta.rpcCwds).toEqual(fixture.meta.rpcCwds);
      expect(Object.keys(meta.channels)).toEqual(fixture.channels.map(({ name }) => name));
      for (const channel of fixture.channels) {
        expect(meta.channels[channel.name]).toMatchObject(
          channel.name === 'zeta' ? { ...channel, topic } : channel,
        );
      }
    }
    expect((await readJsonl(starts)).length).toBe(0);
    await reopenPrimaries(harness, fixture, dir, starts);
  } finally {
    await stop(harness, board);
  }
  const started = (await readJsonl<WorkerStart>(starts)).filter(({ version }) => !version);
  expect(started).toHaveLength(fixture.work.length);
  expect(new Set(started.map(({ pid }) => pid)).size).toBe(fixture.work.length);
  for (const { pid } of started)
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  const mutations = (await readJsonl<Wire>(harness.env.TEST_PI_WIRE)).filter(({ record }) =>
    ['prompt', 'steer', 'follow_up', 'new_session', 'switch_session'].includes(record.type),
  );
  expect(mutations.length, 'opening must not replay or switch any saved context').toBe(0);
  const after = await manifest(dir);
  for (const [file, bytes] of Object.entries(before)) {
    if (file.endsWith('.pi.jsonl') || file.includes('.sessions/'))
      expect(after[file], file).toEqual(bytes);
  }
  for (const { name, rows } of fixture.logs) {
    const history = await fs.readFile(path.join(dir, 'channels', `${name}.jsonl`));
    const prior = Buffer.from(jsonl(rows));
    expect(history.subarray(0, prior.length).equals(prior), `${name} log bytes`).toBe(true);
  }
}

test('v0 startup preserves channel order, IDs, topics and logs; legacy attachment and Pi paths still work', async () => {
  const harness = await newHarness();
  const fixture = await seedV0(harness);
  await exercise(harness, fixture, fixture.dir, 'attach');
}, 25_000);

// Opt-in: shallow CI checkouts need not have the exact pre-cutover commit. This never fetches it.
test.runIf(process.env['TEST_TROUTLINE_BASELINE_RESTORE'] === '1')(
  'offline rollback launches the pinned v0 board from a verified pre-cutover restore only',
  async () => {
    const candidate = await newHarness();
    const fixture = await seedV0(candidate);
    const original = await manifest(fixture.dir);
    const backup = path.join(candidate.root, 'pre-cutover-copy');
    const upgrade = path.join(candidate.root, 'candidate-copy');
    await fs.cp(fixture.dir, backup, { recursive: true, errorOnExist: true, force: false });
    expect(await manifest(backup)).toEqual(original);
    await fs.cp(backup, upgrade, { recursive: true, errorOnExist: true, force: false });
    expect(await manifest(upgrade)).toEqual(original);
    await exercise(candidate, fixture, upgrade, 'topic');
    expect(await manifest(fixture.dir)).toEqual(original);
    expect(await manifest(backup)).toEqual(original);
    const upgraded = await manifest(upgrade);
    expect(upgraded['meta.json']?.digest).not.toBe(original['meta.json']?.digest);
    expect(upgraded['channels/zeta.jsonl']?.digest).not.toBe(
      original['channels/zeta.jsonl']?.digest,
    );

    const baselineSource = path.join(candidate.root, 'v0-board-source');
    await fs.mkdir(baselineSource);
    const archive = execFileSync('/usr/bin/git', ['archive', BASE, 'server'], {
      cwd: packageDir,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: candidate.env.HOME,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    });
    execFileSync('/usr/bin/tar', ['-xf', '-', '-C', baselineSource], {
      input: archive,
      env: { PATH: '/usr/bin:/bin' },
    });
    const baseline = await newHarness(path.join(baselineSource, 'server/board.mjs'));
    const restored = baseline.env.PI_TROUTLINE_DIR;
    await fs.cp(backup, restored, { recursive: true, errorOnExist: true, force: false });
    expect(await manifest(restored)).toEqual(original);
    expect(new Set([fixture.dir, backup, upgrade, restored].map(boardStoreId)).size).toBe(4);
    await exercise(baseline, fixture, restored);
    expect(await manifest(backup)).toEqual(original);
    expect(await manifest(upgrade)).toEqual(upgraded);
  },
  45_000,
);

test.each([
  ['invalid metadata JSON', 'meta.json', () => '{'],
  ['invalid metadata shape', 'meta.json', () => '{"channels": []}'],
  [
    'unsupported metadata version',
    'meta.json',
    ({ meta }: Fixture) => JSON.stringify({ ...meta, version: 1000 }),
  ],
  ['invalid active selection JSON', 'channels/_saved.sessions/active.json', () => '{'],
  [
    'escaping selection',
    'channels/_saved.sessions/active.json',
    ({ work }: Fixture) =>
      JSON.stringify({
        basename: '../_saved.pi.jsonl',
        cwd: work[1]!.cwd,
        generation: work[1]!.generation,
      }),
  ],
  [
    'selected file header cwd mismatch',
    'channels/_saved.sessions/chosen.jsonl',
    ({ channels, work }: Fixture) =>
      jsonl([{ type: 'session', version: 3, id: work[1]!.id, timestamp, cwd: channels[0]!.cwd }]),
  ],
])(
  'v0 startup fails closed without changing bytes or launching Pi: %s',
  async (_name, file, corrupt) => {
    const harness = await newHarness();
    const fixture = await seedV0(harness);
    await fixture.write(file, corrupt(fixture));
    const before = await manifest(fixture.dir);
    const { starts, ...env } = await launchEnv(harness);
    await harness.releasePort();
    const board = harness.launch(process.execPath, [boardScript], env);
    board.child.stdout.resume();
    const outcome = await waitFor(async () => {
      if (board.child.exitCode !== null) return 'exited';
      const health = (await harness.request('/api/health').catch(() => undefined)) as
        | { ok?: boolean }
        | undefined;
      return health?.ok ? 'accepted traffic' : undefined;
    }, 'invalid store startup outcome');
    if (outcome === 'accepted traffic') await stop(harness, board);
    expect(outcome).toBe('exited');
    expect(await board.closed).toBe(1);
    expect(await manifest(fixture.dir)).toEqual(before);
    expect((await readJsonl(starts)).length).toBe(0);
    expect((await readJsonl(harness.env.TEST_PI_WIRE)).length).toBe(0);
  },
);
