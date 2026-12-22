import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from 'vitest';
import { Terminal } from '../server/contracts.mjs';
import { alive, harness, setupBoard } from './board-fixture.ts';
import { waitFor } from './harness.mjs';
import { openShared, memberFence, recipient, sharedRoom, nativeUsers } from './room-test.ts';

test('refused roster changes do not start workers; restart restores the acknowledged membership without replay', async () => {
  await setupBoard();
  await harness.configureLocalProvider();
  let proc = await harness.startBoard(),
    c = await harness.chord();
  try {
    await c.send({ channel: 'lobby', text: '/open work' });
    const solo = await waitFor(
      () => c.board.channels.value.find((r) => r.name === 'work' && r.online),
      'primary online',
    );
    const fence = { channel: 'work', generation: solo.generation, view: solo.controlView };
    expect(await c.send({ ...fence, text: '/invite review' })).toMatchObject({ ok: true });
    const room = await waitFor(
      () =>
        c.board.channels.value.find(
          (r) => r.name === 'work' && 'members' in r && r.members.every((m) => m.online),
        ),
      'committed membership',
    );
    const identities = room.members.map((m: { id: string; nick: string; generation: string }) => [
      m.id,
      m.nick,
      m.generation,
    ]);
    const starts = await fs.readFile(path.join(harness.root, 'agents.jsonl'), 'utf8');
    expect(
      await c.send({
        channel: 'work',
        roomId: room.roomId,
        revision: room.revision - 1,
        text: '/invite ghost',
      }),
    ).toMatchObject({ ok: false, error: 'stale' });
    await c.close();
    proc.child.kill('SIGTERM');
    await proc.closed;
    proc = await harness.startBoard();
    c = await harness.chord();
    const restored = c.board.channels.value.find((r) => r.name === 'work');
    if (!restored || !('members' in restored)) throw Error('lost roster');
    expect(restored.members.map((m) => [m.id, m.nick, m.generation])).toEqual(identities);
    expect(restored.members.every((m) => !m.online)).toBe(true);
    expect(await fs.readFile(path.join(harness.root, 'agents.jsonl'), 'utf8')).toEqual(starts);
    expect((await c.transcript('work')).rows.value.filter((r) => r.kind === 'chat')).toEqual([]);
  } finally {
    await c.close();
    proc.child.kill('SIGTERM');
    await proc.closed;
  }
}, 12000);

async function board() {
  await setupBoard();
  await harness.configureLocalProvider();
  await harness.startBoard();
  return harness.chord();
}

test('/open commits the switch separately from its authored, recipient-fenced prompt', async () => {
  const c = await board();
  try {
    const room = await openShared(c, 'work', 'review');
    const open = (prompt: string, fence = {}) =>
      c.send({
        ...fence,
        channel: 'lobby',
        text: '/open work ' + prompt,
        author: 'Lydia',
        roomId: room.roomId,
        revision: room.revision!,
      });
    for (const [prompt, fence] of [
      ['review: SMOKE-R', memberFence(room, 'work')],
      ['missing: SMOKE-R', memberFence(room, 'review')],
      ['work, review: SMOKE-R', {}],
      ['SMOKE-R', {}],
    ] as const)
      expect(await open(prompt, fence)).toMatchObject({
        ok: true,
        switchTo: 'work',
        prompt: { ok: false, error: 'stale' },
      });
    expect(await open('review: SMOKE-R', memberFence(room, 'review'))).toMatchObject({
      ok: true,
      switchTo: 'work',
      prompt: {
        ok: true,
        promptAccepted: true,
        row: {
          author: 'Lydia',
          text: 'SMOKE-R',
          targetMemberId: recipient(room, 'review').memberId,
        },
      },
    });
    const log = await c.transcript('work');
    await waitFor(
      () => log.rows.value.some((r) => r.text === 'Fresh review reply') && !sharedRoom(c).busy,
      'guest answered once',
    );
    expect(await nativeUsers(c, sharedRoom(c), 'work')).toEqual([]);
    expect(await nativeUsers(c, sharedRoom(c), 'review')).toEqual([
      [{ type: 'text', text: 'SMOKE-R' }],
    ]);
    expect(await open('SMOKE-P', memberFence(room, 'work'))).toMatchObject({
      ok: true,
      switchTo: 'work',
      prompt: { ok: true, row: { targetMemberId: room.defaultMemberId, author: 'Lydia' } },
    });
    await waitFor(
      () => log.rows.value.some((r) => r.text === 'Primary initial reply') && !sharedRoom(c).busy,
      'default member answered',
    );
    expect(
      await open('work, review: SMOKE-SELECT', {
        recipients: ['work', 'review'].map((n) => recipient(room, n)),
      }),
    ).toMatchObject({
      ok: true,
      switchTo: 'work',
      prompt: {
        ok: true,
        row: {
          author: 'Lydia',
          recipients: [
            { nick: 'work', outcome: 'accepted' },
            { nick: 'review', outcome: 'accepted' },
          ],
        },
      },
    });
    expect(
      await c.send({ channel: 'lobby', text: '/open solo ' + 'x'.repeat(32769) }),
    ).toMatchObject({
      ok: true,
      switchTo: 'solo',
      prompt: { ok: false, error: 'invalid' },
    });
    expect(c.board.channels.value.some((r) => r.name === 'solo')).toBe(true);
    for (const nick of ['work', 'review'])
      expect(
        await c.send({ ...memberFence(sharedRoom(c), nick), text: '/kill --nick ' + nick }),
      ).toMatchObject({ ok: true });
    expect(
      await c.send({ ...memberFence(sharedRoom(c), 'work'), text: '/kill', confirm: true }),
    ).toMatchObject({ ok: true });
    const closed = sharedRoom(c);
    expect(closed.closed).toBe(true);
    expect(
      await c.send({
        ...memberFence(closed, 'review'),
        channel: 'lobby',
        text: '/open work review: SMOKE-R',
      }),
    ).toMatchObject({
      ok: true,
      switchTo: 'work',
      prompt: { ok: false, error: 'stale' },
    });
    expect(sharedRoom(c)).toMatchObject({ closed: false, online: false });
  } finally {
    await c.close();
  }
}, 20000);

test('cross-room kick removes only the exact guest; a saved list cannot narrow or follow a reinvite', async () => {
  const c = await board();
  try {
    const name = '_ops';
    const room = () => sharedRoom(c, name);
    const before = await openShared(c, name, 'review');
    const old = memberFence(before, 'review');
    const multicast = {
      channel: name,
      roomId: before.roomId,
      text: 'review, _ops: SMOKE-SELECT',
      recipients: [recipient(before, 'review'), recipient(before, name)],
    };
    const log = await c.transcript(name),
      lobby = await c.transcript('lobby');
    for (const nick of [name, 'rev', 'missing'])
      expect(
        await c.send({ ...old, channel: 'lobby', text: `/kick #${name} ${nick}` }),
      ).toMatchObject({ ok: false });
    expect(
      await c.send({
        ...old,
        channel: 'lobby',
        text: `/kick #${name} ReViEw literal [reason]`,
        author: 'Sam',
      }),
    ).toMatchObject({ ok: true });
    await waitFor(() => room().members.length === 1, 'guest removed');
    expect(await c.send({ ...memberFence(room(), name), text: '/invite review' })).toMatchObject({
      ok: true,
    });
    await waitFor(
      () => room().members.some((m) => m.nick === 'review' && m.online),
      'replacement online',
    );
    expect(recipient(room(), 'review').memberId).not.toBe(old.memberId);
    const kick = `[TL] review was kicked off [#${name}] by Sam [literal [reason]]`;
    expect(log.rows.value.filter((r) => r.text === kick)).toHaveLength(1);
    expect(lobby.rows.value.some((r) => r.text === kick)).toBe(false);
    expect(
      await c.send({ ...old, revision: room().revision, text: '/kick review edited reason' }),
    ).toMatchObject({ ok: false, error: 'stale' });
    for (const recipients of [
      multicast.recipients,
      multicast.recipients.slice(1),
      [recipient(room(), name), recipient(room(), 'review')],
    ])
      expect(await c.send({ ...multicast, recipients })).toMatchObject({
        ok: false,
        error: 'stale',
      });
    expect(log.rows.value.filter((r) => r.kind === 'chat')).toEqual([]);
    const ask = c.send({ ...memberFence(room(), name), text: '/ask-proof' });
    await waitFor(
      () => room().members.find((m) => m.nick === name)?.waiting,
      'primary waiting on native dialog',
    );
    expect(
      await c.send({
        ...multicast,
        recipients: [recipient(room(), 'review'), recipient(room(), name)],
      }),
    ).toMatchObject({ ok: false, blocked: [{ nick: name, error: 'needs-reply' }] });
    const primary = room().members.find((m) => m.nick === name)!;
    const f = memberFence(room(), name),
      ui = (await c.board.dialog({ ...f, revision: primary.uiRevision! }, c.ctx)) as {
        dialog: { token: string };
      };
    await c.board.dialog({ ...f, token: ui.dialog.token, answer: { value: 'two' } }, c.ctx);
    await ask;
    for (const nick of [name, 'review']) expect(await nativeUsers(c, room(), nick)).toEqual([]);
    expect(log.rows.value.filter((r) => r.text === 'SMOKE-SELECT')).toEqual([]);
    expect(
      await c.send({
        ...multicast,
        recipients: [recipient(room(), 'review'), recipient(room(), name)],
      }),
    ).toMatchObject({ ok: true });
    await waitFor(
      () => log.rows.value.filter((r) => r.text === 'Selected recipients only').length === 2,
      'two native answers',
    );
    expect(
      log.rows.value
        .filter((r) => r.assistant)
        .map((r) => r.senderMemberId)
        .sort(),
    ).toEqual(
      room()
        .members.map((m) => m.id)
        .sort(),
    );
    expect(
      log.rows.value.filter((r) => r.text === 'SMOKE-SELECT' && r.assistant === false),
    ).toHaveLength(1);
  } finally {
    await c.close();
  }
}, 20000);

test('post-dispatch multicast reports the native acceptance, explicit refusal and lost terminal receipt once', async () => {
  const c = await board();
  try {
    await openShared(c, 'work', 'review');
    const room = () => sharedRoom(c);
    const refused = await c.host.get(Terminal, { lease: 'declines' }, c.ctx),
      lost = await c.host.get(Terminal, { lease: 'drops' }, c.ctx);
    for (const [nick, ref] of [
      ['one', refused],
      ['two', lost],
    ] as const)
      await ref.attach({ channel: 'work', nick, sessionId: nick, cwd: harness.cwd }, c.ctx);
    await waitFor(() => room().members.length === 4, 'room full');
    expect(await c.send({ ...memberFence(room(), 'work'), text: '/invite extra' })).toMatchObject({
      ok: false,
    });
    const requests: string[] = [];
    await refused.request.on(async ({ value }) => {
      requests.push('one:' + value.payload);
      await refused.finish({ id: value.id, result: { ok: false, error: 'refused' } }, c.ctx);
    }, c.ctx);
    await lost.request.on(async ({ value }) => {
      requests.push('two:' + value.payload);
      await lost.detach(c.ctx);
    }, c.ctx);
    const nicks = ['review', 'one', 'two'];
    const sub = 'ab'.repeat(16);
    const result = await c.send({
      channel: 'work',
      roomId: room().roomId,
      text: 'review, one, two: SMOKE-SELECT',
      submissionId: sub,
      recipients: nicks.map((n) => recipient(room(), n)),
    });
    const outcomes = ['accepted', 'not sent', 'unknown'];
    expect(result).toMatchObject({
      ok: true,
      row: {
        submissionId: sub,
        recipients: nicks.map((nick, i) => ({
          nick,
          memberId: recipient(room(), nick).memberId,
          outcome: outcomes[i],
        })),
      },
    });
    expect(requests.sort()).toEqual(['one:SMOKE-SELECT', 'two:SMOKE-SELECT']);
    const log = await c.transcript('work');
    await waitFor(
      () => log.rows.value.some((r) => r.text === 'Selected recipients only') && !room().busy,
      'only the native recipient answered',
    );
    expect(await nativeUsers(c, room(), 'work')).toEqual([]);
    expect(await nativeUsers(c, room(), 'review')).toEqual([
      [{ type: 'text', text: 'SMOKE-SELECT' }],
    ]);
    const again = await harness.chord();
    try {
      expect(
        (await again.transcript('work')).rows.value.filter((r) => r.submissionId === sub),
      ).toHaveLength(1);
    } finally {
      await again.close();
    }
  } finally {
    await c.close();
  }
}, 20000);

test('a sender disconnecting after dispatch cannot withdraw or replay the two original recipients', async () => {
  const c = await board(),
    sender = await harness.chord();
  try {
    await openShared(c, 'work', 'review');
    const terminal = await c.host.get(Terminal, { lease: 'withhold-receipt' }, c.ctx);
    await terminal.attach(
      { channel: 'work', nick: 'desk', sessionId: 'reader', cwd: harness.cwd },
      c.ctx,
    );
    const room = () => sharedRoom(c),
      events: string[] = [];
    await terminal.request.on(({ value }) => {
      events.push(value.id);
    }, c.ctx);
    const submissionId = '35'.repeat(16);
    const log = await c.transcript('work');
    const pending = sender
      .send({
        channel: 'work',
        roomId: room().roomId,
        text: 'review, desk: SMOKE-Q',
        submissionId,
        recipients: ['review', 'desk'].map((n) => recipient(room(), n)),
      })
      .then(
        () => true,
        () => false,
      );
    await waitFor(() => events.length === 1, 'terminal received selected prompt');
    await sender.close();
    expect(await pending).toBe(false);
    await terminal.finish(
      { id: events[0]!, result: { ok: true, disposition: 'submitted' } },
      c.ctx,
    );
    await waitFor(
      () => log.rows.value.some((r) => r.text.startsWith('Review finding')) && !room().busy,
      'native reply and peer receipt committed',
    );
    const reconnected = await harness.chord();
    try {
      const rows = (await reconnected.transcript('work')).rows.value.filter(
        (r) => r.submissionId === submissionId,
      );
      expect(rows).toMatchObject([
        {
          text: 'SMOKE-Q',
          recipients: [
            { nick: 'review', outcome: 'accepted' },
            { nick: 'desk', outcome: 'submitted' },
          ],
        },
      ]);
      expect(await nativeUsers(c, room(), 'review')).toEqual([[{ type: 'text', text: 'SMOKE-Q' }]]);
      expect(events).toHaveLength(1);
    } finally {
      await reconnected.close();
    }
  } finally {
    await sender.close();
    await c.close();
  }
}, 20000);

test('offline broadcast wakes only the saved conversations; close/reopen and open-all never replay', async () => {
  const c = await board();
  try {
    const name = '123',
      room = () => sharedRoom(c, name),
      send = (nick: string, text: string, extra = {}) =>
        c.send({ ...memberFence(room(), nick), text, ...extra });
    await openShared(c, name, 'review', 'qa', 'build');
    const log = await c.transcript(name);
    for (const nick of ['review', 'qa', 'build'])
      expect(await send(nick, '/kill --nick ' + nick)).toMatchObject({ ok: true });
    await waitFor(() => room().members.filter((m) => m.online).length === 1, 'three offline');
    const notice = () =>
      c.send({
        channel: name,
        roomId: room().roomId,
        revision: room().revision,
        text: '/notice SMOKE-HANDOFF',
        recipients: room().members.map((m) => recipient(room(), m.nick)),
      });
    expect(await notice()).toMatchObject({ ok: false, error: 'admission' }); // Three simultaneous starts would exceed two starting slots.
    expect(log.rows.value.filter((r) => r.kind === 'chat')).toEqual([]);
    expect(await send('build', '/open --nick build')).toMatchObject({ ok: true });
    expect(await notice()).toMatchObject({ ok: true });
    await waitFor(
      () =>
        log.rows.value.filter((r) => r.text === 'Explicit excerpt received').length === 4 &&
        !room().busy,
      'four native answers',
    );
    expect(log.rows.value.filter((r) => r.assistant === false)).toHaveLength(1);
    for (const { nick } of room().members)
      expect(await send(nick, '/kill --nick ' + nick)).toMatchObject({ ok: true });
    expect(await send(name, '/kill', { confirm: true })).toMatchObject({ ok: true });
    await waitFor(() => room().closed, 'closed');
    expect(await send('review', '/kick review')).toMatchObject({ ok: false });
    expect(
      await c.send({
        channel: 'lobby',
        text: '/open ' + name,
        roomId: room().roomId,
        revision: room().revision,
      }),
    ).toMatchObject({ ok: true });
    expect(room().members.some((m) => m.online)).toBe(false);
    expect(await send(name, '/open --nick *')).toMatchObject({ ok: true });
    for (const { nick } of room().members)
      expect(await nativeUsers(c, room(), nick)).toEqual([
        [{ type: 'text', text: 'SMOKE-HANDOFF' }],
      ]);
  } finally {
    await c.close();
  }
}, 35000);

test('eight-worker admission counts a closing guest until its native process exits', async () => {
  const c = await board();
  const starts = async () =>
    (await fs.readFile(path.join(harness.root, 'agents.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { id: string; pid: number });
  try {
    const full = await openShared(c, 'first', 'a', 'b', 'c');
    await openShared(c, 'second', 'a', 'b', 'c');
    // Remove a guest from the roster. It still occupies a worker slot until Chord finishes stopping it.
    const retiring = memberFence(full, 'c'),
      pid = (await starts()).find((s) => s.id === retiring.generation)!.pid;
    expect(await starts()).toHaveLength(8);
    process.kill(pid, 'SIGSTOP');
    const kick = c.send({ ...retiring, text: '/kick c' });
    try {
      await waitFor(
        () => sharedRoom(c, 'first').members.length === 3,
        'membership removal committed',
      );
      const invite = () =>
        c.send({ ...memberFence(sharedRoom(c, 'first'), 'first'), text: '/invite replacement' });
      expect(await invite()).toMatchObject({ ok: false, error: 'capacity' });
      expect(await starts()).toHaveLength(8);
    } finally {
      if (alive(pid)) process.kill(pid, 'SIGCONT');
    }
    expect(await kick).toMatchObject({ ok: true });
    expect(
      await c.send({
        ...memberFence(sharedRoom(c, 'first'), 'first'),
        text: '/invite replacement',
      }),
    ).toMatchObject({ ok: true });
    expect(await starts()).toHaveLength(9);
    expect((await c.transcript('first')).rows.value.filter((r) => r.kind === 'chat')).toEqual([]);
  } finally {
    await c.close();
  }
}, 35000);

test('a committed invite reports native startup failure and explicitly reopens the same guest', async () => {
  const c = await board();
  const root = path.join(harness.env.PI_TROUTLINE_DIR, 'sessions');
  try {
    const initial = await openShared(c, 'work', 'review');
    await fs.rename(root, root + '.saved');
    try {
      await fs.writeFile(root, 'cannot create another session directory');
      expect(
        await c.send({ ...memberFence(initial, 'work'), text: '/invite audit' }),
      ).toMatchObject({
        ok: false,
        inviteCommitted: true,
        error: expect.stringContaining('/open --nick audit'),
      });
    } finally {
      await fs.rm(root, { force: true });
      await fs.rename(root + '.saved', root);
    }
    const room = () => sharedRoom(c),
      guest = () => memberFence(room(), 'audit');
    const id = guest().memberId;
    expect(room().members.find((m) => m.id === id)).toMatchObject({ online: false });
    expect(await c.send({ ...memberFence(room(), 'work'), text: '/invite audit' })).toMatchObject({
      ok: false,
    });
    expect(await c.send({ ...guest(), text: '/open --nick audit' })).toMatchObject({ ok: true });
    expect(guest().memberId).toBe(id);
    expect(await nativeUsers(c, room(), 'audit')).toEqual([]);
    expect((await c.transcript('work')).rows.value.filter((r) => r.kind === 'chat')).toEqual([]);
  } finally {
    await c.close();
  }
}, 20000);

test('a replaced working directory cannot enroll new members behind a live primary', async () => {
  const c = await board();
  try {
    const initial = await openShared(c, 'work', 'review');
    expect(
      await c.send({ ...memberFence(initial, 'review'), text: '/kill --nick review' }),
    ).toMatchObject({ ok: true });
    const starts = await fs.readFile(path.join(harness.root, 'agents.jsonl'), 'utf8');
    await fs.rename(harness.cwd, harness.cwd + '.saved');
    await fs.mkdir(harness.cwd);
    const room = () => sharedRoom(c);
    const invite = await c.send({ ...memberFence(room(), 'work'), text: '/invite audit' });
    expect(invite).toMatchObject({ ok: false });
    const reopen = await c
      .send({ ...memberFence(room(), 'review'), text: '/open --nick review' })
      .catch(() => ({ ok: false }));
    expect(reopen).toMatchObject({ ok: false });
    expect(await fs.readFile(path.join(harness.root, 'agents.jsonl'), 'utf8')).toBe(starts);
    expect(room().members.map((m) => m.nick)).toEqual(['work', 'review']);
  } finally {
    await c.close();
  }
}, 20000);

test.each(['part', 'kill'])(
  'open-all must not resurrect a guest after /%s while the first native worker is starting',
  async (action) => {
    const c = await board();
    try {
      const room = () => sharedRoom(c),
        send = (nick: string, text: string) => c.send({ ...memberFence(room(), nick), text });
      await openShared(c, 'work', 'review');
      for (const nick of ['work', 'review'])
        expect(await send(nick, '/kill --nick ' + nick)).toMatchObject({ ok: true });
      const ext = path.join(harness.env.PI_CODING_AGENT_DIR, 'extensions', 'gate.ts');
      await fs.writeFile(
        ext,
        `export default pi => pi.on('session_start',async (_,ctx)=>{await ctx.ui.input('Release start');});`,
      );
      const opening = send('work', '/open --nick *').catch((e) => ({
        ok: false,
        error: String(e),
      }));
      await waitFor(() => room().members[0]?.waiting, 'first worker paused at startup');
      try {
        expect(
          await send('review', action === 'part' ? '/part review' : '/kill --nick review'),
        ).toMatchObject({ ok: true });
        await fs.unlink(ext); // A resurrected guest would bind normally, not hang the test.
        const m = room().members[0]!,
          f = memberFence(room(), 'work');
        const dialog = (await c.board.dialog({ ...f, revision: m.uiRevision! }, c.ctx)) as {
          dialog: { token: string };
        };
        expect(
          await c.board.dialog(
            { ...f, token: dialog.dialog.token, answer: { value: 'ready' } },
            c.ctx,
          ),
        ).toMatchObject({ ok: true });
        await opening;
        expect(
          room()
            .members.filter((m) => m.online)
            .map((m) => m.nick),
        ).toEqual(['work']);
        expect(room().members.map((m) => m.nick)).toEqual(
          action === 'part' ? ['work'] : ['work', 'review'],
        );
      } finally {
        await fs.rm(ext, { force: true });
      }
    } finally {
      await c.close();
    }
  },
  20000,
);
