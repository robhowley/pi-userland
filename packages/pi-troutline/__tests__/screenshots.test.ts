import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { Script } from 'node:vm';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { identityHeader } from './board-fetch.cjs';
import { setup, waitFor } from './harness.mjs';
import { jpeg, png, screenshotFixture } from './screenshot-fixtures.mjs';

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
  return { status: response.status, result: await response.json() };
}

const submit = async (fence: object, text = '', image = png) =>
  (await imageRequest({ ...fence, text, image })).result;
const history = async (channel = 'work') =>
  (await h.request('/api/messages?channel=' + channel)) as { kind: string; text: string }[];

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
  try {
    expect(await submit(fence, '  check\n caption  ')).toEqual({
      ok: true,
      disposition: 'started',
    });
    expect(await submit(fence, '', jpeg)).toEqual({ ok: true, disposition: 'started' });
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
  const chat = messages.filter((m) => m.kind === 'chat').map((m) => m.text);
  expect(chat.slice(0, 4)).toEqual([
    'check\n caption\n[image attached]',
    'fixture screenshot turn',
    '[image attached]',
    'fixture screenshot turn',
  ]);
  for (const surface of [saved, JSON.stringify(messages), frames, board.stderr()]) {
    for (const payload of [png.data, jpeg.data, 'mimeType', 'hidden.invalid'])
      expect(surface).not.toContain(payload);
  }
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
    expect(await submit(fence, 'private test caption')).toEqual(
      error === 'started' ? { ok: true, disposition: 'started' } : { ok: false, error },
    );
    expect(await prompts()).toHaveLength(1);
    const log = JSON.stringify(await history());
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

    expect(await pending).toEqual(
      outcome === 'started'
        ? { ok: true, disposition: 'started' }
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
    const markers = (await history()).filter((row) => row.text.includes('[image attached]'));
    expect(markers.map((row) => row.text)).toEqual(
      outcome === 'started' ? [`${caption}\n[image attached]`] : [],
    );
  },
);

test('late user event with an image posts the marker before its assistant response', async () => {
  await h.startBoard(fixture.options);
  const fence = await open();
  await fixture.configure({ imageOutcome: 'late-user-event' });
  expect(await submit(fence, 'late caption')).toEqual({ ok: false, error: 'unknown' });
  const chat = await waitFor(async () => {
    const chat = (await history()).filter((m) => m.kind === 'chat').map((m) => m.text);
    return chat.includes('fixture screenshot turn') && chat;
  }, 'late assistant response');
  expect(chat).toEqual(['late caption\n[image attached]', 'fixture screenshot turn']);
  expect(await prompts()).toHaveLength(1);
}, 10000);
