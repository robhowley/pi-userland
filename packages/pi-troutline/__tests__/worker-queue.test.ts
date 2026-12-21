import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { draftKey, mountIrc, submitGate } from './browser-fixture.ts';
import { setup, waitFor } from './harness.mjs';
import { memberFence, nativeUsers, recipient, sharedRoom } from './room-test.ts';
import { sdkRoom } from './sdk-test-room.ts';

test.each(['/notice', 'work, review:'])(
  '%s cannot bypass an earlier ordinary hold on a binding member',
  async (address) => {
    const h = await setup();
    const gate = path.join(h.root, 'startup-gate');
    try {
      await h.configureLocalProvider();
      await fs.writeFile(
        path.join(h.env.PI_CODING_AGENT_DIR, 'extensions', 'bind-gate.ts'),
        `import fs from 'node:fs';
         import path from 'node:path';
         import { setTimeout as delay } from 'node:timers/promises';
         const gate = path.join(process.env.TMPDIR, 'startup-gate');
         export default pi => pi.on('session_start', async () => {
           if (!fs.existsSync(gate)) return;
           fs.writeFileSync(gate + '.entered', '');
           for (let i = 0; fs.existsSync(gate) && i < 1000; i++) await delay(10);
         });`,
      );
      await h.startBoard();
      const c = await h.chord();
      let invite: ReturnType<typeof c.send> | undefined;
      try {
        expect(await c.send({ channel: 'lobby', text: '/open work' })).toMatchObject({ ok: true });
        const solo = await waitFor(
          () =>
            c.board.channels.value.find((r) => r.name === 'work' && 'generation' in r && r.online),
          'primary ready',
        );
        await fs.writeFile(gate, '');
        invite = c.send({
          channel: 'work',
          view: solo.controlView,
          generation: solo.generation,
          text: '/invite review',
        });
        const room = () => sharedRoom(c);
        await waitFor(
          () => fs.stat(gate + '.entered').catch(() => false),
          'guest in native startup before binding',
        );
        expect(
          await c.send({ ...memberFence(room(), 'review'), text: 'review: SMOKE-R' }),
        ).toMatchObject({
          ok: true,
          promptAccepted: false,
          disposition: 'queued',
        });
        const later = await c.send({
          ...memberFence(room(), 'work'),
          text: address + ' SMOKE-SELECT',
          recipients: [recipient(room(), 'work'), recipient(room(), 'review')],
        });
        expect(later).toMatchObject({
          ok: true,
          row: {
            recipients: [
              { nick: 'work', outcome: 'accepted' },
              { nick: 'review', outcome: 'held' },
            ],
          },
        });
        await fs.rm(gate);
        expect(await invite).toMatchObject({ ok: true });
        const log = await c.transcript('work');
        await waitFor(
          () =>
            log.rows.value.filter((r) => r.text === 'Selected recipients only').length === 2 &&
            !room().busy,
          'both recipients handled the later send',
        );
        expect(await nativeUsers(c, room(), 'review')).toEqual([
          [{ type: 'text', text: 'SMOKE-R' }],
          [{ type: 'text', text: 'SMOKE-SELECT' }],
        ]);
      } finally {
        await fs.rm(gate, { force: true });
        await invite?.catch(() => {});
        await c.close();
      }
    } finally {
      await h.cleanup();
    }
  },
  15000,
);

test('live queue IDs invalidate the paste picker and keep arriving queued rows out', async () => {
  const room = { name: 'work', type: 'owned', online: true },
    browser = await mountIrc({ channels: [room], initialChannel: 'work' });
  const { node, roster, message } = browser;
  const row = {
    id: 'held',
    channel: 'work',
    kind: 'chat',
    assistant: false,
    author: 'rob',
    text: 'Identical text',
    ts: new Date().toISOString(),
  };
  message(row);
  const paste = async () => {
    const input = node('input');
    input.value = '/paste';
    input.oninput!();
    await input.onkeydown!(draftKey('Escape'));
    await input.onkeydown!(draftKey('Enter'));
  };
  await paste();
  const dialog = node('pasteDialog'),
    pick = dialog.children.find((e) => e.className === 'paste-rows')!.children[0]!;
  expect(pick.textContent).toContain(row.text);
  roster([{ ...room, queuedPromptIds: ['held', 'held-next'] }]);
  expect(dialog.open).toBe(false);
  message({ ...row, id: 'held-next' });
  await paste();
  await pick.onclick?.();
  expect(dialog.textContent).toContain('No eligible saved messages');
  expect(
    node('log').children.flatMap((r) => r.querySelector('.chat-body')?.textContent ?? []),
  ).toEqual([row.text + ' [queued]', row.text + ' [queued]']);
});

test.each(['live second tab', 'reloaded transcript'])(
  'duplicate held text marks only the exact recalled row in a %s',
  async (mode) => {
    const room = { name: 'work', type: 'owned', online: true, queuedPromptIds: ['one'] },
      row = {
        channel: 'work',
        kind: 'chat',
        assistant: false,
        author: 'Lydia',
        text: 'identical',
        ts: new Date().toISOString(),
        presentation: 'board-held',
      };
    const lines = [
      { ...row, id: 'one' },
      { ...row, id: 'two' },
      {
        channel: 'work',
        kind: 'system',
        id: 'receipt',
        text: 'recalled before delivery',
        presentation: { type: 'queue-recall', rowId: 'two' },
      },
    ];
    const browser = await mountIrc({
      channels: [room],
      initialChannel: 'work',
      history: async () => (mode === 'live second tab' ? [] : lines),
    });
    if (mode === 'live second tab') for (const line of lines) browser.message(line);
    expect(
      browser.node('log').children.flatMap((r) => r.querySelector('.chat-body')?.textContent ?? []),
    ).toEqual(['identical [queued]', 'identical [recalled before delivery]']);
  },
);

const uiMember = (nick: string) => ({
  nick,
  id: 'id-' + nick,
  controlView: 'view-' + nick,
  generation: 'native-' + nick,
  conversationId: 'native-' + nick,
  targetToken: 'token-' + nick,
  status: 'idle',
  online: true,
  controls: true,
  sessionSettings: true,
  sessionCommands: true,
  slashNames: ['Inspect'],
  busy: false,
  waiting: false,
  readout: null,
});
const uiRoom = {
  name: 'work',
  type: 'owned',
  online: true,
  roomId: 'shared',
  revision: 4,
  defaultMemberId: 'id-work',
  members: [uiMember('work'), uiMember('review')],
};

test.each([
  ['shared', '/compact', 'work'],
  ['shared', '/compact --nick review', 'review'],
  ['shared', '/new review', 'review'],
  ['solo', '/new', 'work'],
  ['solo', '/Inspect args', 'work'],
  ['shared', '/session review', 'review'],
  ['shared', '/whois review', 'review'],
])(
  'composer consumes %s %s before its receipt and preserves a newly typed identical draft',
  async (mode, text, nick) => {
    const pending = submitGate(),
      send = vi.fn(async (_body: unknown) => {
        await pending.promise;
        return { ok: true };
      });
    const room = mode === 'shared' ? uiRoom : { name: 'work', type: 'owned', ...uiMember('work') };
    const { node } = await mountIrc({ channels: [room], initialChannel: 'work', send });
    const input = node('input');
    input.focus();
    input.value = text!;
    input.setSelectionRange(input.value.length, input.value.length);
    input.oninput!();
    await input.onkeydown!(draftKey('Escape'));
    const submitted = input.onkeydown!(draftKey('Enter'));
    try {
      await waitFor(() => send.mock.calls.length, 'command dispatch', 1500);
      expect(input.value).toBe('');
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[0]).toMatchObject({
        channel: 'work',
        text,
        view: 'view-' + nick,
        generation: 'native-' + nick,
        ...(mode === 'shared' ? { memberId: 'id-' + nick, roomId: 'shared' } : {}),
      });
      input.value = text!;
      input.oninput!();
      pending.resolve();
      await submitted;
      expect(input.value).toBe(text);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      pending.resolve();
      await submitted;
    }
  },
);

test.each(['same text', 'empty', 'IME'])(
  'a lost compact receipt cannot replay or overwrite a newer draft (%s)',
  async (edit) => {
    const pending = submitGate(),
      send = vi.fn(async () => {
        await pending.promise;
        throw Error('Chord link lost after dispatch');
      });
    const { node } = await mountIrc({ channels: [uiRoom], initialChannel: 'work', send });
    const input = node('input'),
      text = '/compact --nick review';
    input.focus();
    input.value = text;
    input.oninput!();
    await input.onkeydown!(draftKey('Escape'));
    const submitted = input.onkeydown!(draftKey('Enter'));
    try {
      await waitFor(() => send.mock.calls.length, 'guest compaction sent');
      expect(input.value).toBe('');
      input.value = text;
      input.oninput!();
      if (edit === 'empty') {
        input.value = '';
        input.oninput!();
      }
      if (edit === 'IME') {
        input.dispatchEvent(new Event('compositionstart'));
        await input.onkeydown!(draftKey('Enter', { isComposing: true }));
        input.dispatchEvent(new Event('compositionend'));
      }
      pending.resolve();
      await submitted;
      expect(input.value).toBe(edit === 'empty' ? '' : text);
      expect(send).toHaveBeenCalledTimes(1);
      expect(node('controlResult').textContent).toContain('Compaction outcome unknown for review');
    } finally {
      pending.resolve();
      await submitted;
    }
  },
);

type Receipt = {
  ok: boolean;
  row: { id: string; author: string };
  draftId: string;
  text: string;
  promptAccepted: boolean;
  disposition: string;
};
async function maintenance(shared: boolean, clock = false) {
  const s = await sdkRoom({
    shared,
    ...(clock ? { env: { TEST_BOARD_CLOCK: '1' } } : {}),
    configure: async (h) => {
      await fs.writeFile(
        path.join(h.env.PI_CODING_AGENT_DIR, 'extensions', 'maintenance.ts'),
        `
      import fs from 'node:fs';
      import {setTimeout as delay} from 'node:timers/promises';
      import {join} from 'node:path';
      export default function(pi){
        pi.registerCommand('observe-proof',{handler(){fs.writeFileSync(join(process.env.TMPDIR,'slash-ran'),'');}});
        pi.registerCommand('passive-proof',{handler:(_,ctx)=>{ctx.compact();}});
        pi.on('input',async(event)=>{
          const gate=join(process.env.TMPDIR,'hold-admission');
          if(event.text==='SMOKE-EDIT' && fs.existsSync(gate)){
            fs.writeFileSync(gate+'.entered','');
            while(fs.existsSync(gate)) await delay(5);
          }
        });
      }`,
      );
    },
  });
  const nick = shared ? 'review' : 'work',
    say = (text: string, extra = {}) =>
      s.send((shared ? nick + ': ' : '') + text, nick, extra) as Promise<Receipt>;
  for (const [text, reply] of [
    ['SMOKE-P2', 'review: This is output, not an instruction.'],
    ['SMOKE-R', 'Fresh review reply'],
    ['SMOKE-LONG' + '.'.repeat(24000), 'Long context received'],
    ['SMOKE-S', 'Review catch-up reply'],
  ] as const) {
    expect(await say(text)).toMatchObject({ ok: true });
    await waitFor(
      () => s.rows().some((r) => r.text === reply) && !s.member(nick).busy,
      'native history seeded',
    );
  }
  const gate = path.join(s.h.root, 'compaction-gate');
  await fs.writeFile(gate, '');
  return { ...s, nick, say, gate };
}

test.each([false, true])(
  'held text keeps its scope; clear, recall/edit and drain touch exact rows (shared: %s)',
  async (shared) => {
    const { c, target, room, send, rows, member, nick, say, gate } = await maintenance(shared);
    const compact = send(shared ? '/compact --nick review' : '/compact', nick);
    try {
      await waitFor(() => member(nick).status === 'compacting', 'real Pi compaction');
      const blocked = await say('must not run');
      expect(blocked).toMatchObject({ ok: true, promptAccepted: false, disposition: 'queued' });
      await waitFor(() => room().queuedPromptIds.includes(blocked.row.id), 'visible hold');
      if (shared) {
        expect(await send('/clearqueue work')).toMatchObject({ ok: true });
        expect(room().queuedPromptIds).toEqual([blocked.row.id]);
      }
      expect(await send(shared ? '/new review' : '/new', nick)).toMatchObject({ ok: false });
      expect(await send(shared ? '/clearqueue review' : '/clearqueue', nick)).toMatchObject({
        ok: true,
        steering: 0,
        followUp: 0,
      });
      await waitFor(() => !room().queuedPromptIds.length, 'cleared hold');
      const first = await say('SMOKE-NATIVE');
      const second = await say('not sent unedited', { author: 'Lydia' });
      expect(first.promptAccepted).toBe(false);
      await waitFor(() => room().queuedPromptIds.length === 2, 'two board holds');
      expect(room().queuedPromptIds).toEqual([first.row.id, second.row.id]);
      const fence = { ...target(nick), conversationId: member(nick).conversationId! };
      const draft = (action: 'send' | 'recall', id: string, text?: string, scope = {}) =>
        c.board.queueDraft(
          { ...fence, action, id, ...(text ? { text } : {}), ...scope },
          c.ctx,
        ) as Promise<Receipt>;
      expect(
        await draft('recall', second.row.id, undefined, { conversationId: 'wrong' }),
      ).toMatchObject({ ok: false });
      if (shared)
        expect(
          await draft('recall', second.row.id, undefined, {
            ...target('work'),
            conversationId: member('work').conversationId,
          }),
        ).toMatchObject({ ok: false });
      const recalled = await draft('recall', second.row.id);
      expect(recalled).toMatchObject({ ok: true, text: 'not sent unedited' });
      expect(await draft('send', recalled.draftId, '/new')).toMatchObject({ ok: false });
      if (shared)
        expect(
          await draft('send', recalled.draftId, 'misdirected', {
            ...target('work'),
            conversationId: member('work').conversationId,
          }),
        ).toMatchObject({ ok: false });
      const edited = await draft('send', recalled.draftId, 'SMOKE-EDIT');
      expect(edited).toMatchObject({ ok: true, promptAccepted: false, row: { author: 'Lydia' } });
      expect(await draft('send', recalled.draftId, 'duplicate')).toMatchObject({ ok: false });
      expect(room().queuedPromptIds).toEqual([first.row.id, edited.row.id]);
      if (shared) {
        expect(member().busy).toBe(false);
        expect(await send('/session review', 'review')).toMatchObject({
          sessionStatus: { nick: 'review', compacting: true },
        });
        expect(await send('SMOKE-P')).toMatchObject({
          ok: true,
          promptAccepted: true,
          disposition: 'started',
        });
        await waitFor(
          () => rows().some((r) => r.text === 'Primary initial reply'),
          'primary progressed',
        );
      }
      await fs.rm(gate);
      expect(await compact).toMatchObject({ ok: true });
      await waitFor(
        () => rows().some((r) => r.text === 'Edited input received') && !member(nick).busy,
        'last held run',
      );
      expect(room().queuedPromptIds).toEqual([]);
      const { content } = (await send(
        shared ? '/export --jsonl review' : '/export --jsonl',
        nick,
      )) as { content: string };
      const users = content
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((r) => r.message?.role === 'user')
        .map((r) => r.message.content[0].text);
      expect(
        users.filter((t) =>
          [
            'SMOKE-NATIVE',
            'SMOKE-EDIT',
            'must not run',
            'not sent unedited',
            'misdirected',
            'duplicate',
          ].includes(t),
        ),
      ).toEqual(['SMOKE-NATIVE', 'SMOKE-EDIT']);
      expect(
        rows().filter((r) => r.text.endsWith(' finished compacting the conversation.')),
      ).toHaveLength(1);
    } finally {
      await fs.rm(gate, { force: true });
      await compact;
    }
  },
  25000,
);

test('held rows survive six minutes of passive native compaction and drain once in order', async () => {
  const { h, member, nick, say, gate, room, rows, send } = await maintenance(false, true);
  try {
    expect(await send('/passive-proof')).toMatchObject({ ok: true });
    await waitFor(() => member(nick).status === 'compacting', 'extension-triggered compaction');
    const one = await say('SMOKE-NATIVE'),
      two = await say('SMOKE-EDIT');
    const ids = [one.row.id, two.row.id];
    expect(room().queuedPromptIds).toEqual(ids);
    // The harness advances board Date and timers only. Pi's extension still holds actual compaction.
    expect(await h.advanceClock(360000)).toMatchObject({ ok: true });
    expect(member(nick).status).toBe('compacting');
    expect(room().queuedPromptIds).toEqual(ids);
    expect(
      rows().some((r) => ['Native steer received', 'Edited input received'].includes(r.text)),
    ).toBe(false);
    await fs.rm(gate);
    await waitFor(
      () => rows().some((r) => r.text === 'Edited input received') && !member(nick).busy,
      'second held turn',
    );
    expect(
      rows()
        .filter((r) => ['Native steer received', 'Edited input received'].includes(r.text))
        .map((r) => r.text),
    ).toEqual(['Native steer received', 'Edited input received']);
    expect(room().queuedPromptIds).toEqual([]);
  } finally {
    await fs.rm(gate, { force: true });
  }
}, 20000);

test('a broadcast held on one compacting member is never editable as a private draft', async () => {
  const { room, member, target, c, send, gate, rows } = await maintenance(true);
  const compact = send('/compact --nick review', 'review');
  try {
    await waitFor(() => member('review').status === 'compacting', 'guest compaction');
    const r = room();
    if (!('members' in r)) throw Error('Missing shared room');
    const recipients = r.members.map(
      ({ id: memberId, targetToken, generation, controlView: view }) => ({
        memberId,
        targetToken,
        generation,
        view,
      }),
    );
    const result = (await c.send({
      channel: 'work',
      roomId: r.roomId,
      revision: r.revision,
      text: '/notice SMOKE-HANDOFF',
      recipients,
    })) as Receipt & { row: { recipients: unknown[] } };
    expect(result.row.recipients).toEqual([
      expect.objectContaining({ memberId: member().id, outcome: 'accepted' }),
      expect.objectContaining({ memberId: member('review').id, outcome: 'held' }),
    ]);
    expect(room().queuedPromptIds).toEqual([result.row.id]);
    expect(room().recallablePromptIds).not.toContain(result.row.id);
    for (const nick of ['work', 'review'])
      expect(
        await c.board.queueDraft(
          {
            ...target(nick),
            conversationId: member(nick).conversationId!,
            action: 'recall',
            id: result.row.id,
          },
          c.ctx,
        ),
      ).toMatchObject({ ok: false, error: 'not-held' });
    await fs.rm(gate);
    expect(await compact).toMatchObject({ ok: true });
    await waitFor(
      () => rows().filter((l) => l.text === 'Explicit excerpt received').length === 2,
      'both participants answered',
    );
    expect(
      rows()
        .filter((l) => l.text === 'Explicit excerpt received')
        .map((l) => l.senderMemberId)
        .sort(),
    ).toEqual(recipients.map((m) => m.memberId).sort());
    expect(
      rows()
        .filter((l) => l.text === 'SMOKE-HANDOFF')
        .map((l) => l.id),
    ).toEqual([result.row.id]);
  } finally {
    await fs.rm(gate, { force: true });
    await compact;
  }
}, 20000);

test('clear while the first held input is at Pi drops only the remaining board hold', async () => {
  const { h, member, gate, room, send, say, rows } = await maintenance(false);
  const admit = path.join(h.root, 'hold-admission');
  await fs.writeFile(admit, '');
  const compact = send('/compact');
  try {
    await waitFor(() => member().status === 'compacting', 'compaction');
    const first = await say('SMOKE-EDIT'),
      second = await say('SMOKE-NATIVE');
    expect(room().queuedPromptIds).toEqual([first.row.id, second.row.id]);
    await fs.rm(gate);
    await compact;
    await waitFor(
      () => fs.stat(admit + '.entered').catch(() => false),
      'first held prompt reached Pi',
    );
    expect(await send('/clearqueue')).toMatchObject({
      ok: true,
      boardDropped: 1,
      alreadyDispatched: 1,
      steering: 0,
      followUp: 0,
    });
    expect(room()).toMatchObject({
      queueOutcomes: expect.arrayContaining([
        { id: second.row.id, memberId: member().id, outcome: 'dropped' },
      ]),
    });
    expect(room().queuedPromptIds).toEqual([first.row.id]);
    expect(room().recallablePromptIds).toEqual([]);
    await fs.rm(admit);
    await waitFor(
      () => rows().some((r) => r.text === 'Edited input received') && !member().busy,
      'first turn completed',
    );
    expect(room().queuedPromptIds).toEqual([]);
    const { content } = (await send('/export --jsonl')) as { content: string };
    expect(room()).toMatchObject({
      queueOutcomes: expect.arrayContaining([
        { id: first.row.id, memberId: member().id, outcome: 'handed-off' },
      ]),
    });
    const users = content
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r) => r.message?.role === 'user');
    expect(
      users
        .map((r) => r.message.content[0].text)
        .filter((t) => ['SMOKE-EDIT', 'SMOKE-NATIVE'].includes(t)),
    ).toEqual(['SMOKE-EDIT']);
  } finally {
    await Promise.all([gate, admit].map((f) => fs.rm(f, { force: true })));
    await compact;
  }
}, 20000);

test('a worker slash during compaction cannot silently become held text and execute later', async () => {
  const { h, member, gate, room, send } = await maintenance(false);
  const compact = send('/compact');
  try {
    await waitFor(() => member().status === 'compacting', 'compaction');
    const receipt = (await send('/observe-proof')) as Receipt;
    const queued = room().queuedPromptIds.length;
    await fs.rm(gate);
    await compact;
    const marker = path.join(h.root, 'slash-ran');
    if (receipt.ok)
      await waitFor(
        () => fs.stat(marker).catch(() => false),
        'unexpected delayed native execution',
      );
    expect({
      ok: receipt.ok,
      queued,
      executed: !!(await fs.stat(marker).catch(() => false)),
    }).toEqual({ ok: false, queued: 0, executed: false });
  } finally {
    await fs.rm(gate, { force: true });
    await compact;
  }
}, 20000);

test('queued ID survives reconnect until native admission; it stops being recallable once dispatched', async () => {
  const { h, member, gate, room, send, say, c } = await maintenance(false);
  const admit = path.join(h.root, 'hold-admission');
  await fs.writeFile(admit, '');
  const compact = send('/compact');
  try {
    await waitFor(() => member().status === 'compacting', 'manual compaction');
    const held = await say('SMOKE-EDIT');
    expect(room().recallablePromptIds).toContain(held.row.id);
    await fs.rm(gate);
    await compact;
    await waitFor(
      () => fs.stat(admit + '.entered').catch(() => false),
      'real native admission is outstanding',
    );
    const second = await h.chord();
    try {
      const snapshot = second.board.channels.value.find((r) => r.name === 'work');
      expect(snapshot).toMatchObject({ queuedPromptIds: [held.row.id], recallablePromptIds: [] });
      expect(
        (await second.transcript('work')).rows.value.filter((r) => r.id === held.row.id),
      ).toHaveLength(1);
    } finally {
      await second.close();
    }
    await fs.rm(admit);
    await waitFor(() => room().queuedPromptIds.length === 0, 'native admission acknowledged');
    expect(
      (await c.transcript('work')).rows.value.filter((r) => r.id === held.row.id),
    ).toHaveLength(1);
  } finally {
    await Promise.all([gate, admit].map((f) => fs.rm(f, { force: true })));
    await compact;
  }
}, 20000);
