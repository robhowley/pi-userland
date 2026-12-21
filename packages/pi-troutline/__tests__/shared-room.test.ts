import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  alive,
  chatEchoes,
  control,
  emitMemberEvents,
  enroll,
  extension,
  fenced,
  harness,
  humanPromptIds,
  messages,
  roomSend,
  send,
  setupBoard,
  sharedRoom,
  startControlWorker,
  startUiWorker,
  state,
  stopRoomMembers,
  type SharedMember,
  type SharedRoom,
  uiRecord,
} from './board-fixture.ts';
import {
  connectBrowserFeed,
  draftKey,
  loadBrowser,
  queueBrowser,
  submitBrowserCommand,
  submitGate,
} from './browser-fixture.ts';
import { waitFor } from './harness.mjs';
import { watchHealth, watchSourceCopy } from './watch-fixture.ts';

function listFences(room: SharedRoom, ...nicks: string[]) {
  return nicks.map((nick) => {
    const m = room.members.find((member) => member.nick === nick)!;
    return {
      memberId: m.id,
      targetToken: m.targetToken,
      view: m.controlView,
      generation: m.generation,
    };
  });
}

const workRows = async () =>
  (await messages('work')) as {
    assistant?: boolean;
    submissionId?: string;
    nickAtWrite?: string;
  }[];

test('browser /kick posts both forms to the target only, renders literal BitchX notices, and never prompts Pi', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  let room = await addOpenAllGuests(await enroll(worker, 'ux'), 'guest', 'maul');
  const starts = await worker.workerStarts();
  expect(await roomSend(room, '/kill --nick maul', 'maul')).toEqual({ ok: true });
  room = await waitFor(async () => {
    const current = await sharedRoom('ux');
    return current.members[3]?.status === 'offline' && current;
  }, 'maul is offline');
  const before = await messages('ux');
  const lobby = await messages('lobby');
  const posts: object[] = [];
  const browser = await loadBrowser(async (route, init) => {
    if (route === '/api/send') posts.push(JSON.parse(init?.body as string));
    return harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
  });
  const { node, run } = browser;
  const stopFeed = await connectBrowserFeed(browser);
  const kickRows = () =>
    node('log').children.filter((row) => row.querySelector('.bitchx-kick-bracket'));
  const line = (row: ReturnType<typeof node>) =>
    row.textContent.slice(row.firstElementChild!.textContent.length);
  try {
    await waitFor(
      () => run('controlsConnected && logChannel === "lobby" && !loadingHistory'),
      'connected lobby',
    );
    await submitBrowserCommand(browser, '/kick #ux gue');
    expect(node('controlResult').textContent).toContain('No such nick in #ux: gue.');
    expect(posts).toEqual([]);
    const named = '/kick #ux guest you were never invited';
    await submitBrowserCommand(browser, named);
    expect(node('controlResult').textContent).toBe('');
    expect(node('input').value).toBe('');
    expect(posts).toEqual([
      expect.objectContaining({ channel: 'lobby', text: named, ...fenced(room, 'guest') }),
    ]);
    expect(kickRows()).toEqual([]);
    expect(await messages('lobby')).toEqual(lobby);
    await run("switchChannel('ux')");
    expect(kickRows().map(line)).toEqual([
      '[TL] guest was kicked off [#ux] by rob [you were never invited]',
    ]);
    expect(kickRows()[0]!.querySelector('.bitchx-notice-highlight')?.textContent).toBe('TL');
    expect(
      kickRows()[0]!
        .children.filter((n) => n.className === 'bitchx-kick-bracket')
        .map((n) => n.textContent),
    ).toEqual(['[', ']', '[', ']', '[', ']']);
    expect(browser.html).toContain('.bitchx-kick-bracket { color: #808080; }');
    expect(browser.html).toContain('.bitchx-kick-bracket { font-weight: 900; }');

    await submitBrowserCommand(browser, '/kick maul');
    expect(node('input').value).toBe('');
    expect(posts).toHaveLength(2);
    expect(posts[1]).toMatchObject({ channel: 'ux', text: '/kick maul' });
    await waitFor(() => kickRows().length === 2, 'second kick in the live room');
    expect(kickRows().map(line)).toEqual([
      '[TL] guest was kicked off [#ux] by rob [you were never invited]',
      '[TL] maul was kicked off [#ux] by rob',
    ]);

    const literal = '<img src=x onerror=alert(1)> [literal] !{ text';
    const author = '<rob>';
    const current = await sharedRoom('ux');
    expect(await roomSend(current, '/KICK @ReViEw ' + literal, 'review', { author })).toEqual({
      ok: true,
    });
    await waitFor(() => kickRows().length === 3, 'literal kick in the live room');
    expect(line(kickRows()[2]!)).toBe(`[TL] review was kicked off [#ux] by ${author} [${literal}]`);
    expect(kickRows()[2]!.children.map((n) => n.tagName)).not.toContain('img');
    const log = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'ux.jsonl');
    const saved = (await fs.readFile(log, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((row) => JSON.parse(row));
    expect(saved).toEqual(await messages('ux'));
    expect(saved.slice(0, -3)).toEqual(before);
    expect(saved.slice(-3).map((row) => row.text)).toEqual(kickRows().map(line));
    expect(saved.at(-1)).toMatchObject({
      author,
      channel: 'ux',
      kind: 'system',
      roomId: room.roomId,
    });
    expect(await worker.workerStarts()).toEqual(starts);
    expect((await worker.commands()).filter((c) => c.type === 'prompt')).toEqual([]);
    expect((await sharedRoom('ux')).members.map(({ nick }) => nick)).toEqual(['ux']);
    expect(alive(starts[0].pid)).toBe(true);
  } finally {
    await stopFeed();
  }
  const finalLog = await messages('ux');
  worker.board.child.kill('SIGTERM');
  await worker.board.closed;
  await worker.reap();
  await harness.startBoard(worker.options);
  expect(await messages('ux')).toEqual(finalLog);
  expect((await sharedRoom('ux')).members).toEqual([
    expect.objectContaining({ nick: 'ux', online: false }),
  ]);
});

test('browser /kick keeps a reason-only edit bound to the removed guest, not a same-nick replacement', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const original = await enroll(worker, 'work');
  const posts: object[] = [];
  const browser = await loadBrowser((route, init) => {
    if (route === '/api/send') posts.push(JSON.parse(String(init?.body)));
    return harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
  });
  const { node, run } = browser;
  const stopFeed = await connectBrowserFeed(browser);
  const draft = '/kick #work review old reason';
  try {
    await waitFor(
      () => run('controlsConnected && logChannel === "lobby" && !loadingHistory'),
      'connected lobby',
    );
    node('input').value = draft;
    run('updateDraft()');
    expect(await roomSend(original, '/kick review', 'review')).toEqual({ ok: true });
    const fresh = await addOpenAllGuests(await sharedRoom('work'), 'review');
    const replacement = fenced(fresh, 'review');
    expect(replacement.memberId).not.toBe(fenced(original, 'review').memberId);
    await waitFor(
      () => run(`sendTarget(${JSON.stringify(draft)}).target?.memberId`) === replacement.memberId,
      'browser sees the same nick with a new member ID',
    );
    const before = await messages('work');
    const edited = draft + ' edited';
    await submitBrowserCommand(browser, edited);
    expect(posts).toEqual([]);
    expect(node('controlResult').textContent).toContain('Kick target changed.');
    expect(node('input').value).toBe(edited);
    node('input').value = draft + '\nnewline in the reason';
    run('updateDraft()');
    await submitBrowserCommand(browser, edited);
    expect(posts).toEqual([]);
    expect(fenced(await sharedRoom('work'), 'review')).toEqual(replacement);
    expect(await messages('work')).toEqual(before);

    node('input').value = '';
    run('updateDraft()');
    const freshCommand = '/KICK #WORK @Review new reason';
    await submitBrowserCommand(browser, freshCommand);
    expect(posts).toEqual([expect.objectContaining({ text: freshCommand, ...replacement })]);
    expect(node('input').value).toBe('');
    expect((await sharedRoom('work')).members.map(({ nick }) => nick)).toEqual(['work']);
  } finally {
    await stopFeed();
  }
});

test('/kick cannot change a closed room, even with its current member fence', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await stopRoomMembers(await enroll(worker, 'work'));
  expect(await roomSend(room, '/kill', undefined, { confirm: true })).toMatchObject({ ok: true });
  const closed = await sharedRoom('work');
  expect(closed.closed).toBe(true);
  const before = await messages('work');
  const text = '/kick #work review';
  expect(await roomSend(closed, text, 'review', { channel: 'lobby' })).toEqual({
    ok: false,
    error: 'stale',
  });

  const posts: object[] = [];
  const browser = await loadBrowser((route, init) => {
    if (route === '/api/send') posts.push(JSON.parse(String(init?.body)));
    return harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
  });
  await submitBrowserCommand(browser, text);
  expect(browser.node('controlResult').textContent).toContain('Unknown channel: #work.');
  expect(posts).toEqual([]);
  expect(await sharedRoom('work')).toEqual(closed);
  expect(await messages('work')).toEqual(before);
});

test('/kick rejects the normalized default agent, unknown nicks, unique prefixes, and foreign origins server-side', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await addOpenAllGuests(await enroll(worker, 'ux-design'), 'ready');
  const starts = await worker.workerStarts();
  const before = await messages(room.name);
  for (const target of ['UX-Design', '@UX-DESIGN', 'Pi-Ux-Design']) {
    // Even a valid guest fence cannot turn an op kick into a guest removal.
    expect(await roomSend(room, `/KiCk #UX.Design ${target}`, 'review')).toEqual({
      ok: false,
      error: 'The default agent in #ux-design cannot be kicked.',
    });
  }
  for (const [text, error] of [
    ['/kick #missing review', 'Unknown channel'],
    ['/kick nobody', 'No such nick'],
    ['/kick rev', 'No such nick in #ux-design: rev.'],
    ['/kick #ux-design', 'Usage'],
    ['/kick review reason\nextra', 'one line'],
  ])
    expect(await roomSend(room, text!, 'review')).toMatchObject({
      ok: false,
      error: expect.stringContaining(error!),
    });
  expect(await send(room.name, '/kick review')).toEqual({ ok: false, error: 'stale' });
  const terminal = extension();
  try {
    await terminal.command('#desk');
    await waitFor(async () => (await state('desk'))?.online, 'external terminal attachment');
    expect(await send('lobby', '/kick #desk @pi-desk')).toMatchObject({ ok: false });
    expect(await send('desk', '/kick missing')).toMatchObject({ ok: false });
    expect(await state('desk')).toMatchObject({ online: true });
    expect(terminal.sendUserMessage).not.toHaveBeenCalled();
    expect(terminal.abort).not.toHaveBeenCalled();
  } finally {
    await terminal.emit('session_shutdown');
  }
  const foreign = await harness.fetchBoard(harness.url + '/api/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://elsewhere.invalid' },
    body: JSON.stringify({
      channel: 'lobby',
      text: '/kick #ux-design review',
      ...fenced(room, 'review'),
    }),
  });
  expect(foreign.status).toBe(403);
  expect(await foreign.json()).toMatchObject({ ok: false });
  expect(await messages(room.name)).toEqual(before);
  expect(await sharedRoom(room.name)).toMatchObject({
    revision: room.revision,
    members: room.members.map(({ id }) => ({ id })),
  });
  expect(starts.every(({ pid }) => alive(pid))).toBe(true);
  expect((await worker.commands()).filter((c) => c.type === 'prompt')).toEqual([]);
});

test('/kick stops only the active guest, discards held work, and fences out a late event and stale reinvite requests', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({
      ...options,
      TEST_RPC_UI: '1',
      TEST_STUBBORN_PID: path.join(harness.root, 'stubborn'),
      TEST_SESSION_TRACE: '2',
    }),
  );
  let room = await enroll(worker, 'work', 'review');
  const [primary, guest] = await worker.workerStarts();
  await worker.configureCommands({ freshHeader: {} });
  expect(await roomSend(room, '/new review', 'review')).toMatchObject({ ok: true });
  room = await sharedRoom('work');
  const sessionsDir = path.join(path.dirname(guest.session), 'member.sessions');
  const selectionFile = path.join(sessionsDir, 'active.json');
  const selection = await fs.readFile(selectionFile, 'utf8');
  const savedSession = path.join(sessionsDir, JSON.parse(selection).basename);
  const session = await fs.readFile(savedSession, 'utf8');
  const oldFence = fenced(room, 'review');
  expect(await roomSend(room, 'review: hold run', 'review')).toMatchObject({ ok: true });
  await emitMemberEvents(guest.pid, { type: 'compaction_start' });
  await waitFor(
    async () => (await sharedRoom('work')).members[1]?.status === 'compacting',
    'active guest compacts',
  );
  expect(await roomSend(room, 'review: held before kick', 'review')).toMatchObject({
    ok: true,
    disposition: 'queued',
  });
  expect(await roomSend(room, '/kick #work review', 'review', { channel: 'lobby' })).toEqual({
    ok: true,
  });
  const warning = '@review: 1 queued prompt was not sent. Nothing will be replayed.';
  const history = (await messages('work')) as { text: string }[];
  expect(history.filter(({ text }) => text === warning || text.startsWith('[TL] '))).toEqual([
    expect.objectContaining({ kind: 'system', text: warning }),
    expect.objectContaining({ kind: 'system', text: '[TL] review was kicked off [#work] by rob' }),
  ]);
  const removed = await sharedRoom('work');
  expect(removed).toMatchObject({
    revision: room.revision + 1,
    members: [{ id: room.defaultMemberId, online: true }],
  });
  expect(removed).not.toHaveProperty('queuedPromptIds');
  const meta = JSON.parse(
    await fs.readFile(path.join(harness.env.PI_TROUTLINE_DIR, 'meta.json'), 'utf8'),
  );
  expect(meta.channels.work.shared).toMatchObject({
    revision: removed.revision,
    members: [{ id: room.defaultMemberId, nick: 'work' }],
  });
  expect(await roomSend(room, 'review: stale chat', 'review')).toEqual({
    ok: false,
    error: 'stale',
  });
  expect(await roomSend(room, '/open --nick review', 'review')).toMatchObject({ ok: false });
  expect(await roomSend(removed, '/invite review')).toEqual({ ok: true });
  await emitMemberEvents(
    guest.pid,
    { type: 'compaction_end' },
    {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'late from kicked worker' }],
      },
    },
    { type: 'agent_settled' },
  );
  const late = path.join(harness.root, `gate.ui-${guest.pid}`);
  await waitFor(
    async () => (await fs.stat(late).catch(() => null)) === null,
    'old Pi emitted late stdout',
  );
  const fresh = await waitFor(async () => {
    const now = await sharedRoom('work');
    return now.members[1]?.online && now;
  }, 'replacement Pi ready');
  const replacement = (await worker.workerStarts()).at(-1)!;
  expect(fresh.members[1]!.id).not.toBe(oldFence.memberId);
  expect(replacement.session).not.toBe(savedSession);
  expect(await fs.readFile(selectionFile, 'utf8')).toBe(selection);
  expect(await fs.readFile(savedSession, 'utf8')).toBe(session);
  for (const revision of [oldFence.revision, fresh.revision]) {
    expect(await roomSend(fresh, '/kick review', 'review', { ...oldFence, revision })).toEqual({
      ok: false,
      error: 'stale',
    });
  }
  expect(
    await roomSend(fresh, 'review: stale with current revision', 'review', {
      ...oldFence,
      revision: fresh.revision,
    }),
  ).toEqual({ ok: false, error: 'stale' });
  expect(await roomSend(fresh, 'review: replacement only', 'review')).toMatchObject({ ok: true });
  await waitFor(() => !alive(guest.pid), 'owned old child terminated');
  expect(alive(primary.pid)).toBe(true);
  expect(alive(replacement.pid)).toBe(true);
  const routed = (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
    .trim()
    .split('\n')
    .map((r) => JSON.parse(r));
  expect(
    routed
      .filter(({ record }) => record.type === 'prompt')
      .map(({ pid, record }) => [pid, record.message]),
  ).toEqual([
    [guest.pid, 'hold run'],
    [replacement.pid, 'replacement only'],
  ]);
  expect(JSON.stringify(await messages('work'))).not.toContain('late from kicked worker');
});

test.each(['state-reply', 'prompt'])('/kick fences a guest prompt held at %s', async (phase) => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'work');
  await worker.configureCommands(
    phase === 'state-reply' ? { holdState: true } : { holdPrompt: true },
  );
  const kind = phase === 'state-reply' ? 'get_state' : 'prompt';
  const reads = async () => (await worker.commands()).filter((r) => r.type === kind).length;
  const before = await reads();
  const inFlight = roomSend(room, 'review: in flight', 'review');
  await waitFor(async () => (await reads()) > before, 'request held in Pi');
  expect(await roomSend(room, '/kick review', 'review')).toEqual({ ok: true });
  expect(await inFlight).toEqual({
    ok: false,
    error: phase === 'state-reply' ? 'stale' : 'unknown',
  });
  expect(await chatEchoes('work', 'in flight')).toEqual([]);
  expect(
    (await worker.commands()).filter((c) => c.type === 'prompt').map((c) => c.message),
  ).toEqual(phase === 'state-reply' ? [] : ['in flight']);
});

test.each(['held', 'dispatched'])('/kick never replays a %s startup prompt', async (phase) => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'work');
  const gate = path.join(harness.root, 'gate');
  await fs.unlink(gate);
  expect(await roomSend(room, '/invite sleepy')).toEqual({ ok: true });
  const starts = await waitFor(async () => {
    const workers = await worker.workerStarts();
    return workers.length === 3 && workers;
  }, 'starting guest');
  let target = await sharedRoom('work');
  const message = 'only while starting';
  const prompts = async () =>
    (await worker.commands()).filter((c) => c.type === 'prompt').map((c) => c.message);
  expect(await roomSend(target, `sleepy: ${message}`, 'sleepy')).toMatchObject({
    ok: true,
    disposition: 'queued',
  });
  if (phase === 'dispatched') {
    await worker.configureCommands({ holdPrompt: true });
    await fs.writeFile(gate, 'ready');
    await waitFor(async () => (await prompts()).includes(message), 'prompt sent without receipt');
    target = await sharedRoom('work');
  }
  expect(await roomSend(target, '/kick sleepy', 'sleepy')).toEqual({ ok: true });
  if (phase === 'held') await fs.writeFile(gate, 'ready');
  await waitFor(() => !alive(starts[2].pid), 'kicked child terminated');
  expect(await roomSend(await sharedRoom('work'), '/open --nick sleepy', 'sleepy')).toMatchObject({
    ok: false,
  });
  expect(await prompts()).toEqual(phase === 'held' ? [] : [message]);
  const warning =
    phase === 'held'
      ? '@sleepy: 1 queued prompt was not sent. Nothing will be replayed.'
      : '@sleepy: Queued prompt delivery unknown. Check this Pi session before resending.';
  const history = (await messages('work')) as { text: string }[];
  expect(history).toContainEqual(
    expect.objectContaining({ text: message, presentation: 'board-held' }),
  );
  expect(history.filter(({ text }) => text === warning || text.startsWith('[TL] '))).toEqual([
    expect.objectContaining({ kind: 'system', text: warning }),
    expect.objectContaining({ kind: 'system', text: '[TL] sleepy was kicked off [#work] by rob' }),
  ]);
});

test.each(['meta.json:before', 'meta.json:uncertain', 'kick:short-append'])(
  '/kick never acknowledges success on %s and restart reflects the saved roster',
  async (failure) => {
    await setupBoard();
    const fault = path.join(harness.root, 'fault');
    const options = { TEST_STORE_FAULT: fault };
    const worker = await startControlWorker('1.9.0', undefined, false, (opts) =>
      harness.startBoard({ ...opts, ...options }),
    );
    const room = await enroll(worker, 'work');
    const [, guest] = await worker.workerStarts();
    const oldLog = await messages('work');
    await fs.writeFile(fault, failure);
    const result = await roomSend(room, '/kick review', 'review').catch(() => undefined);
    const beforeCommit = failure === 'meta.json:before';
    if (failure === 'meta.json:uncertain') {
      expect(result ?? {}).not.toMatchObject({ ok: true });
    } else {
      expect(result).toMatchObject({ ok: false });
      if (beforeCommit) expect(alive(guest.pid)).toBe(true);
      else {
        expect(result).toMatchObject({
          error: expect.stringContaining(
            'removed from #work, but the kick notice could not be saved',
          ),
        });
        expect(await roomSend(room, '/kick review', 'review')).toMatchObject({ ok: false });
        await waitFor(() => !alive(guest.pid), 'removed guest terminated despite log fault');
      }
      expect(await messages('work')).toEqual(oldLog);
      worker.board.child.kill('SIGTERM');
    }
    await worker.board.closed;
    await worker.reap();
    await harness.startBoard(worker.options);
    expect((await sharedRoom('work')).members.map(({ id }) => id)).toEqual(
      (beforeCommit ? room.members : room.members.slice(0, 1)).map(({ id }) => id),
    );
    expect(await messages('work')).toEqual(oldLog);
  },
);

test('shared text checks the exact recipient set before dispatch and records mixed actual outcomes once', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  let room = await enroll(worker, 'work');
  expect(await roomSend(room, '/invite build')).toMatchObject({ ok: true });
  room = await waitFor(async () => {
    const now = await sharedRoom('work');
    return now.members.length === 3 && now.members.every((m) => m.online) && now;
  }, 'three ready members');
  const starts = await worker.workerStarts();
  const recipients = listFences(room, 'review', 'work');
  const submissionId = '0123456789abcdef0123456789abcdef';
  const submit = (text: string, fences = recipients, id = submissionId) =>
    roomSend(room, text, undefined, { recipients: fences, submissionId: id });
  const promptWrites = async () =>
    (await worker.commands()).filter(({ type }) => type === 'prompt');
  for (const [text, fences] of [
    ['review, missing: nope', recipients],
    ['review, *: nope', recipients],
    ['review, everyone: nope', recipients],
    ['review, work: /new', recipients],
    ['review, work: !{ nope', recipients],
    ['review, work: nope', recipients.slice(0, 1)],
    ['review, work: nope', [...recipients].reverse()],
    ['review, work: nope', [recipients[0]!, { ...recipients[1]!, generation: 'stale' }]],
    ['review, work: nope', [recipients[0]!, { ...recipients[1]!, view: null }]],
  ] as const)
    expect(await submit(text, [...fences])).toMatchObject({ ok: false });
  await worker.configureCommands({ perPid: { [starts[0].pid]: { pending: 4 } } });
  expect(await submit('review, work: no admission')).toMatchObject({
    ok: false,
    blocked: [{ nick: 'work', error: 'capacity' }],
  });
  expect(await promptWrites()).toEqual([]);
  expect((await workRows()).filter((m) => m.assistant === false)).toEqual([]);

  await worker.configureCommands({});
  const payload = 'build: two  spaces\n\n  indented';
  const result = await submit('  ReVIew, REVIEW, WORK:  ' + payload + '  ');
  expect(result).toMatchObject({
    ok: true,
    row: {
      text: payload,
      recipients: [
        { nick: 'review', memberId: recipients[0]!.memberId, outcome: 'accepted' },
        { nick: 'work', memberId: recipients[1]!.memberId, outcome: 'accepted' },
      ],
    },
  });
  expect((await promptWrites()).map(({ message }) => message)).toEqual([payload, payload]);
  await waitFor(
    async () => (await workRows()).filter((m) => m.assistant === true).length >= 2,
    'both accepted recipients replied',
  );
  const log = await workRows();
  expect(log.filter((m) => m.submissionId === submissionId)).toHaveLength(1);
  expect(
    log
      .filter((m) => m.assistant === true)
      .map((m) => m.nickAtWrite)
      .sort(),
  ).toEqual(['review', 'work']);

  await worker.configureCommands({
    perPid: {
      [starts[0].pid]: { rejectPrompt: 'mixed' },
      [starts[2].pid]: { breakAfterDispatch: 'mixed' },
    },
  });
  const mixedId = 'f'.repeat(32);
  expect(
    await submit(
      'review, work, build: mixed',
      listFences(room, 'review', 'work', 'build'),
      mixedId,
    ),
  ).toMatchObject({
    ok: true,
    row: {
      submissionId: mixedId,
      recipients: [
        { nick: 'review', outcome: 'accepted' },
        { nick: 'work', outcome: 'not sent', error: 'Pi rejected the prompt.' },
        { nick: 'build', outcome: 'unknown' },
      ],
    },
  });
  expect((await promptWrites()).map(({ message }) => message)).toEqual([
    payload,
    payload,
    'mixed',
    'mixed',
    'mixed',
  ]);
  expect((await workRows()).filter((m) => m.submissionId === mixedId)).toHaveLength(1);
});

test('browser /notice previews the current room, confirms a draft from solo, and reconciles one receipt', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.start('work');
  await worker.start('elsewhere');
  const elsewhereHistory = await messages('elsewhere');
  let posts = 0;
  let pendingMarkup: string | undefined;
  let receipt: unknown;
  const browser = await loadBrowser(async (route, init) => {
    if (route === '/api/send') pendingMarkup = node('localPrompts').firstElementChild?.innerHTML;
    const response = await harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
    if (route === '/api/send') {
      posts++;
      ({ row: receipt } = (await response.clone().json()) as { row?: unknown });
    }
    return response;
  }, 'work');
  const { node, run, event } = browser;
  const input = node('input');
  const payload = 'review: Preserve  two spaces';
  const notice = '  /NoTiCe  ' + payload + '  ';
  const promptWrites = async () => (await worker.commands()).filter((c) => c.type === 'prompt');

  await submitBrowserCommand(browser, notice);
  expect(node('controlResult').textContent).toContain('Use /notice in a shared room.');
  expect(input.value).toBe(notice);
  expect(posts).toBe(0);
  expect(await send('lobby', notice)).toMatchObject({
    ok: false,
    error: expect.stringContaining('shared room'),
  });

  let room = await enroll(worker, 'work');
  expect(await roomSend(room, '/invite build')).toEqual({ ok: true });
  room = await waitFor(async () => {
    const now = await sharedRoom('work');
    return now.members.length === 3 && now.members.every((m) => m.online) && now;
  }, 'all three members ready');
  event('channels', await harness.request('/api/channels'));
  await waitFor(
    () => run('logRoomId === currentRoom()?.roomId && !loadingHistory'),
    'shared history',
  );
  expect(node('recipient').textContent).toMatch(/^To work \(default\).*; review.*; build/);

  const confirmations: string[] = [];
  const press = (key: string, answer = false) =>
    run('composerKey(event)', {
      event: draftKey(key),
      confirm: (text: string) => {
        confirmations.push(text);
        return answer;
      },
    });
  await press('Enter');
  expect(confirmations).toEqual([
    'This draft started outside the shared room. Send it to work, review, build in #work?',
  ]);
  expect(input.value).toBe(notice);
  expect(posts).toBe(0);
  expect(
    await roomSend(room, notice, undefined, {
      submissionId: 'a'.repeat(32),
      recipients: listFences(room, 'review'),
    }),
  ).toEqual({ ok: false, error: 'stale' });
  expect(await promptWrites()).toEqual([]);
  await press('Enter', true);
  expect(confirmations).toHaveLength(2);
  expect(input.value).toBe('');
  expect(posts).toBe(1);
  const writes = await promptWrites();
  expect(writes.map(({ message }) => message)).toEqual([payload, payload, payload]);
  const replies = async () => (await workRows()).filter((r) => r.assistant === true);
  await waitFor(async () => (await replies()).length >= 3, 'all fake workers replied');
  expect((await replies()).map((r) => r.nickAtWrite).sort()).toEqual(['build', 'review', 'work']);
  expect(await messages('elsewhere')).toEqual(elsewhereHistory);
  expect(receipt).toMatchObject({
    text: payload,
    recipients: [
      { nick: 'work', outcome: 'accepted' },
      { nick: 'review', outcome: 'accepted' },
      { nick: 'build', outcome: 'accepted' },
    ],
  });
  const chatRows = () =>
    [...node('log').children, ...node('localPrompts').children].filter(
      (r) => r.className === 'msg chat-human',
    );
  const noticeMarkup = `>[notice(#work)]</span> <span class="chat-body">${payload}</span>`;
  expect(pendingMarkup).toContain(noticeMarkup);
  expect(chatRows()).toHaveLength(1);
  expect(chatRows()[0]!.innerHTML).toContain(noticeMarkup);
  expect(node('localPrompts').children).toHaveLength(1);
  event('message', receipt);
  expect(chatRows()).toHaveLength(1);
  expect(chatRows()[0]!.innerHTML).toContain(noticeMarkup);
  expect(node('localPrompts').children).toHaveLength(0);
  expect((await workRows()).filter((r) => r.assistant === false)).toHaveLength(1);
  expect(
    run('[...displayed.values()].some(({ row }) => !row.assistant && pasteEligible(row))'),
  ).toBe(true);

  input.value = '/noti';
  input.setSelectionRange(input.value.length, input.value.length);
  run('updateDraft()');
  expect(node('slashList').children.map((option) => option.textContent)).toContain(
    '/notice <message>',
  );
  await press('Tab');
  expect(input.value).toBe('/notice ');
  expect(posts).toBe(1);
  for (const [text, guidance] of [
    ['/notice', 'Usage: /notice <message>.'],
    ['/notice \t\n', 'Usage: /notice <message>.'],
    ['/notice /new', 'Use plain prompt text after /notice.'],
    ['/notice !shell', 'Use plain prompt text after /notice.'],
    ['/notice hello !{shell}', 'Use plain prompt text after /notice.'],
    ['/notice first\nsecond', 'Keep /notice on one line.'],
  ] as const) {
    await submitBrowserCommand(browser, text);
    expect(node('controlResult').textContent).toBe(guidance);
    expect(input.value).toBe(text);
    expect(await roomSend(room, text)).toMatchObject({ ok: false, error: guidance });
  }
  expect(posts).toBe(1);
  await submitBrowserCommand(browser, 'review: /notice no broadcast');
  expect(await promptWrites()).toEqual(writes);
  expect((await workRows()).filter((r) => r.assistant === false)).toHaveLength(1);

  for (const text of [
    'review: just review',
    'work, review, build: all by name',
    'just the primary',
  ]) {
    await waitFor(
      async () => (await sharedRoom('work')).members.every((m) => !m.busy),
      'members idle',
    );
    input.value = '/notice send to everyone';
    run('updateDraft()');
    await submitBrowserCommand(browser, text);
    expect(input.value).toBe('');
  }
  expect((await workRows()).filter((r) => r.assistant === false).slice(1)).toMatchObject([
    { text: 'just review', nickAtWrite: 'review' },
    { text: 'all by name', recipients: [{ nick: 'work' }, { nick: 'review' }, { nick: 'build' }] },
    { text: 'just the primary', nickAtWrite: 'work' },
  ]);
  expect((await promptWrites()).slice(writes.length).map((r) => r.message)).toEqual([
    'just review',
    'all by name',
    'all by name',
    'all by name',
    'just the primary',
  ]);
  await run("switchChannel('work', { refresh: true })");
  const history = chatRows().map((row) => row.innerHTML);
  expect(history.filter((html) => html.includes(noticeMarkup))).toHaveLength(1);
  expect(history.find((html) => html.includes('all by name'))).toContain(
    'rob → work, review, build',
  );
});

test('browser /notice keeps pre-dispatch failures private and will not retarget a stale draft', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'work');
  const [primary, guest] = await worker.workerStarts();
  let posts = 0;
  const browser = await loadBrowser((route, init) => {
    if (route === '/api/send') posts++;
    return harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
  }, 'work');
  const { node, run } = browser;
  const input = node('input');
  const rejection = () =>
    [...node('log').children, ...node('localPrompts').children]
      .filter((el) => el.className === 'msg system')
      .at(-1)?.innerHTML;
  const blocked = '/notice queue is full';
  await worker.configureCommands({ perPid: { [guest!.pid]: { pending: 4 } } });
  await submitBrowserCommand(browser, blocked);
  expect(input.value).toBe(blocked);
  expect(rejection()).toMatch(/>review<.*No capacity available.*Nothing sent/);

  const stale = '/notice changed while sending';
  const stateReads = async () =>
    (await worker.commands()).filter((c) => c.type === 'get_state').length;
  const before = await stateReads();
  await worker.configureCommands({ perPid: { [primary!.pid]: { holdState: true } } });
  const sending = submitBrowserCommand(browser, stale);
  await waitFor(async () => (await stateReads()) >= before + 2, 'both targets in preflight');
  await run("switchChannel('lobby')");
  try {
    expect(await roomSend(room, '/invite build')).toEqual({ ok: true });
  } finally {
    await worker.releaseReply('state-reply');
    await sending;
  }
  expect(rejection() ?? '').not.toContain('Nothing sent.');
  expect(input.value).toBe('');
  await run("switchChannel('work')");
  expect(node('localPrompts').textContent).toContain(stale);
  expect(rejection()).toContain('Nothing sent.');
  expect(input.value).toBe('');
  const latest = await sharedRoom('work');
  expect(await roomSend(latest, '/kill --nick review', 'review')).toEqual({ ok: true });
  const offline = await waitFor(async () => {
    const now = await sharedRoom('work');
    return now.members[1]?.status === 'offline' && now;
  }, 'review offline');
  expect(await roomSend(offline, '/part review', 'review')).toEqual({ ok: true });
  expect(await roomSend(await sharedRoom('work'), '/invite review')).toEqual({ ok: true });
  const replaced = await waitFor(async () => {
    const now = await sharedRoom('work');
    return now.members.length === 3 && now.members.every((m) => m.online) && now;
  }, 'all members ready after replacement');
  browser.event('channels', await harness.request('/api/channels'));
  expect(node('localPrompts').textContent).toContain(stale);
  expect(input.value).toBe('');
  expect(posts).toBe(2);
  expect((await worker.commands()).filter((c) => c.type === 'prompt')).toEqual([]);
  expect((await workRows()).filter((r) => r.assistant === false)).toEqual([]);
  expect(JSON.stringify(await messages('work'))).not.toMatch(/Nothing sent|room roster changed/);
  await stopRoomMembers(replaced);
  await worker.reap();
});

test.each(['review: narrowed prompt', 'review, work: narrowed prompt'])(
  'browser /notice does not restore a narrowed stale submission (%s)',
  async (narrowed) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    const room = await enroll(worker, 'work');
    const gate = submitGate();
    let posts = 0;
    const browser = await loadBrowser(async (route, init) => {
      if (route === '/api/send' && ++posts === 1) await gate.promise;
      return harness.fetchBoard(
        harness.url + route,
        init as Parameters<typeof harness.fetchBoard>[1],
      );
    }, 'work');
    const input = browser.node('input');
    input.value = '/notice original prompt';
    browser.run('updateDraft()');
    const sending = submitBrowserCommand(browser, narrowed);
    let offline: SharedRoom;
    try {
      await browser.run("switchChannel('lobby')");
      expect(await roomSend(room, '/kill --nick review', 'review')).toEqual({ ok: true });
      offline = await waitFor(async () => {
        const now = await sharedRoom('work');
        return now.members[1]?.status === 'offline' && now;
      }, 'review offline before the request reaches the board');
    } finally {
      gate.resolve();
      await sending;
    }
    expect(await roomSend(offline, '/part review', 'review')).toEqual({ ok: true });
    browser.event('channels', await harness.request('/api/channels'));
    await browser.run("switchChannel('work')");
    const local = browser.node('localPrompts');
    expect(local.textContent).toContain(narrowed);
    expect(local.children.at(-1)?.children.some((child) => child.tagName === 'details')).toBe(
      false,
    );
    expect(input.value).toBe('');
    await submitBrowserCommand(browser, '');
    expect(posts).toBe(1);
    expect((await worker.commands()).filter((c) => c.type === 'prompt')).toEqual([]);
    await stopRoomMembers(await sharedRoom('work'));
    await worker.reap();
  },
);

test.each([
  ['review, work: wake guest', ['review', 'work']],
  ['/notice wake guest', ['work', 'review']],
] as const)(
  '%s uses the existing held path for an offline member without another human row',
  async (text, nicks) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    let room = await enroll(worker, 'work');
    expect(await roomSend(room, '/kill --nick review', 'review')).toEqual({ ok: true });
    room = await waitFor(async () => {
      const now = await sharedRoom('work');
      return now.members[1]!.status === 'offline' && now;
    }, 'guest offline');
    expect(
      await roomSend(room, text, undefined, {
        submissionId: 'c'.repeat(32),
        recipients: listFences(room, ...nicks),
      }),
    ).toMatchObject({
      ok: true,
      row: {
        recipients: nicks.map((nick) => ({
          nick,
          outcome: nick === 'review' ? 'held' : 'accepted',
        })),
      },
    });
    await waitFor(
      async () => (await worker.commands()).filter(({ type }) => type === 'prompt').length === 2,
      'both prompt writes',
    );
    expect(
      (await worker.commands())
        .filter(({ type }) => type === 'prompt')
        .map(({ message }) => message),
    ).toEqual(['wake guest', 'wake guest']);
    expect((await workRows()).filter((m) => m.assistant === false)).toHaveLength(1);
  },
);

test('a member lost during shared-list preflight prevents every prompt write', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'work');
  const [{ pid }] = await worker.workerStarts();
  await worker.configureCommands({ perPid: { [pid]: { holdState: true } } });
  const stateReads = async () =>
    (await worker.commands()).filter(({ type }) => type === 'get_state').length;
  const before = await stateReads();
  const submitted = roomSend(room, 'work, review: not sent after fence loss', undefined, {
    recipients: listFences(room, 'work', 'review'),
    submissionId: 'd'.repeat(32),
  });
  await waitFor(
    async () => (await stateReads()) >= before + 2,
    'both members in read-only preflight',
  );
  expect(await roomSend(room, '/kill --nick review', 'review')).toEqual({ ok: true });
  await worker.releaseReply('state-reply');
  expect(await submitted).toMatchObject({
    ok: false,
    error: 'stale',
    blocked: [{ nick: 'review', error: 'stale' }],
  });
  expect((await worker.commands()).filter(({ type }) => type === 'prompt')).toEqual([]);
  expect((await workRows()).filter((m) => m.assistant === false)).toEqual([]);
});

test.each(['123', '_ops'])(
  'shared #%s routes one native prompt to one independent Pi, never from a reply',
  async (name) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
      harness.startBoard({ ...options, TEST_SESSION_TRACE: '2' }),
    );
    await worker.start('review');
    let room = await enroll(worker, name);
    const starts = await worker.workerStarts();
    expect(starts).toHaveLength(3);
    expect(starts[1].session).toBe(
      path.join(harness.env.PI_TROUTLINE_DIR, 'channels', name + '.pi.jsonl'),
    );
    expect(starts[2].session).toContain('/members/' + room.members[1]!.id + '/');
    expect(starts[2].cwd).toBe(starts[1].cwd);
    await worker.configureCommands({ assistantText: 'review: never forward this' });
    const cases = [
      [name, 'plain', 'plain'],
      [name, name.toUpperCase() + ': explicit', 'explicit'],
      ['review', ' Review: Q', 'Q'],
      [name, '\\Note: literal', 'Note: literal'],
      [name, 'https://example.com', 'https://example.com'],
      [name, 'ask review: later', 'ask review: later'],
    ];
    for (const [nick, text, payload] of cases) {
      expect(await roomSend(room, text!, nick)).toMatchObject({ ok: true, disposition: 'started' });
      await waitFor(
        async () => !(await sharedRoom(name)).members.some((m) => m.busy),
        'settled and idle',
      );
      expect(await messages(name)).toContainEqual(
        expect.objectContaining({
          targetMemberId: fenced(room, nick).memberId,
          text: payload,
          nickAtWrite: nick,
        }),
      );
    }
    const log = (await messages(name)) as { senderMemberId?: string }[];
    for (const text of [
      'Review:',
      'bad: no',
      'review: /foo',
      'review: !cmd',
      'review: inspect !{cmd}',
      '/scan',
    ])
      expect(await roomSend(room, text, 'review')).toMatchObject({ ok: false });
    for (const field of ['roomId', 'memberId', 'targetToken'])
      expect(await roomSend(room, 'review: stale', 'review', { [field]: undefined })).toMatchObject(
        { ok: false },
      );
    expect(await send('review', '/slap #' + name, (await state(name))?.controlView)).toMatchObject({
      ok: false,
    });
    expect(await messages(name)).toEqual(log);
    const prompts = (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(({ record }) => record.type === 'prompt');
    expect(
      prompts.map(({ pid, record }) => [pid, record.message, record.streamingBehavior]),
    ).toEqual(
      cases.map(([nick, , payload]) => [starts[nick === 'review' ? 2 : 1].pid, payload, 'steer']),
    );
    expect(log.filter((m: { senderMemberId?: string }) => m.senderMemberId)).toHaveLength(
      cases.length,
    );
    const staleRoom = room;
    expect(await roomSend(room, '/new review', 'review')).toMatchObject({ ok: true });
    expect(await roomSend(staleRoom, 'review: stale', 'review')).toMatchObject({ ok: false });
    room = await sharedRoom(name);
    expect(fenced(room, name)).toEqual(fenced(staleRoom, name));
    expect(await roomSend(room, '/kill --nick review', 'review')).toMatchObject({ ok: true });
    await waitFor(
      async () => (await sharedRoom(name)).members[1]?.status === 'offline',
      'guest reaped',
    );
    room = await sharedRoom(name);
    expect(await roomSend(room, '/part review', 'review')).toMatchObject({ ok: true });
    expect(await roomSend(await sharedRoom(name), '/invite REVIEW')).toEqual({ ok: true });
    const replacement = await sharedRoom(name);
    expect(replacement.members[1]!.id).not.toBe(room.members[1]!.id);
    expect(await roomSend(room, '/kill --nick review', 'review')).toMatchObject({ ok: false });
    expect(await state('review')).toMatchObject({ online: true });
  },
);

test('ordinary shared Return queues while the default Pi has not acknowledged /notice', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_SESSION_TRACE: '2' }),
  );
  const room = await enroll(worker, 'work');
  const [primary, guest] = await worker.workerStarts();
  const target = room.members[0]!;
  await worker.configureCommands({ perPid: { [primary.pid]: { holdPrompt: true } } });
  const notice = roomSend(room, '/notice context', undefined, {
    recipients: listFences(room, 'work', 'review'),
    submissionId: 'a'.repeat(32),
  });
  const prompts = async () =>
    (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(({ record }) => record.type === 'prompt')
      .map(({ pid, record }) => [pid, record.message, record.streamingBehavior]);
  const post = (text: string, id: string, extra = {}) =>
    roomSend(room, text, 'work', { submissionId: id.repeat(32), ...extra });
  const held: string[] = [];
  try {
    await waitFor(async () => (await prompts()).length === 2, '/notice reached both Pi processes');
    for (const [i, text] of [
      'worked',
      'work: recall before delivery',
      'work: third',
      'fourth',
    ].entries()) {
      const receipt = await post(text, String(i));
      expect(receipt).toMatchObject({
        ok: true,
        disposition: 'queued',
        row: {
          presentation: 'board-held',
          targetMemberId: target.id,
          submissionId: String(i).repeat(32),
        },
      });
      held.push((receipt as { row: { id: string } }).row.id);
    }
    expect(await post('at capacity', 'c')).toEqual({ ok: false, error: 'capacity' });
    expect(await post('stale', 'd', { targetToken: 'wrong' })).toEqual({
      ok: false,
      error: 'stale',
    });
    const persisted = (await messages('work')) as { presentation?: string; id: string }[];
    expect(
      persisted.filter((row) => row.presentation === 'board-held').map((row) => row.id),
    ).toEqual(held);
    const recalled = await harness.request('/api/queue-draft', {
      channel: 'work',
      action: 'recall',
      id: held[1],
      ...fenced(room, 'work'),
      view: target.controlView,
      generation: target.generation,
      conversationId: target.conversationId,
    });
    expect(recalled).toMatchObject({ ok: true, text: 'recall before delivery' });
    expect(await prompts()).toEqual(
      expect.arrayContaining([
        [primary.pid, 'context', 'steer'],
        [guest.pid, 'context', 'steer'],
      ]),
    );
    expect(await prompts()).toHaveLength(2);
  } finally {
    await worker.releaseReply('prompt');
    expect(await notice).toMatchObject({
      ok: true,
      row: {
        text: 'context',
        presentation: 'channel-notice',
        recipients: [
          { nick: 'work', outcome: 'accepted' },
          { nick: 'review', outcome: 'accepted' },
        ],
      },
    });
  }
  await waitFor(async () => (await prompts()).length === 5, 'held messages reach original Pi');
  await waitFor(
    async () => (await chatEchoes('work', 'fixture received: fourth', 'work')).length === 1,
    'last prompt settled',
  );
  expect((await prompts()).slice(2)).toEqual(
    ['worked', 'third', 'fourth'].map((text) => [primary.pid, text, 'steer']),
  );
  expect(await humanPromptIds('worked')).toEqual([held[0]]);
  expect(await messages('work')).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ presentation: { type: 'queue-recall', rowId: held[1] } }),
    ]),
  );
});

test.each(['rejected', 'lost', 'killed'] as const)(
  'ordinary shared Returns keep their order and never replay after a %s prompt',
  async (outcome) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    const room = await enroll(worker, 'work');
    const post = (text: string) => roomSend(room, `review: ${text}`, 'review');
    const commands = () => worker.commands();
    const prompts = async () => (await commands()).filter(({ type }) => type === 'prompt');
    const gets = async () => (await commands()).filter(({ type }) => type === 'get_state').length;
    const before = await gets();
    await worker.configureCommands({
      holdState: true,
      ...(outcome === 'rejected' && { rejectPrompt: 'second' }),
      ...(outcome === 'lost' && { breakAfterDispatch: 'second' }),
    });
    const first = post('first');
    try {
      await waitFor(async () => (await gets()) > before, 'first admission read gated');
      expect(await post('second')).toMatchObject({ ok: true, disposition: 'queued' });
      expect(await post('third')).toMatchObject({ ok: true, disposition: 'queued' });
      expect(await prompts()).toEqual([]);
      if (outcome === 'killed') {
        expect(await roomSend(room, '/kill --nick review', 'review')).toEqual({ ok: true });
        expect(await first).toEqual({ ok: false, error: 'stale' });
      }
    } finally {
      await worker.releaseReply('state-reply');
      await first;
    }
    if (outcome === 'rejected') {
      expect(await first).toMatchObject({ ok: true, disposition: 'started' });
      await waitFor(
        async () => (await chatEchoes('work', 'fixture received: third', 'review')).length === 1,
        'third delivered after definitive reject',
      );
      expect((await prompts()).map(({ message }) => message)).toEqual(['first', 'second', 'third']);
      expect(JSON.stringify(await messages('work'))).toContain(
        'Pi rejected a queued prompt. It will not be retried.',
      );
    } else {
      const offline = await waitFor(async () => {
        const now = await sharedRoom('work');
        return now.members[1]?.status === 'offline' && now;
      }, 'original worker exited');
      expect(await roomSend(offline, '/open --nick review', 'review')).toEqual({ ok: true });
      const replaced = await waitFor(async () => {
        const now = await sharedRoom('work');
        return now.members[1]?.online && now;
      }, 'replacement ready');
      expect(await post('must not retarget')).toEqual({ ok: false, error: 'stale' });
      expect(await roomSend(replaced, 'review: fourth', 'review')).toMatchObject({ ok: true });
      expect((await prompts()).map(({ message }) => message)).toEqual(
        outcome === 'killed' ? ['fourth'] : ['first', 'second', 'fourth'],
      );
      const transcript = JSON.stringify(await messages('work'));
      expect(transcript).toContain('Nothing will be replayed.');
      if (outcome === 'lost') expect(transcript).toContain('Queued prompt delivery unknown.');
    }
  },
);

test('shared Return steers after ack with verified streaming before agent_start', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'work');
  const post = (text: string) => roomSend(room, 'review: ' + text, 'review');
  const prompts = async () => (await worker.commands()).filter(({ type }) => type === 'prompt');
  const member = async () => (await sharedRoom('work')).members[1]!;
  await worker.configureCommands({ holdStreamingStart: 'first', holdStartedAck: 'first' });

  const first = post('first');
  await waitFor(async () => (await prompts()).length === 1, 'first dispatched before receipt');
  expect(await post('before ack')).toMatchObject({ ok: true, disposition: 'queued' });
  expect(await prompts()).toHaveLength(1);
  await worker.releaseReply('ack');
  expect(await first).toEqual({ ok: true, disposition: 'started' });
  await waitFor(
    async () => (await prompts()).length === 2,
    'held Return steers verified streaming',
  );
  expect(await member()).toMatchObject({ status: 'idle', busy: true });

  for (const [text, preState] of [
    ['reports idle', { isStreaming: false }],
    ['different session', { sessionId: 'different' }],
    ['invalid state', { isStreaming: 'true' }],
  ] as const) {
    await worker.configureCommands({ preState });
    expect(await post(text)).toEqual({ ok: false, error: 'busy' });
    expect(await humanPromptIds(text)).toEqual([]);
  }
  expect(await prompts()).toHaveLength(2);

  await worker.configureCommands({});
  expect(await post('verified steer')).toEqual({ ok: true, disposition: 'queued' });
  expect(await member()).toMatchObject({ status: 'idle', busy: true });
  expect(await humanPromptIds('verified steer')).toHaveLength(1);
  await worker.configureCommands({ preState: { pendingMessageCount: 4 } });
  expect(await post('at capacity')).toEqual({ ok: false, error: 'capacity' });
  expect(
    (await prompts()).map(({ message, streamingBehavior }) => [message, streamingBehavior]),
  ).toEqual([
    ['first', 'steer'],
    ['before ack', 'steer'],
    ['verified steer', 'steer'],
  ]);
  await worker.releaseReply('start');
  await waitFor(async () => (await member()).status === 'thinking...', 'delayed agent_start');
});

test('shared reservations cover settled before ack, explicit queues, and unknown pipe outcomes', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'work');
  const post = (text: string) => roomSend(room, 'review: ' + text, 'review');
  await worker.configureCommands({ settleBeforeAck: 'second', breakAfterDispatch: 'lost' });
  expect(await roomSend(room, 'sibling', 'work')).toMatchObject({ ok: true });
  const second = post('second');
  await waitFor(
    async () => (await chatEchoes('work', 'fixture received: second', 'review')).length === 1,
    'reply before ack',
  );
  expect(
    await roomSend(room, 'review, work: no duplicate', undefined, {
      recipients: listFences(room, 'review', 'work'),
      submissionId: 'e'.repeat(32),
    }),
  ).toMatchObject({ ok: false, error: 'admission', blocked: [{ nick: 'review', error: 'busy' }] });
  await worker.releaseReply('ack');
  expect(await second).toMatchObject({ ok: true });
  expect(await post('hold run')).toMatchObject({ ok: true });
  const queue = (action: string, text?: string) =>
    harness.request('/api/control', { channel: 'work', ...fenced(room, 'review'), action, text });
  expect(await post('plain native steer')).toEqual({ ok: true, disposition: 'queued' });
  for (const action of ['steer', 'followUp', 'followUp'])
    expect(await queue(action, 'manual')).toMatchObject({ ok: true, disposition: 'queued' });
  expect(await post('overflow')).toEqual({ ok: false, error: 'capacity' });
  expect(await queue('steer', 'overflow')).toMatchObject({ ok: false, error: 'capacity' });
  expect(await queue('clearQueue')).toEqual({ ok: true, steering: 2, followUp: 2 });
  expect(await roomSend(room, '/stop review', 'review')).toMatchObject({ ok: true });
  await waitFor(async () => !(await sharedRoom('work')).members[1]!.busy, 'abort settled');
  expect(await post('lost')).toMatchObject({ ok: false, error: 'unknown' });
  expect(await humanPromptIds('lost')).toEqual([]);
  expect(await post('no duplicate')).toMatchObject({ ok: false });
  expect((await worker.commands()).filter((r) => r.message === 'lost')).toHaveLength(1);
  expect(
    (await worker.commands()).filter((r) => ['no duplicate', 'overflow'].includes(r.message)),
  ).toEqual([]);
});

test('/followup and /clearqueue use the exact shared member and view without aborting the turn', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_SESSION_TRACE: '2' }),
  );
  const room = await enroll(worker, 'work');
  const [primary, guest] = room.members;
  const [primaryStart, guestStart] = await worker.workerStarts();
  const member = async () => (await sharedRoom('work')).members[1]!;
  let rejectClearAsPending = false;
  const browser = await loadBrowser((route, init) => {
    if (route === '/api/send' && rejectClearAsPending)
      return Promise.resolve(Response.json({ ok: false, error: 'pending' }));
    return harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
  }, 'work');
  browser.event('channels', await harness.request('/api/channels'));
  const submit = (text: string) => submitBrowserCommand(browser, text);
  const notice = browser.node('controlResult');
  const target = { view: guest!.controlView, generation: guest!.generation };
  const clear = '/clearqueue review';
  await submit('/followup review: idle attempt');
  expect(notice.textContent).toBe('The member must be busy to queue a follow-up.');
  expect(browser.node('input').value).toBe('/followup review: idle attempt');
  expect(await roomSend(room, 'hold run', 'work')).toMatchObject({ ok: true });
  expect(await roomSend(room, 'review: hold run', 'review')).toMatchObject({ ok: true });
  await waitFor(
    async () => (await sharedRoom('work')).members.every((m) => m.status === 'thinking...'),
    'both members busy',
  );
  for (const command of ['/session review', '/followup review: wrong', clear]) {
    expect(
      await roomSend(room, command, 'work', {
        view: primary!.controlView,
        generation: primary!.generation,
      }),
    ).toEqual({ ok: false, error: 'stale' });
    for (const view of ['old view', undefined])
      expect(await roomSend(room, command, 'review', { ...target, view })).toEqual({
        ok: false,
        error: 'disconnected',
      });
  }
  for (const generation of ['old generation', undefined]) {
    for (const command of ['/session review', clear])
      expect(await roomSend(room, command, 'review', { ...target, generation })).toEqual({
        ok: false,
        error: 'stale',
      });
  }
  expect(await roomSend(room, '/followup review:', 'review', target)).toEqual({
    ok: false,
    error: 'Usage: /followup [nick:] <text>',
  });
  await submit('/session review');
  await submit('/followup default follow-up');
  expect(notice.textContent).toBe('Pi queued the follow-up.');
  await submit('/followup ReViEw: after the turn');
  expect(notice.textContent).toBe('Pi queued the follow-up.');
  await submit(clear);
  expect(notice.textContent).toBe('Cleared 0 steering and 1 follow-up messages.');
  expect(browser.node('input').value).toBe('');
  rejectClearAsPending = true;
  const pending = submit(clear);
  expect(notice.textContent).toBe('');
  await pending;
  expect(notice.textContent).toBe('Another session action is still running.');
  expect(browser.node('input').value).toBe(clear);
  expect((await member()).status).toBe('thinking...');
  expect((await sharedRoom('work')).members[0]?.status).toBe('thinking...');
  expect(await humanPromptIds('after the turn')).toHaveLength(1);
  const wire = (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(
    wire
      .filter(({ record }) => ['prompt', 'clear_queue', 'abort'].includes(record.type))
      .map(({ pid, record }) => [pid, record.type, record.streamingBehavior, record.message]),
  ).toEqual([
    [primaryStart.pid, 'prompt', 'steer', 'hold run'],
    [guestStart.pid, 'prompt', 'steer', 'hold run'],
    [primaryStart.pid, 'prompt', 'followUp', 'default follow-up'],
    [guestStart.pid, 'prompt', 'followUp', 'after the turn'],
    [guestStart.pid, 'clear_queue', undefined, undefined],
  ]);
});

test.each(['accepted', 'rejected', 'timed out'] as const)(
  '/followup writes history only on acceptance and does not restore a written unconfirmed draft (%s)',
  async (outcome) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
      harness.startBoard({ ...options, TEST_RPC_UI: '1', TEST_RPC_DEADLINE_CLOCK: '1' }),
    );
    const room = await enroll(worker, 'work');
    const { pid } = (await worker.workerStarts())[1]!;
    const member = async () => (await sharedRoom('work')).members[1]!;
    expect(await roomSend(room, 'review: hold run', 'review')).toMatchObject({ ok: true });
    await waitFor(async () => (await member()).status === 'thinking...', 'guest busy');
    const text = 'follow-up draft';
    const command = `/followup review: ${text}`;
    await worker.configureCommands({ holdPrompt: true, rejectPrompt: text });
    const browser = await queueBrowser();
    browser.event('channels', await harness.request('/api/channels'));
    const submitted = submitBrowserCommand(browser, command);
    const attempts = async () => (await worker.commands()).filter((r) => r.message === text);
    await waitFor(async () => (await attempts()).length === 1, 'follow-up dispatched');
    expect(await humanPromptIds(text)).toEqual([]);
    if (outcome === 'rejected') {
      // The fixture rejects this text if the current turn ends before admission.
      await emitMemberEvents(pid, { type: 'agent_settled' });
      await waitFor(async () => (await member()).status === 'idle', 'turn ends before admission');
    }
    if (outcome === 'timed out') await harness.request('/__test/tick/11000');
    else await worker.releaseReply('prompt');
    await submitted;
    const accepted = outcome === 'accepted';
    expect(browser.node('input').value).toBe(outcome === 'rejected' ? command : '');
    expect(browser.node('controlResult').textContent).toBe(
      accepted
        ? 'Pi queued the follow-up.'
        : outcome === 'rejected'
          ? 'Pi rejected the prompt.'
          : 'Delivery unknown. Check this Pi session before resending.',
    );
    expect(await humanPromptIds(text)).toHaveLength(accepted ? 1 : 0);
    if (outcome === 'timed out') {
      expect((await member()).controlView).toBe(room.members[1]!.controlView);
      await worker.releaseReply('prompt');
      await waitFor(
        async () => (await humanPromptIds(text)).length === 1,
        'late native acceptance',
      );
      expect((await member()).controlView).toBe(room.members[1]!.controlView);
    }
    expect(await attempts()).toHaveLength(1);
  },
);

test('/clearqueue reports unknown after dispatch to a worker that closes', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_SESSION_TRACE: '2' }),
  );
  const room = await enroll(worker, 'work');
  const guest = room.members[1]!;
  await worker.configureCommands({ holdStart: 'held turn' });
  // Pi acknowledges the prompt, then pauses before it reads the next RPC.
  expect(await roomSend(room, 'review: held turn', 'review')).toMatchObject({ ok: true });
  const clear = () =>
    roomSend(room, '/clearqueue review', 'review', {
      view: guest.controlView,
      generation: guest.generation,
    });
  const dispatched = clear();
  await waitFor(async () => {
    const wire = await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8');
    return wire.includes('"type":"clear_queue"');
  }, 'queue clear written before worker closes');
  expect(await roomSend(room, '/kill --nick review', 'review')).toEqual({ ok: true });
  expect(await dispatched).toEqual({ ok: false, error: 'unknown' });
  const offline = await waitFor(async () => {
    const current = await sharedRoom('work');
    return current.members[1]?.status === 'offline' && current;
  }, 'guest closes');
  expect(await roomSend(offline, '/open --nick review', 'review')).toEqual({ ok: true });
  await waitFor(async () => (await sharedRoom('work')).members[1]?.online, 'replacement ready');
  expect(await clear()).toEqual({ ok: false, error: 'stale' });
  const wire = await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8');
  expect(wire.match(/"type":"clear_queue"/g)).toHaveLength(1);
});

test.each([false, true])(
  'shared plain text lets Pi choose admission when a busy snapshot (%s) reverses',
  async (startedBusy) => {
    await setupBoard();
    const worker = await startUiWorker();
    const room = await enroll(worker, 'work');
    const { pid } = (await worker.workerStarts())[1];
    const member = async () => (await sharedRoom('work')).members[1]!;
    const reads = async () =>
      (await worker.commands()).filter((r) => r.type === 'get_state').length;
    if (startedBusy) {
      await emitMemberEvents(pid, { type: 'agent_start' });
      await waitFor(async () => (await member()).busy, 'member starts a run');
    }
    await worker.configureCommands({ holdState: true });
    const before = await reads();
    const sent = roomSend(room, 'review: racing status', 'review');
    const checking = waitFor(async () => (await reads()) > before, 'prompt state snapshot held');
    expect(await Promise.race([sent, checking.then(() => 'checking')])).toBe('checking');
    await emitMemberEvents(pid, { type: startedBusy ? 'agent_settled' : 'agent_start' });
    await waitFor(async () => (await member()).busy !== startedBusy, 'member status reverses');
    await worker.releaseReply('state-reply');
    expect(await sent).toEqual({ ok: true, disposition: startedBusy ? 'started' : 'queued' });
    expect((await worker.commands()).filter((r) => r.type === 'prompt')).toEqual([
      {
        id: expect.stringMatching(/^troutline-control-/),
        type: 'prompt',
        message: 'racing status',
        streamingBehavior: 'steer',
      },
    ]);
  },
);

test.each(['before', 'uncertain', 'after-sync'])(
  'shared metadata %s fault never starts the invitee; restart reads only durable membership',
  async (stage) => {
    await setupBoard();
    const fault = path.join(harness.root, 'fault');
    const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
      harness.startBoard({ ...options, TEST_STORE_FAULT: fault }),
    );
    await worker.start('work');
    const metaFile = path.join(harness.env.PI_TROUTLINE_DIR, 'meta.json');
    const old = await fs.readFile(metaFile);
    const primary = (await state('work'))!;
    const waiting: Promise<unknown>[] = [];
    if (stage === 'uncertain') {
      const health = await watchHealth();
      for (const [route, body] of [
        ['/api/send', { channel: 'lobby', text: '/topic delayed' }],
        ['/api/send', { channel: 'lobby', text: '/open ghost' }],
        ['/api/attach', { channel: 'late', troutlineStoreId: health.troutlineStoreId }],
      ] as const) {
        waiting.push(
          harness
            .fetchBoard(harness.url + route, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-test-delay': 'yes' },
              body: JSON.stringify(body),
            })
            .then((r) => r.json())
            .catch(() => undefined),
        );
      }
      await waitFor(
        async () => (await fs.readFile(fault + '.waiting', 'utf8').catch(() => '')).length === 3,
        'legacy uploads held',
      );
    }
    await fs.writeFile(fault, 'meta.json:' + stage);
    const result = await harness
      .request('/api/send', {
        channel: 'work',
        text: '/invite review',
        view: primary.controlView,
        generation: primary.generation,
      })
      .catch(() => undefined);
    expect(result ?? {}).not.toMatchObject({ ok: true });
    await Promise.all(waiting);
    if (stage === 'before') {
      expect(await fs.readFile(metaFile)).toEqual(old);
      expect(await state('work')).not.toHaveProperty('members');
      expect(await state('work')).toMatchObject({ online: true });
      worker.board.child.kill('SIGTERM');
    }
    await worker.board.closed;
    await worker.reap();
    expect(await worker.workerStarts()).toHaveLength(1);
    await fs.unlink(fault);
    await harness.startBoard(worker.options);
    if (stage === 'before') expect(await state('work')).not.toHaveProperty('members');
    else {
      const room = await sharedRoom('work');
      expect(room.members.map((m) => [m.nick, m.status])).toEqual([
        ['work', 'offline'],
        ['review', 'offline'],
      ]);
      expect(await state('ghost')).toBeUndefined();
      expect(await state('late')).toBeUndefined();
      expect(await state('lobby')).not.toMatchObject({ topic: 'delayed' });
    }
    expect(await worker.workerStarts()).toHaveLength(1);
  },
);

test('shared uncertain selection stops the managed owner, other workers and pending target writes', async () => {
  await setupBoard();
  const source = await watchSourceCopy();
  const fault = path.join(harness.root, 'fault');
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    source.start({ ...options, TEST_STORE_FAULT: fault }),
  );
  const room = await enroll(worker, 'work');
  await waitFor(
    async () =>
      (await sharedRoom('work')).members.every(
        (m) => (m as SharedMember & { sessionSettings: boolean }).sessionSettings,
      ),
    'version verified',
  );
  const pending = harness
    .fetchBoard(harness.url + '/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-delay': '1' },
      body: JSON.stringify({ channel: 'work', text: 'delayed primary', ...fenced(room, 'work') }),
    })
    .then((r) => r.json())
    .catch(() => undefined);
  await waitFor(() => fs.stat(fault + '.waiting').catch(() => false), 'target upload held');
  await fs.writeFile(fault, 'active.json:uncertain');
  expect(
    await roomSend(room, '/new review', 'review').catch(() => ({ ok: false })),
  ).not.toMatchObject({ ok: true });
  await pending;
  await worker.board.closed;
  await worker.reap();
  expect((await worker.commands()).some((c) => c.message === 'delayed primary')).toBe(false);
  await fs.unlink(fault);
  await harness.startBoard(worker.options);
  const restored = await sharedRoom('work');
  expect(restored.members[1]!.generation).not.toBeNull();
  expect(restored.members.every((m) => !m.online)).toBe(true);
  expect(JSON.stringify(await messages('work'))).not.toMatch(
    /delayed primary|started a fresh conversation/,
  );
});

test('shared capacity includes starting and closing workers, duplicates never launch, and closed rooms reopen only offline', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_STUBBORN_PID: path.join(harness.root, 'stubborn') }),
  );
  let a = await enroll(worker, 'first');
  let b = await enroll(worker, 'second');
  await worker.start('outsider');
  const old = (await state('outsider'))!;
  const outsider = () =>
    harness.request('/api/send', {
      channel: 'outsider',
      text: '/invite help',
      view: old.controlView,
      generation: null,
    });
  const gate = path.join(harness.root, 'gate');
  await fs.unlink(gate);
  expect(await roomSend(a, '/invite left')).toMatchObject({ ok: true });
  expect(await roomSend(b, '/invite right')).toMatchObject({ ok: true });
  expect(await roomSend(await sharedRoom('first'), '/invite extra')).toMatchObject({
    ok: false,
    error: 'capacity',
  });
  await fs.writeFile(gate, 'ready');
  const ready = (name: string) =>
    waitFor(async () => {
      const r = await sharedRoom(name);
      return r.members.every((m) => m.online) && r;
    }, 'members online');
  a = await ready('first');
  b = await ready('second');
  expect(await roomSend(a, '/invite extra')).toMatchObject({ ok: true });
  await ready('first');
  expect(await roomSend(b, '/invite extra')).toMatchObject({ ok: true });
  a = await ready('first');
  b = await ready('second');
  const starts = await worker.workerStarts();
  expect(await roomSend(a, '/invite ReView')).toMatchObject({
    ok: false,
    error: 'Already a member.',
  });
  expect(await roomSend(a, '/invite fifth')).toMatchObject({ ok: false, error: 'capacity' });
  expect(await outsider()).toMatchObject({ ok: false, error: 'capacity' });
  expect(await roomSend(a, '/kill --nick review', 'review')).toMatchObject({ ok: true });
  a = await sharedRoom('first');
  expect(a.members.find((m) => m.nick === 'review')).toMatchObject({ status: 'closing' });
  expect(await roomSend(a, '/open --nick review', 'review')).toMatchObject({ ok: false });
  expect(await roomSend(a, '/part review', 'review')).toMatchObject({ ok: false });
  expect(await roomSend(a, '/kill', undefined, { confirm: true })).toMatchObject({ ok: false });
  for (const m of a.members.filter((m) => m.nick !== 'review'))
    await roomSend(await sharedRoom('first'), '/kill --nick ' + m.nick, m.nick);
  await waitFor(
    async () => (await sharedRoom('first')).members.every((m) => m.status === 'offline'),
    'all member closes',
  );
  expect(await send('lobby', '/kill first')).toMatchObject({ ok: false });
  expect(await roomSend(a, '/kill', undefined, { confirm: true })).toEqual({
    ok: true,
    switchTo: 'lobby',
  });
  const closed = await sharedRoom('first');
  expect(closed.closed).toBe(true);
  await expect(harness.request('/api/attach', { channel: 'first' })).rejects.toThrow();
  expect(await harness.request('/api/send', { text: '/open first', ...fenced(a) })).toMatchObject({
    ok: false,
  });
  expect(
    await harness.request('/api/send', { text: '/open first', ...fenced(closed) }),
  ).toMatchObject({ ok: true, switchTo: 'first' });
  expect((await sharedRoom('first')).members.map((m) => m.id)).toEqual(a.members.map((m) => m.id));
  expect(await worker.workerStarts()).toEqual(starts);
  worker.board.child.kill('SIGTERM');
  await worker.board.closed;
  await worker.reap();
  await harness.startBoard(worker.options);
  for (const name of ['first', 'second'])
    expect((await sharedRoom(name)).members.every((m) => m.status === 'offline')).toBe(true);
}, 15000);

async function addOpenAllGuests(room: SharedRoom, ...nicks: string[]) {
  for (const nick of nicks) {
    expect(await roomSend(room, `/invite ${nick}`)).toEqual({ ok: true });
    room = await waitFor(async () => {
      const current = await sharedRoom(room.name);
      return current.members.every((m) => m.online && m.sessionSettings) && current;
    }, `${nick} is ready`);
  }
  return room;
}

const openAll = '/open --nick *';

test('the shared browser composer opens all four saved workers in one request without replay', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  let room = await addOpenAllGuests(await enroll(worker, 'patch'), 'left', 'right');
  const original = await worker.workerStarts();
  await worker.configureCommands({ freshHeader: {} });
  const selections = [];
  for (const [i, { nick }] of room.members.entries()) {
    expect(await roomSend(room, `/new ${nick}`, nick)).toMatchObject({ ok: true });
    const dir = path.join(path.dirname(original[i].session), `${i ? 'member' : nick}.sessions`);
    const active = JSON.parse(await fs.readFile(path.join(dir, 'active.json'), 'utf8'));
    selections.push(path.join(dir, active.basename));
  }
  room = await sharedRoom('patch');
  expect(await roomSend(room, 'remember this', 'patch')).toMatchObject({ ok: true });
  const other = await stopRoomMembers(await enroll(worker, 'other'));
  room = await stopRoomMembers(room);
  const initialStarts = (await worker.workerStarts()).length;
  const posts: Record<string, unknown>[] = [];
  const browser = await loadBrowser((route, init) => {
    if (route === '/api/send') posts.push(JSON.parse(String(init?.body)));
    return harness.fetchBoard(harness.url + route, {
      ...init,
      signal: AbortSignal.timeout(8000),
    } as Parameters<typeof harness.fetchBoard>[1]);
  }, 'patch');
  const close = await connectBrowserFeed(browser);
  const gate = worker.options.TEST_RPC_GATE;
  const enter = (text: string) => {
    browser.node('input').value = text;
    browser.run('updateDraft()'); // The composer's inline oninput handler.
    return browser.run('handleSubmit(event)', { event: new Event('submit', { cancelable: true }) });
  };
  const logHas = (text: string) =>
    browser.node('log').children.some((r) => r.innerHTML?.includes(text));
  try {
    await waitFor(() => browser.run('controlsConnected && !loadingHistory'), 'composer connected');
    await fs.unlink(gate);
    const submitting = enter(openAll);
    await waitFor(
      async () => (await worker.workerStarts()).length >= initialStarts + 2,
      'two launches',
    );
    expect(posts).toEqual([
      expect.objectContaining({ channel: 'patch', text: openAll, ...fenced(room) }),
    ]);
    expect(posts[0]).not.toHaveProperty('memberId');
    expect(posts[0]).not.toHaveProperty('targetToken');
    expect(browser.node('recipient').textContent).toBe('Opening offline members in #patch');
    const starting = await sharedRoom('patch');
    expect(starting.members.map((m) => m.status)).toEqual([
      'starting...',
      'starting...',
      'offline',
      'offline',
    ]);
    expect(await roomSend(starting, openAll)).toMatchObject({
      ok: false,
      error: expect.stringContaining('already'),
    });
    expect(await roomSend(starting, '/open --nick review', 'review')).toEqual({ ok: true });
    expect(await roomSend(starting, '/open --nick left', 'left')).toEqual({
      ok: false,
      error: 'capacity',
    });
    expect(
      await roomSend(starting, 'left: no waitlist', 'left', {
        generation: starting.members[2]!.generation,
      }),
    ).toEqual({ ok: false, error: 'capacity' });
    expect(await worker.workerStarts()).toHaveLength(initialStarts + 2);
    await fs.writeFile(gate, 'ready');
    await submitting;
    await waitFor(
      async () => (await sharedRoom('patch')).members.every((m) => m.online),
      'four workers ready',
    );
    expect(browser.node('input').value).toBe('');
    expect(browser.storage.get('pi_troutline_channel')).toBe('patch');
    expect(logHas('Started reopening: patch, review, left, right.')).toBe(true);
    expect(
      (await worker.workerStarts())
        .slice(initialStarts)
        .map((s) => s.session)
        .sort(),
    ).toEqual(selections.sort());
    expect(await sharedRoom('other')).toEqual(other);

    await enter(openAll);
    expect(logHas('No offline members to reopen.')).toBe(true);
    expect(await worker.workerStarts()).toHaveLength(initialStarts + 4);
    await enter('/kill --nick *');
    expect(posts).toHaveLength(2);
    expect(browser.node('controlResult').textContent).toMatch(/Unknown member/);

    const ready = await sharedRoom('patch');
    expect(await roomSend(ready, '/kill --nick review', 'review')).toEqual({ ok: true });
    const offline = await waitFor(async () => {
      const current = await sharedRoom('patch');
      return current.members[1]?.status === 'offline' && current;
    }, 'review exits');
    await waitFor(
      () => browser.run('currentRoom().members[1].targetToken') === offline.members[1]!.targetToken,
      'browser sees review exit',
    );
    await enter('/open --nick review');
    expect(posts.at(-1)).toMatchObject({
      text: '/open --nick review',
      ...fenced(offline, 'review'),
    });
    await waitFor(async () => (await sharedRoom('patch')).members[1]?.online, 'named worker ready');
    expect(await worker.workerStarts()).toHaveLength(initialStarts + 5);
    const prompts = (await worker.commands()).filter((c) => c.type === 'prompt');
    expect(prompts.map((c) => c.message)).toEqual(['remember this']);
  } finally {
    await fs.writeFile(gate, 'ready');
    await close();
  }
}, 15000);

test.each(['kill', 'part', 'close'])(
  'shared open-all does not undo %s while waiting for a startup slot',
  async (action) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    const target = await stopRoomMembers(await enroll(worker, 'target'));
    const busy = await stopRoomMembers(await enroll(worker, 'busy'));
    const count = (await worker.workerStarts()).length;
    expect(await send('lobby', openAll)).toMatchObject({ ok: false });
    expect(await roomSend(target, openAll, undefined, { revision: target.revision - 1 })).toEqual({
      ok: false,
      error: 'stale',
    });
    expect(await roomSend(target, openAll, undefined, { roomId: busy.roomId })).toEqual({
      ok: false,
      error: 'stale',
    });
    expect(await roomSend(target, '/open --nick * prompt')).toMatchObject({ ok: false });
    expect(await roomSend(target, '/kill --nick *', 'review')).toMatchObject({ ok: false });
    expect(await worker.workerStarts()).toHaveLength(count);
    const gate = worker.options.TEST_RPC_GATE;
    await fs.unlink(gate);
    for (const { nick } of busy.members) {
      expect(await roomSend(busy, `/open --nick ${nick}`, nick)).toEqual({ ok: true });
    }
    const requests = [0, 1].map(() =>
      harness
        .fetchBoard(harness.url + '/api/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channel: target.name, text: openAll, ...fenced(target) }),
          signal: AbortSignal.timeout(8000),
        })
        .then((r) => r.json()),
    );
    const duplicate = await Promise.race(
      requests.map((request, i) => request.then((result) => ({ result, i }))),
    );
    expect(duplicate.result).toMatchObject({
      ok: false,
      error: expect.stringContaining('already'),
    });
    const opening = requests[1 - duplicate.i];

    if (action === 'kill') {
      expect(await roomSend(target, '/kill --nick review', 'review')).toEqual({ ok: true });
    } else if (action === 'part') {
      expect(await roomSend(target, '/part review', 'review')).toEqual({ ok: true });
    } else {
      expect(await roomSend(target, '/kill', undefined, { confirm: true })).toEqual({
        ok: true,
        switchTo: 'lobby',
      });
      const closed = await sharedRoom('target');
      expect(closed.closed).toBe(true);
      expect(await roomSend(closed, openAll)).toEqual({ ok: false, error: 'stale' });
      expect(
        await harness.request('/api/send', {
          channel: 'lobby',
          text: '/open target',
          ...fenced(closed),
        }),
      ).toEqual({ ok: true, switchTo: 'target' });
    }
    if (action === 'kill') await fs.writeFile(gate, 'ready');
    expect(await opening).toMatchObject({
      ok: true,
      openAll: {
        started: action === 'kill' ? ['target'] : [],
        blocked: expect.arrayContaining([
          { nick: 'review', reason: action === 'kill' ? 'canceled by /kill' : 'room changed' },
        ]),
      },
    });
    await fs.writeFile(gate, 'ready');
    await waitFor(
      async () => (await sharedRoom('busy')).members.every((m) => m.online),
      'other workers ready',
    );
    if (action === 'kill') {
      await waitFor(
        async () => (await sharedRoom('target')).members[0]?.online,
        'target primary ready',
      );
    }
    expect(await worker.workerStarts()).toHaveLength(count + (action === 'kill' ? 3 : 2));
    const current = await sharedRoom('target');
    expect(current.members.slice(1).every((m) => m.status === 'offline')).toBe(true);
    expect(current.members).toHaveLength(action === 'part' ? 1 : 2);
  },
);

test('shared open-all reports partial starts and counts closing workers against the eight-worker limit', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_STUBBORN_PID: path.join(harness.root, 'stubborn') }),
  );
  const target = await stopRoomMembers(await enroll(worker, 'target'));
  await addOpenAllGuests(await enroll(worker, 'first'), 'left', 'right');
  await addOpenAllGuests(await enroll(worker, 'second'), 'third');
  const starts = (await worker.workerStarts()).length;
  expect(await roomSend(target, openAll)).toEqual({
    ok: true,
    openAll: {
      started: ['target'],
      blocked: [{ nick: 'review', reason: 'worker limit reached' }],
    },
  });
  const ready = await waitFor(async () => {
    const current = await sharedRoom('target');
    return current.members[0]?.online && current;
  }, 'target primary ready');
  expect(await roomSend(ready, '/kill --nick target', 'target')).toEqual({ ok: true });
  const closing = await sharedRoom('target');
  expect(closing.members[0]?.status).toBe('closing');
  expect(await roomSend(closing, 'wait for close', 'target')).toEqual({
    ok: false,
    error: 'closing',
  });
  expect(await roomSend(closing, 'review: count the closing child', 'review')).toEqual({
    ok: false,
    error: 'capacity',
  });
  expect(await roomSend(closing, openAll)).toEqual({
    ok: true,
    openAll: {
      started: [],
      blocked: [
        { nick: 'target', reason: 'still closing' },
        { nick: 'review', reason: 'worker limit reached' },
      ],
    },
  });
  expect(await worker.workerStarts()).toHaveLength(starts + 1);
});

test('shared worker-ui, controls, and delayed registry reads never use another member or a new conversation', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.configureCommands({ commands: [{ name: 'Inspect', source: 'extension' }] });
  const room = await enroll(worker, 'work');
  const primary = room.members[0]!,
    secondary = room.members[1]!;
  const request = (route: string, body: object, headers = {}) =>
    harness.fetchBoard(harness.url + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const sendBody = { channel: 'work', text: 'Review: stale', ...fenced(room, 'review') };
  for (const [headers, status] of [
    [{ Origin: 'http://elsewhere.invalid' }, 403],
    [{ 'Content-Type': 'text/plain' }, 415],
  ] as const)
    expect((await request('/api/send', sendBody, headers)).status).toBe(status);
  for (const body of [
    { ...sendBody, text: 'a'.repeat(32769) },
    { ...sendBody, pad: 'a'.repeat(65536) },
  ])
    expect((await request('/api/send', body)).status).toBe(413);
  const ui = {
    channel: 'work',
    view: secondary.controlView!,
    generation: secondary.generation ?? '',
    ...fenced(room, 'review'),
    revision: String(secondary.uiRevision),
  };
  const uiRead = (input: object) =>
    harness.fetchBoard(
      harness.url + '/api/worker-ui?' + new URLSearchParams(input as Record<string, string>),
    );
  expect((await uiRead(ui)).status).toBe(200);
  expect((await uiRead({ ...ui, ...fenced(room, 'work') })).status).toBe(409);
  expect((await uiRead({ ...ui, targetToken: '' })).status).toBe(409);
  for (const field of ['roomId', 'memberId', 'targetToken']) {
    expect(
      (
        await request('/api/control', {
          channel: 'work',
          action: 'clearQueue',
          ...fenced(room, 'review'),
          [field]: undefined,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request('/api/worker-ui', {
          ...ui,
          generation: null,
          token: 'dialog',
          answer: { cancelled: true },
          [field]: undefined,
        })
      ).status,
    ).toBe(409);
  }
  await worker.configureCommands({
    commands: [{ name: 'Inspect', source: 'extension' }],
    hold: true,
  });
  const before = (await worker.commands()).filter((r) => r.type === 'get_commands').length;
  const delayed = roomSend(room, '/Inspect', 'work');
  await waitFor(
    async () => (await worker.commands()).filter((r) => r.type === 'get_commands').length > before,
    'registry lookup held',
  );
  expect(await roomSend(room, '/new work', 'work')).toMatchObject({ ok: true });
  await worker.releaseReply('commands-reply');
  expect(await delayed).toMatchObject({ ok: false });
  expect((await worker.commands()).some((r) => r.type === 'prompt')).toBe(false);
  expect((await uiRead({ ...ui, ...fenced(room, 'work'), view: primary.controlView })).status).toBe(
    409,
  );
  expect((await uiRead(ui)).status).toBe(200);
});

test('shared prompt preflight can lose its member, but a lost HTTP receipt does not release or replay a dispatched prompt', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  let room = await enroll(worker, 'work');
  await worker.configureCommands({ holdState: true });
  const states = async () => (await worker.commands()).filter((r) => r.type === 'get_state').length;
  const before = await states();
  const stale = roomSend(room, 'review: old', 'review');
  await waitFor(async () => (await states()) > before, 'preflight held');
  expect(await roomSend(room, '/kill --nick review', 'review')).toMatchObject({ ok: true });
  expect(await stale).toEqual({ ok: false, error: 'stale' });
  expect(await chatEchoes('work', 'old')).toEqual([]);
  expect((await worker.commands()).filter((r) => r.type === 'prompt')).toEqual([]);
  await waitFor(
    async () => (await sharedRoom('work')).members[1]!.status === 'offline',
    'old child closed',
  );
  await worker.releaseReply('state-reply');
  await worker.configureCommands({ holdStart: 'one turn' });
  room = await sharedRoom('work');
  expect(await roomSend(room, '/open --nick review', 'review')).toMatchObject({ ok: true });
  await waitFor(async () => (await sharedRoom('work')).members[1]!.online, 'guest reopened');
  room = await sharedRoom('work');
  // Delay the actual ack as well as the first event so the HTTP client goes away first.
  await worker.configureCommands({ holdPrompt: true, holdStart: 'one turn' });
  const client = new AbortController();
  const gone = harness
    .fetchBoard(harness.url + '/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        channel: 'work',
        text: 'review: one turn',
        ...fenced(room, 'review'),
      }),
      signal: client.signal,
    })
    .catch(() => undefined);
  await waitFor(
    async () => (await worker.commands()).some((c) => c.message === 'one turn'),
    'prompt reached Pi',
  );
  client.abort();
  await gone;
  expect(await roomSend(room, 'review: next thought', 'review')).toMatchObject({
    ok: true,
    disposition: 'queued',
  });
  const prompts = async () =>
    (await worker.commands()).filter((r) => r.type === 'prompt').map((r) => r.message);
  expect(await prompts()).toEqual(['one turn']);
  await worker.releaseReply('prompt');
  await worker.releaseReply('start');
  await waitFor(
    async () => (await chatEchoes('work', 'fixture received: next thought', 'review')).length,
    'later Return followed the original writer without replay',
  );
  expect(await prompts()).toEqual(['one turn', 'next thought']);
  await waitFor(async () => !(await sharedRoom('work')).members[1]?.busy, 'first turn settled');
  await fs.rm(path.join(harness.root, 'gate.prompt'));
  const dispatched = roomSend(room, 'review: after dispatch', 'review');
  await waitFor(
    async () => (await worker.commands()).some((r) => r.message === 'after dispatch'),
    'second prompt reached Pi',
  );
  expect(await roomSend(room, '/kill --nick review', 'review')).toMatchObject({ ok: true });
  expect(await dispatched).toEqual({ ok: false, error: 'unknown' });
});

test('exact /session opens only that waiting member and keeps the primary telemetry', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (opts) =>
    harness.startBoard({ ...opts, TEST_RPC_UI: '1', TEST_SESSION_TRACE: '2' }),
  );
  await worker.configureCommands({ contextUsage: { percent: 25.4, contextWindow: 500_000 } });
  const room = await enroll(worker, 'work');
  const [primary, guest] = await worker.workerStarts();
  await waitFor(
    async () => (await sharedRoom('work')).members[0]?.readout?.contextUsage?.percent === 25.4,
    'primary context reported',
  );
  await worker.configureCommands({ contextUsage: { percent: 92, contextWindow: 10_000 } });
  expect(
    await control('work', 'model', {
      ...fenced(room, 'review'),
      provider: 'review-provider',
      modelId: 'review-model',
    }),
  ).toEqual({ ok: true });
  await waitFor(
    async () => (await sharedRoom('work')).members[1]?.readout?.contextUsage?.percent === 92,
    'distinct guest readout',
  );
  const status = (statusText: string) =>
    uiRecord('feedback', 'setStatus', { statusKey: 'status', statusText });
  const dialog = (title: string) =>
    uiRecord('same-native-id', 'confirm', { title, message: 'Confirm?' });
  await emitMemberEvents(primary.pid, status('Primary status'), dialog('Primary dialog'));
  await emitMemberEvents(guest.pid, status('Review status'), dialog('Review dialog'));
  await waitFor(
    async () => (await sharedRoom('work')).members.every((m) => m.waiting),
    'both dialogs',
  );
  const receipt = submitGate();
  const inspect = '/SeSsIoN ReViEw';
  const browser = await loadBrowser(async (route, init) => {
    const res = await harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
    if (route === '/api/send' && JSON.parse(String(init?.body)).text === inspect)
      await receipt.promise;
    return res;
  }, 'work');
  const { event, node, run } = browser;
  const sync = async () => event('channels', await harness.request('/api/channels'));
  const trace = async () =>
    (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            pid: number;
            entry?: string;
            record: { type: string; message?: string; id?: string; confirmed?: boolean };
          },
      );
  const writes = async () =>
    (await trace()).filter(({ entry, record }) => !entry && !record.type.startsWith('get_'));
  const primaryBar = ['[M:hidden-model(+off)]', '[P:hidden-provider]', '[Ctx:25.4%/500k]'];
  const expectBitchxPrimary = () => {
    expect(
      ['bitchxModel', 'bitchxProvider', 'bitchxContext'].map((id) => node(id).textContent),
    ).toEqual(primaryBar);
    expect(node('bitchxState').textContent).toBe('[State: idle]');
  };
  const marker = () => node('bitchxWindows').children.find((button) => button.value === '!work');
  await sync();
  const slot = node('workerUiDialog');
  await waitFor(() => slot.textContent.includes('Primary dialog'), 'default primary dialog');
  expect(marker()?.getAttribute('aria-label')).toBe('Open Pi reply in #work / work');
  expect(node('extensionStatus').textContent).toBe('[Primary status]');
  expectBitchxPrimary();

  const before = await writes();
  const history = await messages('work');
  await submitBrowserCommand(browser, '/session rev');
  expect(node('controlResult').textContent).toBe('Unknown member: rev.');
  await submitBrowserCommand(browser, '/session review work');
  expect(node('controlResult').textContent).toBe('Use an exact local nick.');
  expect(slot.textContent).toContain('Primary dialog');
  const primaryForm = run('uiForm');
  const pending = submitBrowserCommand(browser, inspect);
  try {
    await waitFor(
      () => slot.textContent.includes('Review dialog'),
      'exact guest dialog before status receipt',
    );
    expect(node('controlResult').textContent).not.toContain('review: Thinking:');
  } finally {
    receipt.resolve();
    await pending;
  }
  expect(node('controlResult').textContent).toMatch(/^review: Thinking: off · /);
  expect(slot.textContent).not.toContain('Primary dialog');
  expect(node('workerUiHeading').textContent).toContain('#work / review');
  expectBitchxPrimary();
  expect(node('extensionStatus').textContent).toBe('[Primary status]');

  const guestForm = slot.children[0];
  const revision = (await sharedRoom('work')).members[0]!.uiRevision;
  await emitMemberEvents(primary.pid, status('Primary status updated'));
  await waitFor(
    async () => (await sharedRoom('work')).members[0]!.uiRevision > revision,
    'primary update',
  );
  await sync();
  await waitFor(
    () => node('extensionStatus').textContent === '[Primary status updated]',
    'passive status while answering guest',
  );
  expect(slot.children[0]).toBe(guestForm);
  expectBitchxPrimary();
  expect(node('extensionStatus').textContent).toBe('[Primary status updated]');

  await run('submitWorkerUi(old,{confirmed:true})', { old: primaryForm });
  expect(await writes()).toEqual(before);
  await run('submitWorkerUi(uiForm,{confirmed:true})');
  await sync();
  expect(slot.children).toEqual([]);
  expect(node('workerUiResult').textContent).toBe('Reply sent.');
  expect(marker()?.getAttribute('aria-label')).toBe('Open Pi reply in #work / work');
  expect((await sharedRoom('work')).members.map((m) => m.waiting)).toEqual([true, false]);
  const reply = (pid: number, confirmed: boolean) => ({
    pid,
    record: { type: 'extension_ui_response', id: 'same-native-id', confirmed },
  });
  expect((await writes()).slice(before.length)).toEqual([reply(guest.pid, true)]);
  await submitBrowserCommand(browser, '/session review');
  expect(node('controlResult').textContent).toMatch(/^review: Thinking:/);
  expect(slot.children).toEqual([]); // An idle guest inspection never falls through to the waiting primary.
  expect(await messages('work')).toEqual(history);

  await marker()?.onclick?.();
  await waitFor(() => slot.textContent.includes('Primary dialog'), 'remaining primary request');
  await run('submitWorkerUi(uiForm,{confirmed:false})');
  await sync();
  expect(marker()).toBeUndefined();
  expect((await writes()).slice(before.length)).toEqual([
    reply(guest.pid, true),
    reply(primary.pid, false),
  ]);
  await submitBrowserCommand(browser, 'default chat');
  await submitBrowserCommand(browser, 'REVIEW: explicit chat');
  expect(
    (await writes())
      .filter(({ record }) => record.type === 'prompt')
      .map(({ pid, record }) => [pid, record.message]),
  ).toEqual([
    [primary.pid, 'default chat'],
    [guest.pid, 'explicit chat'],
  ]);
});

test('an enrollment fence explains a rejected browser /open and keeps the draft', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.start('work');
  const { controlView: view, generation } = (await state('work'))!;
  const { node, run, event } = await loadBrowser((route, init) =>
    harness.fetchBoard(harness.url + route, init as Parameters<typeof harness.fetchBoard>[1]),
  );
  event('channels', await harness.request('/api/channels'));
  await waitFor(() => run('controlsConnected && !loadingHistory'), 'lobby loaded');
  const before = (await worker.commands()).length;
  await worker.configureCommands({ holdState: true });
  const invite = harness.request('/api/send', {
    channel: 'work',
    text: '/invite review',
    view,
    generation,
  });
  try {
    await waitFor(
      async () => (await worker.commands()).slice(before).some(({ type }) => type === 'get_state'),
      'enrollment preflight reached Pi',
    );
    const draft = '/open work';
    node('input').value = draft;
    run('updateDraft()');
    await run('handleSubmit(event)', { event: { preventDefault() {} } });
    expect(node('controlResult').textContent).toBe(
      'A member is being added. Wait for the invite to finish, then try again.',
    );
    expect(node('input').value).toBe(draft);
    expect(run('currentChannel')).toBe('lobby');
    expect(await send('work', 'Do not deliver during enrollment', view)).toEqual({
      ok: false,
      error: 'enrolling',
    });
    expect(await send('lobby', '/kill work')).toEqual({ ok: false, error: 'enrolling' });
    expect((await worker.commands()).slice(before).some(({ type }) => type === 'prompt')).toBe(
      false,
    );
  } finally {
    await worker.releaseReply('state-reply');
    expect(await invite).toEqual({ ok: true });
  }
});

test('shared enrollment checks the headed primary and restart resumes only the requested guest in a replacement directory', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const cwd = path.join(harness.root, 'bound');
  await fs.mkdir(cwd);
  await send('lobby', `/open patch --cwd "${cwd}"`);
  await waitFor(async () => (await state('patch'))?.online, 'primary');
  const first = (await state('patch'))!;
  const initial = (await worker.workerStarts())[0];
  const invite = () =>
    harness.request('/api/send', {
      channel: 'patch',
      text: '/invite review',
      view: first.controlView,
      generation: first.generation,
    });
  await fs.writeFile(
    initial.session,
    JSON.stringify({ type: 'session', id: 'other', cwd: harness.cwd }) + '\n',
  );
  expect(await invite()).toMatchObject({ ok: false });
  expect(await state('patch')).not.toHaveProperty('roomId');
  expect(await worker.workerStarts()).toHaveLength(1);
  await fs.unlink(initial.session);
  const gate = path.join(harness.root, 'gate');
  await fs.writeFile(gate, 'reject');
  expect(await invite()).toEqual({ ok: true });
  await waitFor(
    async () => (await sharedRoom('patch')).members[1]!.status === 'startup failed',
    'guest failed and reaped',
  );
  let room = await sharedRoom('patch');
  const originalId = room.members[1]!.id;
  expect(await roomSend(room, '/followup review: no start', 'review')).toEqual({
    ok: false,
    error: 'offline',
  });
  expect(await worker.workerStarts()).toHaveLength(2);
  await fs.writeFile(gate, 'ready');
  expect(await roomSend(room, '/open --nick review', 'review')).toEqual({ ok: true });
  await waitFor(async () => {
    const member = (await sharedRoom('patch')).members[1] as SharedMember & {
      sessionSettings: boolean;
    };
    return member.online && member.sessionSettings;
  }, 'guest retry ready');
  room = await sharedRoom('patch');
  await worker.configureCommands({ freshHeader: {} });
  const switched = (await roomSend(room, '/new review', 'review')) as {
    ok: boolean;
    generation: string;
  };
  expect(switched.ok).toBe(true);
  worker.board.child.kill('SIGTERM');
  await worker.board.closed;
  await worker.reap();
  await fs.rename(cwd, cwd + '.saved');
  await harness.startBoard(worker.options);
  room = await sharedRoom('patch');
  expect(room.members[1]).toMatchObject({
    id: originalId,
    generation: switched.generation,
    status: 'offline',
  });
  const starts = await worker.workerStarts();
  const probes = await worker.probeStarts();
  for (const redirected of [false, true]) {
    if (redirected) await fs.symlink(cwd + '.saved', cwd);
    expect(await roomSend(room, openAll)).toEqual({
      ok: true,
      openAll: {
        started: [],
        blocked: ['patch', 'review'].map((nick) => ({
          nick,
          reason: 'could not open the saved worker',
        })),
      },
    });
    expect(await roomSend(room, '/open --nick review', 'review')).toMatchObject({ ok: false });
    expect(
      await roomSend(room, 'review: no directory fallback', 'review', {
        generation: switched.generation,
      }),
    ).toEqual({ ok: false, error: 'Could not open the saved worker.' });
    expect((await sharedRoom('patch')).members[1]!.status).toBe('startup failed');
    const log = (await messages('patch')) as { text: string }[];
    expect(log.at(-1)).toMatchObject({
      text: expect.stringContaining(
        `cannot use saved working directory ${cwd}. No worker was started.`,
      ),
    });
    expect(await worker.workerStarts()).toEqual(starts);
    expect(await worker.probeStarts()).toEqual(probes);
  }
  await fs.unlink(cwd);
  await fs.mkdir(cwd);
  expect((await fs.stat(cwd, { bigint: true })).ino).not.toBe(
    (await fs.stat(cwd + '.saved', { bigint: true })).ino,
  );
  room = await sharedRoom('patch');
  expect(await roomSend(room, '/open --nick review', 'review')).toEqual({ ok: true });
  await waitFor(async () => {
    const member = (await sharedRoom('patch')).members[1]!;
    return member.online && member.sessionCommands;
  }, 'reopened guest supports session commands');
  const paths = await worker.workerStarts();
  expect(paths).toHaveLength(starts.length + 1);
  const reopened = paths.at(-1);
  expect(reopened.cwd).toBe(cwd);
  const active = JSON.parse(
    await fs.readFile(path.join(path.dirname(reopened.session), 'active.json'), 'utf8'),
  );
  expect(active.generation).toBe(switched.generation);
  expect(active.basename).toBe(path.basename(reopened.session));
  room = await sharedRoom('patch');
  expect(room.members[0]!.online).toBe(false);
  expect(room.members[1]!.generation).toBe(switched.generation);
  expect((await worker.commands()).some((c) => c.type === 'prompt')).toBe(false);

  // A live worker must still use the same directory it launched in for session actions.
  const newSessions = async () => (await worker.commands()).filter((c) => c.type === 'new_session');
  const before = await newSessions();
  await fs.rename(cwd, cwd + '.reopened');
  await fs.mkdir(cwd);
  expect(await roomSend(room, '/new review', 'review')).toEqual({
    ok: false,
    error: 'Cannot verify the saved conversation or its working directory. Nothing was switched.',
  });
  expect(await newSessions()).toEqual(before);
  expect((await sharedRoom('patch')).members[1]!.generation).toBe(switched.generation);
});

test('shared restart ignores a stale saved device number without rewriting metadata', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const original = await enroll(worker, 'patch');
  worker.board.child.kill('SIGTERM');
  await worker.board.closed;
  await worker.reap();

  const metaFile = path.join(harness.env.PI_TROUTLINE_DIR, 'meta.json');
  const meta = JSON.parse(await fs.readFile(metaFile, 'utf8'));
  const shared = meta.channels.patch.shared;
  const { dev, ino } = await fs.stat(harness.cwd, { bigint: true });
  expect(shared.cwd).toBe(harness.cwd);
  expect(shared.cwdId).toBe(`${dev}:${ino}`);
  shared.cwdId = `${dev + 1n}:${ino}`;
  const metadata = JSON.stringify(meta, null, 2) + '\n';
  await fs.writeFile(metaFile, metadata);

  const starts = await worker.workerStarts();
  await harness.startBoard(worker.options);
  const room = await sharedRoom('patch');
  expect(room.members[1]).toMatchObject({ id: original.members[1]!.id, status: 'offline' });
  expect(await worker.workerStarts()).toEqual(starts);
  expect(await roomSend(room, '/open --nick review', 'review')).toEqual({ ok: true });
  await waitFor(async () => (await sharedRoom('patch')).members[1]!.online, 'guest reopened');
  const reopened = await worker.workerStarts();
  expect(reopened).toHaveLength(starts.length + 1);
  expect(reopened.at(-1)).toMatchObject({ cwd: harness.cwd, session: starts[1].session });
  expect((await sharedRoom('patch')).members[0]!.online).toBe(false);
  expect((await worker.commands()).some((c) => c.type === 'prompt')).toBe(false);
  expect(await fs.readFile(metaFile, 'utf8')).toBe(metadata);
});

test('shared invites and reopens reject a replacement directory until the old primary closes', async () => {
  await setupBoard();
  const closeGate = path.join(harness.root, 'close-gate');
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_RPC_HOLD_STDOUT: closeGate }),
  );
  try {
    let room = await enroll(worker, 'patch');
    expect(await roomSend(room, '/kill --nick review', 'review')).toEqual({ ok: true });
    await waitFor(
      async () => (await sharedRoom('patch')).members[1]!.status === 'offline',
      'guest closed',
    );
    const starts = await worker.workerStarts();
    const probes = await worker.probeStarts();
    const metaFile = path.join(harness.env.PI_TROUTLINE_DIR, 'meta.json');
    const metadata = await fs.readFile(metaFile, 'utf8');
    await fs.rename(harness.cwd, harness.cwd + '.old');
    await fs.mkdir(harness.cwd);

    const expectBlocked = async (hint: string) => {
      const room = await sharedRoom('patch');
      expect(await roomSend(room, '/invite audit')).toMatchObject({
        ok: false,
        error: expect.stringContaining(hint),
      });
      expect((await sharedRoom('patch')).members.map((m) => m.nick)).toEqual(['patch', 'review']);
      expect(await roomSend(room, '/open --nick review', 'review')).toMatchObject({ ok: false });
      const log = (await messages('patch')) as { text: string }[];
      expect(log.at(-1)?.text).toContain(hint);
      expect(await worker.workerStarts()).toEqual(starts);
      expect(await worker.probeStarts()).toEqual(probes);
      expect(await fs.readFile(metaFile, 'utf8')).toBe(metadata);
    };
    await expectBlocked('Stop patch with /kill --nick patch');

    room = await sharedRoom('patch');
    expect(room.members[0]!.online).toBe(true);
    expect(await roomSend(room, '/kill --nick patch', 'patch')).toEqual({ ok: true });
    await waitFor(() => !alive(starts[0].pid), 'primary exited with inherited stdout still open');
    expect((await sharedRoom('patch')).members[0]!.status).toBe('closing');
    await expectBlocked('Wait for patch to finish closing.');

    await fs.writeFile(closeGate, '');
    await waitFor(
      async () => (await sharedRoom('patch')).members[0]!.status === 'offline',
      'primary closed',
    );
    room = await sharedRoom('patch');
    expect(await roomSend(room, '/open --nick review', 'review')).toEqual({ ok: true });
    await waitFor(async () => (await sharedRoom('patch')).members[1]!.online, 'guest reopened');
    const reopened = await worker.workerStarts();
    expect(reopened).toHaveLength(starts.length + 1);
    expect(reopened.at(-1)).toMatchObject({ cwd: harness.cwd, session: starts[1].session });
    expect(await fs.readFile(metaFile, 'utf8')).toBe(metadata);
  } finally {
    await fs.writeFile(closeGate, '');
  }
});

test.each(['notice append', 'worker start'])(
  'shared invite reports committed offline membership after failed %s',
  async (failure) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    await worker.start('patch');
    let result;
    const browser = await loadBrowser(async (route, init) => {
      const response = await harness.fetchBoard(
        harness.url + route,
        init as Parameters<typeof harness.fetchBoard>[1],
      );
      if (route === '/api/send') {
        result = await response.clone().json();
        browser.event('channels', await harness.request('/api/channels'));
      }
      return response;
    }, 'patch');
    browser.event('channels', await harness.request('/api/channels'));
    const log = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'patch.jsonl');
    const memberDir = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'members');
    if (failure === 'worker start') await fs.writeFile(memberDir, 'not a directory');
    else {
      await fs.rename(log, log + '.saved');
      await fs.mkdir(log);
    }
    browser.node('input').value = '/invite review';
    browser.run('updateDraft()');
    await browser.run('handleSubmit({preventDefault(){}})');
    if (failure === 'worker start') await fs.unlink(memberDir);
    else {
      await fs.rmdir(log);
      await fs.rename(log + '.saved', log);
    }
    const room = await sharedRoom('patch');
    expect(room.members[1]).toMatchObject({
      nick: 'review',
      online: false,
      status: failure === 'worker start' ? 'startup failed' : 'offline',
    });
    expect(await roomSend(room, '/invite review')).toMatchObject({
      ok: false,
      error: 'Already a member.',
    });
    expect(await worker.workerStarts()).toHaveLength(1);
    worker.board.child.kill('SIGTERM');
    await worker.board.closed;
    await worker.reap();
    await harness.startBoard(worker.options);
    expect((await sharedRoom('patch')).members[1]).toMatchObject({
      id: room.members[1]!.id,
      status: 'offline',
    });
    expect(result).toMatchObject({
      ok: false,
      inviteCommitted: true,
      error: expect.stringMatching(
        failure === 'worker start'
          ? /review.*(member|enrolled).*offline.*\/open --nick review/i
          : /review.*(member|enrolled).*offline.*notice.*\/open --nick review/i,
      ),
    });
    expect(
      browser.node('recipient').textContent + browser.node('controlResult').textContent,
    ).toContain('/open --nick review');
  },
);

test('unmarked chunked sends have a finite ceiling and retain larger legacy inputs', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'patch');
  const post = (body: string) =>
    harness.fetchBoard(harness.url + '/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
      body,
    });
  const keep = 'é'.repeat(40000);
  expect(
    await (await post(JSON.stringify({ channel: 'lobby', text: '/topic ' + keep }))).json(),
  ).toMatchObject({ ok: true });
  expect(await state('lobby')).toMatchObject({ topic: keep });
  const shared = { channel: 'patch', text: 'review: overflow', ...fenced(room, 'review') };
  const rows = await messages('patch');
  expect((await post(JSON.stringify({ ...shared, pad: keep }))).status).toBe(413);
  const pad = 'x'.repeat(8 * 1024 * 1024);
  expect((await post(JSON.stringify({ ...shared, pad }).slice(0, -1))).status).toBe(413);
  expect(
    (await post(JSON.stringify({ channel: 'lobby', text: '/topic rejected', pad }))).status,
  ).toBe(413);
  expect(await state('lobby')).toMatchObject({ topic: keep });
  expect(await messages('patch')).toEqual(rows);
  expect((await worker.commands()).some((c) => c.type === 'prompt')).toBe(false);
});
