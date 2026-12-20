import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  chatEchoes,
  control,
  emitMemberEvents,
  emitWorkerUi,
  enroll,
  fenced,
  harness,
  humanPromptIds,
  messages,
  privateCommand,
  registered,
  reopenWorker,
  roomSend,
  send,
  setupBoard,
  sharedRoom,
  startClockedBoard,
  startControlWorker,
  startUiWorker,
  state,
  tickBoard,
  type ChoiceReply,
  type SharedMember,
  type SharedRoom,
  uiRecord,
} from './board-fixture.ts';
import {
  connectBrowserFeed,
  draftKey,
  loadBrowser,
  promptSuffix,
  queueBrowser,
  submitBrowserCommand,
  submitGate,
} from './browser-fixture.ts';
import { waitFor } from './harness.mjs';
import { png, screenshotFixture } from './screenshot-fixtures.mjs';

test.each([false, true])(
  'Return queues text during manual compaction (rejected: %s)',
  async (rejectCompact) => {
    await setupBoard();
    const worker = await startControlWorker();
    await worker.start('work');
    const first = 'first queued text\n\nsecond line';
    await worker.configureCommands({ holdControls: true, rejectCompact, holdRun: first });
    const posts: unknown[] = [];
    let releaseReceipt!: () => void;
    const receipt = new Promise<void>((resolve) => {
      releaseReceipt = resolve;
    });
    const { node, run, event } = await loadBrowser(async (route, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const result = await harness.request(route, body);
      if (route === '/api/send') {
        posts.push(result);
        if (posts.length === 2) await receipt;
      }
      return Response.json(result);
    }, 'work');
    const compact = control('work', 'compact');
    const prompts = async () => (await worker.commands()).filter(({ type }) => type === 'prompt');
    const input = node('input');
    const type = (text: string) => {
      input.value = text;
      run('updateDraft()');
    };
    const enter = (shiftKey = false) =>
      run('composerKey(key)', { key: draftKey('Enter', { shiftKey }) });
    try {
      await waitFor(async () => (await state('work'))?.status === 'compacting', 'compaction start');
      event('channels', await harness.request('/api/channels'));
      expect(node('bitchxState').textContent).toBe('[State: compacting]');
      type(first);
      await enter(true);
      expect(posts).toEqual([]);
      expect(input.value).toBe(first);
      await enter();
      expect(input.value).toBe('');

      type('second queued text');
      const delayed = enter();
      expect(input.value).toBe('');
      expect(node('localPrompts').textContent).toContain('[sending]');
      await waitFor(() => posts.length === 2, 'second send accepted with compaction still held');
      type('new unsent draft');
      releaseReceipt();
      await delayed;
      expect(input.value).toBe('new unsent draft');
      expect(posts).toMatchObject([
        { ok: true, disposition: 'queued', row: { text: first } },
        { ok: true, disposition: 'queued', row: { text: 'second queued text' } },
      ]);
      expect(await prompts()).toEqual([]);
    } finally {
      releaseReceipt();
      await worker.releaseReply('compact');
      expect(await compact).toEqual(rejectCompact ? { ok: false, error: 'failed' } : { ok: true });
    }
    await waitFor(async () => (await prompts()).length === 2, 'second text steers the first turn');
    const records = await prompts();
    expect(records.map(({ message }) => message)).toEqual([first, 'second queued text']);
    expect(records.map(({ streamingBehavior }) => streamingBehavior)).toEqual(['steer', 'steer']);
    expect(new Set(records.map(({ id }) => id)).size).toBe(2);
    expect(await control('work', 'clearQueue')).toEqual({ ok: true, steering: 1, followUp: 0 });
    await send('work', '/stop');
    await waitFor(async () => (await state('work'))?.status === 'idle', 'turn stopped');
    event('channels', await harness.request('/api/channels'));
    expect(node('bitchxState').textContent).toBe('[State: idle]');
  },
);

test.each(['success', 'failed', 'missing'] as const)(
  'slow manual compaction keeps the same queued text until its %s receipt or timeout',
  async (outcome) => {
    await setupBoard();
    const worker = await startControlWorker(undefined, undefined, false, (options) =>
      harness.startBoard({ ...options, TEST_RPC_DEADLINE_CLOCK: '1' }),
    );
    await worker.start('work');
    await worker.configureCommands({
      holdControls: true,
      holdCompactReceipt: outcome !== 'missing',
      rejectCompact: outcome === 'failed',
    });
    const view = (await state('work'))?.controlView;
    const text = 'same queued text through slow compact';
    const prompts = async () => (await worker.commands()).filter(({ type }) => type === 'prompt');
    const compact = control('work', 'compact');
    await waitFor(async () => (await state('work'))?.status === 'compacting', 'compaction start');
    await harness.request('/__test/tick/38000');
    expect(await send('work', text, view)).toEqual({ ok: true, disposition: 'queued' });
    const [id] = await humanPromptIds(text);
    await harness.request('/__test/tick/119000'); // 157 seconds since compaction began.
    expect(await state('work')).toMatchObject({
      controlView: view,
      status: 'compacting',
      queuedPromptIds: [id],
    });
    expect(await prompts()).toEqual([]);

    if (outcome === 'missing') {
      await harness.request('/__test/tick/22999');
      expect((await state('work'))?.queuedPromptIds).toEqual([id]);
      await harness.request('/__test/tick/1');
      expect(await compact).toEqual({ ok: false, error: 'timeout' });
      expect((await state('work'))?.queuedPromptIds).toEqual([id]);
      expect(await prompts()).toEqual([]);
      await worker.releaseReply('compact');
      await waitFor(async () => (await state('work'))?.status === 'idle', 'late compaction end');
      await waitFor(
        async () => !(await state('work'))?.queuedPromptIds,
        'late exact receipt releases text',
      );
      expect((await compactRows()).map(({ text }) => text)).toEqual([
        'work started compacting the conversation.',
        'work finished compacting the conversation.',
      ]);
      expect((await prompts()).map((r) => r.message)).toEqual([text]);
      return;
    }

    await worker.releaseReply('compact');
    await waitFor(
      async () => (await state('work'))?.status === 'idle',
      'compaction end before receipt',
    );
    expect((await state('work'))?.queuedPromptIds).toEqual([id]);
    expect(await prompts()).toEqual([]);
    await worker.releaseReply('compact-reply');
    expect(await compact).toEqual(
      outcome === 'success' ? { ok: true } : { ok: false, error: 'failed' },
    );
    await waitFor(async () => !(await state('work'))?.queuedPromptIds, 'queued prompt receipt');
    expect(await prompts()).toEqual([
      { id: expect.any(String), type: 'prompt', message: text, streamingBehavior: 'steer' },
    ]);
    expect(await humanPromptIds(text)).toEqual([id]);
  },
);

test.each(['solo', 'shared'] as const)(
  'recall edits board-held text for its original %s worker while drain is checking state',
  async (lane) => {
    await setupBoard();
    const worker = await startUiWorker();
    const room = lane === 'shared' ? await enroll(worker, 'work') : undefined;
    if (!room) await worker.start('work');
    const target = room ? room.members[1]! : (await state('work'))!;
    const { pid } = (await worker.workerStarts())[room ? 1 : 0];
    const original = 'adjust the first instruction';
    // U+0001 is one UTF-8 byte but takes six bytes as a JSON escape.
    const edited = room
      ? 'work: ' + '\u0001'.repeat(32768 - 6)
      : 'work: adjusted text\nKeep this second line.';
    if (room) {
      expect(Buffer.byteLength(edited)).toBe(32768);
      expect(Buffer.byteLength(JSON.stringify(edited))).toBeGreaterThan(65536);
    }
    const fence = {
      channel: 'work',
      view: target.controlView,
      generation: target.generation ?? null,
      conversationId: target.conversationId,
      ...(room && fenced(room, 'review')),
    };
    const prompts = async () => (await worker.commands()).filter(({ type }) => type === 'prompt');
    const recall = (id: string, override = {}) =>
      harness.request('/api/queue-draft', { ...fence, action: 'recall', id, ...override });
    const browser = await queueBrowser();
    let close: (() => Promise<void>) | undefined = await connectBrowserFeed(browser);
    const { run, node } = browser;
    try {
      await emitMemberEvents(pid, { type: 'compaction_start', reason: 'manual' });
      await waitFor(
        () =>
          run(
            room
              ? "currentRoom()?.members[1].status === 'compacting'"
              : "currentRoom()?.status === 'compacting'",
          ),
        'compaction observed',
      );
      expect(
        await (room ? roomSend(room, 'review: ' + original, 'review') : send('work', original)),
      ).toMatchObject({ ok: true, disposition: 'queued' });
      const [id] = await humanPromptIds(original);
      const button = () => run('displayed.get(id)?.recallButton', { id });
      await waitFor(button, 'recall button on the specific held row');
      expect(button().textContent).toBe('Recall to edit');
      expect(await recall(id!, { view: 'old-view' })).toEqual({ ok: false, error: 'stale' });
      if (room)
        expect(await recall(id!, { targetToken: 'old-member-token' })).toEqual({
          ok: false,
          error: 'stale',
        });
      node('input').value = 'unsent text';
      run('updateDraft()');
      const blocked = Object.assign(draftKey('ArrowUp'), { altKey: true });
      run('composerKey(key)', { key: blocked });
      expect(blocked.defaultPrevented).toBe(false);
      await button().onclick();
      expect(node('input').value).toBe('unsent text');
      expect(node('queueDraft').hidden).toBe(true);
      expect(node('controlResult').textContent).toContain('Finish or clear the current draft');
      node('input').value = '';
      run('updateDraft()');

      await worker.configureCommands({ holdState: true });
      const reads = async () =>
        (await worker.commands()).filter(({ type }) => type === 'get_state').length;
      const before = await reads();
      await emitMemberEvents(pid, { type: 'compaction_end', aborted: false, willRetry: false });
      await waitFor(async () => (await reads()) > before, 'drain is awaiting its state response');
      if (room) await button().onclick();
      else {
        const key = Object.assign(draftKey('ArrowUp'), { altKey: true });
        await run('composerKey(key)', { key });
        expect(key.defaultPrevented).toBe(true);
      }
      expect(node('input').value).toBe('');
      expect(node('queueDraftText').value).toBe(original);
      expect(node('queueDraftLabel').textContent).toBe(
        'Recalled draft for #work' + (room ? ' / review' : ''),
      );
      const token = run('recalledDraft.id');
      await waitFor(
        () => run('displayed.get(id)?.recalled', { id }),
        'recall receipt changes original row',
      );
      expect(promptSuffix(browser, id!)).toBeUndefined();
      expect(button()).toBeUndefined();
      expect(await recall(id!)).toEqual({ ok: false, error: 'not-held' });
      expect(await prompts()).toEqual([]);

      if (room) {
        // The existing live feed drops backpressured clients on large frames. Verify the
        // large edit through its send receipt and reloaded history, not the live feed.
        await close();
        close = undefined;
        const submitEdited = (text: string) =>
          harness.request('/api/queue-draft', { ...fence, action: 'send', id: token, text });
        expect(await submitEdited(edited + 'x')).toEqual({ ok: false, error: 'invalid' });
        await expect(submitEdited(edited + '\u0001'.repeat(1024))).rejects.toThrow('HTTP 413');
      }
      await worker.configureCommands({ holdStartedAck: edited });
      await worker.releaseReply('state-reply');
      node('queueDraftText').value = edited;
      const sent = run('sendQueueDraft()');
      await waitFor(async () => (await prompts()).length === 1, 'only edited text on the wire');
      await run('sendQueueDraft()');
      const duplicate = () =>
        harness.request('/api/queue-draft', { ...fence, action: 'send', id: token, text: edited });
      expect(await duplicate()).toEqual({ ok: false, error: 'stale' });
      await worker.releaseReply('ack');
      await sent;
      expect(node('queueDraft').hidden).toBe(true);
      expect(node('controlResult').textContent).toBe('Pi accepted the edited message.');
      expect(await duplicate()).toEqual({ ok: false, error: 'stale' });
      expect(await prompts()).toEqual([
        { id: expect.any(String), type: 'prompt', message: edited, streamingBehavior: 'steer' },
      ]);
      expect(
        await chatEchoes('work', 'fixture received: ' + edited, room ? 'review' : 'work'),
      ).toHaveLength(1);
      const reloaded = await queueBrowser();
      await waitFor(
        () => reloaded.run('displayed.get(id)?.recalled', { id }),
        'recall receipt in reloaded transcript',
      );
    } finally {
      await close?.();
    }
  },
);

test.each(['lost receipt', 'room switched'] as const)(
  'recalled resend does not become retryable after a %s',
  async (outcome) => {
    await setupBoard();
    const worker = await startUiWorker();
    await worker.start('work');
    const { pid } = (await worker.workerStarts())[0];
    const target = (await state('work'))!;
    const release = submitGate();
    const delivered = submitGate();
    const browser = await loadBrowser(async (route, init) => {
      const response = await harness.fetchBoard(
        harness.url + route,
        init as Parameters<typeof harness.fetchBoard>[1],
      );
      if (route === '/api/queue-draft' && JSON.parse(String(init?.body)).action === 'send') {
        delivered.resolve();
        await release.promise;
        if (outcome === 'lost receipt') throw new Error('simulated lost browser receipt');
      }
      return response;
    }, 'work');
    const close = await connectBrowserFeed(browser);
    const fence = {
      channel: 'work',
      generation: target.generation,
      view: target.controlView,
      conversationId: target.conversationId,
    };
    const prompts = async () => (await worker.commands()).filter(({ type }) => type === 'prompt');
    const { run, node } = browser;
    try {
      await emitMemberEvents(pid, { type: 'compaction_start', reason: 'manual' });
      await waitFor(
        async () => (await state('work'))?.status === 'compacting',
        'compaction observed',
      );
      await send('work', 'first to drain');
      await send('work', 'second to recall');
      const [head] = await humanPromptIds('first to drain');
      const [recall] = await humanPromptIds('second to recall');
      const button = (id: string) => run('displayed.get(id)?.recallButton', { id });
      await waitFor(() => button(recall!), 'second recall button');
      await button(recall!).onclick();
      await worker.configureCommands({ holdStartedAck: 'first to drain' });
      await emitMemberEvents(pid, { type: 'compaction_end', aborted: false, willRetry: false });
      await waitFor(
        async () => (await prompts()).length === 1 && !button(head!),
        'in-flight prompt loses recall',
      );
      expect(promptSuffix(browser, head!)).toBe(' [queued]');
      expect(
        await harness.request('/api/queue-draft', { ...fence, action: 'recall', id: head }),
      ).toEqual({ ok: false, error: 'not-held' });
      await worker.releaseReply('ack');
      await waitFor(async () => !(await state('work'))?.queuedPromptIds, 'first delivery receipt');

      const input = node('queueDraftText');
      input.value = 'edited second only';
      const sent = run('sendQueueDraft()');
      await delivered.promise;
      if (outcome === 'room switched') {
        await run("switchChannel('lobby')");
        node('input').value = 'different room draft';
        run('updateDraft()');
      }
      release.resolve();
      await sent;
      expect(node('controlResult').textContent).not.toContain('accepted the edited message');
      if (outcome === 'room switched') {
        expect(node('input').value).toBe('different room draft');
        await run("switchChannel('work')");
      }
      expect(input.value).toBe('edited second only');
      expect(node('queueDraftSend').disabled).toBe(true);
      expect(node('queueDraftNotice').textContent).toContain(
        'Check the original Pi before resending.',
      );
      await run('sendQueueDraft()');
      expect((await prompts()).map(({ message }) => message)).toEqual([
        'first to drain',
        'edited second only',
      ]);
    } finally {
      release.resolve();
      await close();
    }
  },
);

test('a held room notice cannot be recalled through one recipient', async () => {
  await setupBoard();
  const worker = await startUiWorker();
  const room = await enroll(worker, 'work');
  const members = await worker.workerStarts();
  for (const { pid } of members)
    await emitMemberEvents(pid, { type: 'compaction_start', reason: 'manual' });
  await waitFor(
    async () => (await sharedRoom('work')).members.every((m) => m.status === 'compacting'),
    'both members compacting',
  );
  const recipients = room.members.map(({ nick, controlView, generation }) => ({
    ...fenced(room, nick),
    view: controlView,
    generation,
  }));
  const text = 'keep the full recipient set';
  const result = await roomSend(room, '/notice ' + text, undefined, {
    recipients,
    submissionId: 'a'.repeat(32),
  });
  expect(result).toMatchObject({
    ok: true,
    row: {
      recipients: [
        { nick: 'work', outcome: 'held' },
        { nick: 'review', outcome: 'held' },
      ],
    },
  });
  const { id } = (result as { row: { id: string } }).row;
  expect((await state('work'))?.queuedPromptIds).toContain(id);
  const browser = await queueBrowser();
  await waitFor(
    () => browser.run('displayed.has(id) && !loadingHistory', { id }),
    'notice in transcript',
  );
  expect(browser.run('displayed.get(id).recallButton', { id })).toBeUndefined();
  expect(
    await harness.request('/api/queue-draft', {
      ...recipients[1],
      action: 'recall',
      id,
      channel: 'work',
      conversationId: room.members[1]?.conversationId,
    }),
  ).toEqual({ ok: false, error: 'not-held' });
  for (const { pid } of members)
    await emitMemberEvents(pid, { type: 'compaction_end', aborted: false, willRetry: false });
  await waitFor(async () => !(await state('work'))?.queuedPromptIds, 'both notices delivered');
  for (const { nick } of room.members)
    expect(await chatEchoes('work', 'fixture received: ' + text, nick)).toHaveLength(1);
});

test('queued suffix follows the exact row through hold, RPC acknowledgement, and reconnect', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  await worker.start('work');
  const text = 'Sounds good.';
  expect(await send('work', text)).toEqual({ ok: true });
  await waitFor(
    async () => (await chatEchoes('work', `fixture received: ${text}`, 'work')).length,
    'ordinary echo',
  );
  const [ordinary] = await humanPromptIds(text);
  await worker.configureCommands({ holdControls: true, holdStartedAck: text, holdRun: text });
  const browser = await queueBrowser();
  let close = await connectBrowserFeed(browser);
  try {
    const compact = control('work', 'compact');
    await waitFor(
      () => browser.node('bitchxState').textContent === '[State: compacting]',
      'manual compaction',
    );
    try {
      const input = browser.node('input');
      input.value = text;
      browser.run('updateDraft()');
      await browser.run('composerKey(key)', { key: draftKey('Enter') });
      expect(input.value).toBe('');
      const [, held] = await humanPromptIds(text);
      await waitFor(
        () => promptSuffix(browser, held!) === ' [queued]',
        'live suffix during compaction',
      );
      expect((await worker.commands()).filter((r) => r.type === 'prompt')).toHaveLength(1);
    } finally {
      await worker.releaseReply('compact');
      expect(await compact).toEqual({ ok: true });
    }
    const ids = await humanPromptIds(text);
    expect(ids).toHaveLength(2);
    const queued = ids[1]!;
    await waitFor(() => promptSuffix(browser, queued) === ' [queued]', 'live suffix');
    await waitFor(
      () => browser.node('bitchxState').textContent === '[State: thinking...]',
      'Pi began the turn before replying',
    );
    expect(promptSuffix(browser, queued)).toBe(' [queued]');
    expect(promptSuffix(browser, ordinary!)).toBeUndefined();
    const pasteEligible = (id: string) =>
      browser.run('!!pasteEligible(displayed.get(id).row)', { id });
    expect(pasteEligible(ordinary!)).toBe(true);
    expect(pasteEligible(queued)).toBe(false);
    expect(
      ((await messages('work')) as { id: string }[]).find((row) => row.id === queued),
    ).toMatchObject({ presentation: 'board-held' });
    expect((await state('work'))?.queuedPromptIds).toEqual([queued]);
    const saved = await fs.readFile(
      path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'work.jsonl'),
      'utf8',
    );
    expect(saved).not.toMatch(/\[queued\]|queuedPromptIds|prompt-suffix/);
    expect(JSON.stringify(await messages('work'))).not.toMatch(
      /\[queued\]|queuedPromptIds|prompt-suffix/,
    );

    // History can catch up while the receipt is still outstanding, without duplicating the live row.
    await browser.run("switchChannel('lobby')");
    await browser.run("switchChannel('work')");
    expect(promptSuffix(browser, queued)).toBe(' [queued]');
    const reloaded = await queueBrowser();
    await waitFor(
      () => promptSuffix(reloaded, queued) === ' [queued]',
      'suffix survives history reload',
    );
    await close();
    browser.event('error');
    expect(promptSuffix(browser, queued)).toBe(' [queued]');
    await worker.releaseReply('ack');
    await waitFor(async () => !(await state('work'))?.queuedPromptIds, 'explicit started receipt');
    close = await connectBrowserFeed(browser);
    await waitFor(
      () => browser.node('log').children.some((row) => row.innerHTML?.includes('Reconnected.')),
      'history reconciled',
    );
    expect(promptSuffix(browser, queued)).toBeUndefined();
    expect(pasteEligible(queued)).toBe(false);
    expect(
      browser.node('log').children.filter((row) => row.className === 'msg chat-human'),
    ).toHaveLength(2);

    // A native steer in the still-running turn is not a Troutline queue entry.
    expect(await send('work', 'ordinary steer')).toEqual({ ok: true });
    await waitFor(
      async () =>
        (await worker.commands()).some(
          (r) => r.message === 'ordinary steer' && r.streamingBehavior === 'steer',
        ),
      'native steer',
    );
    expect((await state('work'))?.queuedPromptIds).toBeUndefined();
    await send('work', '/help');
    expect((await state('work'))?.queuedPromptIds).toBeUndefined();
  } finally {
    await close();
  }
});

test('live queue IDs invalidate an open /paste picker and exclude later legacy rows', async () => {
  await setupBoard();
  await harness.startBoard();
  const room = { name: 'work', type: 'rpc', online: true };
  const browser = await loadBrowser(
    async (route) => Response.json(route === '/api/channels' ? [room] : []),
    'work',
  );
  const { node, event } = browser;
  event('channels', [room]);
  const row = {
    id: 'legacy-held',
    channel: 'work',
    kind: 'chat',
    assistant: false,
    author: 'rob',
    text: 'Legacy board row',
    ts: new Date().toISOString(),
  };
  event('message', row);
  await submitBrowserCommand(browser, '/paste');
  const dialog = node('pasteDialog');
  const pick = dialog.children.find((entry) => entry.className === 'paste-rows')!.children[0]!;
  expect(pick.textContent).toContain(row.text);
  event('channels', [{ ...room, queuedPromptIds: [row.id, 'legacy-held-before-render'] }]);
  expect(dialog.open).toBe(false);
  event('message', { ...row, id: 'legacy-held-before-render' });
  await submitBrowserCommand(browser, '/paste');
  await pick.onclick?.();
  expect(dialog.textContent).toContain('No eligible saved messages');
  expect(promptSuffix(browser, row.id)).toBe(' [queued]');
});

test.each(['reject', 'clear'] as const)(
  'queued suffix ends with an explicit %s notice, not delivery unknown',
  async (outcome) => {
    await setupBoard();
    const worker = await startControlWorker();
    await worker.start('work');
    const text = 'held for maintenance';
    await worker.configureCommands({ holdControls: true, rejectPrompt: text });
    const model = control('work', 'model', { provider: 'hidden-provider', modelId: 'next' });
    await waitFor(
      async () => (await worker.commands()).some((r) => r.type === 'set_model'),
      'model change held',
    );
    try {
      expect(await send('work', text)).toEqual({ ok: true, disposition: 'queued' });
      const [queued] = await humanPromptIds(text);
      const browser = await queueBrowser();
      await waitFor(() => promptSuffix(browser, queued!) === ' [queued]', 'held suffix');
      if (outcome === 'clear') await send('work', '/stop');
    } finally {
      await worker.releaseReply('model');
      await model;
    }
    const notice =
      outcome === 'clear' ? '1 queued prompt was not sent' : 'Pi rejected a queued prompt';
    await waitFor(async () => JSON.stringify(await messages('work')).includes(notice), notice);
    expect((await state('work'))?.queuedPromptIds).toBeUndefined();
    const [queued] = await humanPromptIds(text);
    const browser = await queueBrowser();
    await waitFor(() => browser.run('displayed.has(id)', { id: queued }), 'reload the same row');
    expect(promptSuffix(browser, queued!)).toBeUndefined();
    expect(browser.run('!!pasteEligible(displayed.get(id).row)', { id: queued })).toBe(false);
    expect(JSON.stringify(await messages('work'))).not.toContain('delivery unknown');
    expect(
      (await worker.commands()).filter((r) => r.type === 'prompt').map((r) => r.message),
    ).toEqual(outcome === 'clear' ? [] : [text]);
  },
);

test('Clear queues drops only held text while the deferred RPC reply is outstanding', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  await worker.start('work');
  const text = 'duplicate held text';
  await worker.configureCommands({ holdControls: true, holdStartedAck: text, holdRun: text });
  const compact = control('work', 'compact');
  await waitFor(async () => (await state('work'))?.status === 'compacting', 'compaction start');
  try {
    for (let i = 0; i < 2; i++)
      expect(await send('work', text)).toEqual({ ok: true, disposition: 'queued' });
  } finally {
    await worker.releaseReply('compact');
    expect(await compact).toEqual({ ok: true });
  }
  await waitFor(
    async () => (await state('work'))?.status === 'thinking...',
    'first prompt in flight',
  );
  const [inFlight, held] = await humanPromptIds(text);
  expect(await control('work', 'clearQueue')).toEqual({ ok: true, steering: 0, followUp: 0 });
  expect((await state('work'))?.queuedPromptIds).toEqual([inFlight]);
  const browser = await queueBrowser();
  await waitFor(
    () => promptSuffix(browser, inFlight!) === ' [queued]',
    'in-flight suffix survives clear',
  );
  expect(promptSuffix(browser, held!)).toBeUndefined();
  await worker.releaseReply('ack');
  await waitFor(async () => !(await state('work'))?.queuedPromptIds, 'in-flight acknowledgement');
  const rows = JSON.stringify(await messages('work'));
  expect(rows).toContain('1 queued prompt was not sent');
  expect(rows).not.toContain('delivery unknown');
  expect((await worker.commands()).filter((r) => r.type === 'prompt')).toHaveLength(1);
});

test.each([false, true])('session commands wait for held Return (shared: %s)', async (shared) => {
  await setupBoard();
  const worker = await startUiWorker();
  const config = {
    reload: 'done',
    leaf: 'active',
    entries: [
      {
        id: 'active',
        parentId: null,
        type: 'message',
        message: { role: 'user', content: 'fork point' },
      },
    ],
    copyText: 'previous answer',
  };
  await worker.configureCommands(config);
  const room = shared ? await enroll(worker, 'work') : undefined;
  if (!room) await worker.start('work');
  const current = async () => (room ? (await sharedRoom('work')).members[1] : await state('work'));
  const target = await waitFor(async () => {
    const candidate = await current();
    return candidate?.sessionSettings && candidate;
  }, 'native session commands available');
  const { pid, session } = (await worker.workerStarts()).at(-1)!;
  const saved = path.join(path.dirname(session), shared ? 'member.sessions' : 'work.sessions');
  await fs.writeFile(
    path.join(saved, 'prior.jsonl'),
    JSON.stringify({ type: 'session', id: 'prior', cwd: harness.cwd }) + '\n',
  );
  const command = (text: string, choice?: string) =>
    room
      ? roomSend(room, `${text} review`, 'review', {
          view: target.controlView,
          generation: target.generation,
          choice,
        })
      : privateCommand({ name: 'work', ...target }, text, choice);
  const reads = async () => (await worker.commands()).filter((r) => r.type === 'get_state').length;
  const actions = async () =>
    (await worker.commands()).filter(({ type }) =>
      [
        'new_session',
        'switch_session',
        'get_entries',
        'fork',
        'clone',
        'fixture-reload',
        'get_last_assistant_text',
        'export_html',
        'prompt',
      ].includes(type),
    );
  const resume = ((await command('/resume')) as ChoiceReply).choices[0]!.value;
  const fork = ((await command('/fork')) as ChoiceReply).choices[0]!.value;
  const before = await actions();
  const blocked = async () => {
    for (const name of ['/new', '/resume', '/fork', '/clone', '/reload', '/copy', '/export'])
      expect(await command(name), name).toEqual({ ok: false, error: 'pending' });
    expect(await command('/resume', resume)).toEqual({ ok: false, error: 'pending' });
    expect(await command('/fork', fork)).toEqual({ ok: false, error: 'pending' });
    expect((await current())?.controlView).toBe(target.controlView);
  };

  await worker.configureCommands({ ...config, holdState: true, holdStartedAck: 'held text' });
  await emitMemberEvents(pid, { type: 'compaction_start', reason: 'manual' });
  await waitFor(async () => (await current())?.status === 'compacting', 'compaction observed');
  expect(
    await (room ? roomSend(room, 'review: held text', 'review') : send('work', 'held text')),
  ).toEqual({ ok: true, disposition: 'queued' });
  const checks = await reads();
  await emitMemberEvents(pid, { type: 'compaction_end', aborted: false, willRetry: false });
  await waitFor(async () => (await reads()) > checks, 'queue checking idle before flush');
  expect((await current())?.status).toBe('idle');
  await blocked();
  expect(await actions()).toEqual(before);

  await worker.configureCommands({ ...config, holdStartedAck: 'held text' });
  await worker.releaseReply('state-reply');
  await waitFor(
    async () =>
      (await chatEchoes('work', 'fixture received: held text', shared ? 'review' : 'work'))
        .length && (await current())?.status === 'idle',
    'held text settled before its receipt',
  );
  await blocked();
  const sent = [...before, expect.objectContaining({ type: 'prompt', message: 'held text' })];
  expect(await actions()).toEqual(sent);

  await worker.releaseReply('ack');
  await waitFor(
    async () => ((await command('/copy')) as { ok: boolean }).ok,
    'session command allowed after drain',
  );
  expect(await command('/resume', resume)).toMatchObject({
    ok: true,
    generation: expect.any(String),
  });
  expect(await actions()).toEqual([
    ...sent,
    expect.objectContaining({ type: 'get_last_assistant_text' }),
    expect.objectContaining({
      type: 'switch_session',
      sessionPath: path.join(saved, 'prior.jsonl'),
    }),
  ]);
});

test('shared native admission racing compaction is rejected once, without joining the held FIFO', async () => {
  await setupBoard();
  const worker = await startUiWorker();
  const room = await enroll(worker, 'work');
  const { pid } = (await worker.workerStarts())[1];
  const post = (text: string) => roomSend(room, 'review: ' + text, 'review');
  const newSession = () => roomSend(room, '/new review', 'review');
  const status = async () => (await sharedRoom('work')).members[1]?.status;
  const prompts = async () => (await worker.commands()).filter((r) => r.type === 'prompt');
  expect(await post('hold run')).toEqual({ ok: true, disposition: 'started' });
  await waitFor(async () => (await status()) === 'thinking...', 'member running');
  const browser = await queueBrowser();
  browser.event('channels', await harness.request('/api/channels'));
  const input = browser.node('input');
  input.value = 'review: racing prompt';
  browser.run('updateDraft()');
  await worker.configureCommands({ holdPrompt: true });
  const sent = browser.run('composerKey(key)', { key: draftKey('Enter') });
  expect(input.value).toBe('');
  expect(browser.node('localPrompts').textContent).toContain('[sending]');
  input.value = 'newer draft';
  browser.run('updateDraft()');
  await waitFor(async () => (await prompts()).length === 2, 'native prompt dispatched');
  expect(await post('competing native prompt')).toEqual({ ok: false, error: 'busy' });
  expect(await newSession()).toEqual({ ok: false, error: 'pending' });
  await emitMemberEvents(pid, { type: 'compaction_start', reason: 'threshold' });
  await waitFor(async () => (await status()) === 'compacting', 'auto-compaction begins');
  for (const text of ['held first', 'held second'])
    expect(await post(text)).toEqual({ ok: true, disposition: 'queued' });
  expect((await state('work'))?.queuedPromptIds).toEqual([
    ...(await humanPromptIds('held first')),
    ...(await humanPromptIds('held second')),
  ]);

  await worker.configureCommands({ holdStartedAck: 'held first' });
  await worker.releaseReply('prompt');
  await sent;
  expect(input.value).toBe('newer draft');
  const local = browser.node('localPrompts');
  expect(local.textContent).toContain('[not sent]');
  expect(local.textContent).toContain('Pi rejected the prompt.');
  const recovery = local.children[0]?.children.find((el) => el.tagName === 'details');
  expect(recovery?.children.find((el) => el.tagName === 'textarea')?.value).toBe(
    'review: racing prompt',
  );
  expect(await humanPromptIds('racing prompt')).toEqual([]);
  expect((await prompts()).map(({ message }) => message)).toEqual(['hold run', 'racing prompt']);
  await emitMemberEvents(
    pid,
    { type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false },
    { type: 'agent_settled' },
  );
  await waitFor(
    async () => (await chatEchoes('work', 'fixture received: held first', 'review')).length,
    'first held prompt started and settled without an acknowledgement',
  );
  expect((await state('work'))?.queuedPromptIds).toHaveLength(2);
  expect(await newSession()).toEqual({ ok: false, error: 'pending' });
  expect((await prompts()).map(({ message }) => message)).toEqual([
    'hold run',
    'racing prompt',
    'held first',
  ]);
  await worker.releaseReply('ack');
  await waitFor(async () => !(await state('work'))?.queuedPromptIds, 'held FIFO acknowledged');
  expect(input.value).toBe('newer draft');
  expect(
    (await prompts()).map(({ message, streamingBehavior }) => [message, streamingBehavior]),
  ).toEqual([
    ['hold run', 'steer'],
    ['racing prompt', 'steer'],
    ['held first', 'steer'],
    ['held second', 'steer'],
  ]);
});

test('an in-flight session command prevents shared Return from joining a compaction queue', async () => {
  await setupBoard();
  const worker = await startUiWorker();
  await worker.configureCommands({ reload: 'done' });
  const room = await enroll(worker, 'work');
  const review = room.members[1]!;
  const { pid } = (await worker.workerStarts())[1];
  const status = async () => (await sharedRoom('work')).members[1]?.status;
  const reads = async () => (await worker.commands()).filter((r) => r.type === 'get_state').length;
  await worker.configureCommands({ reload: 'done', holdState: true });
  const before = await reads();
  const reload = roomSend(room, '/reload review', 'review', {
    view: review.controlView,
    generation: review.generation,
  });
  await waitFor(async () => (await reads()) > before, 'reload checking idle');
  await emitMemberEvents(pid, { type: 'compaction_start', reason: 'manual' });
  await waitFor(async () => (await status()) === 'compacting', 'member compacts');
  expect(await roomSend(room, 'review: keep this draft', 'review')).toEqual({
    ok: false,
    error: 'busy',
  });
  await emitMemberEvents(pid, { type: 'compaction_end', aborted: false, willRetry: false });
  await waitFor(async () => (await status()) === 'idle', 'member no longer compacts');
  await worker.configureCommands({ reload: 'done' });
  await worker.releaseReply('state-reply');
  expect(await reload).toEqual({ ok: true, reloaded: true });
  expect(
    (await worker.commands()).filter((r) => ['prompt', 'fixture-reload'].includes(r.type)),
  ).toEqual([expect.objectContaining({ type: 'fixture-reload' })]);
  expect(JSON.stringify(await messages('work'))).not.toContain('keep this draft');
});

test.each([false, true])(
  'shared Return reserves FIFO position through preflight (reply lost: %s)',
  async (lost) => {
    await setupBoard();
    const worker = await startUiWorker(lost ? startClockedBoard : harness.startBoard);
    const room = await enroll(worker, 'work');
    const { pid } = (await worker.workerStarts())[1];
    const wire = (type: string) =>
      worker.commands().then((records) => records.filter((r) => r.type === type));
    const status = async () => (await sharedRoom('work')).members[1]?.status;
    await worker.configureCommands({ holdState: true });
    const reads = (await wire('get_state')).length;
    const first = harness
      .fetchBoard(harness.url + '/api/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Troutline-Room-Request': '1' },
        body: JSON.stringify({ channel: 'work', text: 'review: first', ...fenced(room, 'review') }),
        signal: AbortSignal.timeout(7000),
      })
      .then((res) => res.json());
    await waitFor(
      async () => (await wire('get_state')).length > reads,
      'first Return checking state',
    );
    expect(await roomSend(room, 'review: outside maintenance', 'review')).toEqual({
      ok: false,
      error: 'busy',
    });
    await emitMemberEvents(pid, { type: 'compaction_start', reason: 'manual' });
    await waitFor(async () => (await status()) === 'compacting', 'member compacts');
    for (const text of ['second', 'third', 'fourth']) {
      expect(await roomSend(room, `review: ${text}`, 'review')).toEqual({
        ok: true,
        disposition: 'queued',
      });
    }
    expect(await roomSend(room, 'review: exceeds capacity', 'review')).toEqual({
      ok: false,
      error: 'capacity',
    });
    expect(await wire('prompt')).toEqual([]);
    await worker.configureCommands({});
    await emitMemberEvents(pid, { type: 'compaction_end', aborted: false, willRetry: false });
    await waitFor(async () => (await status()) === 'idle', 'member no longer compacts');
    expect(await wire('prompt')).toEqual([]);
    if (lost) await tickBoard(4000);
    else await worker.releaseReply('state-reply');
    expect(await first).toEqual(
      lost ? { ok: false, error: 'unverified' } : { ok: true, disposition: 'queued' },
    );
    const expected = [...(lost ? [] : ['first']), 'second', 'third', 'fourth'];
    await waitFor(
      async () => (await wire('prompt')).length === expected.length,
      'held Returns reach Pi',
    );
    expect(
      (await wire('prompt')).map(({ message, streamingBehavior }) => [message, streamingBehavior]),
    ).toEqual(expected.map((message) => [message, 'steer']));
  },
  10000,
);

test('solo extension probes cannot let newer admitted Returns overtake an older preflight', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const commands = [registered('Branch')];
  const wire = (type: string) =>
    worker.commands().then((records) => records.filter((r) => r.type === type));
  await worker.configureCommands({ commands, holdSlash: 'branch' });
  await worker.start('work');
  await waitFor(
    async () => (await state('work'))?.slashNames.includes('Branch'),
    'extension command registered',
  );
  const view = (await state('work'))?.controlView;
  const branch = send('work', '/Branch', view);
  await waitFor(async () => (await wire('prompt')).length === 1, 'branch command in flight');
  await worker.configureCommands({ holdState: true });
  const reads = (await wire('get_state')).length;
  const first = send('work', 'first', view);
  await waitFor(
    async () => (await wire('get_state')).length > reads,
    'first Return checking state',
  );
  await worker.configureCommands({ compacting: true });
  for (const text of ['second', 'third']) {
    expect(await send('work', text, view)).toEqual({ ok: true, disposition: 'queued' });
  }
  await worker.configureCommands({});
  await worker.releaseReply('branch');
  expect(await branch).toEqual({ ok: true });
  expect((await wire('prompt')).map(({ message }) => message)).toEqual(['/Branch']);
  await worker.releaseReply('state-reply');
  expect(await first).toEqual({ ok: true, disposition: 'queued' });
  await waitFor(async () => (await wire('prompt')).length === 4, 'held Returns reach Pi');
  expect((await wire('prompt')).map(({ message }) => message)).toEqual([
    '/Branch',
    'first',
    'second',
    'third',
  ]);
});

test.each([
  { lateReceipt: false, willRetry: false },
  { lateReceipt: true, willRetry: false },
  { lateReceipt: true, willRetry: true },
])(
  'a new compaction revokes held batch steer (late receipt: $lateReceipt, retry: $willRetry)',
  async ({ lateReceipt, willRetry }) => {
    await setupBoard();
    const worker = await startUiWorker();
    const compacting = async () => (await state('work'))?.status === 'compacting';
    const prompts = async () =>
      (await worker.commands()).filter(({ type }) =>
        ['prompt', 'steer', 'follow_up'].includes(type),
      );
    const publish = (...events: object[]) => emitWorkerUi(worker.options.TEST_RPC_GATE, ...events);
    await worker.start('work');
    await worker.configureCommands({
      holdControls: true,
      holdRun: 'first',
      ...(lateReceipt ? { holdStartedAck: 'first' } : { holdStart: 'first' }),
    });
    const compact = control('work', 'compact');
    await waitFor(compacting, 'manual compaction');
    for (const text of ['first', 'second'])
      expect(await send('work', text)).toEqual({ ok: true, disposition: 'queued' });
    await worker.releaseReply('compact');
    expect(await compact).toEqual({ ok: true });
    await waitFor(async () => (await prompts()).length === 1, 'first held prompt dispatched');
    const reason = willRetry ? 'overflow' : 'threshold';
    await publish({ type: 'compaction_start', reason });
    await waitFor(compacting, 'nested compaction');
    if (!lateReceipt) await worker.releaseReply('start');
    expect(await send('work', 'third')).toEqual({ ok: true, disposition: 'queued' });
    expect((await prompts()).map(({ message }) => message)).toEqual(['first']);
    await publish({ type: 'compaction_end', reason, aborted: false, willRetry });
    await waitFor(
      async () => (await state('work'))?.status === 'thinking...',
      'nested compaction ends',
    );
    if (lateReceipt) await worker.releaseReply('ack');
    if (!willRetry) {
      // Pi is still running the first turn, including after the late started reply.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await prompts()).map(({ message }) => message)).toEqual(['first']);
      await publish({ type: 'agent_settled' });
    }
    await waitFor(async () => (await prompts()).length === 3, 'remaining prompts dispatched');
    expect(
      (await prompts()).map(({ message, type, streamingBehavior }) => [
        message,
        type,
        streamingBehavior,
      ]),
    ).toEqual([
      ['first', 'prompt', 'steer'],
      ['second', willRetry ? 'steer' : 'prompt', willRetry ? undefined : 'steer'],
      ['third', willRetry ? 'steer' : 'prompt', willRetry ? undefined : 'steer'],
    ]);
  },
);

test.each([
  { shared: false, willRetry: true },
  { shared: false, willRetry: false },
  { shared: true, willRetry: true },
])(
  'held Return after auto-compaction ($shared shared, $willRetry retry)',
  async ({ shared, willRetry }) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
      harness.startBoard({ ...options, TEST_RPC_UI: '1' }),
    );
    const room = shared ? await enroll(worker, 'work') : undefined;
    if (!room) await worker.start('work');
    const [{ pid }] = (await worker.workerStarts()).slice(room ? -1 : 0);
    const post = (text: string) =>
      room ? roomSend(room, 'review: ' + text, 'review') : send('work', text);
    const status = async () =>
      room ? (await sharedRoom('work')).members[1]?.status : (await state('work'))?.status;
    const prompts = async () =>
      (await worker.commands()).filter(({ type }) =>
        ['prompt', 'steer', 'follow_up'].includes(type),
      );
    const publish = (...events: object[]) => emitMemberEvents(pid, ...events);
    expect(await post('hold run')).toMatchObject({ ok: true });
    await waitFor(async () => (await status()) === 'thinking...', 'running');
    const reason = willRetry ? 'overflow' : 'threshold';
    await publish({ type: 'agent_end' }, { type: 'compaction_start', reason });
    await waitFor(async () => (await status()) === 'compacting', 'auto-compaction');
    expect(await post('held text')).toEqual({ ok: true, disposition: 'queued' });
    expect((await prompts()).map((p) => p.message)).toEqual(['hold run']);

    if (room) {
      expect(
        await control('work', 'followUp', { ...fenced(room, 'review'), text: 'held follow-up' }),
      ).toMatchObject({ ok: true, disposition: 'queued' });
      expect(await state('work')).toMatchObject({
        recallablePromptIds: await humanPromptIds('held text'),
      });
    }
    // The end event is not enough if get_state still reports maintenance.
    if (willRetry) await worker.configureCommands({ compacting: true });
    const reads = async () =>
      (await worker.commands()).filter(({ type }) => type === 'get_state').length;
    const before = await reads();
    await publish({ type: 'compaction_end', reason, result: {}, aborted: false, willRetry });
    await waitFor(async () => (await status()) === 'thinking...', 'run still active after end');
    await waitFor(
      async () => (await reads()) >= before + (willRetry ? 3 : 1),
      'state checked after end and rechecked if maintenance persists',
    );
    expect((await prompts()).map((p) => p.message)).toEqual(['hold run']);
    if (room) expect(await post('ordinary busy Return')).toEqual({ ok: false, error: 'busy' });

    if (willRetry) await worker.configureCommands({});
    else await publish({ type: 'agent_settled' });
    await waitFor(
      async () => (await prompts()).length === (room ? 3 : 2),
      'held text reaches its Pi',
    );
    if (room)
      expect((await prompts())[2]).toMatchObject({ type: 'follow_up', message: 'held follow-up' });
    expect((await prompts())[1]).toMatchObject({ message: 'held text' });
    expect((await prompts())[1].type).toBe(willRetry ? 'steer' : 'prompt');
    expect((await prompts())[1].streamingBehavior).toBe(willRetry ? undefined : 'steer');
    if (willRetry) {
      const queueScope = room ? fenced(room, 'review') : {};
      if (room) {
        const followUp = await control('work', 'followUp', {
          ...queueScope,
          text: 'explicit follow-up',
        });
        expect(followUp).toEqual({ ok: true, disposition: 'queued' });
        expect((await state('work'))?.queuedPromptIds).toBeUndefined();
      }
      expect(await control('work', 'clearQueue', queueScope)).toEqual({
        ok: true,
        steering: 1,
        followUp: room ? 2 : 0,
      });
      await publish({ type: 'agent_settled' });
    } else {
      await waitFor(
        async () => (await chatEchoes('work', 'fixture received: held text', 'work')).length === 1,
        'a new turn consumes the held text',
      );
    }
    await waitFor(
      async () =>
        room ? !(await sharedRoom('work')).members[1]?.busy : (await status()) === 'idle',
      'recipient idle',
    );
  },
);

test('board-held text does not expire while same-session state still reports compaction', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_RPC_UI: '1', TEST_RPC_DEADLINE_CLOCK: '1' }),
  );
  const room = await enroll(worker, 'work');
  const { pid } = (await worker.workerStarts())[1];
  const post = (text: string) => roomSend(room, 'review: ' + text, 'review');
  const status = async () => (await sharedRoom('work')).members[1]?.status;
  const held = async () => (await state('work'))?.queuedPromptIds;
  const reads = async () => (await worker.commands()).filter((r) => r.type === 'get_state').length;
  const prompts = async () =>
    (await worker.commands())
      .filter((r) => ['prompt', 'steer', 'follow_up'].includes(r.type))
      .map((r) => r.message);
  const tick = (ms: number) => harness.request(`/__test/tick/${ms}`);
  const start = { type: 'compaction_start', reason: 'overflow' };
  const end = { type: 'compaction_end', reason: 'overflow', willRetry: true };
  expect(await post('hold run')).toEqual({ ok: true, disposition: 'started' });
  await waitFor(async () => (await status()) === 'thinking...', 'review runs');
  await worker.configureCommands({ compacting: true });
  await emitMemberEvents(pid, start);
  await waitFor(async () => (await status()) === 'compacting', 'review compacts');
  expect(await post('held first')).toEqual({ ok: true, disposition: 'queued' });
  expect(await post('held second')).toEqual({ ok: true, disposition: 'queued' });
  const ids = [...(await humanPromptIds('held first')), ...(await humanPromptIds('held second'))];
  expect(ids).toHaveLength(2);
  expect(await held()).toEqual(ids);
  expect(await prompts()).toEqual(['hold run']);

  // An end event can precede the worker being ready. Exercise the blocked-state poll.
  const initialReads = await reads();
  await emitMemberEvents(pid, end);
  await waitFor(async () => {
    if ((await reads()) >= initialReads + 2) return true;
    await tick(250);
    return false;
  }, 'same-session blocked state is checked again');

  // Hold the board on an event, with no outstanding probe deadline, while time advances.
  await emitMemberEvents(pid, start);
  await waitFor(async () => (await status()) === 'compacting', 'review compacts again');
  await tick(350_000); // Longer than both the former queue cutoff and the browser POST deadline.
  expect(await held()).toEqual(ids);
  expect(await prompts()).toEqual(['hold run']);
  const laterReads = await reads();
  await emitMemberEvents(pid, end);
  await waitFor(async () => {
    if ((await reads()) >= laterReads + 2 || !(await held())) return true;
    await tick(250);
    return false;
  }, 'old held rows get another state check or are dropped');
  const lossNotices = async () =>
    ((await messages('work')) as { text: string }[])
      .map(({ text }) => text)
      .filter((text) => /delivery unknown|were not sent/.test(text));
  expect({ ids: await held(), notices: await lossNotices() }).toEqual({ ids, notices: [] });
  expect(await prompts()).toEqual(['hold run']);

  await worker.configureCommands({});
  await waitFor(async () => {
    if (!(await held())) return true;
    await tick(250);
    return false;
  }, 'held prompts acknowledged in order');
  expect(
    await control('work', 'followUp', { ...fenced(room, 'review'), text: 'native follow-up' }),
  ).toEqual({ ok: true, disposition: 'queued' });
  await tick(350_000);
  expect(await held()).toBeUndefined(); // Pi's native queues, not the board's hold.
  expect(await lossNotices()).toEqual([]);
  expect(await prompts()).toEqual(['hold run', 'held first', 'held second', 'native follow-up']);
  expect(await control('work', 'clearQueue', fenced(room, 'review'))).toEqual({
    ok: true,
    steering: 2,
    followUp: 1,
  });
});

test.each([false, true])('reports a lost receipt without replay (timeout: %s)', async (timeout) => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_RPC_DEADLINE_CLOCK: '1' }),
  );
  await worker.start('work');
  const before = await state('work');
  await waitFor(async () => (await state('work'))?.sessionSettings, 'model controls ready');
  await worker.configureCommands({
    holdControls: true,
    ...(timeout ? { holdStartedAck: 'possibly sent' } : { breakAfterDispatch: 'possibly sent' }),
  });
  const model = control('work', 'model', { provider: 'hidden-provider', modelId: 'next' });
  await waitFor(
    async () => (await worker.commands()).some((r) => r.type === 'set_model'),
    'model change held',
  );
  expect((await state('work'))?.status).toBe('idle');
  for (const text of ['possibly sent', 'never sent'])
    expect(await send('work', text)).toEqual({ ok: true, disposition: 'queued' });
  const prompts = async () => (await worker.commands()).filter(({ type }) => type === 'prompt');
  expect(await prompts()).toEqual([]);
  const [unknown] = await humanPromptIds('possibly sent');
  const [unsent] = await humanPromptIds('never sent');
  const beforeLoss = (await messages('work')) as object[];
  const browser = await queueBrowser();
  const close = await connectBrowserFeed(browser);
  try {
    await waitFor(
      () => [unknown, unsent].every((id) => promptSuffix(browser, id!) === ' [queued]'),
      'both held rows marked',
    );
    await worker.releaseReply('model');
    expect(await model).toEqual({ ok: true });
    if (timeout) {
      await waitFor(async () => (await prompts()).length === 1, 'first queued prompt dispatched');
      await harness.request('/__test/tick/10999');
      expect(new Set((await state('work'))?.queuedPromptIds)).toEqual(new Set([unknown, unsent]));
      expect(JSON.stringify(await messages('work'))).not.toContain('delivery unknown');
      await harness.request('/__test/tick/1');
      expect((await state('work'))?.controlView).toBe(before?.controlView);
      expect((await prompts()).map((r) => r.message)).toEqual(['possibly sent']);
      expect(await control('work', 'clearQueue')).toMatchObject({ ok: true });
      expect((await state('work'))?.queuedPromptIds).toEqual([unknown]);
      await worker.releaseReply('ack');
      await waitFor(async () => !(await state('work'))?.queuedPromptIds, 'late exact ack');
      expect((await prompts()).map((r) => r.message)).toEqual(['possibly sent']);
      expect((await state('work'))?.controlView).toBe(before?.controlView);
      return;
    }
    await waitFor(
      () => [unknown, unsent].every((id) => promptSuffix(browser, id!) === undefined),
      'both queued suffixes cleared after worker loss',
    );
  } finally {
    await close();
  }
  await waitFor(
    async () => (await state('work'))?.status === 'offline',
    'worker died after dispatch',
  );
  const history = (await messages('work')) as { text: string }[];
  expect(history.slice(0, beforeLoss.length)).toEqual(beforeLoss);
  const notices = [
    'Queued prompt delivery unknown. Check this Pi session before resending.',
    '1 queued prompt was not sent. Nothing will be replayed.',
  ];
  expect(history.filter(({ text }) => notices.includes(text))).toEqual(
    notices.map((text) => ({
      id: expect.any(String),
      ts: expect.any(String),
      channel: 'work',
      kind: 'system',
      author: 'system',
      text,
    })),
  );
  const saved = await fs.readFile(
    path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'work.jsonl'),
    'utf8',
  );
  expect(
    saved
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line)),
  ).toEqual(history);
  await worker.start('work');
  expect((await state('work'))?.controlView).not.toBe(before?.controlView);
  expect(await send('work', 'replacement text')).toEqual({ ok: true });
  await waitFor(async () => (await prompts()).length === 2, 'replacement gets only explicit text');
  expect((await prompts()).map((p) => p.message)).toEqual(['possibly sent', 'replacement text']);
  expect((await state('work'))?.queuedPromptIds).toBeUndefined();
  const ids = [unknown!, unsent!, (await humanPromptIds('replacement text'))[0]!];
  const reloaded = await queueBrowser();
  await waitFor(
    () => reloaded.run('ids.every(id => displayed.has(id))', { ids }),
    'all three rows loaded from history',
  );
  for (const id of ids) expect(promptSuffix(reloaded, id)).toBeUndefined();
});

test('shared Return queues only for the compacting addressed member', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_SESSION_TRACE: '2' }),
  );
  const room = await enroll(worker, 'work');
  const { pid } = (await worker.workerStarts())[1];
  await worker.configureCommands({ holdControls: true });
  const pending = harness
    .fetchBoard(harness.url + '/api/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Troutline-Room-Request': '1' },
      body: JSON.stringify({ channel: room.name, action: 'compact', ...fenced(room, 'review') }),
      signal: AbortSignal.timeout(4000),
    })
    .then((res) => res.json());
  const post = submitGate();
  const receipt = submitGate();
  const browser = await loadBrowser(async (route, init) => {
    if (route === '/api/send') await post.promise;
    const result = await harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
    if (route === '/api/send') await receipt.promise;
    return result;
  }, 'work');
  const { node, run } = browser;
  const close = await connectBrowserFeed(browser);
  let sent: Promise<void> | undefined;
  try {
    await waitFor(
      () =>
        run(
          'controlsConnected && !loadingHistory && currentRoom()?.members[1]?.status === "compacting"',
        ),
      'review compacts',
    );
    const input = node('input');
    input.value = 'review: only for the guest';
    run('updateDraft()');
    sent = run('composerKey(key)', { key: draftKey('Enter') });
    expect(input.value).toBe('');
    expect(node('localPrompts').textContent).toContain('[sending]');
    expect(await humanPromptIds('only for the guest')).toEqual([]);
    post.resolve();
    const guest = await waitFor(
      async () => (await humanPromptIds('only for the guest'))[0],
      'board holds prompt',
    );
    await waitFor(
      () => promptSuffix(browser, guest) === ' [queued]',
      'only accepted board hold is marked queued',
    );
    expect(node('localPrompts').children).toHaveLength(0);
    expect((await worker.commands()).filter((r) => r.type === 'prompt')).toEqual([]);
    expect(await roomSend(room, 'default stays available', 'work')).toEqual({
      ok: true,
      disposition: 'started',
    });
    const [primary] = await humanPromptIds('default stays available');
    const history = await queueBrowser();
    await waitFor(
      () => promptSuffix(history, guest!) === ' [queued]',
      'only the guest row is queued',
    );
    expect(promptSuffix(history, primary!)).toBeUndefined();
    expect((await state('work'))?.queuedPromptIds).toEqual([guest]);
  } finally {
    post.resolve();
    receipt.resolve();
    await sent;
    await close();
    await worker.releaseReply('compact');
    expect(await pending).toEqual({ ok: true });
  }
  expect(await humanPromptIds('only for the guest')).toHaveLength(1);
  await waitFor(
    async () =>
      (await chatEchoes('work', 'fixture received: only for the guest', 'review')).length === 1,
    'guest received',
  );
  const wire = (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter(({ record }) => record.type === 'prompt');
  expect(wire).toHaveLength(2);
  expect(wire[0]).toMatchObject({ record: { message: 'default stays available' } });
  expect(wire[0].pid).not.toBe(pid);
  expect(wire[1]).toMatchObject({ pid, record: { message: 'only for the guest' } });
});

test.each([false, true])(
  'observed extension maintenance defers text; replaced session: %s',
  async (replaced) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    const commands = [registered('Branch')];
    await worker.configureCommands({ commands, holdSlash: 'branch' });
    await worker.start('work');
    await waitFor(
      async () => (await state('work'))?.slashNames.includes('Branch'),
      'extension command registered',
    );
    const view = (await state('work'))?.controlView;
    const branch = send('work', '/Branch', view);
    const prompts = async () => (await worker.commands()).filter((r) => r.type === 'prompt');
    await waitFor(async () => (await prompts()).length === 1, 'branch command in flight');
    await worker.configureCommands({ commands, compacting: true });
    expect(await send('work', 'after navigation', view)).toEqual({
      ok: true,
      disposition: 'queued',
    });
    expect((await state('work'))?.status).toBe('idle'); // No compaction_start.
    expect((await prompts()).map((r) => r.message)).toEqual(['/Branch']);
    await worker.configureCommands({
      commands,
      ...(replaced && { preState: { sessionId: 'another' } }),
    });
    await worker.releaseReply('branch');
    expect(await branch).toEqual({ ok: true });
    if (replaced) {
      await waitFor(
        async () => JSON.stringify(await messages('work')).includes('1 queued prompt was not sent'),
        'session mismatch reported',
      );
      expect((await prompts()).map((r) => r.message)).toEqual(['/Branch']);
    } else {
      await waitFor(
        async () => (await prompts()).length === 2,
        'navigation completed without a compaction event',
      );
      expect((await prompts()).map((r) => r.message)).toEqual(['/Branch', 'after navigation']);
    }
  },
);

async function compactRows() {
  return ((await messages('work')) as { text: string }[]).filter(({ text }) =>
    / (started|finished) compacting the conversation\.$/.test(text),
  );
}

test('solo logs passive compaction starts and only successful finishes', async () => {
  await setupBoard();
  const worker = await startControlWorker(undefined, undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_RPC_UI: '1' }),
  );
  await worker.start('work');
  const [{ pid }] = await worker.workerStarts();
  const result = { summary: 'private compaction summary', tokensBefore: 123 };
  const phases: string[] = [];
  for (const { reason, end, finished } of [
    { reason: 'threshold', end: { aborted: false, result }, finished: true },
    { reason: 'overflow', end: { aborted: false, result, willRetry: true }, finished: true },
    { reason: 'manual', end: { aborted: true, result } },
    { reason: 'manual', end: { aborted: false, result, errorMessage: 'private compaction error' } },
    { reason: 'manual', end: { aborted: false } },
  ]) {
    await emitMemberEvents(pid, { type: 'compaction_start', reason });
    await waitFor(async () => (await state('work'))?.status === 'compacting', `${reason} started`);
    phases.push('started');
    expect(await compactRows()).toHaveLength(phases.length);
    await emitMemberEvents(
      pid,
      { type: 'compaction_end', reason, ...end },
      { type: 'agent_settled' },
    );
    await waitFor(async () => (await state('work'))?.status === 'idle', `${reason} ended`);
    if (finished) phases.push('finished');
    expect(await compactRows()).toEqual(
      phases.map((phase) =>
        expect.objectContaining({
          channel: 'work',
          kind: 'system',
          author: 'system',
          text: `work ${phase} compacting the conversation.`,
        }),
      ),
    );
  }
  expect(await compactWire()).toEqual([]);
  expect(JSON.stringify(await messages('work'))).not.toContain('private compaction');
});

test('browser acknowledges typed compact and rename through the RPC worker without losing a newer draft', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  await worker.start('work');
  try {
    const { controlView: view, generation } = (await state('work'))!;
    const posts: [string, unknown][] = [];
    const replies: unknown[] = [];
    const { node, run, event } = await loadBrowser(async (route, init) => {
      const body = typeof init?.body === 'string' ? init.body : undefined;
      if (init?.method === 'POST') posts.push([route, JSON.parse(body!)]);
      const response = await harness.fetchBoard(harness.url + route, {
        method: init?.method ?? 'GET',
        ...(body === undefined ? {} : { body }),
        headers: Object.fromEntries(new Headers(init?.headers)),
        signal: AbortSignal.timeout(4000),
      });
      if (init?.method === 'POST') replies.push(await response.clone().json());
      return response;
    }, 'work');
    event('channels', await harness.request('/api/channels'));
    const input = node('input');
    const notice = node('controlResult');
    const type = (value: string) => {
      input.value = value;
      run('updateDraft()');
    };
    const submit = () => run('handleSubmit(event)', { event: { preventDefault() {} } });
    const compact = ' /compact  ';
    const name = ' /name  Fixture name  ';

    await worker.configureCommands({ rejectCompact: true });
    type(compact);
    await submit();
    expect(input.value).toBe(compact);
    expect(notice.textContent).toBe(
      'Compaction failed or was declined. It can require more conversation history.',
    );

    const failedRows = await compactRows();
    expect(failedRows.map(({ text }) => text)).toEqual([
      'work started compacting the conversation.',
    ]);
    await worker.configureCommands({ omitCompactStart: true, holdCompactReceipt: true });
    const endOnly = submit();
    try {
      await waitFor(async () => (await compactRows()).length === 3, 'native finish without start');
      expect(node('controlSuccess').textContent).toBe('');
    } finally {
      await worker.releaseReply('compact-reply');
      await endOnly;
    }
    expect(input.value).toBe('');
    expect(notice.textContent).toBe('');
    expect(node('controlSuccess').textContent).toBe('Compaction complete.');
    expect((await compactRows()).slice(failedRows.length).map(({ text }) => text)).toEqual([
      'work started compacting the conversation.',
      'work finished compacting the conversation.',
    ]);
    type(name);
    await submit();
    expect(input.value).toBe('');
    expect(notice.textContent).toBe('Session renamed.');

    await worker.configureCommands({ holdControls: true });
    type(compact);
    const delayed = submit();
    const mutations = async () =>
      (await worker.commands()).filter(
        ({ type }) => !['get_state', 'get_commands', 'get_session_stats'].includes(type),
      );
    await waitFor(async () => (await mutations()).length === 4, 'held compaction dispatched');
    try {
      expect(input.value).toBe('');
      await run("switchChannel('lobby')");
      type(compact); // The same text typed in another channel is a different draft.
    } finally {
      await worker.releaseReply('compact');
      await delayed;
    }
    expect(input.value).toBe(compact);
    expect(notice.textContent).toBe('');
    expect(posts).toEqual(
      [compact, compact, name, compact].map((text) => [
        '/api/send',
        { channel: 'work', view, generation, text, author: 'rob' },
      ]),
    );
    expect(replies).toEqual([
      { ok: false, error: 'failed' },
      { ok: true },
      { ok: true },
      { ok: true },
    ]);
    const id = expect.stringMatching(/^troutline-control-/);
    expect(await mutations()).toEqual([
      { type: 'compact', id },
      { type: 'compact', id },
      { type: 'set_session_name', name: 'Fixture name', id },
      { type: 'compact', id },
    ]);
  } finally {
    await send('work', '/kill');
  }
});

test.each([false, true])(
  '/compact uses live State and keeps a late pending /clearqueue silent (compact rejected: %s)',
  async (rejectCompact) => {
    await setupBoard();
    const worker = await startControlWorker();
    await worker.start('work');
    await worker.configureCommands({
      holdControls: true,
      holdCompactReceipt: true,
      rejectCompact,
    });
    const release = submitGate();
    const posts: unknown[] = [];
    const browser = await loadBrowser(async (route, init) => {
      const response = await harness.fetchBoard(
        harness.url + route,
        init as Parameters<typeof harness.fetchBoard>[1],
      );
      if (init?.method !== 'POST') return response;
      const result = (await response.clone().json()) as { ok: boolean; error?: string };
      posts.push(result);
      if (result.error === 'pending') await release.promise;
      return response;
    }, 'work');
    const close = await connectBrowserFeed(browser);
    const { node, run } = browser;
    const input = node('input');
    const notice = node('controlResult');
    let compact: Promise<void> | undefined;
    let competing: Promise<void> | undefined;
    try {
      await waitFor(() => run('controlsConnected && !loadingHistory'), 'worker loaded');
      const log = node('log');
      Object.assign(log, { scrollTop: 20, clientHeight: 60, scrollHeight: 400 });
      compact = submitBrowserCommand(browser, '/compact');
      await waitFor(
        () => node('bitchxState').textContent === '[State: compacting]',
        'compaction starts',
      );
      expect(node('controlNotice').hidden).toBe(true);
      competing = submitBrowserCommand(browser, '/clearqueue');
      await waitFor(() => posts.length === 1, 'competing control received a rejection');
      await worker.releaseReply('compact');
      await waitFor(
        () => node('bitchxState').textContent === '[State: idle]',
        'compaction ends before its receipt',
      );
      expect(node('controlNotice').hidden).toBe(true);
      expect(posts).toEqual([{ ok: false, error: 'pending' }]);
      const started = 'work started compacting the conversation.';
      const finished = 'work finished compacting the conversation.';
      const expected = rejectCompact ? [started] : [started, finished];
      expect(await compactRows()).toMatchObject(expected.map((text) => ({ kind: 'system', text })));
      expect(node('controlSuccess').textContent).toBe('');
      const rendered = () =>
        node('log').children.filter((n) => /compacting the conversation\./.test(n.innerHTML));
      expect(rendered().map((n) => n.innerHTML)).toEqual(
        expected.map((text) =>
          expect.stringContaining(`<span class="bitchx-system-marker">***</span> ${text}`),
        ),
      );
      await worker.releaseReply('compact-reply');
      await compact;
      const outcome = rejectCompact
        ? 'Compaction failed or was declined. It can require more conversation history.'
        : '';
      expect(notice.textContent).toBe(outcome);
      expect(node('controlSuccess').textContent).toBe(rejectCompact ? '' : 'Compaction complete.');
      await waitFor(() => rendered().length === expected.length, 'compaction log from feed');
      const history = await compactRows();
      expect(history.map(({ text }) => text)).toEqual(expected);
      const live = rendered().map((n) => n.innerHTML);
      await run("switchChannel('work', {refresh:true})");
      expect(rendered().map((n) => n.innerHTML)).toEqual(live);
      expect(log.scrollTop).toBe(20);
      release.resolve();
      await competing;
      expect(notice.textContent).toBe(outcome);
      expect(node('bitchxState').textContent).toBe('[State: idle]');
      expect(input.value).toBe('/clearqueue');
      expect(posts).toEqual([
        { ok: false, error: 'pending' },
        rejectCompact ? { ok: false, error: 'failed' } : { ok: true },
      ]);
      expect((await worker.commands()).filter((r) => /compact|clear_queue/.test(r.type))).toEqual([
        { type: 'compact', id: expect.any(String) },
      ]);
    } finally {
      release.resolve();
      await worker.releaseReply('compact');
      await worker.releaseReply('compact-reply');
      await Promise.all([compact, competing, close()]);
    }
  },
);

async function compactWire() {
  return (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter(({ record }) => /^(compact|abort|prompt)$/.test(record.type));
}

function compactScope(member: SharedMember) {
  return { view: member.controlView, generation: member.generation };
}

function typedRoomCompact(room: SharedRoom, fields: Record<string, unknown> = {}) {
  return control(room.name, 'compact', { ...fenced(room, 'review'), ...fields });
}

test('shared compact ingresses require the intended member and verify supplied scope', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_SESSION_TRACE: '2' }),
  );
  const room = await enroll(worker, 'work');
  const [primary, guest] = room.members as [SharedMember, SharedMember];
  const [, { pid }] = await worker.workerStarts();
  const scope = compactScope(guest);
  const text = '/compact --nick ReViEw';
  const named = (fields = {}, command = text) =>
    roomSend(room, command, 'review', { ...scope, ...fields });
  const typed = (fields = {}) => typedRoomCompact(room, { ...scope, ...fields });
  for (const submission of [named, typed]) {
    for (const fields of [
      { roomId: 'wrong room' },
      { memberId: primary.id },
      { targetToken: undefined },
      { targetToken: 'other token' },
      { generation: undefined },
      { generation: 'other-generation' },
      { view: undefined },
      { view: primary.controlView },
    ])
      expect(await submission(fields)).toEqual({ ok: false, error: 'stale' });
  }
  expect(await roomSend(room, text, 'review')).toEqual({ ok: false, error: 'stale' });
  expect(await roomSend(room, text, 'work', compactScope(primary))).toEqual({
    ok: false,
    error: 'stale',
  });
  for (const command of [
    '/compact review',
    '/compact --nick',
    '/compact --nick=review',
    '/compact --nick review extra',
    '/compact --nick "review"',
    '/compact --nick @review',
    '/compact --nick #review',
    '/compact --nick review:',
    '/compact --nick *',
    '/compact --nick all',
    '/compact --nick rev',
    '/compact --nick review\n',
    '/compact --nick\nreview',
    '/compact --NICK review',
    '/COMPACT --nick review',
  ])
    expect(await named({}, command)).toMatchObject({ ok: false });
  expect(await compactWire()).toEqual([]);

  for (const [config, error] of [
    [{ pending: 1 }, 'busy'],
    [{ preState: { sessionId: 'wrong conversation' } }, 'unverified'],
    [{ preState: { isStreaming: 'false' } }, 'unverified'],
  ] as const) {
    await worker.configureCommands(config);
    for (const submission of [named, typed])
      expect(await submission()).toEqual({ ok: false, error });
  }
  expect(await compactWire()).toEqual([]);
  expect(await compactRows()).toEqual([]);
  await worker.configureCommands({ omitCompactStart: true, omitCompactEnd: true });
  expect(await named()).toEqual({ ok: true });
  await worker.configureCommands({});
  expect(await typed()).toEqual({ ok: true });
  expect(await typedRoomCompact(room)).toEqual({ ok: true });
  expect(await compactWire()).toEqual(
    Array.from({ length: 3 }, () => ({
      pid,
      record: { type: 'compact', id: expect.stringMatching(/^troutline-control-/) },
    })),
  );
  expect(await compactRows()).toEqual(
    Array.from({ length: 3 }, () =>
      ['started', 'finished'].map((phase) =>
        expect.objectContaining({
          channel: room.name,
          roomId: room.roomId,
          targetMemberId: guest.id,
          nickAtWrite: 'review',
          kind: 'system',
          text: `review ${phase} compacting the conversation.`,
        }),
      ),
    ).flat(),
  );
  expect((await sharedRoom('work')).members[1]?.generation).toBe(guest.generation);
});

test('shared compact writes before text queued behind its held preflight', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_SESSION_TRACE: '2' }),
  );
  const room = await enroll(worker, 'work');
  const guest = room.members[1]!;
  const [, { pid }] = await worker.workerStarts();
  await worker.configureCommands({ holdState: true });
  const reads = async () =>
    (await worker.commands()).filter(({ type }) => type === 'get_state').length;
  const before = await reads();
  const request = roomSend(room, '/compact --nick review', 'review', compactScope(guest));
  try {
    await waitFor(async () => (await reads()) > before, 'compact preflight');
    expect(await roomSend(room, 'review: queued text', 'review', compactScope(guest))).toEqual({
      ok: true,
      disposition: 'queued',
    });
    expect(await compactWire()).toEqual([]);
    expect(await compactRows()).toEqual([]);
  } finally {
    await worker.configureCommands({});
    await worker.releaseReply('state-reply');
  }
  expect(await request).toEqual({ ok: true });
  await waitFor(async () => (await compactWire()).length === 2, 'queued prompt flushed');
  expect(await compactWire()).toEqual([
    { pid, record: { type: 'compact', id: expect.any(String) } },
    {
      pid,
      record: {
        type: 'prompt',
        id: expect.any(String),
        message: 'queued text',
        streamingBehavior: 'steer',
      },
    },
  ]);
});

test.each([
  'tool',
  'dialog',
  'replacement',
  'lost-after-write',
  'timeout',
  'malformed',
  'declined',
] as const)('shared compact does not retry or retarget on %s', async (outcome) => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({
      ...options,
      TEST_SESSION_TRACE: '2',
      TEST_RPC_UI: '1',
      TEST_RPC_DEADLINE_CLOCK: '1',
    }),
  );
  const room = await enroll(worker, 'work');
  const guest = room.members[1]!;
  const [, { pid }] = await worker.workerStarts();
  const preflight = ['tool', 'dialog', 'replacement'].includes(outcome);
  const named = () => roomSend(room, '/compact --nick review', 'review', compactScope(guest));
  await worker.configureCommands({
    holdState: preflight,
    holdControls: outcome === 'lost-after-write' || outcome === 'timeout',
    rejectCompact: outcome === 'declined',
    badCompactReceipt: outcome === 'malformed',
  });
  const reads = async () =>
    (await worker.commands()).filter(({ type }) => type === 'get_state').length;
  const before = await reads();
  const request = outcome === 'replacement' ? typedRoomCompact(room) : named();
  if (preflight) {
    await waitFor(async () => (await reads()) > before, 'compact preflight');
    expect(await typedRoomCompact(room)).toEqual({ ok: false, error: 'pending' });
    expect(await compactWire()).toEqual([]);
    expect(await compactRows()).toEqual([]);
  }
  if (outcome === 'tool') {
    await emitMemberEvents(pid, {
      type: 'tool_execution_start',
      toolName: 'busy-with-idle-snapshot',
    });
    await waitFor(async () => (await sharedRoom('work')).members[1]?.busy, 'board sees tool work');
    await worker.releaseReply('state-reply');
  }
  if (outcome === 'dialog') {
    await emitMemberEvents(
      pid,
      uiRecord('compact-preflight-dialog', 'confirm', {
        title: 'Reply before compacting',
        message: 'Continue?',
      }),
    );
    await waitFor(() => state('work').then((s) => s?.waiting), 'Pi needs a reply');
    await worker.releaseReply('state-reply');
  }
  if (outcome === 'lost-after-write' || outcome === 'timeout') {
    await waitFor(
      async () => (await sharedRoom('work')).members[1]?.status === 'compacting',
      'compact written',
    );
    expect(await typedRoomCompact(room)).toMatchObject({ ok: false });
  }
  if (outcome === 'timeout') await harness.request('/__test/tick/180000');
  if (outcome === 'replacement' || outcome === 'lost-after-write') {
    expect(await roomSend(room, '/kill --nick review', 'review')).toEqual({ ok: true });
    const offline = await waitFor(async () => {
      const current = await sharedRoom('work');
      return current.members[1]?.status === 'offline' && current;
    }, 'guest exits');
    expect(await roomSend(offline, '/part review', 'review')).toEqual({ ok: true });
    expect(await roomSend(await sharedRoom('work'), '/invite review')).toEqual({ ok: true });
    await waitFor(async () => (await sharedRoom('work')).members[1]?.online, 'new review ready');
    expect((await sharedRoom('work')).members[1]?.id).not.toBe(guest.id);
    expect(await named()).toEqual({ ok: false, error: 'stale' });
  }
  expect(await request).toMatchObject({
    ok: false,
    error:
      outcome === 'replacement'
        ? 'stale'
        : outcome === 'tool'
          ? 'busy'
          : outcome === 'dialog'
            ? 'needs-reply'
            : outcome === 'declined'
              ? 'failed'
              : 'unknown',
    ...(outcome === 'malformed' && {
      quarantineTokens: [expect.any(String), expect.any(String)],
    }),
  });
  expect(await compactWire()).toEqual(
    preflight ? [] : [{ pid, record: { type: 'compact', id: expect.any(String) } }],
  );
  expect(await compactRows()).toMatchObject(
    preflight
      ? []
      : [
          {
            targetMemberId: guest.id,
            text: 'review started compacting the conversation.',
          },
          // A genuine finish still belongs in the log when the RPC reply is malformed.
          ...(outcome === 'malformed'
            ? [{ targetMemberId: guest.id, text: 'review finished compacting the conversation.' }]
            : []),
        ],
  );
});

test.each([
  ['shared', '/compact', 'compact'],
  ['shared', '/compact --nick review', 'compact'],
  ['shared', '/new review', 'new_session'],
  ['solo', '/new', 'new_session'],
  ['solo', '/Inspect args', 'prompt'],
  ['shared', '/session review', 'get_session_stats'],
  ['shared', '/whois review', undefined],
])('accepted composer Enter consumes %s %s before its HTTP receipt', async (mode, text, wire) => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.configureCommands({ freshHeader: {}, commands: [registered('Inspect')] });
  const room = mode === 'shared' ? await enroll(worker, 'work') : undefined;
  if (!room) await worker.start('work');
  if (wire === 'prompt') {
    const names = await waitFor(async () => {
      const names = (await state('work'))?.slashNames;
      return names?.length ? names : undefined;
    }, 'work slash names');
    expect(names).toEqual(['Inspect']);
  }
  const hold = submitGate();
  const received = submitGate();
  const posts: Record<string, unknown>[] = [];
  let result: Response | undefined;
  const browser = await loadBrowser(async (route, init) => {
    const response = await harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
    if (route === '/api/send') {
      posts.push(JSON.parse(String(init?.body)));
      result = response;
      received.resolve();
      await hold.promise;
    }
    return response;
  }, 'work');
  const close = await connectBrowserFeed(browser);
  let pending: Promise<void> | undefined;
  try {
    await waitFor(() => browser.run('controlsConnected && !loadingHistory'), 'room loaded');
    const confirm = vi.fn(() => true);
    browser.run('void 0', { confirm });
    const history = (await messages('work')) as { kind: string }[];
    pending = submitBrowserCommand(browser, text);
    const input = browser.node('input');
    const beforeReceipt = input.value;
    await received.promise;
    expect(await result!.clone().json()).toMatchObject({ ok: true });
    expect(beforeReceipt).toBe('');
    expect(input.value).toBe('');
    expect(browser.node('localPrompts').textContent).toBe('');
    expect(posts).toEqual([
      expect.objectContaining({
        channel: 'work',
        text,
        ...(room && {
          roomId: room.roomId,
          memberId: room.members[text.endsWith('review') ? 1 : 0]!.id,
        }),
      }),
    ]);
    if (wire) {
      const commands = (await worker.commands()).filter(({ type }) => type === wire);
      if (wire !== 'get_session_stats') expect(commands).toHaveLength(1);
      expect(commands).toContainEqual(
        expect.objectContaining({ type: wire, ...(wire === 'prompt' && { message: text }) }),
      );
    }
    input.value = text; // An identical new draft is not the accepted submission.
    browser.run('updateDraft()');
    hold.resolve();
    await pending;
    expect(confirm).not.toHaveBeenCalled();
    expect(input.value).toBe(text);
    expect(posts).toHaveLength(1);
    const after = (await messages('work')) as typeof history;
    expect(after.slice(history.length).filter((row) => row.kind === 'chat')).toEqual([]);
  } finally {
    hold.resolve();
    await pending;
    await close();
  }
});

test.each(['unchanged', 'same text', 'back to empty', 'IME'])(
  'a lost compact receipt neither restores the command nor overwrites subsequent edits (%s)',
  async (edit) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    await enroll(worker, 'work');
    const receipt = submitGate();
    const received = submitGate();
    let posts = 0;
    const browser = await loadBrowser(async (route, init) => {
      const response = await harness.fetchBoard(
        harness.url + route,
        init as Parameters<typeof harness.fetchBoard>[1],
      );
      if (route !== '/api/send') return response;
      posts++;
      received.resolve();
      await receipt.promise;
      throw new Error('Fixture drops the receipt after the command ran');
    }, 'work');
    const { node, run, event } = browser;
    event('channels', await harness.request('/api/channels'));
    const text = '/compact --nick review';
    const pending = submitBrowserCommand(browser, text);
    try {
      const input = node('input');
      expect(input.value).toBe('');
      await received.promise;
      if (edit === 'IME') {
        input.dispatchEvent(new Event('compositionstart'));
        await run('handleSubmit(event)', { event: { preventDefault() {} } });
        input.dispatchEvent(new Event('compositionend'));
      } else if (edit !== 'unchanged') {
        input.value = text;
        run('updateDraft()');
        if (edit === 'back to empty') {
          input.value = '';
          run('updateDraft()');
        }
      }
      receipt.resolve();
      await pending;
      expect(input.value).toBe(edit === 'same text' ? text : '');
      expect(node('controlResult').textContent).toContain('Compaction outcome unknown for review');
      if (edit === 'unchanged') {
        const confirm = vi.fn(() => false);
        await run('composerKey(event)', { event: draftKey('Enter'), confirm });
        expect(confirm).not.toHaveBeenCalled();
        expect(input.value).toBe('');
      }
      expect(posts).toBe(1);
      expect(node('localPrompts').textContent).toBe('');
      expect((await worker.commands()).filter(({ type }) => type === 'compact')).toHaveLength(1);
    } finally {
      receipt.resolve();
      await pending;
    }
  },
);

test('screenshot preparation preserves unsubmitted edits, but upload consumes the original caption and file', async () => {
  await setupBoard();
  const images = await screenshotFixture(harness);
  await harness.startBoard(images.options);
  await reopenWorker('work');
  await waitFor(async () => (await state('work'))?.sessionSettings, 'ready screenshot worker');
  const receipt = submitGate();
  const received = submitGate();
  const posts: object[] = [];
  let result: unknown;
  const browser = await loadBrowser(async (route, init) => {
    const response = await harness.fetchBoard(harness.url + route, {
      ...init,
      headers: { ...init?.headers, ...(route === '/api/screenshot' && { Origin: harness.url }) },
    } as Parameters<typeof harness.fetchBoard>[1]);
    if (route === '/api/screenshot') {
      posts.push(JSON.parse(String(init?.body)));
      result = await response.clone().json();
      received.resolve();
      await receipt.promise;
    }
    return response;
  }, 'work');
  const { node, run, event } = browser;
  event('channels', await harness.request('/api/channels'));
  const content = Buffer.from(png.data, 'base64');
  const files = [new File([content], 'isolated.png', { type: png.mimeType })];
  let read!: () => void;
  class HeldReader {
    result = 'data:' + png.mimeType + ';base64,' + png.data;
    onload!: () => void;
    readAsDataURL() {
      read = () => this.onload();
    }
  }
  const text = 'same caption';
  const input = node('input');
  run('stageScreenshot(files, screenshotTarget())', { files, FileReader: HeldReader });
  const preflight = submitBrowserCommand(browser, text);
  expect(input.value).toBe(text);
  expect(node('screenshotNotice').textContent).toContain('Preparing screenshot');
  run('updateDraft()'); // A same-value edit during preparation invalidates that attempt.
  read();
  await preflight;
  expect(posts).toEqual([]);
  expect(input.value).toBe(text);

  const upload = submitBrowserCommand(browser, text);
  try {
    read();
    await received.promise;
    expect(result).toMatchObject({ ok: true, disposition: 'started' });
    expect(input.value).toBe('');
    expect(posts).toEqual([expect.objectContaining({ channel: 'work', text, image: png })]);
    expect(node('localPrompts').textContent).toBe('');
    input.value = text;
    run('updateDraft()');
    await run("switchChannel('lobby')");
    receipt.resolve();
    await upload;
    await run("switchChannel('work')");
    expect(input.value).toBe(text);
    expect(node('screenshotLabel').textContent).toBe('');
    expect((await images.records()).filter(({ type }) => type === 'prompt')).toHaveLength(1);
  } finally {
    receipt.resolve();
    await upload;
  }
});

test('shared compact composer previews the recipient and keeps /session separate', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({ ...options, TEST_SESSION_TRACE: '2', TEST_RPC_UI: '1' }),
  );
  const room = await enroll(worker, 'work');
  const [primary, guest] = room.members as [SharedMember, SharedMember];
  const [primaryStart, guestStart] = await worker.workerStarts();
  const receipt = submitGate();
  let namedReplyReceived = false;
  const posts: Record<string, unknown>[] = [];
  const browser = await loadBrowser(async (route, init) => {
    const body = route === '/api/send' && JSON.parse(String(init?.body));
    if (body) posts.push(body);
    const response = await harness.fetchBoard(
      harness.url + route,
      init as Parameters<typeof harness.fetchBoard>[1],
    );
    if (body && /ReViEw/.test(body.text)) {
      namedReplyReceived = true;
      await receipt.promise;
    }
    return response;
  }, 'work');
  const close = await connectBrowserFeed(browser);
  const { node, run } = browser;
  const input = node('input');
  const notice = node('controlResult');
  const type = (text: string) => {
    input.focus();
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    run('updateDraft()');
  };
  const key = (name: string, args = {}) =>
    run('composerKey(event)', { event: draftKey(name, args) });
  let pending: Promise<void> | undefined;
  const guestStatus = () => run('currentRoom().members[1].status');
  const guestRows = async () =>
    (await compactRows()).map(({ text }) => text).filter((text) => text.startsWith('review '));
  const pair = [
    'review started compacting the conversation.',
    'review finished compacting the conversation.',
  ] as const;
  async function unrelatedCompact(reason: string) {
    await emitMemberEvents(guestStart.pid, { type: 'compaction_start', reason });
    await waitFor(() => guestStatus() === 'compacting', 'unrelated compaction starts');
    await emitMemberEvents(
      guestStart.pid,
      { type: 'compaction_end', reason, aborted: false, result: { summary: 'private' } },
      { type: 'agent_settled' },
    );
    await waitFor(() => guestStatus() === 'idle', 'unrelated compaction ends');
  }
  try {
    await waitFor(() => run('controlsConnected && !loadingHistory'), 'room loaded');
    await unrelatedCompact('manual');
    expect(await compactWire()).toEqual([]);
    expect(await compactRows()).toEqual(
      pair.map((text) =>
        expect.objectContaining({
          channel: 'work',
          roomId: room.roomId,
          targetMemberId: guest.id,
          nickAtWrite: 'review',
          kind: 'system',
          text,
        }),
      ),
    );
    await submitBrowserCommand(browser, '/session review');
    expect(notice.textContent).toMatch(/^review: Thinking:/);
    await submitBrowserCommand(browser, '/compact');
    expect(notice.textContent).toBe('');
    expect(node('bitchxState').textContent).toBe('[State: idle]');

    expect(await roomSend(room, '/kill --nick work', 'work')).toEqual({ ok: true });
    await waitFor(() => run("currentRoom().members[0].status === 'offline'"), 'primary offline');
    expect(node('bitchxState').textContent).toBe('[State: offline]');
    const history = (await messages('work')) as object[];
    const before = await compactWire();
    type('/comp');
    expect(node('slashList').children[0]?.textContent).toContain('/compact [--nick <nick>]');
    key('Tab');
    expect(input.value).toBe('/compact');
    expect(posts).toHaveLength(2);
    await key('Enter');
    expect(notice.textContent).toBe(
      'work in #work is offline. Use /open --nick work to reopen it. To compact review instead, enter /compact --nick review.',
    );
    expect(input.value).toBe('/compact');
    const offline = (await sharedRoom('work')).members[0]!;
    expect(posts[2]).toEqual({
      channel: 'work',
      text: '/compact',
      author: 'rob',
      roomId: room.roomId,
      memberId: primary.id,
      targetToken: offline.targetToken,
      ...compactScope(offline),
    });
    expect(await compactWire()).toEqual(before);
    expect(await worker.workerStarts()).toEqual([primaryStart, guestStart]);
    expect(await messages('work')).toEqual(history);

    await worker.configureCommands({
      holdCompactStart: true,
      holdControls: true,
      holdCompactReceipt: true,
    });
    type('/compact --nick ReViEw');
    expect(node('recipient').textContent).toBe('For review');
    expect(node('slashList').hidden).toBe(true);
    key('Enter', { repeat: true });
    key('Enter', { isComposing: true });
    expect(posts).toHaveLength(3);
    pending = key('Enter');
    await waitFor(async () => (await compactWire()).length === 2, 'named compact dispatched');
    expect(guestStatus()).toBe('idle');
    expect(await guestRows()).toEqual(pair);
    const added: string[] = [];
    for (const reason of ['threshold', 'overflow']) {
      await unrelatedCompact(reason);
      added.push(...pair);
      expect(await guestRows()).toEqual([...pair, ...added]);
    }
    await worker.releaseReply('compact-start');
    await waitFor(() => guestStatus() === 'compacting', 'native manual progress');
    added.push(pair[0]);
    expect(await guestRows()).toEqual([...pair, ...added]);
    await worker.releaseReply('compact');
    await waitFor(() => guestStatus() === 'idle', 'native progress ends before reply');
    added.push(pair[1]);
    await unrelatedCompact('manual');
    added.push(...pair);
    expect(await guestRows()).toEqual([...pair, ...added]);
    expect(namedReplyReceived).toBe(false);
    expect(node('controlSuccess').textContent).toBe('Compacted work in #work.');
    await worker.releaseReply('compact-reply');
    expect(posts.slice(3)).toEqual([
      {
        channel: 'work',
        text: '/compact --nick ReViEw',
        author: 'rob',
        roomId: room.roomId,
        memberId: guest.id,
        targetToken: guest.targetToken,
        ...compactScope(guest),
      },
    ]);
    receipt.resolve();
    await pending;
    expect(input.value).toBe('');
    expect(notice.textContent).toBe('');
    expect(node('controlSuccess').textContent).toBe('Compacted review in #work.');
    expect(node('bitchxState').textContent).toBe('[State: offline]');
    const writes = await compactWire();
    expect(writes).toEqual(
      [primaryStart, guestStart].map(({ pid }) => ({
        pid,
        record: { type: 'compact', id: expect.any(String) },
      })),
    );
    expect(await messages('work')).toEqual([
      ...history,
      ...added.map((text) => expect.objectContaining({ text, targetMemberId: guest.id })),
    ]);
    const expected = [...pair, ...added];
    const rendered = () =>
      node('log')
        .children.map((n) => n.innerHTML)
        .filter((html) => / review (started|finished) compacting/.test(html));
    await waitFor(() => rendered().length === expected.length, 'guest rows on the live log');
    const live = rendered();
    expect(live).toEqual(
      expected.map((text) =>
        expect.stringContaining(`<span class="bitchx-system-marker">***</span> ${text}`),
      ),
    );
    await run("switchChannel('work', {refresh:true})");
    expect(rendered()).toEqual(live);

    expect(await roomSend(await sharedRoom('work'), '/kill --nick review', 'review')).toEqual({
      ok: true,
    });
    await waitFor(() => run("currentRoom().members[1].status === 'offline'"), 'guest offline');
    await submitBrowserCommand(browser, '/compact --nick review');
    expect(notice.textContent).toBe(
      'review in #work is offline. Use /open --nick review to reopen it.',
    );
    expect(await compactWire()).toEqual(writes);
  } finally {
    receipt.resolve();
    await worker.releaseReply('compact-start');
    await worker.releaseReply('compact');
    await worker.releaseReply('compact-reply');
    await pending;
    await close();
  }
});

test('shared compact shows a quarantined unknown receipt only for the original worker', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  let room = await enroll(worker, 'work');
  await worker.configureCommands({ badCompactReceipt: true });
  const command = '/compact --nick review';
  for (const replace of [false, true]) {
    const receipt = submitGate();
    const guest = room.members[1]!;
    const browser = await loadBrowser(async (route, init) => {
      const response = await harness.fetchBoard(
        harness.url + route,
        init as Parameters<typeof harness.fetchBoard>[1],
      );
      if (route === '/api/send') await receipt.promise;
      return response;
    }, 'work');
    const close = await connectBrowserFeed(browser);
    const { run, node } = browser;
    const offline = () =>
      waitFor(
        () => run("currentRoom().members[1].status === 'offline'"),
        'offline roster delivered before HTTP receipt',
      );
    let pending: Promise<void> | undefined;
    try {
      await waitFor(() => run('controlsConnected && !loadingHistory'), 'room loaded');
      pending = submitBrowserCommand(browser, command);
      await offline();
      expect(node('controlResult').textContent).toBe('');
      room = await sharedRoom('work');
      expect(room.members[1]).toMatchObject({
        id: guest.id,
        generation: guest.generation,
        controlView: null,
      });
      if (replace) {
        expect(await roomSend(room, '/open --nick review', 'review')).toEqual({ ok: true });
        await waitFor(() => run('currentRoom().members[1].online'), 'replacement worker shown');
        room = await sharedRoom('work');
        expect(await roomSend(room, '/kill --nick review', 'review')).toEqual({ ok: true });
        await offline();
      }
      receipt.resolve();
      await pending;
      expect(node('input').value).toBe('');
      expect(node('controlResult').textContent).toBe(
        replace
          ? ''
          : 'Compaction outcome unknown for review in #work. Check that Pi before retrying.',
      );
      expect(JSON.stringify(await messages('work'))).not.toContain('Compaction outcome unknown');
    } finally {
      receipt.resolve();
      await pending;
      await close();
    }
    if (!replace) {
      expect(await roomSend(room, '/open --nick review', 'review')).toEqual({ ok: true });
      room = await waitFor(async () => {
        const current = await sharedRoom('work');
        return current.members[1]?.online && current;
      }, 'guest ready for second compact');
    }
  }
});

test.each(['new conversation', 'new draft', 'navigation'] as const)(
  'shared compact cannot clear or apply a late receipt over %s',
  async (change) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    const room = await enroll(worker, 'work');
    const receipt = submitGate();
    const acknowledged = submitGate();
    const posts: string[] = [];
    const browser = await loadBrowser(async (route, init) => {
      const response = await harness.fetchBoard(
        harness.url + route,
        init as Parameters<typeof harness.fetchBoard>[1],
      );
      if (route === '/api/send') {
        posts.push(JSON.parse(String(init?.body)).text);
        acknowledged.resolve();
        await receipt.promise;
      }
      return response;
    }, 'work');
    const close = await connectBrowserFeed(browser);
    const { run, node } = browser;
    const input = node('input');
    const notice = node('controlResult');
    const confirm = vi.fn(() => true);
    const command = '/compact --nick review';
    let pending: Promise<void> | undefined;
    try {
      await waitFor(() => run('controlsConnected && !loadingHistory'), 'room loaded');
      run('void 0', { confirm });
      pending = submitBrowserCommand(browser, command);
      await acknowledged.promise;
      if (change === 'new conversation') {
        await worker.configureCommands({ freshHeader: {} });
        expect(await roomSend(room, '/new review', 'review')).toMatchObject({ ok: true });
        await waitFor(
          () => run('currentRoom().members[1].generation'),
          'replacement conversation shown',
        );
      } else if (change === 'new draft') {
        input.value = 'a newer chat draft';
        run('updateDraft()');
      } else {
        await run("switchChannel('lobby')");
      }
      receipt.resolve();
      await pending;
      expect(notice.textContent).toBe('');
      expect(node('controlSuccess').textContent).toBe(
        change === 'new draft' ? 'Compacted review in #work.' : '',
      );
      if (change === 'navigation') await run("switchChannel('work')");
      expect(input.value).toBe(change === 'new draft' ? 'a newer chat draft' : '');
      expect(confirm).not.toHaveBeenCalled();
      expect(posts).toEqual([command]);
      expect(
        (await worker.commands()).filter(({ type }) => /^(compact|abort|prompt)$/.test(type)),
      ).toEqual([{ type: 'compact', id: expect.any(String) }]);
    } finally {
      receipt.resolve();
      await pending;
      await close();
    }
  },
);

test.each([{ sessionId: 'different-id' }, { sessionFile: '/different.jsonl' }])(
  'shared /session rejects counters from a different conversation (%j)',
  async (statsIdentity) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    await enroll(worker, 'work');
    await worker.configureCommands({
      statsIdentity: {
        ...statsIdentity,
        totalMessages: 555,
        toolCalls: 99,
        tokens: { total: 12345 },
      },
    });
    let receipt: { sessionStatus?: unknown } | undefined;
    const browser = await loadBrowser(async (route, init) => {
      const response = await harness.fetchBoard(
        harness.url + route,
        init as Parameters<typeof harness.fetchBoard>[1],
      );
      if (route === '/api/send') receipt = (await response.clone().json()) as typeof receipt;
      return response;
    }, 'work');
    browser.event('channels', await harness.request('/api/channels'));
    await submitBrowserCommand(browser, '/session REVIEW');
    expect(browser.node('controlResult').textContent).toBe(
      'review: Could not read session status. · State: idle',
    );
    expect(receipt?.sessionStatus).toMatchObject({ ok: false, error: 'failed', state: 'idle' });
    for (const field of ['messages', 'toolCalls', 'tokens']) {
      expect(receipt?.sessionStatus).not.toHaveProperty(field);
    }
  },
);

test('shared bar stays primary during held guest compaction and /session inspects the exact worker', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, (env) =>
    harness.startBoard({ ...env, TEST_SESSION_TRACE: '2' }),
  );
  await worker.configureCommands({ contextUsage: { percent: 10, contextWindow: 500_000 } });
  const room = await enroll(worker, 'work');
  const guest = room.members[1]!;
  const starts = await worker.workerStarts();
  await waitFor(
    async () => (await sharedRoom('work')).members.every((m) => m.readout?.contextUsage),
    'both startup stats complete',
  );
  await worker.configureCommands({ contextUsage: { percent: 11, contextWindow: 500_000 } });
  expect(await control('work', 'thinking', { ...fenced(room, guest.nick), level: 'high' })).toEqual(
    { ok: true, level: 'high' },
  );
  await waitFor(
    async () => (await sharedRoom('work')).members[1]?.readout?.contextUsage?.percent === 11,
    'guest readout refreshed',
  );
  await worker.configureCommands({ holdControls: true });
  const browser = await loadBrowser(
    (route, init) =>
      harness.fetchBoard(harness.url + route, init as Parameters<typeof harness.fetchBoard>[1]),
    'work',
  );
  const close = await connectBrowserFeed(browser);
  const { node, run } = browser;
  let compact: Promise<{ ok: boolean; error?: string }> | undefined;
  try {
    await waitFor(() => run('controlsConnected && !loadingHistory'), 'room loaded');
    compact = control('work', 'compact', fenced(room, guest.nick));
    await waitFor(
      () => run('currentRoom().members[1].status') === 'compacting',
      'guest compaction starts',
    );
    expect(node('bitchxState').textContent).toBe('[State: idle]');
    const windowLabel = () =>
      node('bitchxWindows').children.find((button) => button.value === 'work')?.textContent;
    expect(windowLabel()).toContain('*:#work');
    const history = await messages('work');
    const statsReaders = async () =>
      (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter(({ record, entry }) => !entry && record.type === 'get_session_stats')
        .map(({ pid }) => pid);
    const before = (await statsReaders()).length;
    const counts = ' · 0 queued · 9 messages · 3 tool calls · 42 tokens';
    await submitBrowserCommand(browser, '/session REVIEW');
    expect(node('controlResult').textContent).toBe(
      'review: Thinking: high' + counts + ' · State: compacting',
    );
    expect(node('bitchxState').textContent).toBe('[State: idle]');
    expect(windowLabel()).toContain('*:#work');
    await submitBrowserCommand(browser, '/session');
    expect(node('controlResult').textContent).toBe(
      'work: Thinking: off' + counts + ' · State: idle',
    );
    expect((await statsReaders()).slice(before)).toEqual([starts[1].pid, starts[0].pid]);
    expect(await messages('work')).toEqual(history);

    await worker.releaseReply('compact');
    expect(await compact).toEqual({ ok: true });
    await waitFor(() => windowLabel() === '[2:#work]', 'aggregate busy clears');
    expect(await roomSend(room, '/kill --nick ' + guest.nick, guest.nick)).toMatchObject({
      ok: true,
    });
    const input = node('input');
    input.value = 'Review: draft';
    run('updateDraft()');
    await waitFor(
      () => node('recipient').textContent.startsWith('To review · offline'),
      'recipient preview shows the offline guest',
    );
    await submitBrowserCommand(browser, '/session review');
    expect(node('controlResult').textContent).toContain('State: offline');
    expect(node('bitchxState').textContent).toBe('[State: idle]');
    expect(await worker.workerStarts()).toEqual(starts);
  } finally {
    await worker.releaseReply('compact');
    await compact;
    await close();
  }
});
