import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { setup, waitFor } from './harness.mjs';
import { jpeg, png, largePng } from './screenshot-fixtures.mjs';
import { sharedRoom, memberFence } from './room-test.ts';

let h: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  h = await setup();
});
afterEach(async () => h?.cleanup());

async function nativeImages() {
  await h.configureLocalProvider();
  const board = await h.startBoard(),
    c = await h.chord();
  const channel = 'work';
  await c.send({ channel: 'lobby', text: '/open work' });
  const solo = await waitFor(
    () => c.board.channels.value.find((r) => r.name === channel && r.online),
    'native image worker',
  );
  const fence = { channel, view: solo.controlView, generation: solo.generation };
  const token = (
    await fs.readFile(path.join(h.env.PI_TROUTLINE_DIR, 'owner-token'), 'utf8')
  ).trim();
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(h.url + '/troutline/screenshot', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...headers },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
    });
  const log = await c.transcript(channel);
  const users = async (f: object, nick = '') => {
    const exp = (await c.send({ ...f, channel, text: ('/export --jsonl ' + nick).trim() })) as {
      content: string;
    };
    return exp.content
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((e) => e.message?.role === 'user')
      .map((e) => e.message.content);
  };
  return { board, c, channel, fence, post, log, users };
}

test('solo PNG and captionless JPEG have exact native content, separate public markers before replies, and no bytes in Chord history', async () => {
  const { board, c, channel, fence, post, log, users } = await nativeImages();
  try {
    const receipts = [];
    for (const [text, image] of [
      ['  check\n caption  ', png],
      ['', jpeg],
    ] as const) {
      const response = await post({ ...fence, text, image });
      expect(response.status).toBe(200);
      const receipt = (await response.json()) as { messageId: string };
      expect(receipt).toMatchObject({ ok: true, disposition: 'started' });
      receipts.push(receipt);
      await waitFor(
        () =>
          log.rows.value.filter((r) => r.text === 'Fixture screenshot reply').length ===
          receipts.length,
        'image answer',
      );
      await waitFor(
        () => !c.board.channels.value.find((r) => r.name === channel)?.busy,
        'worker idle',
      );
    }
    expect(await c.send({ ...fence, text: '/help' })).toMatchObject({ ok: true });
    expect(await c.send({ ...fence, text: 'SMOKE-R' })).toMatchObject({ ok: true });
    await waitFor(
      () => log.rows.value.some((r) => r.text === 'Fresh review reply'),
      'ordinary input after screenshots',
    );
    const rows = log.rows.value.filter((r) => r.kind === 'chat'),
      markers = rows.filter((r) => r.presentation === 'screenshot');
    expect(rows.slice(0, 4).map((r) => r.text)).toEqual([
      'check\n caption\n[image attached]',
      'Fixture screenshot reply',
      '[image attached]',
      'Fixture screenshot reply',
    ]);
    expect(markers.map((r) => r.id)).toEqual(receipts.map((r) => r.messageId));
    expect(new Set(markers.map((r) => r.id)).size).toBe(2);
    expect(await users(fence)).toEqual([
      [
        { type: 'text', text: 'check\n caption' },
        { type: 'image', ...png },
      ],
      [
        { type: 'text', text: '' },
        { type: 'image', ...jpeg },
      ],
      [{ type: 'text', text: 'SMOKE-R' }],
    ]);
    for (const surface of [
      JSON.stringify(log.rows.value),
      JSON.stringify(receipts),
      board.stderr(),
    ])
      for (const payload of [png.data, jpeg.data, 'mimeType', 'filename'])
        expect(surface).not.toContain(payload);
  } finally {
    await c.close();
  }
}, 12000);

test('busy solo image holds its caption behind native steering and produces one image-bearing turn', async () => {
  const { c, channel, fence, post, log, users } = await nativeImages();
  const gate = path.join(h.root, 'turn-gate');
  await fs.writeFile(gate, '');
  const say = (text: string) => c.send({ ...fence, text });
  try {
    expect(await say('SMOKE-GATE')).toMatchObject({ ok: true });
    await waitFor(() => c.board.channels.value.find((r) => r.name === channel)?.busy, 'busy');
    expect(await say('SMOKE-NATIVE')).toMatchObject({
      disposition: 'queued',
      promptAccepted: true,
    });
    const receipt = (await (await post({ ...fence, text: 'SMOKE-IMAGE', image: png })).json()) as {
      messageId: string;
    };
    expect(receipt).toMatchObject({ disposition: 'queued', promptAccepted: false });
    expect(log.rows.value.filter((r) => r.presentation === 'screenshot')).toEqual([]);
    expect(await say('SMOKE-EDIT')).toMatchObject({ disposition: 'queued', promptAccepted: false });
    await fs.rm(gate);
    await waitFor(
      () =>
        log.rows.value.some((r) => r.text === 'Edited input received') &&
        !c.board.channels.value.find((r) => r.name === channel)?.busy,
      'FIFO drained',
    );
    expect(await users(fence)).toEqual([
      [{ type: 'text', text: 'SMOKE-GATE' }],
      [{ type: 'text', text: 'SMOKE-NATIVE' }],
      [
        { type: 'text', text: 'SMOKE-IMAGE' },
        { type: 'image', ...png },
      ],
      [{ type: 'text', text: 'SMOKE-EDIT' }],
    ]);
    expect(log.rows.value.filter((r) => r.presentation === 'screenshot')).toMatchObject([
      { id: receipt.messageId },
    ]);
    expect(c.board.channels.value.find((r) => r.name === channel)).toMatchObject({
      queueOutcomes: expect.arrayContaining([
        { id: receipt.messageId, memberId: expect.any(String), outcome: 'handed-off' },
      ]),
    });
  } finally {
    await fs.rm(gate, { force: true });
    await c.close();
  }
}, 20000);

test('shared screenshots follow exact address prefixes into only the selected native conversation', async () => {
  const { c, channel, fence, post, log, users } = await nativeImages();
  try {
    expect(await c.send({ ...fence, text: '/invite review' })).toMatchObject({ ok: true });
    await waitFor(
      () =>
        c.board.channels.value.find(
          (r) => r.name === channel && 'members' in r && r.members.every((m) => m.online),
        ),
      'shared members ready',
    );
    const r = sharedRoom(c, channel);
    const cases = [
      ['review', '  ReViEw: check this  ', 'check this'],
      ['work', 'no prefix', 'no prefix'],
      ['work', '  ', ''],
      ['work', 'review:no separator', 'review:no separator'],
      ['work', '\\Note: literal', 'Note: literal'],
      ['work', 'WORK: explicit default', 'explicit default'],
    ] as const;
    const ids: string[] = [];
    for (const [nick, text] of cases) {
      const resp = await post({ ...memberFence(r, nick), text, image: png });
      const reply = (await resp.json()) as { messageId: string };
      expect(reply).toMatchObject({ ok: true, disposition: 'started' });
      ids.push(reply.messageId);
      await waitFor(
        () =>
          log.rows.value.filter((x) => x.text === 'Fixture screenshot reply').length === ids.length,
        'one answer per image',
      );
      // A transcript answer precedes agent_settled. The next image is expected
      // to start, not enter the board FIFO while this member is still busy.
      await waitFor(
        () => sharedRoom(c, channel).members.find((m) => m.nick === nick)?.busy === false,
        'addressed native worker settled',
      );
    }
    const markers = log.rows.value.filter((x) => x.presentation === 'screenshot');
    expect(markers).toMatchObject(
      cases.map(([nick, , text], i) => ({
        id: ids[i],
        channel,
        roomId: r.roomId,
        targetMemberId: memberFence(r, nick).memberId,
        nickAtWrite: nick,
        text: (text + '\n[image attached]').trim(),
      })),
    );
    for (const nick of ['work', 'review'])
      expect(await users(memberFence(r, nick), nick)).toEqual(
        cases
          .filter((x) => x[0] === nick)
          .map(([, , text]) => [
            { type: 'text', text },
            { type: 'image', ...png },
          ]),
      );
    expect(JSON.stringify(log.rows.value)).not.toContain(png.data);
  } finally {
    await c.close();
  }
}, 12000);

test('authenticated uploads reject wrong origins, wrong media types, malformed images and commands without caption fallback', async () => {
  const { c, fence, log, post, users } = await nativeImages();
  const submit = async (f: object, text: string, image = png) =>
    (await post({ ...f, text, image })).json();
  try {
    const body = { ...fence, text: '', image: png };
    for (const headers of [{ origin: 'http://other.invalid' }, { authorization: '' }])
      expect((await post(body, headers as Record<string, string>)).ok).toBe(false);
    for (const headers of [{ 'content-type': 'text/plain' }, { 'content-encoding': 'gzip' }])
      expect((await post(body, headers as Record<string, string>)).status).toBe(415);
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
    // Chord may close the request while Undici is still writing the oversized body.
    const oversized = await post({
      ...fence,
      text: 'too large',
      image: { ...png, data: 'a'.repeat(6 * 1024 * 1024) },
    }).then(
      (r) => r.status,
      (e) => e.cause?.code,
    );
    expect([413, 'EPIPE', 'ECONNRESET', 'UND_ERR_SOCKET']).toContain(oversized);
    expect(await users(fence)).toEqual([]);
    for (const text of [' /help', '!ls', 'x !{ls}'])
      expect(await submit(fence, text)).toEqual({ ok: false, error: 'image-command' });
    expect(log.rows.value.filter((r) => r.kind === 'chat')).toEqual([]);
  } finally {
    await c.close();
  }
}, 12000);

async function sharedImages() {
  const proof = await nativeImages();
  expect(await proof.c.send({ ...proof.fence, text: '/invite review' })).toMatchObject({
    ok: true,
  });
  const room = () => sharedRoom(proof.c),
    guest = () => memberFence(room(), 'review');
  return {
    ...proof,
    room,
    guest,
    say: (text: string) => proof.c.send({ ...guest(), text }),
    image: (f: object, text: string, img = png) =>
      proof
        .post({ ...f, text, image: img })
        .then(
          (r) => r.json() as Promise<{ ok: boolean; messageId?: string; disposition?: string }>,
        ),
  };
}

test('direct and held screenshots fill their original slots after newer rows are live', async () => {
  const { c, room, guest, say, image, log, users } = await sharedImages();
  const gate = path.join(h.root, 'input-gate');
  let direct: ReturnType<typeof image> | undefined;
  try {
    await fs.writeFile(gate, '');
    direct = image({ ...guest(), submissionId: 'direct-image' }, 'review: Return 1');
    await waitFor(
      () => fs.stat(path.join(h.root, 'inputs.jsonl')).catch(() => false),
      'direct image at native input before acceptance',
    );
    const text = (await say('review: SMOKE-R')) as { row: { roomSequence: number; ts: string } };
    expect(text).toMatchObject({ ok: true, promptAccepted: false });
    const held = await image({ ...guest(), submissionId: 'held-image' }, 'review: SMOKE-IMAGE');
    expect(held).toEqual({
      ok: true,
      messageId: expect.any(String),
      disposition: 'queued',
      promptAccepted: false,
    });
    const primary = (await c.send({ ...memberFence(room(), 'work'), text: 'SMOKE-P' })) as {
      row: { roomSequence: number; ts: string };
    };
    expect(primary).toMatchObject({ ok: true, promptAccepted: true });
    await waitFor(
      () => log.rows.value.some((r) => r.text === 'Primary initial reply'),
      'later unrelated reply while image is unconfirmed',
    );
    expect(log.rows.value.filter((r) => r.kind === 'chat').map((r) => r.text)).toEqual([
      'SMOKE-R',
      'SMOKE-P',
      'Primary initial reply',
    ]);
    await fs.rm(gate);
    const started = await direct;
    expect(started).toMatchObject({ ok: true, disposition: 'started', promptAccepted: true });
    await waitFor(
      () => log.rows.value.some((r) => r.text === 'Image received') && !room().busy,
      'both reserved images confirmed',
    );
    const markers = log.rows.value.filter((r) => r.presentation === 'screenshot');
    expect(markers).toMatchObject([
      {
        id: started.messageId,
        submissionId: 'direct-image',
        roomSequence: text.row.roomSequence - 1,
      },
      {
        id: held.messageId,
        submissionId: 'held-image',
        roomSequence: primary.row.roomSequence - 1,
      },
    ]);
    expect(started).toMatchObject({ row: markers[0] });
    expect(markers[1]!.roomSequence).toBe(text.row.roomSequence + 1);
    expect(Date.parse(markers[0]!.ts)).toBeLessThanOrEqual(Date.parse(text.row.ts));
    expect(Date.parse(markers[1]!.ts)).toBeLessThanOrEqual(Date.parse(primary.row.ts));
    expect(await users(guest(), 'review')).toEqual([
      [
        { type: 'text', text: 'Return 1' },
        { type: 'image', ...png },
      ],
      [{ type: 'text', text: 'SMOKE-R' }],
      [
        { type: 'text', text: 'SMOKE-IMAGE' },
        { type: 'image', ...png },
      ],
    ]);
  } finally {
    await fs.rm(gate, { force: true });
    await direct?.catch(() => {});
    await c.close();
  }
}, 20000);

test('busy text, large image and later Return drain FIFO in only the addressed native session', async () => {
  const { c, room, guest, say, image, log, users } = await sharedImages();
  const gate = path.join(h.root, 'turn-gate');
  try {
    await fs.writeFile(gate, '');
    expect(await say('review: SMOKE-GATE')).toMatchObject({ ok: true });
    await waitFor(
      () => room().members.find((m) => m.nick === 'review')?.busy,
      'provider turn held',
    );
    expect(await say('review: SMOKE-NATIVE')).toMatchObject({ ok: true, disposition: 'queued' });
    const large = largePng();
    const receipt = (await image(guest(), 'review: SMOKE-IMAGE', large)) as { messageId: string };
    expect(receipt).toMatchObject({ ok: true, disposition: 'queued' });
    expect(await say('review: SMOKE-EDIT')).toMatchObject({ ok: true, disposition: 'queued' });
    await fs.unlink(gate);
    await waitFor(
      () => log.rows.value.some((r) => r.text === 'Edited input received') && !room().busy,
      'held entries drained',
    );
    expect(await users(guest(), 'review')).toEqual([
      [{ type: 'text', text: 'SMOKE-GATE' }],
      [{ type: 'text', text: 'SMOKE-NATIVE' }],
      [
        { type: 'text', text: 'SMOKE-IMAGE' },
        { type: 'image', ...large },
      ],
      [{ type: 'text', text: 'SMOKE-EDIT' }],
    ]);
    expect(await users(memberFence(room(), 'work'), 'work')).toEqual([]);
    const markers = log.rows.value.filter((r) => r.presentation === 'screenshot');
    expect(markers).toMatchObject([{ id: receipt.messageId, targetMemberId: guest().memberId }]);
    expect(markers[0]!.roomSequence).toBeLessThan(
      log.rows.value.find((r) => r.text === 'Image received')!.roomSequence,
    );
    expect(JSON.stringify(log.rows.value)).not.toContain(large.data.slice(0, 128));
  } finally {
    await fs.rm(gate, { force: true });
    await c.close();
  }
}, 20000);

test.each(['clearqueue', 'kill'])(
  'a queued image invalidated by /%s is never sent, replayed or marked attached',
  async (action) => {
    const { c, room, guest, say, image, log, users } = await sharedImages();
    const gate = path.join(h.root, 'turn-gate');
    try {
      await fs.writeFile(gate, '');
      expect(await say('review: SMOKE-GATE')).toMatchObject({ ok: true });
      await waitFor(() => room().members.find((m) => m.nick === 'review')?.busy, 'provider held');
      expect(await image(guest(), 'review: never sent')).toMatchObject({
        ok: true,
        disposition: 'queued',
      });
      expect(await say('/new review')).toMatchObject({ ok: false });
      expect(
        await say(action === 'clearqueue' ? '/clearqueue review' : '/kill --nick review'),
      ).toMatchObject({ ok: true });
      await fs.unlink(gate);
      if (action === 'kill') expect(await say('/open --nick review')).toMatchObject({ ok: true });
      await waitFor(() => !room().busy && !room().queuedPromptIds.length, 'queue cleared');
      expect(await say('review: SMOKE-R')).toMatchObject({ ok: true });
      await waitFor(
        () => log.rows.value.some((r) => r.text === 'Fresh review reply') && !room().busy,
        'later text succeeds',
      );
      expect(JSON.stringify(await users(guest(), 'review'))).not.toContain('never sent');
      expect(log.rows.value.filter((r) => r.presentation === 'screenshot')).toEqual([]);
    } finally {
      await fs.rm(gate, { force: true });
      await c.close();
    }
  },
  20000,
);

test('restart leaves no queued marker and does not reuse its reserved slot', async () => {
  const { board, c, channel, fence, post, log } = await nativeImages();
  const gate = path.join(h.root, 'turn-gate');
  try {
    await fs.writeFile(gate, '');
    const prior = (await c.send({ ...fence, text: 'SMOKE-GATE' })) as {
      row: { id: string; roomSequence: number };
    };
    await waitFor(() => c.board.channels.value.find((r) => r.name === channel)?.busy, 'gated turn');
    const held = (await (await post({ ...fence, text: 'abandoned', image: png })).json()) as {
      messageId: string;
    };
    expect(held).toMatchObject({ ok: true, promptAccepted: false });
    expect(log.rows.value.at(-1)).toMatchObject(prior.row);
    board.child.kill('SIGTERM');
    await board.closed;
    await fs.rm(gate);
    await h.startBoard();
    const next = await h.chord();
    try {
      const history = await next.transcript(channel);
      expect(history.rows.value.at(-1)).toMatchObject(prior.row);
      expect(await next.send({ channel: 'lobby', text: '/open work' })).toMatchObject({ ok: true });
      await waitFor(
        () => (history.rows.value.at(-1)?.roomSequence ?? 0) > prior.row.roomSequence,
        'next append',
      );
      expect(history.rows.value.at(-1)!.roomSequence).toBe(prior.row.roomSequence + 2);
      expect(
        history.rows.value.some((r) => r.id === held.messageId || r.text.includes('abandoned')),
      ).toBe(false);
    } finally {
      await next.close();
    }
  } finally {
    await fs.rm(gate, { force: true });
    await c.close();
  }
}, 20000);

test.each([false, true])(
  'marker write failure never reports successful delivery (held: %s)',
  async (held) => {
    const { c, channel, fence, post, log, users } = await nativeImages();
    const turn = path.join(h.root, 'turn-gate'),
      input = path.join(h.root, 'input-gate');
    let pending: Promise<unknown> | undefined;
    try {
      const room = () => c.board.channels.value.find((r) => r.name === channel)!;
      await fs.writeFile(input, '');
      if (held) {
        await fs.writeFile(turn, '');
        expect(await c.send({ ...fence, text: 'SMOKE-GATE' })).toMatchObject({ ok: true });
        await waitFor(() => room().busy, 'gated turn');
      }
      const sending = post({ ...fence, text: 'Return 1', image: png }).then((r) => r.json());
      pending = sending;
      const receipt = held ? ((await sending) as { messageId: string }) : undefined;
      if (receipt) {
        expect(receipt).toMatchObject({ ok: true, promptAccepted: false, disposition: 'queued' });
        await fs.rm(turn);
      }
      await waitFor(
        () => fs.stat(path.join(h.root, 'inputs.jsonl')).catch(() => false),
        'image preflight',
      );
      // Occupy the reserved slot in the disposable fixture store so the marker write must refuse it.
      const db = new DatabaseSync(path.join(h.env.PI_TROUTLINE_DIR, 'server', 'store.sqlite'));
      try {
        const table = '"troutline.rooms:troutline.lines"';
        const cursor = db
          .prepare(
            'SELECT sequence FROM "troutline.rooms:troutline.line-reservations" WHERE channel = ?',
          )
          .get(channel);
        const sequence = Number(cursor?.['sequence']);
        expect(sequence).toBeGreaterThan(0);
        // The previous build parses every value from the unchanged transcript table as a row.
        for (const line of db.prepare(`SELECT channel, sequence, value FROM ${table}`).all())
          expect(JSON.parse(String(line['value']))).toMatchObject({
            channel: line['channel'],
            roomSequence: line['sequence'],
            id: expect.any(String),
          });
        db.prepare(`INSERT INTO ${table} (channel, sequence, value, "$v") VALUES (?, ?, ?, 1)`).run(
          channel,
          sequence,
          JSON.stringify({
            id: 'occupied',
            ts: new Date().toISOString(),
            channel,
            roomSequence: sequence,
            kind: 'system',
            author: 'system',
            text: 'fixture row',
          }),
        );
      } finally {
        db.close();
      }
      await fs.rm(input);
      if (receipt) {
        const outcome = await waitFor(() => {
          const current = room();
          return (
            'queueOutcomes' in current &&
            current.queueOutcomes?.find((o) => o.id === receipt.messageId)
          );
        }, 'held image marker failure outcome');
        expect(outcome.outcome).toBe('unknown');
      } else expect(await sending).toEqual({ ok: false, error: 'unknown' });
      await waitFor(() => !room().busy, 'native image turn settled');
      expect((await users(fence)).at(-1)).toEqual([
        { type: 'text', text: 'Return 1' },
        { type: 'image', ...png },
      ]);
      expect(log.rows.value.some((r) => r.presentation === 'screenshot')).toBe(false);
    } finally {
      await fs.rm(turn, { force: true });
      await fs.rm(input, { force: true });
      await pending?.catch(() => {});
      await c.close();
    }
  },
  20000,
);

test('images require a live exact member, view, generation and image-capable model; refusal never submits the caption', async () => {
  const { c, room, guest, say, image, log, users } = await sharedImages();
  try {
    const old = guest();
    for (const text of [
      'work: never delivered',
      'missing: never delivered',
      'work, review: never delivered',
      'review: /help',
    ])
      expect(await image(old, text)).toMatchObject({ ok: false });
    for (const f of [
      { ...old, view: 'wrong' },
      { ...old, generation: 'wrong' },
      { ...old, channel: 'lobby' },
    ])
      expect(await image(f, 'review: stale')).toMatchObject({ ok: false });
    const primary = memberFence(room(), 'work');
    expect(await c.send({ ...primary, text: '/model board-proof/text-only' })).toMatchObject({
      ok: true,
    });
    expect(await image(primary, 'never delivered')).toMatchObject({
      ok: false,
      error: 'image-unsupported',
    });
    expect(await say('/new review')).toMatchObject({ ok: true });
    expect(await image(old, 'review: old conversation')).toMatchObject({
      ok: false,
      error: 'stale',
    });
    expect(await say('/kill --nick review')).toMatchObject({ ok: true });
    expect(await image(guest(), 'review: offline')).toMatchObject({ ok: false });
    expect(room().members.find((m) => m.nick === 'review')!.online).toBe(false);
    expect(await say('/open --nick review')).toMatchObject({ ok: true });
    for (const nick of ['review', 'work'])
      expect(await users(memberFence(room(), nick), nick)).toEqual([]);
    expect(log.rows.value.filter((r) => r.kind === 'chat')).toEqual([]);
  } finally {
    await c.close();
  }
}, 20000);

test.each([false, true])(
  'loss during image preflight cannot deliver to the replacement (board held: %s)',
  async (held) => {
    const { c, guest, say, image, log, users, room } = await sharedImages();
    const gate = path.join(h.root, 'input-gate'),
      run = path.join(h.root, 'turn-gate');
    try {
      await fs.writeFile(gate, '');
      if (held) {
        await fs.writeFile(run, '');
        expect(await say('review: SMOKE-GATE')).toMatchObject({ ok: true });
        await waitFor(
          () => room().members.some((m) => m.nick === 'review' && m.busy),
          'guest busy',
        );
      }
      const old = guest(),
        pending = image(old, 'review: Return 1');
      if (held) {
        expect(await pending).toMatchObject({ ok: true, disposition: 'queued' });
        await fs.rm(run);
      }
      await waitFor(
        () => fs.stat(path.join(h.root, 'inputs.jsonl')).catch(() => false),
        'native extension input hook before provider',
      );
      expect(await say('/kill --nick review')).toMatchObject({ ok: true });
      if (held) {
        const { messageId } = await pending;
        await waitFor(
          () =>
            room().queueOutcomes?.some(
              (q) => q.id === messageId && q.memberId === old.memberId && q.outcome === 'unknown',
            ),
          'lost admission remains unknown',
        );
      } else expect(await pending).toMatchObject({ ok: false });
      await fs.unlink(gate);
      expect(room().members.find((m) => m.nick === 'review')!.online).toBe(false);
      expect(await say('/open --nick review')).toMatchObject({ ok: true });
      expect(guest().view).not.toBe(old.view);
      expect(await users(guest(), 'review')).toEqual(
        held ? [[{ type: 'text', text: 'SMOKE-GATE' }]] : [],
      );
      expect(log.rows.value.filter((r) => r.presentation === 'screenshot')).toEqual([]);
      expect(
        (await fs.readFile(path.join(h.root, 'inputs.jsonl'), 'utf8')).trim().split('\n'),
      ).toHaveLength(1);
    } finally {
      await fs.rm(run, { force: true });
      await fs.rm(gate, { force: true });
      await c.close();
    }
  },
  20000,
);

test('identical held captions mark only the turn whose transformed native input still has an image', async () => {
  const dir = path.join(h.env.PI_CODING_AGENT_DIR, 'extensions');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'transform-image.ts'),
    `export default pi => pi.on('input', e => {
      if (e.images?.length) return {action:'transform',text:'SMOKE-IMAGE',
        images:e.images[0].mimeType==='image/jpeg' ? [] : [${JSON.stringify({ type: 'image', ...jpeg })}]};
    });`,
  );
  const { c, guest, say, image, log, users, room } = await sharedImages();
  const gate = path.join(h.root, 'turn-gate');
  try {
    await fs.writeFile(gate, '');
    const prior = (await say('review: SMOKE-GATE')) as { row: { roomSequence: number } };
    expect(prior).toMatchObject({ ok: true });
    await waitFor(() => room().members.find((m) => m.nick === 'review')?.busy, 'gated turn');
    const removed = await image(guest(), 'review: same caption', jpeg);
    const kept = await image(guest(), 'review: same caption', png);
    for (const receipt of [removed, kept])
      expect(receipt).toMatchObject({ ok: true, disposition: 'queued' });
    expect(removed.messageId).not.toBe(kept.messageId);
    expect(await image(guest(), 'review: exceeds resident limit')).toMatchObject({
      ok: false,
      error: 'capacity',
    });
    const markers = () => log.rows.value.filter((r) => r.presentation === 'screenshot');
    expect(markers()).toEqual([]);
    await fs.rm(gate);
    await waitFor(
      () =>
        log.rows.value.filter((r) => r.text === 'Image received').length === 2 &&
        !room().busy &&
        !room().queuedPromptIds.length,
      'both transformed native turns settled',
    );
    expect(await users(guest(), 'review')).toEqual([
      [{ type: 'text', text: 'SMOKE-GATE' }],
      [{ type: 'text', text: 'SMOKE-IMAGE' }],
      [
        { type: 'text', text: 'SMOKE-IMAGE' },
        { type: 'image', ...jpeg },
      ],
    ]);
    expect(markers()).toMatchObject([
      { id: kept.messageId, text: 'same caption\n[image attached]' },
    ]);
    expect(room()).toMatchObject({
      queueOutcomes: expect.arrayContaining([
        { id: removed.messageId, memberId: guest().memberId, outcome: 'failed' },
        { id: kept.messageId, memberId: guest().memberId, outcome: 'handed-off' },
      ]),
    });
    const abandoned = prior.row.roomSequence + 1;
    expect(log.rows.value.some((r) => r.roomSequence === abandoned)).toBe(false);
    expect(markers()[0]!.roomSequence).toBe(abandoned + 1);
  } finally {
    await fs.rm(gate, { force: true });
    await c.close();
  }
}, 20000);

test.each([
  ['handled', 'image-rejected'],
  ['drop', 'image-dropped'],
])(
  'native input extension %s cannot produce a false screenshot receipt',
  async (action, error) => {
    const dir = path.join(h.env.PI_CODING_AGENT_DIR, 'extensions');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'image-outcome.ts'),
      `import fs from 'node:fs'; import path from 'node:path';
       export default pi => pi.on('input', event => {
         if (!event.images?.length) return {action:'continue'};
         fs.appendFileSync(path.join(process.env.TMPDIR,'image-inputs'),event.text+'\\n');
         return ${action === 'handled' ? "{action:'handled'}" : "{action:'transform',text:event.text,images:[]}"};
       });`,
    );
    const { c, fence, post, log, users } = await nativeImages();
    try {
      const receipt = await (await post({ ...fence, text: 'SMOKE-IMAGE', image: png })).json();
      expect(await fs.readFile(path.join(h.root, 'image-inputs'), 'utf8')).toBe('SMOKE-IMAGE\n');
      await waitFor(
        () => !c.board.channels.value.find((r) => r.name === 'work')?.busy,
        'native input settled',
      );
      const native = await users(fence);
      expect(native.length).toBeLessThanOrEqual(1);
      expect(JSON.stringify(native)).not.toContain(png.data);
      expect.soft(receipt, JSON.stringify({ native, receipt })).toMatchObject({ ok: false, error });
      expect(log.rows.value.filter((r) => r.presentation === 'screenshot')).toEqual([]);
    } finally {
      await c.close();
    }
  },
  15000,
);
