import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { Script } from 'node:vm';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { identityHeader } from './board-fetch.cjs';
import { workerStarts, type SharedRoom } from './board-fixture.ts';
import { setup, waitFor } from './harness.mjs';
import { jpeg, largePng, png, screenshotFixture } from './screenshot-fixtures.mjs';

let h: Awaited<ReturnType<typeof setup>>;
let fixture: Awaited<ReturnType<typeof screenshotFixture>>;
const send = (channel: string, text: string, fence = {}) =>
  h.request('/api/send', { channel, text, ...fence });
const state = async (channel: string) =>
  (
    (await h.request('/api/channels')) as {
      name: string;
      online: boolean;
      busy: boolean;
      controlView: string;
      generation: string | null;
      members?: unknown[];
    }[]
  ).find((c) => c.name === channel);
const prompts = async () => (await fixture.records()).filter((r) => r.type === 'prompt');
const starts = () => workerStarts(path.join(h.root, 'worker-starts'));
const room = async (name: string) =>
  ((await h.request('/api/channels')) as SharedRoom[]).find((c) => c.name === name)!;

async function openShared(name = 'work'): Promise<SharedRoom> {
  await h.startBoard({
    ...fixture.options,
    TEST_RPC_STARTS: path.join(h.root, 'worker-starts'),
    TEST_SESSION_TRACE: '2',
    TEST_RPC_UI: '1',
  });
  expect(await send(name, '/invite review', await open(name))).toEqual({ ok: true });
  const current = await waitFor(async () => {
    const snapshot = await room(name);
    return snapshot.members.every((m) => m.online) && snapshot;
  }, 'shared screenshot workers ready');
  await waitFor(
    async () => (await fixture.records()).filter((r) => r.type === 'get_session_stats').length >= 2,
    'initial shared worker readouts',
  );
  return current;
}

function screenshotFence(room: SharedRoom, nick = room.name) {
  const member = room.members.find((m) => m.nick === nick)!;
  return {
    channel: room.name,
    roomId: room.roomId,
    memberId: member.id,
    targetToken: member.targetToken,
    view: member.controlView,
    generation: member.generation,
  };
}

type WireRoute = {
  pid: number;
  record: { type: string; message?: string; images?: unknown[]; streamingBehavior?: string };
};
async function wireRoutes(): Promise<WireRoute[]> {
  return (await fs.readFile(h.env.TEST_PI_WIRE, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}
const promptRoutes = async () =>
  (await wireRoutes()).filter(({ record }) => record.type === 'prompt');

beforeEach(async () => {
  h = await setup();
  fixture = await screenshotFixture(h);
});
afterEach(async () => h?.cleanup());

async function open(channel = 'work') {
  expect(await send('lobby', `/open ${channel}`)).toMatchObject({ ok: true, switchTo: channel });
  const worker = await waitFor(async () => {
    const entry = await state(channel);
    return entry?.online && entry;
  }, `${channel} ready`);
  await waitFor(
    async () => (await fixture.records()).some((r) => r.type === 'get_session_stats'),
    'initial worker readout',
  );
  return { channel, view: worker.controlView, generation: worker.generation };
}

async function imageRequest(body: unknown, headers = {}) {
  const response = await h.fetchBoard(h.url + '/api/screenshot', {
    method: 'POST',
    headers: { Origin: h.url, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(7000),
  });
  return {
    status: response.status,
    result: (await response.json()) as {
      ok: boolean;
      messageId?: string;
      disposition?: string;
      error?: string;
    },
  };
}

const submit = async (fence: object, text = '', image = png) =>
  (await imageRequest({ ...fence, text, image })).result;
const history = async (channel = 'work') =>
  (await h.request('/api/messages?channel=' + channel)) as {
    id: string;
    kind: string;
    text: string;
    presentation?: string;
  }[];

// The real test board connection must survive from its identity check to the
// streaming POST. An occupied port must not receive even partial fixture data.
async function streamUpload(write: (request: http.ClientRequest) => void) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const signal = AbortSignal.timeout(8000);
  try {
    const [health] = await once(http.get(h.url + '/api/health', { agent, signal }), 'response');
    expect(health.headers[identityHeader]).toBe(h.env.TEST_BOARD_TOKEN);
    health.resume();
    await finished(health);
    agent.createConnection = () => {
      throw new Error('Test board identity connection closed');
    };
    const request = http.request(h.url + '/api/screenshot', {
      agent,
      signal,
      method: 'POST',
      headers: {
        Origin: h.url,
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
      },
    });
    const received = once(request, 'response');
    write(request);
    const [response] = await received;
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    return { status: response.statusCode, result: JSON.parse(Buffer.concat(chunks).toString()) };
  } finally {
    agent.destroy();
  }
}

test('sends screenshots to a solo worker without configuration; caption, image-only, SSE, and adjacent commands', async () => {
  const board = await h.startBoard(fixture.options);
  const fence = await open();
  const html = await (await h.fetchBoard(h.url + '/')).text();
  expect(html).toContain('id="screenshotPick"');
  expect(() => new Script(html.match(/<script>([\s\S]*)<\/script>/)![1]!)).not.toThrow();
  const stream = await h.fetchBoard(h.url + '/api/events', { signal: AbortSignal.timeout(4000) });
  const reader = stream.body!.getReader();
  let frames = '';
  const receipts = [];
  try {
    receipts.push(await submit(fence, '  check\n caption  '), await submit(fence, '', jpeg));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      frames += Buffer.from(value).toString();
      if (frames.includes('"text":"[image attached]"')) break;
    }
  } finally {
    await reader.cancel();
  }
  expect(frames).toContain('check\\n caption\\n[image attached]');
  expect(frames).toContain('"text":"[image attached]"');
  expect(frames).not.toContain('queuedPromptIds');
  expect(await send('work', '/help', fence)).toEqual({ ok: true });
  expect(await send('work', 'ordinary text', fence)).toEqual({ ok: true });
  const wire = await waitFor(async () => {
    const all = await prompts();
    return (
      all.length === 3 &&
      all.map(({ id, ...record }) => {
        expect(id).toEqual(expect.any(String));
        return record;
      })
    );
  }, 'exactly three fixture prompts');
  expect(wire).toEqual([
    { type: 'prompt', message: 'check\n caption', images: [{ type: 'image', ...png }] },
    { type: 'prompt', message: '', images: [{ type: 'image', ...jpeg }] },
    { type: 'prompt', message: 'ordinary text', streamingBehavior: 'steer' },
  ]);
  const saved = await fs.readFile(
    path.join(h.env.PI_TROUTLINE_DIR, 'channels', 'work.jsonl'),
    'utf8',
  );
  const messages = await history();
  const chat = messages.filter((m) => m.kind === 'chat');
  expect(chat.slice(0, 4).map((m) => m.text)).toEqual([
    'check\n caption\n[image attached]',
    'fixture screenshot turn',
    '[image attached]',
    'fixture screenshot turn',
  ]);
  const markers = chat.filter((m) => m.presentation === 'screenshot');
  expect(markers).toHaveLength(2);
  expect(markers[0]!.id).not.toBe(markers[1]!.id);
  expect(receipts).toEqual(
    markers.map(({ id }) => ({ ok: true, disposition: 'started', messageId: id })),
  );
  for (const marker of markers) {
    expect(
      saved
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    ).toContainEqual(marker);
    expect(frames).toContain(`"id":"${marker.id}"`);
  }
  for (const surface of [
    saved,
    JSON.stringify(messages),
    JSON.stringify(receipts),
    frames,
    board.stderr(),
  ]) {
    for (const payload of [png.data, jpeg.data, 'mimeType', 'filename'])
      expect(surface).not.toContain(payload);
  }
});

test('sends a shared image and caption to exactly the text route and logs only a marker', async () => {
  const shared = await openShared('_ops');
  const [primary, guest] = await starts();
  const cases = [
    ['review', '  ReViEw: check this  ', 'check this', guest!.pid],
    ['_ops', 'no prefix', 'no prefix', primary!.pid],
    ['_ops', '  ', '', primary!.pid],
    ['_ops', 'review:no separator', 'review:no separator', primary!.pid],
    ['_ops', '\\Note: literal', 'Note: literal', primary!.pid],
    ['_ops', '_OPS: explicit default', 'explicit default', primary!.pid],
  ] as const;
  const stream = await h.fetchBoard(h.url + '/api/events', { signal: AbortSignal.timeout(6000) });
  const reader = stream.body!.getReader();
  const receipts: { messageId: string }[] = [];
  let frames = '';
  try {
    for (const [nick, text] of cases) {
      const receipt = (await submit(screenshotFence(shared, nick), text)) as { messageId: string };
      expect(receipt).toEqual({ ok: true, disposition: 'started', messageId: expect.any(String) });
      receipts.push(receipt);
      await waitFor(async () => !(await room(shared.name)).members.some((m) => m.busy), 'idle');
    }
    while (!frames.includes(receipts.at(-1)!.messageId)) {
      const { done, value } = await reader.read();
      if (done) break;
      frames += Buffer.from(value).toString();
    }
  } finally {
    await reader.cancel();
  }
  expect(await promptRoutes()).toEqual(
    cases.map(([, , message, pid]) => ({
      pid,
      record: {
        id: expect.any(String),
        type: 'prompt',
        message,
        images: [{ type: 'image', ...png }],
      },
    })),
  );
  const rows = await history(shared.name);
  const markers = rows.filter((m) => m.presentation === 'screenshot');
  expect(markers).toMatchObject(
    cases.map(([nick, , text], i) => ({
      id: receipts[i]!.messageId,
      channel: shared.name,
      roomId: shared.roomId,
      targetMemberId: screenshotFence(shared, nick).memberId,
      nickAtWrite: nick,
      text: text ? `${text}\n[image attached]` : '[image attached]',
    })),
  );
  expect(rows.filter((m) => m.kind === 'chat')).toHaveLength(cases.length * 2);
  for (const marker of markers) expect(frames).toContain(`"id":"${marker.id}"`);
  const saved = await fs.readFile(
    path.join(h.env.PI_TROUTLINE_DIR, 'channels', `${shared.name}.jsonl`),
    'utf8',
  );
  for (const surface of [frames, saved, JSON.stringify(rows), JSON.stringify(receipts)]) {
    expect(surface).not.toContain(png.data);
    expect(surface).not.toContain('mimeType');
  }
});

test('a valid large shared PNG is confirmed without logging image bytes', async () => {
  const shared = await openShared();
  const image = largePng();
  expect(image.data.length).toBeGreaterThan(1024 * 1024);
  await fixture.configure({ imageOutcome: 'large-user-frames' });
  const result = await submit(screenshotFence(shared), 'large PNG', image);
  expect(result).toMatchObject({ ok: true, disposition: 'started' });
  expect(await history()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: result.messageId, text: 'large PNG\n[image attached]' }),
    ]),
  );
  await waitFor(
    async () => (await room('work')).members[0]?.status === 'idle',
    'large frames leave the original worker usable',
  );
  expect(JSON.stringify(await history())).not.toContain(image.data.slice(0, 200));
  expect(await prompts()).toEqual([
    expect.objectContaining({ message: 'large PNG', images: [{ type: 'image', ...image }] }),
  ]);
});

test('large image-bearing events remain invalid outside a shared screenshot run', async () => {
  const shared = await openShared();
  const [primary] = await starts();
  const gate = fixture.gate + '.ui-' + primary!.pid;
  await fs.writeFile(
    gate + '.tmp',
    JSON.stringify([
      {
        type: 'message_start',
        message: { role: 'user', content: [{ type: 'image', ...largePng() }] },
      },
    ]),
  );
  await fs.rename(gate + '.tmp', gate);
  await waitFor(
    async () => (await room(shared.name)).members[0]?.status === 'offline',
    'oversized event rejected',
  );
  expect((await history()).some((row) => row.presentation === 'screenshot')).toBe(false);
  expect(await prompts()).toEqual([]);
});

test('shared images join the original member FIFO between text Returns after /notice', async () => {
  const shared = await openShared();
  const fence = screenshotFence(shared);
  const [primary, guest] = await starts();
  await fixture.configure({ perPid: { [primary!.pid]: { holdPrompt: true } } });
  const notice = send('work', '/notice context', {
    roomId: shared.roomId,
    revision: shared.revision,
    submissionId: 'a'.repeat(32),
    recipients: shared.members.map(({ id, targetToken, controlView, generation }) => ({
      memberId: id,
      targetToken,
      view: controlView,
      generation,
    })),
  });
  await waitFor(async () => (await promptRoutes()).length === 2, 'both /notice writes are on wire');
  const before = await promptRoutes();
  try {
    expect(await send('work', 'text before', fence)).toMatchObject({
      ok: true,
      disposition: 'queued',
    });
    const first = await submit(fence, 'work: repeated caption', png);
    const secondText = await send('work', 'text after', fence);
    expect(secondText).toMatchObject({ ok: true, disposition: 'queued' });
    const second = await submit(fence, '', jpeg);
    expect(first).toMatchObject({ ok: true, disposition: 'queued', messageId: expect.any(String) });
    expect(second).toMatchObject({
      ok: true,
      disposition: 'queued',
      messageId: expect.any(String),
    });
    expect(first.messageId).not.toBe(second.messageId);
    expect(await send('work', 'over capacity', fence)).toEqual({ ok: false, error: 'capacity' });
    expect(
      (
        await imageRequest({
          ...screenshotFence(shared, 'review'),
          text: 'review: byte budget',
          image: png,
        })
      ).status,
    ).toBe(429);
    expect(await promptRoutes()).toEqual(before);
    expect((await history()).filter((row) => row.presentation === 'screenshot')).toEqual([]);

    await fs.writeFile(fixture.gate + '.prompt', '');
    expect(await notice).toMatchObject({ ok: true, row: { presentation: 'channel-notice' } });
    await waitFor(
      async () => (await history()).some((row) => row.id === second.messageId),
      'both images verified',
    );
    expect(
      (await promptRoutes()).map(({ pid, record: { message, images, streamingBehavior } }) => [
        pid,
        message,
        images,
        streamingBehavior,
      ]),
    ).toEqual([
      ...before.map(({ pid }) => [pid, 'context', undefined, 'steer']),
      [primary!.pid, 'text before', undefined, 'steer'],
      [primary!.pid, 'repeated caption', [{ type: 'image', ...png }], undefined],
      [primary!.pid, 'text after', undefined, 'steer'],
      [primary!.pid, '', [{ type: 'image', ...jpeg }], undefined],
    ]);
    expect(before.map(({ pid }) => pid).sort()).toEqual([primary!.pid, guest!.pid].sort());
    const markers = (await history()).filter((row) => row.presentation === 'screenshot');
    expect(markers.map(({ id, text }) => [id, text])).toEqual([
      [first.messageId, 'repeated caption\n[image attached]'],
      [second.messageId, '[image attached]'],
    ]);
    expect(JSON.stringify(markers)).not.toContain(png.data);
    expect(JSON.stringify(markers)).not.toContain(jpeg.data);
  } finally {
    await fs.writeFile(fixture.gate + '.prompt', '');
    await notice;
  }
});

test.each([
  'model changed',
  'model lost images',
  'stop',
  'clear',
  'image drop',
  'worker loss',
] as const)('a held shared screenshot has no false marker or replay after %s', async (outcome) => {
  const shared = await openShared();
  const fence = screenshotFence(shared, 'review');
  const [, guest] = await starts();
  expect(await send('work', 'review: hold run', fence)).toMatchObject({
    ok: true,
    disposition: 'started',
  });
  const queued = await submit(fence, 'review: held screenshot');
  expect(queued).toMatchObject({ ok: true, disposition: 'queued' });
  expect(await prompts()).toHaveLength(1);
  expect(await send('work', '/new review', fence)).toEqual({ ok: false, error: 'pending' });
  if (outcome === 'stop' || outcome === 'clear') {
    expect(
      await send('work', outcome === 'stop' ? '/stop review' : '/clearqueue review', fence),
    ).toMatchObject({ ok: true });
  } else {
    await fixture.configure({
      ...(outcome === 'model changed' && {
        preState: { model: { provider: 'hidden-provider', id: 'replacement', input: ['image'] } },
      }),
      ...(outcome === 'model lost images' && { modelInput: ['text'] }),
      ...(outcome === 'image drop' && { imageOutcome: 'drop' }),
      ...(outcome === 'worker loss' && { imageOutcome: 'disconnect' }),
    });
    await fs.writeFile(
      fixture.gate + '.ui-' + guest!.pid,
      JSON.stringify([{ type: 'agent_settled' }]),
    );
  }
  const dispatched = outcome === 'image drop' || outcome === 'worker loss';
  await waitFor(
    async () =>
      (await history()).some(({ text }) =>
        text.includes(
          outcome === 'worker loss'
            ? 'Queued screenshot delivery unknown.'
            : outcome === 'image drop'
              ? 'started the queued screenshot turn without an image'
              : 'Queued screenshot not sent.',
        ),
      ),
    'honest screenshot outcome',
  );
  expect((await history()).some((row) => row.id === queued.messageId)).toBe(false);
  expect((await prompts()).map(({ message }) => message)).toEqual(
    dispatched ? ['hold run', 'held screenshot'] : ['hold run'],
  );
});

test('an image rejection wakes the shared Return queued after /stop', async () => {
  const shared = await openShared();
  const fence = screenshotFence(shared, 'review');
  const [, guest] = await starts();
  const post = (text: string) => send('work', `review: ${text}`, fence);
  expect(await post('hold run')).toMatchObject({ ok: true, disposition: 'started' });
  await fixture.configure({ preparationRace: true });
  const image = await submit(fence, 'review: A');
  expect(image).toMatchObject({ ok: true, disposition: 'queued' });
  await fs.writeFile(
    fixture.gate + '.ui-' + guest!.pid,
    JSON.stringify([{ type: 'agent_settled' }]),
  );
  await waitFor(
    async () => (await promptRoutes()).some(({ record }) => record.message === 'A'),
    'image waiting for its reply on the original Pi',
  );
  expect(await post('discarded with stop')).toMatchObject({ ok: true, disposition: 'queued' });
  expect(await send('work', '/stop review', fence)).toEqual({ ok: true });
  expect(await post('after stop')).toMatchObject({ ok: true, disposition: 'queued' });
  expect((await prompts()).map(({ message }) => message)).toEqual(['hold run', 'A']);

  // This definitive rejection emits no activity event to wake the new queue.
  await fs.writeFile(fixture.gate + '.reject-A', '');
  await waitFor(
    async () =>
      (await history()).some(({ text }) => text.includes('Pi rejected the queued screenshot')),
    'definite screenshot rejection',
  );
  await waitFor(
    async () => (await history()).some(({ text }) => text === 'fixture received: after stop'),
    'later Return delivered after releasing the image writer',
    2000,
  );
  expect(
    (await promptRoutes()).map(({ pid, record }) => [
      pid,
      record.message,
      record.streamingBehavior,
      record.images,
    ]),
  ).toEqual([
    [guest!.pid, 'hold run', 'steer', undefined],
    [guest!.pid, 'A', undefined, [{ type: 'image', ...png }]],
    [guest!.pid, 'after stop', 'steer', undefined],
  ]);
  const rows = await history();
  expect(rows.some(({ id }) => id === image.messageId)).toBe(false);
  expect(rows.some(({ text }) => text.includes('1 queued prompt was not sent'))).toBe(true);
});

test('shared screenshots reject mismatched, stale and invalid routes without a fallback', async () => {
  const shared = await openShared();
  const primary = screenshotFence(shared);
  const guest = screenshotFence(shared, 'review');
  const stale = { ok: false, error: 'stale' };
  for (const [fence, text] of [
    [primary, 'review: wrong fence'],
    [guest, 'no prefix'],
    [guest, ''],
    [guest, 'unknown: caption'],
    ...(['roomId', 'memberId', 'targetToken', 'view', 'generation'] as const).map(
      (key) => [{ ...guest, [key]: 'stale' }, 'review: caption'] as const,
    ),
  ] as const)
    expect(await submit(fence, text)).toEqual(stale);

  for (const text of [
    '/help',
    '!cmd',
    'review: /new',
    'review: !cmd',
    'review: caption !{cmd}',
    'review:',
  ]) {
    expect(await imageRequest({ ...guest, text, image: png })).toEqual({
      status: 400,
      result: { ok: false, error: 'image-command' },
    });
  }
  for (const text of ['review, work: caption', 'review, REVIEW: caption']) {
    expect(await imageRequest({ ...guest, text, image: png })).toEqual({
      status: 400,
      result: { ok: false, error: 'image-recipient-list' },
    });
  }
  const body = { ...guest, text: 'review: caption', image: png };
  expect((await imageRequest(body, { Origin: 'http://other.invalid' })).status).toBe(403);
  expect((await imageRequest(body, { 'Content-Type': 'text/plain' })).status).toBe(415);
  expect(await submit(guest, body.text, { ...png, data: 'invalid' })).toEqual({
    ok: false,
    error: 'image-invalid',
  });
  expect(await submit(guest, 'review: ' + 'x'.repeat(32768))).toEqual({
    ok: false,
    error: 'image-invalid',
  });
  expect(await submit({ ...guest, targetToken: undefined }, body.text)).toEqual({
    ok: false,
    error: 'image-invalid',
  });

  for (const [options, error] of [
    [{ preState: { sessionId: 'wrong' } }, 'unverified'],
    [{ modelInput: ['text'] }, 'image-unsupported'],
  ] as const) {
    await fixture.configure(options);
    expect(await submit(guest, body.text)).toEqual({ ok: false, error });
  }
  expect(await promptRoutes()).toEqual([]);
  expect((await history()).filter((row) => row.kind === 'chat')).toEqual([]);
});

test('a submitted screenshot with a pre-reset wire fence cannot reach the fresh conversation', async () => {
  const shared = await openShared();
  const before = screenshotFence(shared, 'review');
  await waitFor(
    async () =>
      (await room(shared.name)).members.some(
        (m) =>
          m.id === before.memberId && m.targetToken === before.targetToken && m.sessionCommands,
      ),
    'review session commands',
  );
  expect(await send(shared.name, '/new review', before)).toMatchObject({ ok: true });
  const fresh = screenshotFence(await room(shared.name), 'review');
  expect(fresh.memberId).toBe(before.memberId);
  expect(fresh.generation).not.toBe(before.generation);
  const caption = 'review: held image';
  expect(await submit(before, caption)).toEqual({ ok: false, error: 'stale' });
  expect(await promptRoutes()).toEqual([]);
  expect(await submit(fresh, caption)).toMatchObject({ ok: true, disposition: 'started' });
  const [, guest] = await starts();
  expect(await promptRoutes()).toEqual([
    {
      pid: guest!.pid,
      record: expect.objectContaining({
        message: 'held image',
        images: [{ type: 'image', ...png }],
      }),
    },
  ]);
});

test('a shared worker stopped during image preflight never sends or wakes a replacement', async () => {
  const shared = await openShared();
  const guest = screenshotFence(shared, 'review');
  const [, worker] = await starts();
  const before = (await wireRoutes()).length;
  await fixture.configure({ holdState: true });
  const pending = submit(guest, 'review: do not send');
  await waitFor(
    async () =>
      (await wireRoutes())
        .slice(before)
        .some(({ pid, record }) => pid === worker!.pid && record.type === 'get_state'),
    'guest preflight',
  );
  expect(await submit(guest, 'review: competing image')).toMatchObject({
    ok: true,
    disposition: 'queued',
  });
  expect(await send(shared.name, 'review: text behind both images', guest)).toMatchObject({
    ok: true,
    disposition: 'queued',
  });
  expect(await promptRoutes()).toEqual([]);
  expect(
    await send(shared.name, '/kill --nick review', { ...guest, revision: shared.revision }),
  ).toEqual({ ok: true });
  await fs.writeFile(fixture.gate + '.state-reply', '');
  expect(await pending).toEqual({ ok: false, error: 'stale' });
  const offline = await waitFor(async () => {
    const current = await room(shared.name);
    return current.members[1]?.status === 'offline' && current;
  }, 'guest exited');
  expect((await history()).filter((row) => row.kind === 'chat')).toEqual([
    expect.objectContaining({ text: 'text behind both images', presentation: 'board-held' }),
  ]);
  // A saved offline worker is normally eligible for text startup, not for an image.
  expect(
    await submit(
      { ...screenshotFence(offline, 'review'), view: guest.view },
      'review: still offline',
    ),
  ).toEqual({ ok: false, error: 'stale' });
  expect(await starts()).toHaveLength(2);
  expect(await promptRoutes()).toEqual([]);
});

test('a first text-only send uses the ordinary prompt path without an image', async () => {
  await h.startBoard(fixture.options);
  const fence = await open();
  expect(await send('work', 'plain text', fence)).toEqual({ ok: true });
  expect(
    await waitFor(async () => (await prompts()).length && prompts(), 'plain prompt only'),
  ).toEqual([
    { id: expect.any(String), type: 'prompt', message: 'plain text', streamingBehavior: 'steer' },
  ]);
});

test('rejects wrong origin, non-JSON, malformed or oversized images, and commands without sending a caption', async () => {
  await h.startBoard(fixture.options);
  const fence = await open();
  const body = { ...fence, text: '', image: png };
  for (const headers of [{ Origin: 'http://other.invalid' }, { Origin: '' }])
    expect((await imageRequest(body, headers)).status).toBe(403);
  for (const headers of [{ 'Content-Type': 'text/plain' }, { 'Content-Encoding': 'gzip' }])
    expect((await imageRequest(body, headers)).status).toBe(415);
  const jpgTooWide = Buffer.from(jpeg.data, 'base64');
  jpgTooWide.writeUInt16BE(5000, jpgTooWide.indexOf(Buffer.from([0xff, 0xc2])) + 7);
  const brokenPng = Buffer.from(png.data, 'base64');
  brokenPng[44] = brokenPng[44]! ^ 1;
  for (const image of [
    { ...png, mimeType: 'image/gif' },
    { ...png, mimeType: 'image/jpeg' },
    { ...png, data: png.data + '\n' },
    { ...png, data: png.data.slice(0, -4) },
    { ...png, data: brokenPng.toString('base64') },
    {
      ...png,
      data: 'iVBORw0KGgoAAAANSUhEUgAAEAEAAAABCAIAAAA+gZcVAAAAI0lEQVR4nO3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAgAcDMAQAAfU3Lf4AAAAASUVORK5CYII=',
    },
    {
      ...png,
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAD0lEQVR4nGP4z8DA8J8BAAf/Af8Bf4mnAAAAAElFTkSuQmCC',
    },
    { ...jpeg, data: jpgTooWide.toString('base64') },
    { ...jpeg, data: jpeg.data.slice(0, -4) },
    { ...png, data: Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64') },
  ])
    expect(await submit(fence, 'caption must not fall back', image)).toEqual({
      ok: false,
      error: 'image-invalid',
    });
  for (const command of [' /help', '!ls', 'x !{ls}'])
    expect(await submit(fence, command)).toEqual({ ok: false, error: 'image-command' });
  expect(await prompts()).toEqual([]);
  expect(JSON.stringify(await history())).not.toContain('caption must not fall back');
});

test('stops chunked oversize uploads and drip uploads without waiting for the end', async () => {
  await h.startBoard(fixture.options);
  const large = await streamUpload((req) => {
    req.write(Buffer.alloc(6 * 1024 * 1024, 65));
  });
  expect(large).toEqual({ status: 413, result: { ok: false, error: 'image-size' } });
  let tick: ReturnType<typeof setInterval> | undefined;
  const start = performance.now();
  try {
    expect(
      await streamUpload((req) => {
        req.write('{');
        tick = setInterval(() => req.write(' '), 250);
      }),
    ).toEqual({ status: 408, result: { ok: false, error: 'image-upload-timeout' } });
    expect(performance.now() - start).toBeGreaterThanOrEqual(4900);
    expect(await prompts()).toEqual([]);
  } finally {
    clearInterval(tick);
  }
}, 12_000);

test('target admission requires a live solo channel, exact fence and session, idle state, and a model with images', async () => {
  await h.startBoard(fixture.options);
  const fence = await open();
  await open('other');
  await h.request('/api/attach', { channel: 'terminal', cwd: h.cwd });
  const stale = { ok: false, error: 'stale' };
  for (const channel of ['other', 'lobby', 'terminal', 'missing'])
    expect(await submit({ ...fence, channel })).toEqual(stale);
  expect(await submit({ ...fence, generation: 'old' })).toEqual(stale);
  expect(await submit({ ...fence, view: null })).toEqual({ ok: false, error: 'image-invalid' });
  for (const options of [
    { preState: { sessionId: 'wrong' } },
    { preState: { sessionFile: '/wrong' } },
  ]) {
    await fixture.configure(options);
    expect(await submit(fence)).toEqual({ ok: false, error: 'unverified' });
  }
  for (const options of [{ stateBusy: true }, { compacting: true }, { pending: 1 }]) {
    await fixture.configure(options);
    expect(await submit(fence)).toEqual({ ok: false, error: 'busy' });
  }
  for (const options of [{ modelInput: ['text'] }, { noModel: true }, { modelInput: 'image' }]) {
    await fixture.configure(options);
    expect(await submit(fence)).toEqual({ ok: false, error: 'image-unsupported' });
  }
  await fixture.configure();
  expect(await send('work', '/invite review', fence)).toEqual({ ok: true });
  expect((await state('work'))?.members).toHaveLength(2);
  expect(await submit(fence)).toEqual(stale);
  expect(await prompts()).toEqual([]);
});

test('changing a solo topic during image preflight does not invalidate the worker', async () => {
  await h.startBoard(fixture.options);
  const fence = await open();
  const before = (await fixture.records()).length;
  await fixture.configure({ holdState: true });
  const caption = 'same worker after topic change';
  const pending = submit(fence, caption);
  await waitFor(
    async () => (await fixture.records()).slice(before).some((r) => r.type === 'get_state'),
    'image preflight in subprocess',
  );
  expect(await send('work', '/topic new topic', fence)).toEqual({ ok: true });
  expect(await history()).toContainEqual(
    expect.objectContaining({ text: 'rob has changed the topic on channel #work to: new topic' }),
  );
  await fs.writeFile(fixture.gate + '.state-reply', '');
  expect(await pending).toEqual({
    ok: true,
    disposition: 'started',
    messageId: expect.any(String),
  });
  expect(await prompts()).toEqual([
    {
      id: expect.any(String),
      type: 'prompt',
      message: caption,
      images: [{ type: 'image', ...png }],
    },
  ]);
});

test('a pending image state check excludes competing mutations and holds text for that target only', async () => {
  await h.startBoard(fixture.options);
  const fence = await open();
  const prior = await fixture.records();
  await fixture.configure({ holdState: true });
  const pending = submit(fence, 'must never arrive');
  await waitFor(
    async () => (await fixture.records()).slice(prior.length).some((r) => r.type === 'get_state'),
    'image preflight in subprocess',
  );
  expect(await submit(fence)).toEqual({ ok: false, error: 'busy' });
  expect(await send('work', 'competing text', fence)).toEqual({ ok: true, disposition: 'queued' });
  expect(await prompts()).toEqual([]);
  expect(await send('work', '/new', fence)).toEqual({ ok: false, error: 'pending' });
  expect(await send('work', '/invite other', fence)).toEqual({ ok: false, error: 'busy' });
  expect(await send('work', '/help', fence)).toEqual({ ok: true });
  expect(await send('work', '/kill', fence)).toEqual({ ok: true, switchTo: 'lobby' });
  await fs.writeFile(fixture.gate + '.state-reply', '');
  expect(await pending).toEqual({ ok: false, error: 'stale' });
  expect(await prompts()).toEqual([]);
  expect(await history()).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining('1 queued prompt was not sent') }),
  );
});

test.each([
  ['reject', 'image-rejected'],
  ['handled', 'image-handled'],
  ['drop', 'image-dropped'],
  ['disconnect', 'unknown'],
  ['missing-event', 'unknown'],
  ['provider-error', 'started'],
])(
  'Pi outcome %s never posts private diagnostics, retries, or claims provider delivery',
  async (imageOutcome, error) => {
    const board = await h.startBoard(fixture.options);
    const fence = await open();
    await fixture.configure({ imageOutcome });
    const receipt = await submit(fence, 'private test caption');
    const messages = await history();
    const marker = messages.find((row) => row.presentation === 'screenshot');
    expect(receipt).toEqual(
      error === 'started'
        ? { ok: true, disposition: 'started', messageId: marker!.id }
        : { ok: false, error },
    );
    expect(await prompts()).toHaveLength(1);
    const log = JSON.stringify(messages);
    expect(log.includes('[image attached]')).toBe(error === 'started');
    for (const surface of [log, board.stderr()]) {
      expect(surface).not.toContain(png.data);
      expect(surface).not.toContain('private provider error');
      expect(surface).not.toContain('private image rejection');
    }
  },
);

test.each(['started', 'drop', 'missing'] as const)(
  'a screenshot with a %s outcome has its own prompt receipt deadline',
  async (outcome) => {
    await h.startBoard({ ...fixture.options, TEST_RPC_DEADLINE_CLOCK: '1' });
    const fence = await open();
    await fixture.configure({ holdPrompt: true, imageOutcome: outcome });
    const caption = 'slow screenshot receipt';
    const pending = submit(fence, caption);
    await waitFor(async () => (await prompts()).length === 1, 'screenshot prompt dispatched');
    await h.request('/__test/tick/11001');
    expect((await state('work'))?.online).toBe(true);
    expect((await history()).filter((row) => row.kind === 'chat')).toEqual([]);

    if (outcome === 'missing') {
      await h.request('/__test/tick/8998');
      expect((await state('work'))?.online).toBe(true);
      await h.request('/__test/tick/1');
    } else {
      await fs.writeFile(fixture.gate + '.prompt', '');
    }

    const receipt = await pending;
    const markers = (await history()).filter((row) => row.text.includes('[image attached]'));
    expect(receipt).toEqual(
      outcome === 'started'
        ? { ok: true, disposition: 'started', messageId: markers[0]!.id }
        : { ok: false, error: outcome === 'drop' ? 'image-dropped' : 'unknown' },
    );
    expect(await prompts()).toEqual([
      {
        id: expect.any(String),
        type: 'prompt',
        message: caption,
        images: [{ type: 'image', ...png }],
      },
    ]);
    expect(markers.map((row) => row.text)).toEqual(
      outcome === 'started' ? [`${caption}\n[image attached]`] : [],
    );
  },
);

test('a late marker precedes its assistant response and is not the receipt for a repeated caption', async () => {
  await h.startBoard({ ...fixture.options, TEST_RPC_DEADLINE_CLOCK: '1' });
  const fence = await open();
  const caption = 'same caption';
  await fixture.configure({ imageOutcome: 'late-user-event' });
  const late = submit(fence, caption);
  await waitFor(async () => (await prompts()).length === 1, 'first screenshot dispatched');
  expect(await submit(fence, caption, jpeg)).toEqual({ ok: false, error: 'busy' });
  await waitFor(async () => (await state('work'))?.busy, 'board observed the screenshot run');
  await h.request('/__test/tick/4000');
  expect(await late).toEqual({ ok: false, error: 'unknown' });
  expect((await history()).filter((m) => m.kind === 'chat')).toEqual([]);
  await fs.writeFile(`${fixture.gate}.user-event`, '');
  const chat = await waitFor(async () => {
    const chat = (await history()).filter((m) => m.kind === 'chat');
    return chat.some((m) => m.text === 'fixture screenshot turn') && chat;
  }, 'late assistant response');
  const markerText = `${caption}\n[image attached]`;
  expect(chat).toMatchObject([{ text: markerText }, { text: 'fixture screenshot turn' }]);

  await fixture.configure();
  const receipt = await submit(fence, caption, jpeg);
  const markers = (await history()).filter((m) => m.presentation === 'screenshot');
  expect(markers.map((m) => m.text)).toEqual([markerText, markerText]);
  expect(markers[0]!.id).toBe(chat[0]!.id);
  expect(markers[1]!.id).not.toBe(markers[0]!.id);
  expect(receipt).toEqual({ ok: true, disposition: 'started', messageId: markers[1]!.id });
  expect((await prompts()).map((prompt) => prompt.images[0].data)).toEqual([png.data, jpeg.data]);
}, 10000);
