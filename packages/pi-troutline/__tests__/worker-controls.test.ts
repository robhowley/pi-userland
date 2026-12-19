import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  acceptWorkerReply,
  refreshWorkerReadout,
  rpc,
  waitForReply,
} from '../server/worker-controls.mjs';
import { createWorkerUi } from '../server/worker-ui.mjs';
import {
  alive,
  chatEchoes,
  control,
  emitWorkerUi,
  enroll,
  extension,
  fenced,
  fixture,
  harness,
  messages,
  pickSettings,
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
  startupAndActions,
  startupFailures,
  state,
  submitFresh,
  tickBoard,
  type ChoiceReply,
  uiRecord,
  workerStarts,
} from './board-fixture.ts';
import { connectBrowserFeed, loadBrowser } from './browser-fixture.ts';
import { waitFor } from './harness.mjs';
import { expectNewWatchBoard, watchHealth, watchOwner, watchSourceCopy } from './watch-fixture.ts';

function uiRoute(channel: NonNullable<Awaited<ReturnType<typeof state>>>) {
  return (
    '/api/worker-ui?' +
    new URLSearchParams({
      channel: channel.name,
      view: channel.controlView!,
      generation: channel.generation ?? '',
      revision: String(channel.uiRevision),
    })
  );
}

async function postWorkerUi(
  view: string | null,
  token: string,
  answer: object,
  changes = {},
  headers = {},
) {
  const res = await harness.fetchBoard(`${harness.url}/api/worker-ui`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ channel: 'work', view, generation: null, token, answer, ...changes }),
    signal: AbortSignal.timeout(2000),
  });
  const data = (await res.json()) as { ok: boolean; error?: string };
  return { status: res.status, ...data };
}

describe('worker RPC deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function target() {
    return {
      replies: new Map(),
      ui: { waiting: false },
      updateDialogScope: vi.fn(),
      updateNewSessionWait: vi.fn(),
    };
  }

  test.each([
    { ms: 200, data: { cancelled: false } },
    { ms: 4_500, data: { cancelled: false } },
    { ms: 5_500, data: { cancelled: false } },
    { ms: 5_500, data: { cancelled: true } },
    { ms: 5_500, data: undefined },
  ])('new_session settles after $ms ms (data: $data)', async ({ ms, data }) => {
    const worker = target();
    const write = vi.fn<(id: string) => void>();
    const reply = waitForReply(worker, 'new_session', new AbortController().signal, write);

    vi.advanceTimersByTime(ms);
    acceptWorkerReply(
      worker,
      {
        type: 'response',
        id: write.mock.lastCall?.[0],
        command: 'new_session',
        success: !!data,
        data,
      },
      undefined,
    );
    await expect(reply).resolves.toEqual(
      data ? { ok: true, data } : { ok: false, error: 'failed' },
    );
    expect(worker.updateNewSessionWait.mock.calls).toEqual(ms < 5000 ? [] : [[5], [undefined]]);
    expect(worker.replies.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('new_session reports at 5, 10 and 15 seconds, then gives up at 20 seconds', async () => {
    const worker = target();
    const settled = vi.fn();
    void waitForReply(worker, 'new_session', new AbortController().signal, vi.fn()).then(settled);

    const notices = worker.updateNewSessionWait;
    for (const [index, seconds] of [5, 10, 15].entries()) {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(notices).toHaveBeenCalledTimes(index);
      await vi.advanceTimersByTimeAsync(1);
      expect(notices).toHaveBeenNthCalledWith(index + 1, seconds);
    }
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith({ ok: false, error: 'timeout' });
    expect(notices.mock.calls).toEqual([[5], [10], [15], [undefined]]);
    expect(worker.replies.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('new_session waits for a dialog without notices and restarts its reply window after it closes', async () => {
    const worker = target();
    const lifetime = new AbortController();
    const reply = waitForReply(worker, 'new_session', lifetime.signal, vi.fn());
    const [pending] = worker.replies.values();
    const notices = worker.updateNewSessionWait;

    vi.advanceTimersByTime(5_000);
    worker.ui.waiting = true;
    pending.updateDeadline();
    vi.advanceTimersByTime(25_000);
    expect(notices.mock.calls).toEqual([[5], [undefined]]);
    worker.ui.waiting = false;
    pending.updateDeadline();
    vi.advanceTimersByTime(4_999);
    expect(notices).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(notices).toHaveBeenLastCalledWith(5);
    lifetime.abort();
    await expect(reply).resolves.toEqual({ ok: false, error: 'disconnected' });
    expect(notices.mock.calls).toEqual([[5], [undefined], [5], [undefined]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('stop silences new_session notices without changing its reply deadline', async () => {
    const worker = target();
    const settled = vi.fn();
    void waitForReply(worker, 'new_session', new AbortController().signal, vi.fn()).then(settled);
    await vi.advanceTimersByTimeAsync(5_000);
    const [pending] = worker.replies.values();
    pending.silenceWait();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(settled).not.toHaveBeenCalled();
    expect(worker.updateNewSessionWait.mock.calls).toEqual([[5], [undefined]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith({ ok: false, error: 'timeout' });
  });

  test('accepts a prompt acknowledgement after four seconds', async () => {
    const worker = target();
    const write = vi.fn<(id: string) => void>();
    const reply = waitForReply(worker, 'prompt', new AbortController().signal, write);

    vi.advanceTimersByTime(4_001);
    const data = { disposition: 'started' };
    acceptWorkerReply(
      worker,
      { id: write.mock.lastCall?.[0], command: 'prompt', success: true, data },
      undefined,
    );
    await expect(reply).resolves.toEqual({ ok: true, data });
  });

  test.each([13_000, 29_999, 30_000])(
    'prompt deadline override handles a receipt at %i ms',
    async (ms) => {
      const write = vi.fn<(line: string) => void>();
      const worker = {
        ...target(),
        lifetime: new AbortController(),
        unsettled: new Set(),
        proc: { stdin: { write } },
      };
      const onSuccess = vi.fn();
      const command = { type: 'prompt', message: 'cold start' } as const;
      const reply = rpc(worker, command, worker.lifetime.signal, { onSuccess, timeout: 30_000 });
      expect(write).toHaveBeenCalledOnce();
      const { id, ...sent } = JSON.parse(write.mock.calls[0]![0]);
      expect(sent).toEqual(command);
      const data = { disposition: 'started' };
      const receipt = { id, command: 'prompt', success: true, data };
      await vi.advanceTimersByTimeAsync(ms - 1);
      acceptWorkerReply(worker, { ...receipt, id: 'different-id' }, undefined);
      acceptWorkerReply(worker, { ...receipt, command: 'get_state' }, undefined);
      expect(onSuccess).not.toHaveBeenCalled();
      expect(worker.replies.has(id)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      acceptWorkerReply(worker, receipt, undefined);
      acceptWorkerReply(worker, receipt, undefined);
      if (ms < 30_000) {
        expect(onSuccess).toHaveBeenCalledExactlyOnceWith(data);
        await expect(reply).resolves.toEqual({ ok: true, data });
      } else {
        expect(onSuccess).not.toHaveBeenCalled();
        await expect(reply).resolves.toEqual({ ok: false, error: 'timeout' });
      }
      expect(write).toHaveBeenCalledOnce();
      expect(worker.replies.size).toBe(0);
    },
  );

  test.each([
    { command: 'prompt', deadline: 11_000 },
    { command: 'get_state', deadline: 4_000 },
    { command: 'clone', deadline: 4_000 },
    { command: 'compact', deadline: 120_000 },
  ])('$command times out at $deadline ms', async ({ command, deadline }) => {
    const settled = vi.fn();
    void waitForReply(target(), command, new AbortController().signal, vi.fn()).then(settled);

    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith({ ok: false, error: 'timeout' });
  });
});

test('in-turn readout discards stats from a model switched after the first state reply', async () => {
  const session = { sessionId: 'session', sessionFile: '/session.jsonl' };
  let modelId = 'model-a';
  const worker = {
    ...session,
    view: 'view',
    lifetime: new AbortController(),
    readoutRequest: 0,
    readout: {
      provider: 'fixture',
      modelId,
      level: 'off',
      contextUsage: { percent: 8, contextWindow: 500_000 },
    },
    updateReadout: vi.fn(),
    replies: new Map(),
    proc: {
      stdin: {
        write(line: string) {
          const { id, type } = JSON.parse(line);
          // Switch silently, with the same session and thinking level, before sampling usage.
          if (type === 'get_session_stats') modelId = 'model-b';
          const data =
            type === 'get_state'
              ? { ...session, model: { provider: 'fixture', id: modelId }, thinkingLevel: 'off' }
              : { ...session, contextUsage: { percent: 6, contextWindow: 128_000 } };
          acceptWorkerReply(worker, { id, command: type, success: true, data }, undefined);
        },
      },
    },
  };

  await refreshWorkerReadout(worker, 'turn');

  expect(modelId).toBe('model-b');
  expect(worker.updateReadout).not.toHaveBeenCalled();
});

type UiSnapshot = { dialog: { token: string; method: string; prefill?: string } };

test('worker UI expires Pi timeouts silently and sends cancellation at the five-minute browser limit', () => {
  vi.useFakeTimers();
  try {
    const write = vi.fn(async () => true);
    const ui = createWorkerUi(() => {}, write);
    ui.receive(
      uiRecord('timed', 'confirm', { title: 'Time limit', message: '?', timeout: 500 }),
      undefined,
    );
    ui.receive(uiRecord('untimed', 'editor', { title: 'Draft' }), undefined);
    vi.advanceTimersByTime(500);
    expect(ui.snapshot()).toMatchObject({ pending: 1, dialog: { method: 'editor' } });
    vi.advanceTimersByTime(299_499);
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ui.waiting).toBe(false);
    expect(write.mock.calls).toEqual([
      [{ type: 'extension_ui_response', id: 'untimed', cancelled: true }],
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test('worker UI FIFO projects only selected text and sends exact, one-shot JSONL replies', async () => {
  await setupBoard();
  const worker = await startUiWorker();
  try {
    await worker.configureCommands({
      startupUi: [
        uiRecord('startup', 'setStatus', {
          statusKey: 'start',
          statusText: 'private startup feedback',
        }),
      ],
    });
    await worker.start('work');
    const old = (await state('work'))!;
    const hostile = '<img src=x onerror=alert(1)>';
    const choice = `  café 🐟\n\x1b[35m${hostile}\x1b[0m  `;
    const editor = '\n 雪\r\n second line  \n';
    await emitWorkerUi(
      worker.options.TEST_RPC_GATE,
      uiRecord('oversize', 'input', { title: 'x'.repeat(2049) }),
      uiRecord('a', 'select', { title: hostile, options: ['', choice] }),
      uiRecord('b', 'confirm', { title: 'Continue?', message: hostile }),
      uiRecord('c', 'input', { title: 'Text' }),
      uiRecord('d', 'editor', { title: 'Notes', prefill: '\nprivate prefill\n' }),
      uiRecord('n', 'notify', { message: 'private notice', notifyType: 'warning' }),
      uiRecord('s', 'setStatus', {
        statusKey: 'a',
        statusText: '\x1b]8;;https://example.invalid\x07private status\x1b]8;;\x07',
      }),
      uiRecord('w', 'setWidget', { widgetKey: 'w', widgetLines: ['private widget', hostile] }),
      uiRecord('ignored', 'set_editor_text', { text: 'never seed composer' }),
    );
    const current = (await state('work'))!;
    expect(current).toMatchObject({
      waiting: true,
      status: 'idle',
      busy: false,
      controlView: old.controlView,
    });
    const stream = await harness.fetchBoard(`${harness.url}/api/events`, {
      signal: AbortSignal.timeout(1500),
    });
    const reader = stream.body!.getReader();
    let snapshot = '';
    while (!snapshot.includes('"waiting":true')) {
      const part = await reader.read();
      if (part.done) break;
      snapshot += Buffer.from(part.value).toString();
    }
    await reader.cancel();
    expect(snapshot).toContain('event: channels');
    expect(snapshot).not.toMatch(/private (startup|notice|status|widget|prefill)|img src|café/);
    const get = await harness.fetchBoard(harness.url + uiRoute(current));
    expect(get.headers.get('cache-control')).toBe('no-store');
    const first = (await get.json()) as UiSnapshot;
    expect(first).toMatchObject({
      pending: 4,
      dialog: {
        method: 'select',
        title: hostile,
        options: [
          { value: '', label: '' },
          { value: choice, label: `  café 🐟\n${hostile}  ` },
        ],
      },
      statuses: ['private startup feedback', 'private status'],
      widgets: [['private widget', hostile]],
      notice: { severity: 'warning', text: 'private notice' },
    });
    expect(await send('work', 'private draft')).toEqual({ ok: false, error: 'needs-reply' });
    expect(await submitFresh(current.controlView)).toEqual({ ok: false, error: 'needs-reply' });
    expect(await control('work', 'clearQueue')).toEqual({ ok: false, error: 'needs-reply' });
    const reply = (answer: object, changes = {}, headers = {}) =>
      postWorkerUi(current.controlView, first.dialog.token, answer, changes, headers);
    expect(await reply({ value: 'not a choice' })).toMatchObject({ status: 400 });
    expect(await reply({ cancelled: true, value: choice })).toMatchObject({ status: 400 });
    expect(await reply({ value: choice }, { generation: 'wrong' })).toMatchObject({ status: 409 });
    expect(await reply({ value: choice }, { view: 'wrong' })).toMatchObject({ status: 409 });
    expect(await reply({ value: choice }, { generation: undefined })).toMatchObject({
      status: 409,
    });
    expect(await reply({ value: choice }, {}, { Origin: 'http://example.invalid' })).toMatchObject({
      status: 403,
    });
    expect(await reply({ value: choice }, {}, { 'Content-Type': 'text/plain' })).toMatchObject({
      status: 415,
    });
    const race = await Promise.all([
      reply({ value: choice }),
      reply({ value: choice }, {}, { Origin: harness.url }),
    ]);
    expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await harness.fetchBoard(harness.url + uiRoute(current))).status).toBe(409);
    for (const [method, answer] of [
      ['confirm', { confirmed: false }],
      ['input', { value: '' }],
      ['editor', { value: editor }],
    ] as const) {
      const ui = (await harness.request(uiRoute((await state('work'))!))) as UiSnapshot;
      expect(ui.dialog.method).toBe(method);
      if (method === 'editor') expect(ui.dialog.prefill).toBe('\nprivate prefill\n');
      expect(await postWorkerUi(current.controlView, ui.dialog.token, answer)).toEqual({
        ok: true,
        status: 200,
      });
    }
    await emitWorkerUi(
      worker.options.TEST_RPC_GATE,
      uiRecord('clear-s', 'setStatus', { statusKey: 'a' }),
      uiRecord('clear-w', 'setWidget', { widgetKey: 'w' }),
    );
    const finished = (await state('work'))!;
    expect(finished.waiting).toBe(false);
    expect(await harness.request(uiRoute(finished))).toMatchObject({
      dialog: null,
      pending: 0,
      statuses: ['private startup feedback'],
      widgets: [],
    });
    const replies = (await worker.commands()).filter((c) => c.type === 'extension_ui_response');
    expect(replies).toEqual([
      { type: 'extension_ui_response', id: 'oversize', cancelled: true },
      { type: 'extension_ui_response', id: 'a', value: choice },
      { type: 'extension_ui_response', id: 'b', confirmed: false },
      { type: 'extension_ui_response', id: 'c', value: '' },
      { type: 'extension_ui_response', id: 'd', value: editor },
    ]);
    expect(JSON.stringify(await messages('work'))).not.toMatch(
      /private (startup|notice|status|widget|prefill|draft)|img src|café|second line/,
    );
  } finally {
    worker.board.child.kill('SIGTERM');
    await worker.board.closed;
    await worker.reap();
  }
});

test('worker UI expires only attributable dialogs; idle and overlapping requests survive unrelated settlement', async () => {
  await setupBoard();
  const worker = await startUiWorker();
  const gate = worker.options.TEST_RPC_GATE;
  const emit = (...events: object[]) => emitWorkerUi(gate, ...events);
  const input = (id: string, fields = {}) => uiRecord(id, 'input', { title: id, ...fields });
  try {
    await worker.configureCommands({ commands: [registered('Inspect')] });
    await worker.start('work');
    await waitForNames('work');
    const view = (await state('work'))!.controlView;
    const waiting = (value: boolean) =>
      waitFor(async () => (await state('work'))?.waiting === value, `waiting=${value}`);
    await send('work', 'hold run');
    await waitFor(async () => (await state('work'))?.status === 'thinking...', 'visible run');
    await emit(input('sole run'));
    await waiting(true);
    await emit({ type: 'agent_end' });
    expect((await state('work'))?.waiting).toBe(true);
    await emit({ type: 'agent_settled' });
    await waiting(false);

    await worker.configureCommands({
      commands: [registered('Inspect')],
      promptUi: [input('sole command')],
      holdSlash: 'idle-slash',
    });
    const slash = () =>
      harness
        .fetchBoard(`${harness.url}/api/send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channel: 'work', view, text: '/Inspect' }),
          signal: AbortSignal.timeout(10000),
        })
        .then((res) => res.json());
    const idleSlash = slash();
    await waiting(true);
    expect(await control('work', 'status')).toMatchObject({ ok: true, busy: false });
    const waitingState = (await state('work'))!;
    expect(waitingState).toMatchObject({ waiting: true, slashNames: ['Inspect'] });
    expect(await send('work', '/help', view)).toEqual({ ok: true });
    expect(await messages('work')).toContainEqual(
      expect.objectContaining({ kind: 'system', presentation: 'command-reference' }),
    );
    expect(await send('work', '/Inspect blocked', view)).toEqual({
      ok: false,
      error: 'needs-reply',
    });
    expect(await state('work')).toEqual(waitingState);
    await worker.releaseReply('idle-slash');
    expect(await idleSlash).toEqual({ ok: true });
    await waiting(false);

    await send('work', 'hold run');
    await waitFor(async () => (await state('work'))?.status === 'thinking...', 'older run');
    await worker.configureCommands({
      commands: [registered('Inspect')],
      promptUi: [input('overlap')],
      holdSlash: 'overlap-slash',
    });
    const overlapping = slash();
    await waiting(true);
    await emit({ type: 'agent_settled' });
    expect((await state('work'))?.waiting).toBe(true);
    await worker.releaseReply('overlap-slash');
    expect(await overlapping).toEqual({ ok: true });
    expect((await state('work'))?.waiting).toBe(true);
    expect((await worker.commands()).filter((c) => c.type === 'extension_ui_response')).toEqual([]);
    expect(await send('lobby', '/slap #work', view)).toEqual({ ok: true });
    await waitFor(
      async () => (await worker.commands()).find((c) => c.type === 'extension_ui_response'),
      'abort cancellation on pipe',
    );
    expect(
      (await worker.commands()).filter((c) => ['abort', 'extension_ui_response'].includes(c.type)),
    ).toEqual([
      { type: 'abort', id: expect.any(String) },
      { type: 'extension_ui_response', id: 'overlap', cancelled: true },
    ]);
    await waiting(false);

    await emit(input('pi timeout', { timeout: 400 }));
    await waiting(true);
    const expired = ((await harness.request(uiRoute((await state('work'))!))) as UiSnapshot).dialog;
    await waiting(false);
    expect(await postWorkerUi(view, expired.token, { value: 'too late' })).toMatchObject({
      status: 409,
    });
    await emit(input('independent'));
    await waiting(true);
    const stale = ((await harness.request(uiRoute((await state('work'))!))) as UiSnapshot).dialog;
    const { pid } = (await worker.workerStarts())[0];
    process.kill(pid, 'SIGTERM');
    await waitFor(async () => !(await state('work'))?.online, 'worker exit');
    expect((await state('work'))?.waiting).toBe(false);
    await worker.start('work');
    expect(await postWorkerUi(view, stale.token, { cancelled: true })).toMatchObject({
      status: 409,
    });
    await emit(input('kill'));
    await waiting(true);
    expect(await send('work', '/kill', (await state('work'))!.controlView)).toMatchObject({
      ok: true,
    });
    expect(
      (await worker.commands()).filter((c) => c.type === 'extension_ui_response'),
    ).toHaveLength(1);
  } finally {
    worker.board.child.kill('SIGTERM');
    await worker.board.closed;
    await worker.reap();
  }
}, 10000);

test('worker UI stays private until verified startup and a surviving request holds managed reload', async () => {
  await setupBoard();
  const source = await watchSourceCopy();
  const worker = await startControlWorker('1.9.0', undefined, false, (env) =>
    source.start({
      ...env,
      TEST_RPC_UI: '1',
      TEST_RPC_STARTUP_TIMERS: '1',
      TEST_SESSION_TRACE: 'writes',
    }),
  );
  const gate = worker.options.TEST_RPC_GATE;
  const uiWrites = async () =>
    (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).record)
      .filter((record) => record.type === 'extension_ui_response');
  const stillStarting = () =>
    waitFor(async () => {
      const current = await state('work');
      return current?.status === 'still starting' && current;
    }, 'startup notice before the deadline');
  try {
    const dialog = uiRecord('startup-dialog', 'confirm', {
      title: 'unanswerable private title',
      message: 'private startup prompt body',
    });
    await fs.unlink(gate);
    const invalid = { ...dialog, id: 'invalid', title: 'x'.repeat(2049) };
    await worker.configureCommands({ startupUi: [dialog, { ...invalid, id: 'abandoned' }] });
    await reopenWorker('work');
    expect(await stillStarting()).toMatchObject({
      online: false,
      waiting: false,
      uiRevision: null,
    });
    const failure = await waitFor(
      async () => (await startupFailures('work'))[0],
      'startup deadline',
    );
    expect(failure.text).toMatch(
      /timed out after 30 seconds:.*a Pi extension requested a dialog before RPC was ready/,
    );
    expect(failure.text).not.toMatch(/unanswerable private title|private startup prompt body/);
    await worker.reap();

    await worker.configureCommands({
      startupUi: Array.from({ length: 17 }, (_, i) => ({
        ...dialog,
        id: `rejected-${i}`,
        message: { secret: 'private overflow payload' },
      })),
    });
    await reopenWorker('work');
    const excess = await waitFor(
      async () => (await startupFailures('work'))[1],
      'startup cancel cap',
    );
    expect(excess.text).toContain('too many Pi dialogs rejected before RPC was ready');
    expect(excess.text).not.toMatch(/rejected-16|private overflow payload/);
    await worker.reap();
    expect(await uiWrites()).toEqual([]);

    await worker.configureCommands({});
    await reopenWorker('work');
    await emitWorkerUi(
      gate,
      invalid,
      invalid,
      ...Array.from({ length: 7 }, (_, i) => ({ ...dialog, id: `timed-${i}`, timeout: 400 })),
      { ...dialog, id: 'unawaited', title: 'Startup background confirm' },
      { ...dialog, id: 'overflow' },
    );
    const starting = await stillStarting();
    expect(starting).toMatchObject({ waiting: false, controlView: null, uiRevision: null });
    expect((await harness.fetchBoard(harness.url + uiRoute(starting))).status).toBe(409);
    expect((await postWorkerUi(null, 'unknown', { confirmed: true })).status).toBe(409);
    const queued = 'queued while startup UI is private';
    expect(await send('work', queued)).toEqual({ ok: true });
    await delay(450);
    expect(await uiWrites()).toEqual([]);
    await fs.writeFile(gate, 'ready');
    const old = await waitFor(async () => {
      const current = await state('work');
      return current?.online && current;
    }, 'verified handshake after timed startup dialogs expired');
    expect(old.waiting).toBe(true);
    const ui = (await harness.request(uiRoute(old))) as UiSnapshot;
    expect(ui).toMatchObject({ pending: 1, dialog: { title: 'Startup background confirm' } });
    await waitFor(
      async () =>
        (await worker.commands()).some((c) => c.type === 'prompt' && c.message === queued),
      'queued prompt sent after readiness',
    );
    expect(
      (await worker.commands()).filter(
        (c) => c.type === 'extension_ui_response' || c.type === 'prompt',
      ),
    ).toEqual([
      { type: 'extension_ui_response', id: 'invalid', cancelled: true },
      { type: 'extension_ui_response', id: 'overflow', cancelled: true },
      expect.objectContaining({ type: 'prompt', message: queued }),
    ]);
    const request = ui.dialog;
    const health = await watchHealth();
    await source.title('after extension reply');
    await delay(650);
    expect(await watchHealth()).toEqual(health);
    expect(await postWorkerUi(old.controlView, request.token, { cancelled: true })).toEqual({
      ok: true,
      status: 200,
    });
    await expectNewWatchBoard(health, 'after extension reply');
    expect((await state('work'))?.waiting).toBe(false);
  } finally {
    await watchOwner(true);
    await worker.board.closed;
    await worker.reap();
  }
}, 10000);

test('named slap aborts only the resolved busy worker without logging or forwarding the command', async () => {
  await setupBoard();
  await fs.mkdir(harness.env.PI_TROUTLINE_DIR);
  await fs.writeFile(
    path.join(harness.env.PI_TROUTLINE_DIR, 'meta.json'),
    JSON.stringify({ channels: { 'pi-work': { name: 'pi-work', type: 'rpc', cwd: harness.cwd } } }),
  );
  const worker = await startControlWorker();
  await worker.configureCommands({ commands: ['SlAp', 'slap:1'].map(registered) });
  await worker.start('work');
  await worker.start('other');
  await waitForNames('work');
  const work = (await state('work'))!;
  const other = (await state('other'))!;
  expect(await send('lobby', '/slap #work', work.controlView)).toEqual({
    ok: false,
    error: '#work is idle.',
  });
  for (const name of ['work', 'other']) {
    await send(name, 'hold run');
    await waitFor(async () => (await state(name))?.status === 'thinking...', `${name} busy`);
  }
  for (const [text, error] of [
    ['/SlAp', /Usage/],
    ['/slap @pi-work', /^Ambiguous slap target\. Use #channel\.$/],
    ['/slap pi-work', /^Ambiguous slap target\. Use #channel\.$/],
    ['/slap #pi-work', /offline/],
    ['/slap #work!', /Unknown/],
    ['/slap @pi-work extra', /Usage/],
    ['/slap #lobby', /Unknown/],
    ['/slap @dispatcher', /Unknown/],
  ] as const) {
    expect(await send('work', text, work.controlView)).toEqual({
      ok: false,
      error: expect.stringMatching(error),
    });
  }
  for (const view of [undefined, null, other.controlView]) {
    expect(await send('other', '/slap @work', view)).toEqual({
      ok: false,
      error: 'disconnected',
    });
  }
  expect(await send('work', '/slap:1 keep this command', work.controlView)).toEqual({ ok: true });
  const gate = worker.options.TEST_RPC_GATE;
  await fs.unlink(gate);
  await send('lobby', '/open pi-work queued at startup');
  expect(await send('lobby', '/slap #pi-work')).toEqual({
    ok: false,
    error: '#pi-work is still starting.',
  });
  await fs.writeFile(gate, 'ready');
  await waitFor(
    async () =>
      JSON.stringify(await messages('pi-work')).includes('fixture received: queued at startup'),
    'slap did not clear the startup queue',
  );
  const prefixed = await waitFor(async () => {
    const channel = await state('pi-work');
    return channel?.status === 'idle' && channel;
  }, 'prefixed room settles');
  expect(await send('other', '/slap @pi-work', work.controlView)).toEqual({
    ok: false,
    error: 'Ambiguous slap target. Use #channel.',
  });
  expect(await send('other', '/slap #pi-work', prefixed.controlView)).toEqual({
    ok: false,
    error: '#pi-work is idle.',
  });

  const before = await Promise.all(['work', 'other', 'lobby'].map(messages));
  const observer = await harness.fetchBoard(`${harness.url}/api/events`, {
    signal: AbortSignal.timeout(3000),
  });
  const reader = observer.body!.getReader();
  try {
    expect(await send('other', '\t/SLAP  @WORK  ', work.controlView)).toEqual({ ok: true });
    const decoder = new TextDecoder();
    let feed = '';
    while (!feed.includes('"channel":"work","status":"idle"')) {
      const { done, value } = await reader.read();
      if (done) throw new Error('Missing worker idle event');
      feed += decoder.decode(value, { stream: true });
    }
    expect(feed).not.toMatch(/event: (message|control)|large trout/);
  } finally {
    await reader.cancel();
  }
  expect(await Promise.all(['work', 'other', 'lobby'].map(messages))).toEqual(before);
  expect(await state('other')).toMatchObject({
    status: 'thinking...',
    controlView: other.controlView,
  });
  expect(await state('work')).toMatchObject({ status: 'idle', controlView: work.controlView });
  const commands = await worker.commands();
  expect(commands.filter(({ type }) => type === 'abort')).toEqual([
    { type: 'abort', id: expect.stringMatching(/^troutline-control-/) },
  ]);
  expect(commands.filter(({ type }) => type === 'prompt').map(({ message }) => message)).toEqual([
    'hold run',
    'hold run',
    '/slap:1 keep this command',
    'queued at startup',
  ]);
  await send('other', '/stop');
  await waitFor(async () => (await state('other'))?.status === 'idle', 'ordinary stop still works');
});

test('native /new vetoes or commits on the exact idle worker; stale targets never receive work', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.configureCommands({ commands: [registered('Inspect')] });
  await worker.start('work');
  await waitForNames('work');
  const old = (await state('work'))!;
  const view = old.controlView;
  const start = (await worker.workerStarts())[0];
  expect(await send('lobby', '/new')).toMatchObject({ ok: false });
  expect(await send('work', '/new other', view)).toMatchObject({ ok: false });
  for (const config of [{ stateBusy: true }, { compacting: true }, { pending: 2 }]) {
    await worker.configureCommands(config);
    expect(await submitFresh(view)).toEqual({ ok: false, error: 'busy' });
  }
  await worker.configureCommands({ preState: { sessionId: null } });
  expect(await submitFresh(view)).toMatchObject({ ok: false });
  expect((await worker.commands()).some((c) => c.type === 'new_session')).toBe(false);
  await worker.configureCommands({ newReply: { data: { cancelled: true } } });
  expect(await submitFresh(view)).toMatchObject({
    ok: false,
    error: expect.stringContaining('declined'),
  });
  expect(await state('work')).toEqual(old);
  await worker.configureCommands({ commands: [registered('Inspect')], hold: true });
  const slash = send('work', '/Inspect stale', view);
  await waitFor(
    async () => (await worker.commands()).filter((c) => c.type === 'get_commands').length === 2,
    'registry lookup',
  );
  await worker.configureCommands({ holdNew: true });
  const fresh = submitFresh(view);
  await waitFor(
    async () => (await worker.commands()).filter((c) => c.type === 'new_session').length === 2,
    'switch dispatched',
  );
  for (const [ch, text] of [
    ['work', 'old draft'],
    ['work', '/stop'],
    ['lobby', '/slap #work'],
    ['lobby', '/kill work'],
    ['lobby', '/open work old draft'],
    ['work', '/new'],
    ['work', '/compact'],
    ['work', '/name Pending switch'],
  ] as const) {
    expect(await send(ch, text, view)).toEqual({ ok: false, error: 'pending' });
  }
  expect(await control('work', 'clearQueue')).toEqual({ ok: false, error: 'pending' });
  await worker.releaseReply('new');
  const { ok, generation } = await fresh;
  expect(ok).toBe(true);
  await worker.releaseReply('commands-reply');
  expect(await slash).toMatchObject({ ok: false });
  expect(await state('work')).toMatchObject({
    ...old,
    controlView: expect.not.stringMatching(view!),
    generation,
    conversationId: expect.not.stringMatching(old.conversationId!),
    uiRevision: expect.any(Number),
    slashNames: [],
  });
  for (const [ch, text] of [
    ['work', 'stale draft'],
    ['work', '/abort'],
    ['lobby', '/kill work'],
    ['lobby', '/open work stale draft'],
    ['work', '/compact'],
    ['work', '/name Stale switch'],
  ] as const) {
    expect(await send(ch, text, view)).toEqual({ ok: false, error: 'disconnected' });
  }
  expect(await send('lobby', '/slap #work', (await state('work'))!.controlView)).toEqual({
    ok: false,
    error: 'disconnected', // Even the fresh view cannot authorize the old (null) generation.
  });
  const commitDir = path.join(path.dirname(start.session), 'work.sessions');
  const selection = JSON.parse(await fs.readFile(path.join(commitDir, 'active.json'), 'utf8'));
  expect(selection).toEqual({
    basename: expect.stringMatching(/\.jsonl$/),
    generation,
    cwd: start.cwd,
  });
  expect(await fs.readdir(commitDir)).toEqual(['active.json']);
  expect(await worker.workerStarts()).toHaveLength(1);
  expect(
    (await worker.commands()).filter((c) =>
      ['prompt', 'abort', 'clear_queue', 'compact', 'set_session_name'].includes(c.type),
    ),
  ).toEqual([]);
  expect(
    await harness.request('/api/send', { channel: 'work', text: '/kill', generation }),
  ).toMatchObject({ switchTo: 'lobby' });
  await waitFor(() => !alive(start.pid), 'old worker closed');
  const reopen = await harness.request('/api/send', {
    channel: 'lobby',
    text: '/open work hidden draft',
  });
  expect(reopen).toMatchObject({ ok: false, switchTo: 'work' });
  await waitFor(async () => (await state('work'))?.online, 'blank restored');
  expect((await worker.workerStarts()).at(-1)).toMatchObject({
    cwd: start.cwd,
    session: path.join(commitDir, selection.basename),
  });
  expect((await worker.commands()).filter((c) => c.type === 'prompt')).toEqual([]);
  const session = (await state('work'))!;
  await harness.request('/api/send', {
    channel: 'work',
    text: 'only the new prompt',
    generation,
    view: session.controlView,
  });
  expect(await messages('work')).toContainEqual(
    expect.objectContaining({ generation, text: 'only the new prompt' }),
  );
});

test.each([
  { version: '1.9.0', native: true, settings: true },
  { version: '1.10.0', native: true, settings: true },
  { version: '1.99.7', native: true, settings: true },
  { version: '1.8.9', native: false, settings: true },
  { version: '2.0.0', native: false, settings: false },
  { version: '1.10.0-rc.1', native: false, settings: false },
  { version: '1.09.0', native: false, settings: true },
  { version: '1.10', native: false, settings: false },
  { version: 'unknown', native: false, settings: false },
])(
  'browser session admission on Pi $version (native: $native)',
  async ({ version, native, settings }) => {
    await setupBoard();
    const worker = await startControlWorker(version, ['ok']);
    await worker.configureCommands({ copyText: 'native answer' });
    await worker.start('work');
    const { pid } = await waitFor(async () => (await worker.probeStarts())[0], 'version probe');
    await worker.releaseReply('probe-1');
    await waitFor(() => !alive(pid), 'version probe exit');
    expect(await control('work', 'status')).toMatchObject({ ok: true });
    if (settings)
      await waitFor(async () => (await state('work'))?.sessionSettings, 'settings support');
    const current = (await state('work'))!;
    const copy = await privateCommand(current, '/copy');
    const fresh = await submitFresh(current.controlView);
    if (native) {
      expect(copy).toEqual({ ok: true, copyText: 'native answer' });
      expect(fresh).toMatchObject({ ok: true, generation: expect.any(String) });
      expect((await state('work'))?.controlView).not.toBe(current.controlView);
    } else {
      for (const reply of [copy, fresh]) expect(reply).toEqual({ ok: false, error: 'unsupported' });
      expect((await state('work'))?.controlView).toBe(current.controlView);
    }
    expect(current).toMatchObject({ sessionCommands: native, sessionSettings: settings });
    expect(await worker.workerStarts()).toHaveLength(1);
    expect(
      (await worker.commands())
        .map(({ type }) => type)
        .filter((type) => ['get_last_assistant_text', 'new_session', 'prompt'].includes(type)),
    ).toEqual(native ? ['get_last_assistant_text', 'new_session'] : []);
  },
);

test('resume only accepts a current opaque choice for the same worker and cwd', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.start('work');
  await waitFor(async () => (await state('work'))?.sessionSettings, 'native support');
  const current = (await state('work'))!;
  const original = (await worker.workerStarts())[0].session;
  const directory = path.join(path.dirname(original), 'work.sessions');
  const saved = path.join(directory, 'only-owned.jsonl');
  const outside = path.join(harness.root, 'foreign.jsonl');
  const write = (file: string, cwd: string, id: string) =>
    fs.writeFile(file, JSON.stringify({ type: 'session', cwd, id }) + '\n');
  await write(saved, harness.cwd, 'only-owned');
  await write(outside, harness.cwd, 'foreign');
  await write(path.join(directory, 'other-cwd.jsonl'), harness.root, 'other-cwd');
  await fs.symlink(outside, path.join(directory, 'symlink.jsonl'));
  await fs.link(outside, path.join(directory, 'hardlink.jsonl'));
  const choices = async () => ((await privateCommand(current, '/resume')) as ChoiceReply).choices;
  const offered = await choices();
  expect(offered).toHaveLength(1);
  expect(JSON.stringify(offered)).not.toMatch(/only-owned|jsonl|foreign|private\/tmp/);
  expect(await privateCommand(current, '/resume /tmp/anything')).toMatchObject({ ok: false });
  expect(await privateCommand(current, '/resume', saved)).toMatchObject({
    ok: false,
    error: 'stale',
  });
  await fs.rename(saved, saved + '.displaced');
  await fs.symlink(outside, saved);
  expect(await privateCommand(current, '/resume', offered[0]!.value)).toMatchObject({
    ok: false,
    error: 'stale',
  });
  expect((await worker.commands()).filter((c) => c.type === 'switch_session')).toEqual([]);
  await fs.rm(saved);
  await fs.rename(saved + '.displaced', saved);
  await worker.configureCommands({ cancelSwitch: true });
  const { value } = (await choices())[0]!;
  expect(await privateCommand(current, '/resume', value)).toMatchObject({
    ok: false,
    error: expect.stringContaining('declined'),
  });
  expect(await state('work')).toEqual(current);
  expect(await privateCommand(current, '/resume', value)).toMatchObject({
    ok: false,
    error: 'stale',
  });
  await worker.configureCommands({});
  expect(await privateCommand(current, '/resume', (await choices())[0]!.value)).toMatchObject({
    ok: true,
    generation: expect.any(String),
  });
  expect(await privateCommand(current, '/copy')).toMatchObject({ ok: false });
  expect(JSON.parse(await fs.readFile(path.join(directory, 'active.json'), 'utf8')).basename).toBe(
    'only-owned.jsonl',
  );
  expect((await worker.commands()).filter((c) => c.type === 'prompt')).toEqual([]);
});

test('fork filters the active branch and uses shared /new fencing; native failure retires only the target', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'work', 'review');
  const target = room.members.find((m) => m.nick === 'review')!;
  const primary = room.members.find((m) => m.nick === 'work')!;
  const input = (id: string, parentId: string | null) => ({
    id,
    parentId,
    type: 'message',
    message: { role: 'user', content: 'question ' + id },
  });
  const entries = [input('root', null), input('abandoned', 'root'), input('active', 'root')];
  await worker.configureCommands({ entries, leaf: 'active' });
  const run = (text: string, choice?: string) =>
    roomSend(room, text + ' review', 'review', {
      view: target.controlView,
      generation: target.generation,
      choice,
    });
  const listed = (await run('/fork')) as ChoiceReply;
  expect(listed).toMatchObject({
    ok: true,
    choices: [{ label: 'question active' }, { label: 'question root' }],
  });
  expect(await run('/fork', 'abandoned')).toMatchObject({ ok: false, error: 'stale' });
  await worker.configureCommands({ entries, leaf: 'abandoned' });
  expect(await run('/fork', listed.choices[0]!.value)).toMatchObject({ ok: false, error: 'stale' });
  expect((await worker.commands()).filter((c) => c.type === 'fork')).toEqual([]);
  await worker.configureCommands({ entries, leaf: 'active', failSwitch: true });
  const next = ((await run('/fork')) as ChoiceReply).choices[0]!;
  expect(await run('/fork', next.value)).toMatchObject({
    ok: false,
    error: expect.stringContaining('/open --nick review'),
  });
  expect((await sharedRoom('work')).members.find((m) => m.nick === 'work')).toEqual(primary);
  expect((await worker.commands()).filter((c) => ['fork', 'prompt'].includes(c.type))).toEqual([
    expect.objectContaining({ type: 'fork', entryId: 'active' }),
  ]);
});

test('shared resume survives guest kill/open without altering primary selection or the roster', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.configureCommands({ reload: 'done' });
  let room = await enroll(worker, 'work');
  const primary = room.members.find((m) => m.nick === 'work')!;
  const review = room.members.find((m) => m.nick === 'review')!;
  const starts = await worker.workerStarts();
  const rdir = path.join(path.dirname(starts[1].session), 'member.sessions');
  const pdir = path.join(path.dirname(starts[0].session), 'work.sessions');
  const file = path.join(rdir, 'review-saved.jsonl');
  await fs.writeFile(
    file,
    JSON.stringify({ type: 'session', id: 'review-saved', cwd: harness.cwd }) + '\n',
  );
  await fs.writeFile(
    path.join(pdir, 'primary-only.jsonl'),
    JSON.stringify({ type: 'session', id: 'primary-only', cwd: harness.cwd }) + '\n',
  );
  const targetFields = { view: review.controlView, generation: review.generation };
  expect(await roomSend(room, '/reload review', 'review', targetFields)).toMatchObject({
    ok: true,
    reloaded: true,
  });
  const listed = (await roomSend(room, '/resume review', 'review', targetFields)) as ChoiceReply;
  expect(listed.choices).toHaveLength(1);
  const choice = listed.choices[0]!.value;
  expect(
    await roomSend(room, '/resume', 'work', {
      view: primary.controlView,
      generation: primary.generation,
      choice,
    }),
  ).toMatchObject({ ok: false, error: 'stale' });
  expect(
    await roomSend(room, '/resume review', 'review', { ...targetFields, choice }),
  ).toMatchObject({ ok: true, generation: expect.any(String) });
  room = await sharedRoom('work');
  expect(room.members.find((m) => m.nick === 'work')).toEqual(primary);
  expect(room.members.find((m) => m.nick === 'review')?.id).toBe(review.id);
  expect(JSON.parse(await fs.readFile(path.join(rdir, 'active.json'), 'utf8')).basename).toBe(
    'review-saved.jsonl',
  );
  await expect(fs.readFile(path.join(pdir, 'active.json'), 'utf8')).rejects.toThrow('ENOENT');
  expect(await roomSend(room, '/kill --nick review', 'review')).toMatchObject({ ok: true });
  await waitFor(
    async () =>
      (await sharedRoom('work')).members.find((m) => m.nick === 'review')?.status === 'offline',
    'guest closed',
  );
  room = await sharedRoom('work');
  expect(await roomSend(room, '/open --nick review', 'review')).toMatchObject({ ok: true });
  await waitFor(
    async () => (await sharedRoom('work')).members.find((m) => m.nick === 'review')?.online,
    'guest reopened',
  );
  expect((await worker.workerStarts()).at(-1)).toMatchObject({ session: file, cwd: harness.cwd });
  expect((await worker.commands()).some((c) => c.type === 'prompt')).toBe(false);
});

test('export and copy return only a private active Pi result and never use browser paths or board chat', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.start('work');
  await waitFor(async () => (await state('work'))?.sessionSettings, 'native support');
  const current = (await state('work'))!;
  const privateFile = path.join(harness.root, 'unrelated');
  await fs.writeFile(privateFile, 'Not a session export');
  expect(await privateCommand(current, '/copy')).toMatchObject({
    ok: false,
    error: expect.stringContaining('No assistant text'),
  });
  await worker.configureCommands({ copyFailure: true });
  expect(await privateCommand(current, '/copy')).toEqual({
    ok: false,
    error: 'Pi could not read the assistant text.',
  });
  await worker.configureCommands({ copyText: 'line 1\n<line 2>' });
  expect(await privateCommand(current, '/copy')).toEqual({
    ok: true,
    copyText: 'line 1\n<line 2>',
  });
  expect(JSON.stringify(await messages('work'))).not.toContain('line 1');
  expect(await privateCommand(current, '/export /tmp/no', undefined)).toMatchObject({ ok: false });
  const exportRequest = (origin?: string) =>
    harness.fetchBoard(`${harness.url}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(origin && { origin }) },
      body: JSON.stringify({
        channel: 'work',
        view: current.controlView,
        generation: current.generation,
        text: '/export',
        outputPath: privateFile,
      }),
    });
  expect((await exportRequest('https://other.example')).status).toBe(403);
  const download = await exportRequest();
  expect(download.headers.get('content-disposition')).toBe(
    'attachment; filename="pi-session.html"',
  );
  expect(download.headers.get('content-type')).toBe('application/octet-stream');
  expect(download.headers.get('cache-control')).toBe('no-store');
  expect(await download.text()).toContain('<!DOCTYPE html>');
  for (const config of [{ exportPath: privateFile }, { exportSymlink: privateFile }]) {
    await worker.configureCommands(config);
    expect(await (await exportRequest()).json()).toMatchObject({ ok: false });
  }
  expect(await fs.readFile(privateFile, 'utf8')).toBe('Not a session export');
  const wire = (await worker.commands()).filter((c) => c.type === 'export_html');
  expect(wire).toHaveLength(3);
  for (const { outputPath } of wire) {
    expect(outputPath).not.toBe(privateFile);
    await expect(fs.stat(path.dirname(outputPath))).rejects.toThrow('ENOENT');
  }
});

function exportResponse(body: object, headers: Record<string, string> = {}) {
  return harness.fetchBoard(`${harness.url}/api/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test('JSONL downloads exactly the native in-memory branch without changing the saved transcript', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const file = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'work.pi.jsonl');
  const savedCwd = path.join(harness.root, 'saved-alias');
  await fs.symlink(harness.cwd, savedCwd);
  const saved =
    [
      {
        type: 'session',
        version: 3,
        id: 'fixture-session',
        timestamp: '2000-01-01T00:00:00.000Z',
        cwd: savedCwd + '/.',
      },
      { type: 'custom', id: 'disk-only', parentId: null, data: 'not the in-memory branch' },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n';
  await fs.writeFile(file, saved);
  await worker.start('work');
  const current = await waitFor(async () => {
    const channel = await state('work');
    return channel?.sessionSettings && channel;
  }, 'native session commands');
  const sendExport = (extra = {}, headers = {}) =>
    exportResponse(
      {
        channel: 'work',
        view: current.controlView,
        generation: current.generation,
        text: '/export --jsonl',
        ...extra,
      },
      headers,
    );
  const timestamp = '2026-01-01T00:00:00.000Z';
  const root = {
    type: 'model_change',
    id: 'root',
    parentId: null,
    timestamp,
    provider: 'test',
    modelId: 'fake',
  };
  const user = {
    type: 'message',
    id: 'user',
    parentId: 'root',
    timestamp,
    message: { role: 'user', content: 'trout 🐟\nline two' },
  };
  const tool = {
    type: 'message',
    id: 'tool',
    parentId: 'user',
    timestamp,
    message: { role: 'toolResult', content: [{ type: 'text', text: 'private output' }] },
  };
  await worker.configureCommands({
    entries: [tool, root, { ...user, id: 'abandoned' }, user],
    leaf: 'tool',
  });
  const history = await messages('work');
  const baseline = (await worker.commands()).length;
  for (const text of [
    '/export jsonl',
    '/export --jsonl /tmp/out.jsonl',
    '/export --jsonl ./out',
    '/export --jsonl work extra',
  ]) {
    expect(await (await sendExport({ text })).json()).toEqual({
      ok: false,
      error: 'Usage: /export [--jsonl].',
    });
  }
  for (const extra of [{ view: 'stale' }, { generation: 'stale' }]) {
    expect(await (await sendExport(extra)).json()).toMatchObject({ ok: false });
  }
  expect((await sendExport({}, { origin: 'https://other.example' })).status).toBe(403);
  expect((await sendExport({}, { 'Content-Type': 'text/plain' })).status).toBe(415);
  expect((await worker.commands()).slice(baseline).some(({ type }) => type === 'get_entries')).toBe(
    false,
  );

  const before = new Date().toISOString();
  const response = await sendExport({ outputPath: file });
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status).toBe(200);
  expect(Object.fromEntries(response.headers)).toMatchObject({
    'content-type': 'application/x-ndjson',
    'content-disposition': 'attachment; filename="pi-session.jsonl"',
    'content-length': String(bytes.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "sandbox; default-src 'none'",
  });
  const stamp = JSON.parse(bytes.toString('utf8').split('\n', 1)[0]!).timestamp;
  expect(new Date(stamp).toISOString()).toBe(stamp);
  expect(stamp >= before && stamp <= new Date().toISOString()).toBe(true);
  const rows = [
    { type: 'session', version: 3, id: 'fixture-session', timestamp: stamp, cwd: savedCwd },
    root,
    user,
    tool,
  ];
  expect(bytes.equals(Buffer.from(rows.map((row) => JSON.stringify(row) + '\n').join('')))).toBe(
    true,
  );
  expect(await fs.readFile(file, 'utf8')).toBe(saved);
  expect(await messages('work')).toEqual(history);
  const commands = (await worker.commands()).slice(baseline);
  expect(commands.filter(({ type }) => type !== 'get_state')).toEqual([
    { type: 'get_entries', id: expect.any(String) },
  ]);
  expect(commands.map(({ type }) => type)).toEqual(['get_state', 'get_entries', 'get_state']);
});

test('JSONL uses the physical launch cwd before Pi persists a session and checks that session after reading', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const stateId = { sessionId: 'unpersisted-session' };
  await worker.configureCommands({ startupState: stateId, preState: stateId });
  const launchAlias = path.join(harness.root, 'launch-alias');
  await fs.symlink(harness.cwd, launchAlias);
  expect(await send('lobby', `/open work --cwd "${launchAlias}"`)).toMatchObject({
    switchTo: 'work',
  });
  const current = await waitFor(async () => {
    const channel = await state('work');
    return channel?.sessionSettings && channel;
  }, 'native session commands');
  const [{ session }] = await worker.workerStarts();
  const download = () =>
    exportResponse({
      channel: 'work',
      view: current.controlView,
      generation: current.generation,
      text: '/export --jsonl',
    });
  const response = await download();
  const [header, ...rest] = (await response.text()).split('\n');
  expect(JSON.parse(header!)).toEqual({
    type: 'session',
    version: 3,
    id: 'unpersisted-session',
    timestamp: expect.any(String),
    cwd: harness.cwd,
  });
  expect(rest).toEqual(['']);

  await worker.configureCommands({ preState: stateId, stateBusy: true });
  expect(await (await download()).json()).toEqual({ ok: false, error: 'busy' });
  await worker.configureCommands({
    preState: stateId,
    afterEntriesState: { sessionId: 'different-session' },
  });
  const stale = await download();
  expect(stale.headers.has('content-disposition')).toBe(false);
  expect(await stale.json()).toEqual({ ok: false, error: 'stale' });
  await expect(fs.stat(session)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('JSONL retains the resumed cwd alias across a new unpersisted session', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.start('work');
  const initial = await waitFor(async () => {
    const channel = await state('work');
    return channel?.sessionSettings && channel;
  }, 'native session commands');
  const savedCwd = path.join(harness.root, 'resume-alias');
  await fs.symlink(harness.cwd, savedCwd);
  const [{ session }] = await worker.workerStarts();
  const saved = path.join(path.dirname(session), 'work.sessions', 'saved.jsonl');
  await fs.writeFile(
    saved,
    JSON.stringify({ type: 'session', id: 'resumed', cwd: savedCwd }) + '\n',
  );
  const { choices } = (await privateCommand(initial, '/resume')) as ChoiceReply;
  expect(await privateCommand(initial, '/resume', choices[0]!.value)).toMatchObject({ ok: true });
  const current = (await state('work'))!;
  const downloadHeader = async (worker: typeof current) => {
    const response = await exportResponse({
      channel: 'work',
      text: '/export --jsonl',
      view: worker.controlView,
      generation: worker.generation,
    });
    expect(response.headers.get('content-type')).toBe('application/x-ndjson');
    return JSON.parse((await response.text()).split('\n', 1)[0]!);
  };
  expect(await downloadHeader(current)).toMatchObject({ id: 'resumed', cwd: savedCwd });
  expect(await privateCommand(current, '/new')).toMatchObject({ ok: true });
  const next = await downloadHeader((await state('work'))!);
  expect(next.cwd).toBe(savedCwd);
  expect(next.id).not.toBe('resumed');
});

test('shared JSONL accepts a large tool result and discards an oversized tree without disconnecting', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'work', 'review');
  const guest = room.members.find((member) => member.nick === 'review')!;
  const [, { pid }] = await worker.workerStarts();
  const history = await messages('work');
  const fence = { view: guest.controlView, generation: guest.generation };
  const download = () =>
    exportResponse({
      channel: 'work',
      text: '/export --jsonl review',
      ...fenced(room, 'review'),
      ...fence,
    });
  const configure = (toolOutputChars: number, leaf: string, nativeEntriesOrder = false) =>
    worker.configureCommands({
      perPid: {
        [pid]: {
          entries: [{ type: 'custom', id: 'root', parentId: null }],
          toolOutputChars,
          leaf,
          nativeEntriesOrder,
        },
      },
    });
  const chars = 576_700; // Each fixture character is two UTF-8 bytes.
  for (const nativeOrder of [false, true]) {
    await configure(chars, 'tool', nativeOrder);
    const response = await download();
    expect(response.headers.get('content-type')).toBe('application/x-ndjson');
    const [, , tool] = (await response.text()).split('\n');
    const text = JSON.parse(tool!).message.content[0].text;
    expect(Buffer.byteLength(text)).toBe(1_153_400);
    expect(text).toBe('é'.repeat(chars));

    if (!nativeOrder) {
      // The enormous row is off the active branch, but Pi still sends it over RPC.
      await configure(20 * 1024 * 1024, 'root', true);
      const rejected = await download();
      expect(rejected.headers.has('content-disposition')).toBe(false);
      expect(await rejected.json()).toEqual({
        ok: false,
        error: 'Pi’s session snapshot is larger than 40 MiB.',
      });
    }
  }
  expect((await sharedRoom('work')).members.find((m) => m.nick === 'review')).toEqual(guest);
  expect(alive(pid)).toBe(true);
  expect(await messages('work')).toEqual(history);
  expect(await worker.workerStarts()).toHaveLength(2);

  // The same large get_entries response for a different command still has the 1 MiB guard.
  expect(await roomSend(room, '/fork review', 'review', fence)).toEqual({
    ok: false,
    error: 'disconnected',
  });
  const after = await sharedRoom('work');
  expect(after.members.find((m) => m.nick === 'review')?.online).toBe(false);
  expect(after.members.find((m) => m.nick === 'work')?.online).toBe(true);
});

test('shared export distinguishes the JSONL flag from the exact member named jsonl', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.start('work');
  expect(await privateCommand((await state('work'))!, '/invite jsonl')).toEqual({ ok: true });
  const room = await waitFor(async () => {
    const current = await sharedRoom('work');
    return current.members.every((member) => member.sessionCommands) && current;
  }, 'both members support native commands');
  const [primary, guest] = await worker.workerStarts();
  const config = (id: string) => ({ leaf: id, entries: [{ type: 'custom', id, parentId: null }] });
  await worker.configureCommands({
    perPid: { [primary.pid]: config('primary'), [guest.pid]: config('guest') },
  });
  const wireStart = (await worker.commands()).length;
  const history = await messages('work');
  const request = (
    text: string,
    nick: string,
    extra = {},
    roster: Awaited<ReturnType<typeof sharedRoom>> = room,
  ) => {
    const member = roster.members.find((m) => m.nick === nick)!;
    return exportResponse({
      channel: roster.name,
      text,
      ...fenced(roster, nick),
      view: member.controlView,
      generation: member.generation,
      ...extra,
    });
  };
  for (const [text, nick] of [
    ['/export', 'work'],
    ['/export jsonl', 'jsonl'],
  ] as const) {
    const html = await request(text, nick);
    expect(html.headers.get('content-disposition')).toBe('attachment; filename="pi-session.html"');
    expect(await html.text()).toContain('<!DOCTYPE html>');
  }
  for (const [text, nick, id] of [
    ['/export --jsonl', 'work', 'primary'],
    ['/export --jsonl JSONL', 'jsonl', 'guest'],
  ] as const) {
    const jsonl = await request(text, nick);
    expect(jsonl.headers.get('content-disposition')).toBe(
      'attachment; filename="pi-session.jsonl"',
    );
    const [, row, end] = (await jsonl.text()).split('\n');
    expect(JSON.parse(row!)).toEqual({ type: 'custom', id, parentId: null });
    expect(end).toBe('');
  }
  expect(await (await request('/export --jsonl jsonl', 'work')).json()).toEqual({
    ok: false,
    error: 'stale',
  });
  expect(await (await request('/export --jsonl', 'jsonl')).json()).toEqual({
    ok: false,
    error: 'stale',
  });
  for (const field of ['roomId', 'memberId', 'targetToken', 'view', 'generation']) {
    expect(
      await (await request('/export --jsonl jsonl', 'jsonl', { [field]: 'stale' })).json(),
    ).toEqual({ ok: false, error: 'stale' });
  }
  for (const text of ['/export ../out', '/export --jsonl ./out', '/export --jsonl jsonl extra']) {
    expect(await (await request(text, 'jsonl')).json()).toEqual({
      ok: false,
      error: 'Usage: /export [--jsonl] [nick].',
    });
  }
  expect(await messages('work')).toEqual(history);
  expect(
    (await worker.commands())
      .slice(wireStart)
      .map(({ type }) => type)
      .filter((type) => type !== 'get_state'),
  ).toEqual(['export_html', 'export_html', 'get_entries', 'get_entries']);

  expect(await roomSend(room, '/kill --nick jsonl', 'jsonl')).toEqual({ ok: true });
  const offline = await waitFor(async () => {
    const current = await sharedRoom('work');
    return current.members.find((m) => m.nick === 'jsonl')?.status === 'offline' && current;
  }, 'guest offline');
  expect(await (await request('/export --jsonl jsonl', 'jsonl', {}, offline)).json()).toEqual({
    ok: false,
    error: 'offline',
  });
  expect(await worker.workerStarts()).toHaveLength(2);
  await harness.request('/api/attach', { channel: 'desk' });
  expect(await privateCommand((await state('desk'))!, '/export --jsonl')).toEqual({
    ok: false,
    error: 'Use /export in your Pi terminal, or select a browser worker.',
  });
});

test.each(['done', 'timeout'])(
  'reload uses the private pipe (%s), never slash dispatch',
  async (reload) => {
    await setupBoard();
    const worker = await startControlWorker(
      '1.9.0',
      undefined,
      false,
      reload === 'timeout' ? startClockedBoard : harness.startBoard,
    );
    await worker.configureCommands({ commands: [registered('troutline-worker-reload')] });
    await worker.start('work');
    await waitFor(async () => (await state('work'))?.sessionSettings, 'native support');
    let c = (await state('work'))!;
    expect(await privateCommand(c, '/reload')).toMatchObject({
      ok: false,
      error: expect.stringContaining('helper is unavailable'),
    });
    expect(await privateCommand(c, '/troutline-worker-reload')).toMatchObject({ ok: false });
    await privateCommand(c, '/kill');
    await worker.reap();
    await worker.configureCommands({ reload });
    await worker.start('work');
    c = await waitFor(async () => {
      const current = await state('work');
      return (current as { reloadReady?: boolean })?.reloadReady && current;
    }, 'private reload capability');
    const pending = harness.fetchBoard(`${harness.url}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        channel: 'work',
        view: c!.controlView,
        generation: c!.generation,
        text: '/reload',
      }),
    });
    if (reload === 'timeout') {
      await waitFor(
        async () => (await worker.commands()).some((c) => c.type === 'fixture-reload'),
        'reload on the private pipe',
      );
      await tickBoard(4000);
    }
    const response = await pending;
    if (reload === 'done') {
      expect(await response.json()).toEqual({ ok: true, reloaded: true });
      expect((await state('work'))?.controlView).toBe(c!.controlView);
    } else {
      expect(await response.json()).toMatchObject({
        ok: false,
        error: expect.stringContaining('Nothing will be replayed'),
      });
      expect((await state('work'))?.online).toBe(false);
    }
    expect(
      (await worker.commands()).filter((record) =>
        ['fixture-reload', 'prompt'].includes(record.type),
      ),
    ).toEqual([expect.objectContaining({ type: 'fixture-reload' })]);
  },
  10_000,
);

const switchMessage = {
  type: 'message_end',
  message: { role: 'assistant', content: [{ type: 'text', text: 'activity during switch' }] },
};

const veto = { data: { cancelled: true } };

test('native veto releases held activity only after verifying the old conversation; success never relabels it', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.start('work');
  await waitFor(async () => (await state('work'))?.sessionSettings, 'version');
  const first = await submitFresh((await state('work'))!.controlView);
  expect(first.ok).toBe(true);
  const old = (await state('work'))!;
  // This line spans pipe reads and exceeds 256 KiB in UTF-8, but not in decoded characters.
  const text = '多😀'.repeat(40_000);
  const event = {
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  };
  await worker.configureCommands({
    holdNew: true,
    newReply: veto,
    switchEvents: [{ type: 'agent_start' }, event, { type: 'agent_settled' }],
  });
  const switching = submitFresh(old.controlView, old.generation);
  await waitFor(async () => (await worker.commands()).at(-1)?.type === 'new_session', 'dispatch');
  await worker.configureCommands({ holdState: true });
  await worker.releaseReply('new');
  await waitFor(
    async () => (await worker.commands()).at(-1)?.type === 'get_state',
    'post-veto verification',
  );
  const activity = () => chatEchoes('work', text, 'work');
  expect(await activity()).toEqual([]);
  expect(await state('work')).toEqual(old);
  await worker.releaseReply('state-reply');
  expect(await switching).toMatchObject({ ok: false, error: expect.stringContaining('declined') });
  expect(await activity()).toEqual([
    expect.objectContaining({ generation: first.generation, author: 'work', assistant: true }),
  ]);
  expect(await state('work')).toMatchObject({
    controlView: old.controlView,
    generation: first.generation,
    status: 'idle',
  });
  await worker.configureCommands({ switchEvents: [event], freshHeader: {} });
  const fresh = await submitFresh(old.controlView, old.generation);
  expect(fresh.ok).toBe(true);
  expect(await activity()).toEqual([expect.objectContaining({ generation: first.generation })]);
  expect((await state('work'))?.generation).toBe(fresh.generation);
});

test('native switch applies activity following the verification reply in the same write to the committed conversation', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, startClockedBoard);
  await worker.start('work');
  await waitFor(async () => (await state('work'))?.sessionSettings, 'version');
  const old = (await state('work'))!;
  const record = path.join(
    harness.env.PI_TROUTLINE_DIR,
    'channels',
    'work.sessions',
    'active.json',
  );
  await worker.configureCommands({
    holdNew: true,
    switchEvents: [switchMessage, uiRecord('early', 'notify', { message: 'ambiguous feedback' })],
    afterState: {},
    eventsAfterState: [
      { type: 'agent_start' },
      {
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: 'already active' }] },
      },
      uiRecord('verified', 'confirm', { title: 'Current conversation', message: 'Continue?' }),
    ],
  });
  const switching = submitFresh(old.controlView);
  await waitFor(async () => (await worker.commands()).at(-1)?.type === 'new_session', 'dispatch');
  expect(await send('work', 'premature prompt', old.controlView)).toEqual({
    ok: false,
    error: 'pending',
  });
  await expect(fs.stat(record)).rejects.toMatchObject({ code: 'ENOENT' });
  const browser = await loadBrowser((route) => harness.fetchBoard(harness.url + route), 'work');
  const closeFeed = await connectBrowserFeed(browser, ['channels']);
  const notice = browser.node('newSessionNotice');
  const waitText = () => browser.node('newSessionWait').textContent;
  try {
    await tickBoard(4999);
    expect((await state('work'))?.newSessionWait).toBeUndefined();
    await tickBoard(1);
    await waitFor(
      () => !notice.hidden && waitText().includes('5 seconds'),
      'slow /new notice',
      7000,
    );
    await worker.releaseReply('new');
    await waitFor(() => notice.hidden && !waitText(), 'notice cleared on reply');
  } finally {
    await closeFeed();
  }
  const fresh = await switching;
  expect(fresh.ok).toBe(true);
  expect(JSON.parse(await fs.readFile(record, 'utf8')).generation).toBe(fresh.generation);
  const current = (await state('work'))!;
  expect(current).toMatchObject({
    generation: fresh.generation,
    busy: true,
    status: 'thinking...',
  });
  expect(await chatEchoes('work', 'already active', 'work')).toEqual([
    expect.objectContaining({ generation: fresh.generation }),
  ]);
  expect(await chatEchoes('work', 'activity during switch', 'work')).toEqual([]);
  const ui = (await harness.request(uiRoute(current))) as UiSnapshot;
  expect(ui).toMatchObject({ pending: 1, notice: null, dialog: { title: 'Current conversation' } });
  expect(await postWorkerUi(old.controlView, ui.dialog.token, { confirmed: true })).toMatchObject({
    status: 409,
  });
  expect(
    await postWorkerUi(
      current.controlView,
      ui.dialog.token,
      { confirmed: true },
      { generation: fresh.generation },
    ),
  ).toEqual({ ok: true, status: 200 });
  expect(await submitFresh(current.controlView, fresh.generation)).toEqual({
    ok: false,
    error: 'busy',
  });
  expect((await worker.commands()).filter((c) => c.type === 'new_session')).toHaveLength(1);
  expect((await worker.commands()).filter((c) => c.type === 'prompt')).toEqual([]);
}, 12_000);

test.each([{ sessionId: 'another-id' }, { sessionFile: '/different.jsonl' }])(
  'native preflight identity mismatch (%j) retires the worker without dispatch',
  async (preState) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    await worker.start('work');
    await waitFor(async () => (await state('work'))?.sessionSettings, 'version');
    const first = await submitFresh((await state('work'))!.controlView);
    expect(first.ok).toBe(true);
    const old = (await state('work'))!;
    const original = (await worker.workerStarts())[0];
    const dir = path.join(path.dirname(original.session), 'work.sessions');
    const record = path.join(dir, 'active.json');
    const committed = await fs.readFile(record, 'utf8');
    await worker.configureCommands({ preState });
    expect(await submitFresh(old.controlView, old.generation)).toMatchObject({
      ok: false,
      error: expect.stringContaining('/open work'),
    });
    expect(await state('work')).toMatchObject({ online: false, generation: first.generation });
    await waitFor(() => !alive(original.pid), 'divergent worker reaped');
    expect(await fs.readFile(record, 'utf8')).toBe(committed);
    expect((await worker.commands()).filter((c) => c.type === 'new_session')).toHaveLength(1);
    await worker.start('work');
    expect((await worker.workerStarts()).at(-1).session).toBe(
      path.join(dir, JSON.parse(committed).basename),
    );
    expect((await worker.commands()).filter((c) => c.type === 'prompt')).toEqual([]);
  },
);

test.each([
  ['failed RPC', { rejectNew: true }],
  ['malformed veto', { newReply: { data: { cancelled: true, other: 1 } } }],
  ['contradictory veto', { newReply: { error: 'bad', data: { cancelled: true } } }],
  [
    'veto with different path',
    {
      newReply: veto,
      afterState: { sessionFile: '/elsewhere.jsonl' },
      switchEvents: [switchMessage],
    },
  ],
  [
    'veto with different id',
    { newReply: veto, afterState: { sessionId: 'other' }, switchEvents: [switchMessage] },
  ],
  ['partial event at post-state reply', { partialAfterReply: true, afterState: {} }],
  ['too many switch events', { switchEvents: Array(129).fill(switchMessage) }],
  [
    'oversized switch event',
    { switchEvents: [{ type: 'message_update', delta: 'a'.repeat(256 * 1024) }] },
  ],
  ['wrong existing header id', { freshHeader: { id: 'unrelated-session' } }],
  ['wrong existing header cwd', { freshHeader: { cwd: '/' } }],
  ['outside path', { afterState: { sessionFile: '/outside.jsonl' } }],
  ['empty id', { afterState: { sessionId: ' ' } }],
  ['post-state not idle', { afterState: { isCompacting: true } }],
  ['rename failure', { afterState: {}, eventsAfterState: [switchMessage] }],
  ['timeout', { holdNew: true }],
] as const)(
  'after dispatch, %s retires the worker and preserves the committed selection',
  async (fault, config) => {
    await setupBoard();
    const worker = await startControlWorker(
      '1.9.0',
      undefined,
      false,
      fault === 'timeout' ? startClockedBoard : harness.startBoard,
    );
    await worker.start('work');
    await waitFor(async () => (await state('work'))?.sessionSettings, 'version');
    const first = await submitFresh((await state('work'))!.controlView);
    expect(first.ok).toBe(true);
    const record = path.join(
      harness.env.PI_TROUTLINE_DIR,
      'channels',
      'work.sessions',
      'active.json',
    );
    const committed = await fs.readFile(record, 'utf8');
    const beforeFault = (await worker.commands()).length;
    if (fault === 'rename failure') await fs.writeFile(path.join(harness.root, 'fail-rename'), '');
    await worker.configureCommands(config);
    const switching = submitFresh((await state('work'))!.controlView, first.generation);
    if (fault === 'timeout') {
      await waitFor(
        async () =>
          (await worker.commands()).slice(beforeFault).some((c) => c.type === 'new_session'),
        'held native switch',
      );
      await tickBoard(5000);
      expect((await state('work'))?.newSessionWait).toBe(5);
      await tickBoard(14999);
      expect((await state('work'))?.newSessionWait).toBe(15);
      await tickBoard(1);
    }
    const result = await switching;
    const exchange = (await worker.commands()).slice(beforeFault);
    expect(exchange.filter((c) => c.type === 'new_session')).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('/open work') });
    const offline = await state('work');
    expect(offline).toMatchObject({ online: false, generation: first.generation });
    expect(offline?.newSessionWait).toBeUndefined();
    expect(await fs.readFile(record, 'utf8')).toBe(committed);
    expect(await chatEchoes('work', 'activity during switch', 'work')).toEqual([]);
    await worker.configureCommands({});
    await worker.start('work');
    expect((await worker.workerStarts()).at(-1).session).toBe(
      path.join(path.dirname(record), JSON.parse(committed).basename),
    );
    expect((await worker.commands()).filter((c) => c.type === 'new_session')).toHaveLength(2);
    expect((await worker.commands()).filter((c) => c.type === 'prompt')).toEqual([]);
  },
  32_000,
);

test('preflight timeout leaves the exact worker usable, but an unconfirmed abort forbids native switching', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0', undefined, false, startClockedBoard);
  await worker.start('work');
  await waitFor(async () => (await state('work'))?.sessionSettings, 'version');
  await waitFor(
    async () => (await worker.commands()).some((c) => c.type === 'get_session_stats'),
    'initial readout',
  );
  const old = (await state('work'))!;
  await worker.configureCommands({ holdState: true });
  const before = (await worker.commands()).length;
  const pending = submitFresh(old.controlView);
  await waitFor(
    async () => (await worker.commands()).slice(before).some((c) => c.type === 'get_state'),
    'held preflight read',
  );
  await tickBoard(4000);
  expect(await pending).toEqual({ ok: false, error: 'timeout' });
  expect(await state('work')).toEqual(old);
  await worker.releaseReply('state-reply');
  await worker.configureCommands({ holdAbort: true });
  await send('work', '/stop');
  expect(await submitFresh(old.controlView)).toEqual({ ok: false, error: 'busy' });
  await tickBoard(4000);
  await waitFor(
    async () => JSON.stringify(await messages('work')).includes('did not confirm the abort'),
    'abort timeout',
    5500,
  );
  await worker.releaseReply('abort');
  expect(await submitFresh(old.controlView)).toMatchObject({
    ok: false,
    error: expect.stringContaining('unconfirmed'),
  });
  expect((await worker.commands()).filter((c) => c.type === 'new_session')).toEqual([]);
}, 12000);

test.each([
  'record',
  'directory symlink',
  'leaf symlink',
  'non-file',
  'startup mismatch',
  'legacy version',
])('native selection fails closed: %s', async (fault) => {
  await setupBoard();
  const worker = await startControlWorker(fault === 'legacy version' ? '1.8.0' : '1.9.0');
  const dir = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'work.sessions');
  if (fault === 'directory symlink') await fs.symlink(harness.cwd, dir);
  else await fs.mkdir(dir);
  if (fault === 'record') await fs.writeFile(path.join(dir, 'active.json'), '{');
  if (['leaf symlink', 'non-file'].includes(fault)) {
    await fs.writeFile(
      path.join(dir, 'active.json'),
      JSON.stringify({
        cwd: harness.cwd,
        basename: 'chosen.jsonl',
        generation: '00000000-0000-0000-0000-000000000001',
      }),
    );
    if (fault === 'leaf symlink')
      await fs.symlink(path.join(harness.root, 'absent'), path.join(dir, 'chosen.jsonl'));
    else await fs.mkdir(path.join(dir, 'chosen.jsonl'));
  }
  if (fault === 'startup mismatch') {
    await worker.configureCommands({ startupState: { sessionFile: '/wrong.jsonl' } });
    await send('lobby', '/open work queued');
    await waitFor(
      async () => (await state('work'))?.status === 'startup failed',
      'invalid readiness',
    );
    expect((await worker.commands()).some((c) => c.type === 'prompt')).toBe(false);
  } else if (fault === 'legacy version') {
    await worker.start('work');
    await waitFor(async () => (await state('work'))?.sessionSettings, 'old settings supported');
    expect(await submitFresh((await state('work'))!.controlView)).toEqual({
      ok: false,
      error: 'unsupported',
    });
  } else {
    expect(await send('lobby', '/open work')).toMatchObject({ ok: false });
    expect(await workerStarts(path.join(harness.root, 'starts'))).toEqual([]);
  }
});

test('startup, a prompt awaiting acknowledgement, a busy turn and a pending control cannot be switched', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await fs.unlink(worker.options.TEST_RPC_GATE);
  await worker.configureCommands({ holdPrompt: true, holdControls: true });
  await send('lobby', '/open work hold run');
  expect(await submitFresh(null)).toMatchObject({
    ok: false,
    error: expect.stringContaining('/open work'),
  });
  expect((await state('work'))?.online).toBe(false);
  await fs.writeFile(worker.options.TEST_RPC_GATE, 'ready');
  await waitFor(
    async () => (await worker.commands()).some((c) => c.message === 'hold run'),
    'startup queue sent',
  );
  await waitFor(async () => (await state('work'))?.sessionSettings, 'version');
  const view = (await state('work'))!.controlView;
  expect(await submitFresh(view)).toEqual({ ok: false, error: 'busy' });
  await worker.releaseReply('prompt');
  await waitFor(async () => (await state('work'))?.status === 'thinking...', 'busy');
  await send('work', 'queued steer', view);
  await waitFor(async () => (await control('work', 'status')).ok, 'queue status');
  expect(await submitFresh(view)).toEqual({ ok: false, error: 'busy' });
  expect(await control('work', 'status')).toMatchObject({ busy: true, pending: 1 });
  await send('work', '/stop');
  await control('work', 'clearQueue');
  const compact = control('work', 'compact');
  await waitFor(
    async () => (await worker.commands()).some((c) => c.type === 'compact'),
    'compact dispatched',
  );
  expect(await submitFresh(view)).toEqual({ ok: false, error: 'pending' });
  await worker.releaseReply('compact');
  expect(await compact).toMatchObject({ ok: true });
  expect((await worker.commands()).filter((c) => c.type === 'new_session')).toEqual([]);
});

test.each(['stop before reply', 'crash after rename'])(
  '%s restarts at exactly the last commit without replay',
  async (phase) => {
    await setupBoard();
    const worker = await startControlWorker('1.9.0');
    await worker.start('work');
    await waitFor(async () => (await state('work'))?.sessionSettings, 'version');
    const original = (await worker.workerStarts())[0];
    if (phase === 'stop before reply') await worker.configureCommands({ holdNew: true });
    else await fs.writeFile(worker.options.TEST_FAIL_SELECTION_RENAME, 'crash-after');
    const pending = submitFresh((await state('work'))!.controlView).catch(() => undefined);
    await waitFor(
      async () => (await worker.commands()).some((c) => c.type === 'new_session'),
      'native dispatch',
    );
    if (phase === 'stop before reply') worker.board.child.kill('SIGTERM');
    await worker.board.closed;
    expect((await pending)?.ok).not.toBe(true);
    await waitFor(() => !alive(original.pid), 'old worker reaped');
    await harness.startBoard(worker.options);
    const offline = await state('work');
    expect(offline?.online).toBe(false);
    expect(await submitFresh(null)).toMatchObject({
      ok: false,
      error: expect.stringContaining('/open work'),
    });
    if (phase === 'crash after rename') {
      expect(await send('work', 'stale offline prompt')).toEqual({
        ok: false,
        error: 'disconnected',
      });
      expect(await worker.workerStarts()).toHaveLength(1);
    }
    // An old view must not block an explicit reopen without a prompt.
    expect(await send('lobby', '/open work', 'stale-view')).toMatchObject({
      switchTo: 'work',
      ok: true,
    });
    await waitFor(async () => (await state('work'))?.online, 'selection reopened');
    const record = path.join(path.dirname(original.session), 'work.sessions', 'active.json');
    if (phase === 'stop before reply') {
      await expect(fs.stat(record)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await worker.workerStarts()).at(-1).session).toBe(original.session);
    } else {
      const active = JSON.parse(await fs.readFile(record, 'utf8'));
      expect(offline?.generation).toBe(active.generation);
      expect((await worker.workerStarts()).at(-1).session).toBe(
        path.join(path.dirname(record), active.basename),
      );
    }
    expect((await worker.commands()).filter((c) => c.type === 'new_session')).toHaveLength(1);
    expect((await worker.commands()).filter((c) => c.type === 'prompt')).toEqual([]);
  },
);

const toolStarts = [
  { toolName: 'read', args: { path: '/private/fake-notes.txt' }, status: 'tool read' },
  { toolName: 'bash', args: { command: 'printf fixture-only' }, status: 'tool bash' },
];

test.each([...toolStarts, { toolName: undefined, args: {}, status: 'tool' }])(
  'RPC worker tool status is exactly "$status"',
  async ({ toolName, args, status }) => {
    await setupBoard();
    const worker = await startControlWorker();
    try {
      await worker.configureCommands({ toolStart: { toolName, args } });
      await worker.start('work');
      await send('work', 'hold run');
      const channel = await waitFor(async () => {
        const current = await state('work');
        return current?.status === 'tool' || current?.status.startsWith('tool ')
          ? current
          : undefined;
      }, 'worker tool start');
      expect(channel).toMatchObject({ status, busy: true });
    } finally {
      await send('work', '/kill');
    }
  },
);

test.each(toolStarts)(
  'attached Pi tool status is exactly "$status"',
  async ({ toolName, args, status }) => {
    await setupBoard();
    await harness.startBoard();
    const { command, emit } = extension();
    await command('desk');
    try {
      await emit('tool_execution_start', { toolName, args });
      expect(await state('desk')).toMatchObject({ status, busy: true });
    } finally {
      await command('detach');
    }
  },
);

const template = (name: string) => ({ source: 'prompt', name });

const skill = (name: string, path: string) => ({ source: 'skill', name, sourceInfo: { path } });

const bundled = (name: string) => ({ ...registered(name), sourceInfo: { source: 'builtin' } });

async function waitForNames(channel: string) {
  return waitFor(async () => {
    const names = (await state(channel))?.slashNames;
    return names?.length ? names : undefined;
  }, `${channel} slash names`);
}

test('worker slash discovery correlates both reply fields, projects a bounded list and caches it', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  const moreNames = Array.from({ length: 140 }, (_, i) => `cmd-${i}`);
  const builtinNames = ['llama', 'mcp', 'WorkerInfo'];
  const maxName = 'a'.repeat(64);
  await worker.configureCommands({
    hold: true,
    commands: [
      null,
      { source: 'plugin', name: 'plugin' },
      ...builtinNames.map(bundled),
      registered('skill:hidden'),
      {
        ...registered('Inspect'),
        description: 'private description',
        sourceInfo: { path: '/private' },
        content: 'private content',
      },
      ...[
        'Inspect',
        maxName,
        'Look:1',
        'Look:2',
        'Look:01',
        'Look:0',
        'a'.repeat(65),
        'Troutline',
        'troutline:2',
        'new:1',
        'RELOAD:3',
        'settings:1',
        'mcp:2',
        'llama',
        'theMe',
        'PaSte',
        'view',
        'Paste:2',
        'NEW',
        'topic',
        'sTOP',
        'Abort',
        'kill',
        'settings',
        'model',
        'tree',
        'thinking',
        'scoped-models',
        'export',
        'import',
        'share',
        'bug',
        'copy',
        'name',
        'session',
        'changelog',
        'hotkeys',
        'fork',
        'clone',
        'trust',
        'login',
        'logout',
        'compact',
        'resume',
        'RELOAD',
        'quit',
        '<tag>',
        'name\n',
        '!shell',
        'écho',
        'white space',
        'with/slash',
      ].map(registered),
      ...['Inspect', 'WorkerInfo', 'Draft', 'skill:tool', 'Look:3', 'settings'].map(template),
      skill('skill:tool', '/private/skill/SKILL.md'),
      skill('skill:hidden', '/private/skill/SKILL.md'),
      skill('skill:relative', 'SKILL.md'),
      skill('unprefixed', '/private/skill/SKILL.md'),
      skill('Skill:wrong', '/private/skill/SKILL.md'),
      ...moreNames.map(template),
    ],
  });
  const browser = await harness.fetchBoard(`${harness.url}/api/events`, {
    signal: AbortSignal.timeout(2500),
  });
  const reader = browser.body!.getReader();
  try {
    await worker.start('work');
    await waitFor(
      async () => (await worker.commands()).some((c) => c.type === 'get_commands'),
      'get_commands request',
    );
    const view = (await state('work'))!.controlView;
    expect((await state('work'))?.slashNames).toEqual([]);
    expect(await send('work', '/wrongReply', view)).toEqual({
      ok: false,
      error: 'slash-unavailable',
    });
    await worker.releaseReply('commands-reply');
    const expected = [
      'Inspect',
      maxName,
      'Look:1',
      'Look:2',
      'theMe',
      'Draft',
      'skill:tool',
      ...moreNames.slice(0, 121),
    ];
    expect(await waitForNames('work')).toEqual(expected);
    for (const name of builtinNames) {
      expect(await send('work', '/' + name, view)).toEqual({
        ok: false,
        error: 'slash-unavailable',
      });
    }
    const before = await messages('work');
    for (const text of ['/PaStE', '/VIEW plain']) {
      expect(await send('work', text, view)).toEqual({ ok: false, error: 'browser-only' });
    }
    expect(await messages('work')).toEqual(before);
    expect(await send('work', '/help')).toEqual({ ok: true });
    const help = ((await messages('work')) as { text: string }[]).at(-1)!.text;
    expect(help).toMatch(/\/paste\s+Paste from scrollback/);
    expect(help).toMatch(/\/view plain\|default\s+Show literal chat text/);
    let frames = '';
    const decoder = new TextDecoder();
    while (!frames.includes('"slashNames":["Inspect"')) {
      const part = await reader.read();
      expect(part.done).toBe(false);
      frames += decoder.decode(part.value, { stream: true });
    }
    const hiddenMetadata =
      /wrongReply|private (?:description|content)|\/private\/skill|"sourceInfo"|cmd-121/;
    expect(frames).not.toMatch(hiddenMetadata);
    expect(JSON.stringify(await harness.request('/api/channels'))).not.toMatch(hiddenMetadata);
    expect(await control('work', 'status')).toMatchObject({ ok: true });
    expect((await worker.commands()).filter((c) => c.type === 'get_commands')).toEqual([
      { id: expect.stringMatching(/^troutline-control-/), type: 'get_commands' },
    ]);
  } finally {
    await reader.cancel();
    await send('work', '/kill');
  }
});

test.each([{ unsupported: true }, { commands: { name: 'broken reply' } }])(
  'unavailable discovery (%j) leaves plain prompts working and does not retry',
  async (config) => {
    await setupBoard();
    const worker = await startControlWorker();
    await worker.configureCommands(config);
    await worker.start('work');
    try {
      await waitFor(
        async () => (await worker.commands()).some((c) => c.type === 'get_commands'),
        'initial discovery',
      );
      await send('work', 'plain prompt');
      await waitFor(
        async () =>
          JSON.stringify(await messages('work')).includes('fixture received: plain prompt'),
        'plain prompt after discovery failed',
      );
      expect(await state('work')).toMatchObject({ slashNames: [], status: 'idle' });
      expect(await send('work', '/broken', (await state('work'))!.controlView)).toEqual({
        ok: false,
        error: 'slash-unavailable',
      });
      expect(startupAndActions(await worker.commands(), 'get_session_stats')).toEqual([
        'get_state',
        'get_commands',
        'prompt',
      ]);
      expect(JSON.stringify(await messages('work'))).not.toMatch(
        /private discovery error|broken reply/,
      );
    } finally {
      await send('work', '/kill');
    }
  },
);

test.each(['temporary-failure', 'timeout'])(
  'discovers on the ready wire before the version check finishes; recovers from %s',
  async (firstProbe) => {
    await setupBoard();
    const worker = await startControlWorker(
      undefined,
      [firstProbe, 'ok'],
      firstProbe === 'timeout',
    );
    try {
      await worker.configureCommands({ commands: [registered('Inspect')] });
      await worker.start('work');
      const view = (await state('work'))!.controlView;
      const first = await waitFor(async () => (await worker.probeStarts())[0], 'version probe');
      const discovery = await waitFor(
        async () => (await worker.commands()).find(({ type }) => type === 'get_commands'),
        'ready worker get_commands while version check is held',
        1_500,
      );
      expect(discovery).toEqual({
        type: 'get_commands',
        id: expect.stringMatching(/^troutline-control-/),
      });
      expect(alive(first.pid)).toBe(true);
      expect((await worker.trace()).filter(({ type }) => type === 'probe-finish')).toEqual([]);
      // A later round trip confirms the earlier registry reply was processed before the denials.
      expect(await control('work', 'status')).toMatchObject({ ok: true });
      await expectUnverifiedWorker(worker, view);

      if (firstProbe === 'temporary-failure') await worker.releaseReply('probe-1');
      const second = await waitFor(
        async () => (await worker.probeStarts())[1],
        'one version retry',
      );
      expect(alive(first.pid)).toBe(false);
      expect(alive(second.pid)).toBe(true);
      await expectUnverifiedWorker(worker, view);

      const feed = await harness.fetchBoard(`${harness.url}/api/events`, {
        signal: AbortSignal.timeout(1_500),
      });
      const reader = feed.body!.getReader();
      try {
        await worker.releaseReply('probe-2');
        const decoder = new TextDecoder();
        let frames = '';
        while (!frames.includes('"slashNames":["Inspect"')) {
          const part = await reader.read();
          expect(part.done).toBe(false);
          frames += decoder.decode(part.value, { stream: true });
        }
      } finally {
        await reader.cancel();
      }
      expect(await state('work')).toMatchObject({ sessionSettings: true, controlView: view });
      expect(await send('work', '/Inspect', view)).toEqual({ ok: true });
      expect(await send('work', '/model known/model', view)).toEqual({ ok: true });
      expect(await send('work', '/thinking high', view)).toEqual({ ok: true, level: 'high' });
      expect(
        startupAndActions(
          await worker.commands(),
          'get_session_stats',
          'get_available_thinking_levels',
        ),
      ).toEqual([
        'get_state',
        'get_commands',
        'get_commands',
        'prompt',
        'set_model',
        'set_thinking_level',
      ]);
      expect(await worker.probeStarts()).toHaveLength(2);
      const probe = { cwd: first.cwd, args: ['--version'] };
      expect(first).toMatchObject(probe);
      expect(second).toMatchObject(probe);
      expect(await worker.workerStarts()).toEqual([
        expect.objectContaining({
          cwd: first.cwd,
          session: path.join(harness.env.PI_TROUTLINE_DIR, 'channels', 'work.pi.jsonl'),
        }),
      ]);
      const log = JSON.stringify(await messages('work'));
      expect(log).toContain(firstProbe === 'timeout' ? 'timeout' : 'temporary failure');
      expect(log).toContain('Retrying once');
      expect(log).not.toMatch(/fixture private|\/private\/probe|--session|probe-secret/);
    } finally {
      await send('work', '/kill');
      await worker.reap();
    }
  },
  10_000,
);

test.each(['before', 'during'])(
  'does not verify a running legacy worker after its launcher changes %s the retry',
  async (timing) => {
    await setupBoard();
    const worker = await startControlWorker(timing === 'before' ? '0.84.4' : '1.8.0', [
      'temporary-failure',
      'ok',
    ]);
    try {
      await worker.configureCommands({ commands: [registered('Inspect')], legacy: true });
      await worker.start('work');
      const view = (await state('work'))!.controlView;
      expect(await control('work', 'status')).toMatchObject({ ok: true });
      const first = await waitFor(
        async () => (await worker.probeStarts())[0],
        'first version probe',
      );
      let held = first;
      if (timing === 'during') {
        await worker.releaseReply('probe-1');
        held = await waitFor(async () => (await worker.probeStarts())[1], 'held version retry');
      }
      expect(alive(held.pid)).toBe(true);
      const replacement = `${worker.exe}.new`;
      await fs.writeFile(
        replacement,
        `#!/bin/sh\nTEST_RPC_VERSION=1.8.0 exec '${process.execPath}' '${fixture}' "$@"\n`,
        { mode: 0o755 },
      );
      await fs.rename(replacement, worker.exe);
      await worker.releaseReply('probe-2');
      await worker.releaseReply('probe-1');
      await waitFor(() => !alive(held.pid), 'released probe exit');
      await waitFor(
        async () =>
          JSON.stringify(await messages('work')).includes(
            'launch files changed or could not be verified',
          ),
        'retry rejected after the launcher changed',
      );
      expect(await state('work')).toMatchObject({ controlView: view, online: true });
      await expectUnverifiedWorker(worker, view);
      expect(await worker.probeStarts()).toHaveLength(timing === 'before' ? 1 : 2);
      expect(await worker.workerStarts()).toHaveLength(1);
    } finally {
      await send('work', '/kill');
      await worker.reap();
    }
  },
);

async function expectUnverifiedWorker(
  worker: Awaited<ReturnType<typeof startControlWorker>>,
  view: string | null,
) {
  expect(await state('work')).toMatchObject({ slashNames: [], sessionSettings: false });
  for (const text of ['/Inspect', '/thinking high', '/model known/model']) {
    expect(await send('work', text, view)).toEqual({ ok: false, error: 'slash-unavailable' });
  }
  expect(await control('work', 'thinking', { level: 'high' })).toEqual({
    ok: false,
    error: 'unsupported',
  });
  expect(await control('work', 'model', { provider: 'known', modelId: 'model' })).toEqual({
    ok: false,
    error: 'unsupported',
  });
  const commands = (await worker.commands()).map(({ type }) => type);
  expect(commands).toContain('get_commands');
  expect(
    commands.filter((type) => ['prompt', 'set_model', 'set_thinking_level'].includes(type)),
  ).toEqual([]);
}

test.each([
  { version: '0.84.4', probes: ['ok'] },
  { version: 'unknown', probes: ['ok'] },
  { version: '1.8.0', probes: ['failed'] },
  { version: '1.8.0', probes: ['temporary-failure', 'temporary-failure'] },
])(
  'a worker that cannot verify $version ($probes) still discovers but cannot dispatch',
  async ({ version, probes }) => {
    await setupBoard();
    const worker = await startControlWorker(version, probes);
    try {
      await worker.configureCommands({ commands: [registered('Inspect')], legacy: true });
      await worker.start('work');
      expect(await control('work', 'status')).toMatchObject({ ok: true });
      for (let attempt = 1; attempt <= probes.length; attempt++) {
        const { pid } = await waitFor(
          async () => (await worker.probeStarts())[attempt - 1],
          'version probe',
        );
        await worker.releaseReply(`probe-${attempt}`);
        await waitFor(() => !alive(pid), 'version probe exit');
      }
      await delay(500); // More than the retry delay, including for an exhausted retry.
      expect(await worker.probeStarts()).toHaveLength(probes.length);
      const { controlView } = (await state('work'))!;
      await expectUnverifiedWorker(worker, controlView);
      await send('work', 'plain prompt');
      await waitFor(
        async () =>
          JSON.stringify(await messages('work')).includes('fixture received: plain prompt'),
        'unverified worker still receives plain prompts',
      );
      expect(
        startupAndActions(
          await worker.commands(),
          'get_session_stats',
          'get_available_thinking_levels',
        ),
      ).toEqual(['get_state', 'get_commands', 'prompt']);
    } finally {
      await send('work', '/kill');
      await worker.reap();
    }
  },
);

test.each([0, 1])(
  'disconnect during version probe (after %s retries) cannot verify a replacement',
  async (retries) => {
    await setupBoard();
    const worker = await startControlWorker(undefined, [
      ...(retries ? ['temporary-failure'] : []),
      'timeout',
      'ok',
    ]);
    try {
      await worker.configureCommands({
        commands: ['Inspect', 'Old'].map(registered),
        exitOnAbort: true,
      });
      await worker.start('work');
      const oldView = (await state('work'))!.controlView;
      if (retries) await worker.releaseReply('probe-1');
      const original = await waitFor(
        async () => (await worker.probeStarts())[retries],
        'held version probe',
      );
      expect(await control('work', 'status')).toMatchObject({ ok: true });
      expect(alive(original.pid)).toBe(true);
      await send('work', '/stop');
      await waitFor(async () => (await state('work'))?.status === 'offline', 'worker disconnect');
      await waitFor(() => !alive(original.pid), 'probe canceled on disconnect', 1_000);
      expect(await state('work')).toMatchObject({ slashNames: [], controlView: null });
      await worker.configureCommands({ commands: ['Inspect', 'Fresh'].map(registered) });
      await worker.start('work');
      const newView = (await state('work'))!.controlView;
      expect(newView).not.toBe(oldView);
      expect(await state('work')).toMatchObject({ slashNames: [], sessionSettings: false });
      await worker.releaseReply(`probe-${retries + 2}`);
      expect(await waitForNames('work')).toEqual(['Inspect', 'Fresh']);
      expect(await send('work', '/Inspect', oldView)).toEqual({ ok: false, error: 'disconnected' });
      expect(await send('work', '/Old', newView)).toEqual({
        ok: false,
        error: 'slash-unavailable',
      });
      expect(await send('work', '/Fresh', newView)).toEqual({ ok: true });
      await delay(500);
      expect(await worker.probeStarts()).toHaveLength(retries + 2);
      expect(await worker.workerStarts()).toHaveLength(2);
      expect(
        (await worker.commands())
          .filter(({ type }) => type === 'prompt')
          .map(({ message }) => message),
      ).toEqual(['/Fresh']);
    } finally {
      await send('work', '/kill');
      await worker.reap();
    }
  },
);

test.each([
  {
    config: { commands: [registered('Other'), template('Inspect')] },
    expected: ['Other', 'Inspect'],
  },
  {
    config: { commands: [bundled('Inspect'), registered('Other'), template('Inspect')] },
    expected: ['Other'],
  },
  {
    config: { commands: [registered('Other'), template('inspect')] },
    expected: ['Other', 'inspect'],
  },
  { config: { commands: { name: 'broken reply' } }, expected: [] },
  { config: { unsupported: true }, expected: [] },
])(
  'slash send replaces the cached names and rejects a name that fails recheck: %j',
  async ({ config, expected }) => {
    await setupBoard();
    const worker = await startControlWorker();
    await worker.configureCommands({ commands: [registered('Inspect')] });
    await worker.start('work');
    try {
      expect(await waitForNames('work')).toEqual(['Inspect']);
      const view = (await state('work'))!.controlView;
      await worker.configureCommands(config);
      expect(await send('work', '/Inspect', view)).toEqual({
        ok: false,
        error: 'slash-unavailable',
      });
      expect((await state('work'))?.slashNames).toEqual(expected);
      expect(await send('work', '/NoSuchCommand', view)).toEqual({
        ok: false,
        error: 'slash-unavailable',
      });
      expect(
        (await worker.commands())
          .map(({ type }) => type)
          .filter((type) => type !== 'get_session_stats'),
      ).toEqual(['get_state', 'get_commands', 'get_commands']);
    } finally {
      await send('work', '/kill');
    }
  },
);

test('slash send checks the compact lock again after waiting for fresh names', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  const commands = [registered('Inspect')];
  await worker.configureCommands({ commands });
  await worker.start('work');
  try {
    await waitForNames('work');
    await worker.configureCommands({ commands, hold: true, holdControls: true });
    const slash = send('work', '/Inspect', (await state('work'))!.controlView);
    await waitFor(
      async () => (await worker.commands()).filter((c) => c.type === 'get_commands').length === 2,
      'slash recheck awaiting a reply',
    );
    const compact = control('work', 'compact');
    await waitFor(
      async () => (await worker.commands()).some((c) => c.type === 'compact'),
      'compact dispatched',
    );
    await worker.releaseReply('commands-reply');
    expect(await slash).toEqual({ ok: false, error: 'pending' });
    await worker.releaseReply('compact');
    expect(await compact).toEqual({ ok: true });
    expect((await worker.commands()).some((c) => c.type === 'prompt')).toBe(false);
  } finally {
    await send('work', '/kill');
  }
});

test('slash send invokes only the exact worker name, preserves args and never queues a slash while busy', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.2.0');
  await worker.configureCommands({
    commands: [
      'Inspect',
      'Refused',
      'Unexpected',
      'stop',
      'abort',
      'theme',
      'topic',
      'kill',
      'new',
    ].map(registered),
    holdControls: true,
  });
  await worker.start('work');
  try {
    expect(await waitForNames('work')).toEqual(['Inspect', 'Refused', 'Unexpected', 'theme']);
    const view = (await state('work'))!.controlView;
    expect(await send('work', '/Inspect')).toEqual({ ok: false, error: 'disconnected' });
    await send('work', 'hold run');
    await waitFor(async () => (await state('work'))?.status === 'thinking...', 'worker busy');
    const unknown = { ok: false, error: 'slash-unavailable' };
    for (const text of [
      '/inspect',
      '/Inspect-extra',
      '/mIRC stop',
      '/mirc:2',
      '/troutline stop',
      '/troutline:2',
      '/skill:test',
    ]) {
      expect(await send('work', text, view)).toEqual(unknown);
    }
    expect(await send('work', '/ReLoAd', view)).toEqual({ ok: false, error: 'unsupported' });
    for (const text of ['!printf nope', '   !!printf nope', '/Inspect !{printf nope}']) {
      expect(await send('work', text, view)).toEqual({ ok: false, error: 'shell-command' });
    }
    expect(await send('work', '/Inspect ' + 'x'.repeat(8192), view)).toEqual({
      ok: false,
      error: 'slash-length',
    });
    expect(await send('work', '\t/Inspect\u00a0 one\t  two  ', view)).toEqual({ ok: true });
    expect(await send('work', '/Refused', view)).toEqual({ ok: false, error: 'failed' });
    expect(await send('work', '/Unexpected', view)).toEqual({ ok: false, error: 'failed' });
    expect(await control('work', 'status')).toMatchObject({ ok: true, busy: true, pending: 0 });
    expect(await send('work', '/theme', view)).toEqual({ ok: true });
    expect(await send('work', '/ToPiC   worker topic')).toEqual({ ok: true });
    expect(await state('work')).toMatchObject({ topic: 'worker topic' });
    expect(await send('work', '/OPEN work')).toEqual({ ok: true, switchTo: 'work' });
    await send('work', '/ABort');
    await waitFor(async () => (await state('work'))?.status === 'idle', 'board abort');
    for (const [action, type] of [
      ['model', 'set_model'],
      ['compact', 'compact'],
    ] as const) {
      const pending = control(
        'work',
        action,
        action === 'model' ? { provider: 'p', modelId: 'm' } : {},
      );
      await waitFor(
        async () => (await worker.commands()).some((c) => c.type === type),
        `${action} sent`,
      );
      expect(await send('work', '/Inspect blocked', view)).toEqual({ ok: false, error: 'pending' });
      await worker.releaseReply(action);
      expect(await pending).toEqual({ ok: true });
    }
    const wire = await worker.commands();
    expect(wire.filter(({ type }) => type === 'get_commands')).toHaveLength(5);
    expect(wire.filter(({ type }) => type === 'abort')).toHaveLength(1);
    expect(wire.filter(({ type }) => type === 'prompt')).toEqual([
      {
        id: expect.stringMatching(/^troutline-send-/),
        type: 'prompt',
        message: 'hold run',
        streamingBehavior: 'steer',
      },
      ...['/Inspect  one\t  two  ', '/Refused', '/Unexpected', '/theme'].map((message) => ({
        id: expect.stringMatching(/^troutline-control-/),
        type: 'prompt',
        message,
      })),
    ]);
    expect(JSON.stringify(await messages('work'))).not.toMatch(
      /private slash error|\/Inspect|\/Refused|\/Unexpected|\/theme|Switched theme/,
    );
  } finally {
    expect(await send('work', '/KiLl')).toEqual({ ok: true, switchTo: 'lobby' });
  }
});

test('prompt and skill slash use native prompt dispositions and an exact readable skill path', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  const skillPath = path.join(harness.root, 'SKILL.md');
  const stalePath = path.join(harness.root, 'missing', 'SKILL.md');
  await fs.writeFile(skillPath, 'Harmless fixture');
  const commands = [
    registered('Echo:1'),
    registered('Shadowed'),
    template('Shadowed'),
    template('Draft'),
    template('Handled'),
    template('Queued'),
    skill('skill:Example', skillPath),
  ];
  await worker.configureCommands({
    commands,
    dispositions: { Handled: 'handled', Queued: 'queued' },
  });
  await worker.start('work');
  try {
    expect(await waitForNames('work')).toEqual([
      'Echo:1',
      'Shadowed',
      'Draft',
      'Handled',
      'Queued',
      'skill:Example',
    ]);
    const view = (await state('work'))!.controlView;
    const unavailable = { ok: false, error: 'slash-unavailable' };
    expect(await send('work', '/draft', view)).toEqual(unavailable);
    expect(await send('work', '/skill:example', view)).toEqual(unavailable);
    expect(await send('work', '/skill:Example !{printf nope}', view)).toEqual({
      ok: false,
      error: 'shell-command',
    });
    expect(await send('work', '/Echo:1', view)).toEqual({ ok: true });
    expect(await send('work', '/Shadowed', view)).toEqual({ ok: true });
    expect(await send('work', '/Draft\t "quoted args"\t  end  ', view)).toEqual({
      ok: true,
      disposition: 'started',
    });
    expect(await send('work', '/Handled', view)).toEqual({ ok: true });
    expect(await send('work', '/Queued', view)).toEqual({ ok: false, error: 'failed' });
    expect(await send('work', '/skill:Example\u00a0  original  ', view)).toEqual({
      ok: true,
      disposition: 'started',
    });

    // Check the fresh path even when the browser name and its kind did not change.
    await worker.configureCommands({
      commands: [...commands.slice(0, -1), skill('skill:Example', stalePath)],
    });
    expect(await send('work', '/skill:Example', view)).toEqual({ ok: false, error: 'slash-skill' });
    await worker.configureCommands({ commands });
    if (process.getuid?.()) {
      await fs.chmod(skillPath, 0o000);
      expect(await send('work', '/skill:Example', view)).toEqual({
        ok: false,
        error: 'slash-skill',
      });
    }
    await fs.rm(skillPath);
    expect(await send('work', '/skill:Example', view)).toEqual({ ok: false, error: 'slash-skill' });
    await fs.mkdir(skillPath);
    expect(await send('work', '/skill:Example', view)).toEqual({ ok: false, error: 'slash-skill' });
    expect((await worker.commands()).filter(({ type }) => type === 'prompt')).toEqual(
      [
        '/Echo:1',
        '/Shadowed',
        '/Draft  "quoted args"\t  end  ',
        '/Handled',
        '/Queued',
        '/skill:Example   original  ',
      ].map((message) => ({
        id: expect.stringMatching(/^troutline-control-/),
        type: 'prompt',
        message,
      })),
    );
    expect(JSON.stringify(await messages('work'))).not.toMatch(
      /\/Draft|\/skill:Example|Harmless fixture|SKILL\.md/,
    );
  } finally {
    await send('work', '/kill');
  }
});

test('prompt forms reject known runs, maintenance and pending work without granting queue permission', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  const commands = [template('Draft')];
  await worker.configureCommands({ commands });
  await worker.start('work');
  try {
    await waitForNames('work');
    const view = (await state('work'))!.controlView;
    const busy = { ok: false, error: 'busy' };
    await send('work', 'hold run');
    await waitFor(async () => (await state('work'))?.status === 'thinking...', 'busy worker');
    expect(await send('work', '/Draft', view)).toEqual(busy);
    await send('work', '/stop');
    await waitFor(async () => (await state('work'))?.status === 'idle', 'aborted worker');
    for (const config of [{ stateBusy: true }, { compacting: true }, { pending: 1 }]) {
      await worker.configureCommands({ commands, ...config });
      expect(await send('work', '/Draft', view)).toEqual(busy);
    }
    await worker.configureCommands({ commands, holdState: true });
    const checking = send('work', '/Draft', view);
    await waitFor(
      async () => (await worker.commands()).filter(({ type }) => type === 'get_state').length === 5,
      'prompt waiting on idle check',
    );
    await send('work', 'hold run');
    await waitFor(
      async () => (await state('work'))?.status === 'thinking...',
      'worker busy after idle snapshot',
    );
    await worker.releaseReply('state-reply');
    expect(await checking).toEqual(busy);
    await send('work', '/stop');
    await waitFor(async () => (await state('work'))?.status === 'idle', 'aborted worker');
    await worker.configureCommands({ commands, busyOnPrompt: true });
    expect(await send('work', '/Draft raced', view)).toEqual({ ok: false, error: 'failed' });
    expect((await worker.commands()).filter(({ message }) => message?.startsWith('/'))).toEqual([
      { id: expect.stringMatching(/^troutline-control-/), type: 'prompt', message: '/Draft raced' },
    ]);
  } finally {
    await send('work', '/kill');
  }
});

test('a template removed during the idle check is never sent as literal input', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  await worker.configureCommands({ commands: [template('Draft')], holdState: true });
  await worker.start('work');
  try {
    expect(await waitForNames('work')).toEqual(['Draft']);
    const view = (await state('work'))!.controlView;
    const checking = send('work', '/Draft harmless', view);
    await waitFor(
      async () =>
        (await worker.commands()).some(
          ({ type, id }) => type === 'get_state' && id !== 'troutline-ready',
        ),
      'template waiting on idle check',
    );
    await worker.configureCommands({ commands: [], holdState: true });
    await worker.releaseReply('state-reply');
    expect(await checking).toEqual({ ok: false, error: 'slash-unavailable' });
    expect((await state('work'))?.slashNames).toEqual([]);
    expect((await worker.commands()).some(({ type }) => type === 'prompt')).toBe(false);
  } finally {
    await send('work', '/kill');
  }
});

test('an older registry reply cannot restore a command removed by a newer lookup', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  await worker.configureCommands({ commands: [registered('Inspect')] });
  await worker.start('work');
  try {
    await waitForNames('work');
    const view = (await state('work'))!.controlView;
    await worker.configureCommands({ hold: true, commands: [registered('Inspect')] });
    const older = send('work', '/Inspect', view);
    await waitFor(
      async () =>
        (await worker.commands()).filter(({ type }) => type === 'get_commands').length === 2,
      'older lookup pending',
    );
    await worker.configureCommands({ commands: [registered('Fresh')] });
    const unavailable = { ok: false, error: 'slash-unavailable' };
    expect(await send('work', '/Inspect', view)).toEqual(unavailable);
    await worker.releaseReply('commands-reply');
    expect(await older).toEqual(unavailable);
    expect((await state('work'))?.slashNames).toEqual(['Fresh']);
    expect((await worker.commands()).some(({ type }) => type === 'prompt')).toBe(false);
  } finally {
    await send('work', '/kill');
  }
});

test('worker exit clears its names, slash does not restart it, and a replacement needs its own view', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  const commands = ['Inspect', 'Old'].map(registered);
  await worker.configureCommands({ commands });
  await worker.start('work');
  try {
    expect(await waitForNames('work')).toEqual(['Inspect', 'Old']);
    const oldView = (await state('work'))!.controlView;
    await worker.configureCommands({ commands, hold: true, exitOnAbort: true });
    const leaving = send('work', '/Inspect', oldView);
    await waitFor(
      async () => (await worker.commands()).filter((c) => c.type === 'get_commands').length === 2,
      'recheck pending before exit',
    );
    await send('work', '/STOP');
    await waitFor(async () => (await state('work'))?.status === 'offline', 'worker exit');
    expect(await leaving).toEqual({ ok: false, error: 'disconnected' });
    expect(await state('work')).toMatchObject({ slashNames: [], controlView: null });
    expect(await messages('work')).toContainEqual(
      expect.objectContaining({
        kind: 'system',
        text: 'work disconnected: exit 0. Send a message to restart it.',
      }),
    );
    expect(await startupFailures('work')).toEqual([]);
    expect(await send('work', '/Inspect', oldView)).toEqual({
      ok: false,
      error: 'slash-unavailable',
    });
    expect(await send('work', '/compact', oldView)).toEqual({ ok: false, error: 'offline' });
    expect(await send('work', '/name Lost session', oldView)).toEqual({
      ok: false,
      error: 'offline',
    });
    expect(await state('work')).toMatchObject({ status: 'offline' });
    expect(
      (await worker.commands())
        .map(({ type }) => type)
        .filter((type) => type !== 'get_session_stats'),
    ).toEqual(['get_state', 'get_commands', 'get_commands', 'abort']);
    await worker.configureCommands({ commands: ['Inspect', 'Fresh'].map(registered) });
    await worker.start('work');
    expect(await waitForNames('work')).toEqual(['Inspect', 'Fresh']);
    const newView = (await state('work'))!.controlView;
    expect(newView).not.toBe(oldView);
    expect(await send('work', '/Inspect', oldView)).toEqual({ ok: false, error: 'disconnected' });
    expect(await send('work', '/Old', newView)).toEqual({ ok: false, error: 'slash-unavailable' });
    expect(await send('work', '/Fresh', newView)).toEqual({ ok: true });
    expect(
      (await worker.commands())
        .filter(({ type }) => type === 'prompt')
        .map(({ message }) => message),
    ).toEqual(['/Fresh']);
  } finally {
    await send('work', '/kill');
  }
});

test('attached terminals receive board stop and plain prompts, but not worker slash or shell input', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  await worker.configureCommands({ commands: [registered('Inspect')] });
  await worker.start('work');
  await waitForNames('work');
  const terminal = extension();
  await terminal.command('desk');
  try {
    const view = (await state('desk'))!.controlView;
    expect(await state('desk')).toMatchObject({ slashNames: [], sessionSettings: true });
    for (const text of ['/Inspect', '/settings', '/tree', '/scoped-models']) {
      expect(await send('desk', text, view)).toEqual({ ok: false, error: 'slash-unavailable' });
    }
    const model = { provider: 'known', id: 'model' };
    terminal.find.mockReturnValue(model);
    terminal.setModel.mockResolvedValue(true);
    for (const text of ['/model', '/thinking'])
      expect(await send('desk', text, view)).toEqual({ ok: false, error: 'settings-worker' });
    expect(terminal.find).not.toHaveBeenCalled();
    expect(terminal.setThinkingLevel).not.toHaveBeenCalled();
    expect(await send('desk', '/model known/model', (await state('work'))!.controlView)).toEqual({
      ok: false,
      error: 'disconnected',
    });
    expect(await send('desk', '/model known/model', view)).toEqual({ ok: true });
    expect(terminal.find).toHaveBeenCalledExactlyOnceWith('known', 'model');
    expect(terminal.setModel).toHaveBeenCalledExactlyOnceWith(model);
    expect(await send('desk', '/thinking high', view)).toEqual({ ok: true, level: 'off' });
    expect(terminal.setThinkingLevel).toHaveBeenCalledExactlyOnceWith('high');
    expect(terminal.sendUserMessage).not.toHaveBeenCalled();
    expect(await send('desk', '/troutline stop', (await state('work'))!.controlView)).toEqual({
      ok: false,
      error: 'slash-unavailable',
    });
    expect(await send('desk', '!!cmd', view)).toEqual({ ok: false, error: 'shell-command' });
    await terminal.emit('agent_start');
    await send('desk', '/AbOrT');
    await waitFor(() => terminal.abort.mock.calls.length, 'board abort in terminal');
    expect(terminal.sendUserMessage).not.toHaveBeenCalled();
    await send('desk', 'ordinary prompt');
    await waitFor(() => terminal.sendUserMessage.mock.calls.length, 'ordinary terminal prompt');
    expect(terminal.sendUserMessage.mock.calls[0]![0]).toBe('ordinary prompt');
    expect((await worker.commands()).some((c) => c.type === 'prompt' || c.type === 'abort')).toBe(
      false,
    );
  } finally {
    await terminal.command('detach');
    await send('work', '/kill');
  }
});

test('explicit worker setting aliases validate args and share the control lock and view', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.2.0');
  await worker.configureCommands({
    holdControls: true,
    commands: [
      registered('model:1'),
      template('thinking'),
      registered('CoMpAcT'),
      template('nAmE'),
      registered('compact:1'),
      registered('name:2'),
      registered('Inspect'),
    ],
  });
  await worker.start('work');
  try {
    expect(await waitForNames('work')).toEqual(['Inspect']);
    const view = (await state('work'))!.controlView;
    for (const text of [
      '/model unqualified',
      '/model known/',
      '/model known/model extra',
      '/thinking HIGH',
      '/thinking unsupported',
      '/CoMpAcT',
    ]) {
      expect(await send('work', text, view), text).toEqual({ ok: false, error: 'slash-usage' });
    }
    for (const text of [
      '/model:1',
      '/MODEL',
      '/Thinking',
      '/MODEL known/model',
      '/nAmE Old session',
      '/compact:1',
      '/name:2 Old session',
      '/settings',
      '/tree',
      '/scoped-models',
    ]) {
      expect(await send('work', text, view), text).toEqual({
        ok: false,
        error: 'slash-unavailable',
      });
    }
    expect(await send('work', '/thinking high', 'stale')).toEqual({
      ok: false,
      error: 'disconnected',
    });
    const model = send('work', '/model\tknown/vendor/model:tag ', view);
    await waitFor(
      async () => (await worker.commands()).some(({ type }) => type === 'set_model'),
      'model alias dispatched',
    );
    expect(await control('work', 'status')).toEqual({ ok: false, error: 'pending' });
    expect(await send('work', '/thinking high', view)).toEqual({ ok: false, error: 'pending' });
    await worker.releaseReply('model');
    expect(await model).toEqual({ ok: true });
    expect(await send('work', '/model known/refused', view)).toEqual({
      ok: false,
      error: 'failed',
    });
    expect(await send('work', '/thinking max', view)).toEqual({ ok: true, level: 'high' });
    const wire = await worker.commands();
    expect(wire.filter(({ type }) => type === 'set_model')).toEqual([
      { id: expect.any(String), type: 'set_model', provider: 'known', modelId: 'vendor/model:tag' },
      { id: expect.any(String), type: 'set_model', provider: 'known', modelId: 'refused' },
    ]);
    expect(wire.filter(({ type }) => type === 'set_thinking_level')).toEqual([
      { id: expect.any(String), type: 'set_thinking_level', level: 'max' },
    ]);
    expect(wire.some(({ type }) => type === 'prompt')).toBe(false);
    expect(JSON.stringify(await messages('work'))).not.toMatch(
      /\/model|\/thinking|hidden\.invalid/,
    );
  } finally {
    await send('work', '/kill');
  }
});

test('worker compact and name aliases use typed RPC even without settings support', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.1.0');
  await worker.configureCommands({ unsupportedStats: true });
  await worker.start('work');
  try {
    const { controlView: view, generation, sessionSettings, readout } = (await state('work'))!;
    expect(readout).toEqual({ provider: 'hidden-provider', modelId: 'hidden-model', level: 'off' });
    expect(sessionSettings).toBe(false);
    for (const text of ['/model', '/thinking'])
      expect((await pickSettings({ channel: 'work', text, view, generation })).data).toEqual({
        ok: false,
        error: 'unsupported',
      });
    for (const text of [
      '/compact instructions',
      '/compact !{ignored}',
      '/name',
      '/name \t ',
      '/name two\nlines',
      `/name ${'x'.repeat(121)}`,
    ]) {
      expect(await send('work', text, view)).toEqual({ ok: false, error: 'slash-usage' });
    }
    expect(await send('work', '/compact', 'stale')).toEqual({ ok: false, error: 'disconnected' });
    expect(await send('work', '/name No view')).toEqual({ ok: false, error: 'disconnected' });
    for (const config of [{ stateBusy: true }, { pending: 1 }, { compacting: true }]) {
      await worker.configureCommands(config);
      expect(await send('work', '/compact', view)).toEqual({ ok: false, error: 'busy' });
    }
    await worker.configureCommands({ stateBusy: true });
    expect(await send('work', '  /name\tPrivate new name  ', view)).toEqual({ ok: true });
    await worker.configureCommands({ holdControls: true });
    const compact = send('work', ' \t/compact \t ', view);
    await waitFor(
      async () => (await worker.commands()).some(({ type }) => type === 'compact'),
      'compact alias dispatched',
    );
    expect(await send('work', '/name Not applied', view)).toEqual({ ok: false, error: 'pending' });
    expect(await send('work', '/compact', view)).toEqual({ ok: false, error: 'pending' });
    await worker.releaseReply('compact');
    expect(await compact).toEqual({ ok: true });

    expect(
      (await worker.commands()).filter(
        ({ type }) => !['get_state', 'get_commands', 'get_session_stats'].includes(type),
      ),
    ).toEqual([
      {
        type: 'set_session_name',
        name: 'Private new name',
        id: expect.stringMatching(/^troutline-control-/),
      },
      { type: 'compact', id: expect.stringMatching(/^troutline-control-/) },
    ]);
    expect(JSON.stringify(await messages('work'))).not.toMatch(
      /\/name|\/compact|Private new name|private prior name|private compaction/,
    );
  } finally {
    await send('work', '/kill');
  }
});

test('settings offers are read-only, projected, and bound to the worker, conversation, action and current model', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  await worker.configureCommands({ commands: [registered('Inspect')] });
  await worker.start('work');
  await worker.start('other');
  await waitForNames('work');
  await waitForNames('other');
  const fence = async (channel: string) => {
    const { controlView: view, generation } = (await state(channel))!;
    return { channel, view, generation };
  };
  const work = await fence('work');
  const request = async (text: string, extra = {}) =>
    (await pickSettings({ ...work, text, ...extra })).data;
  const availableModels = [
    {
      provider: 'other',
      id: 'vendor/model:tag',
      name: '<raw>',
      apiKey: 'private-token',
      baseUrl: 'https://hidden.invalid',
    },
    { provider: 'hidden-provider', id: 'hidden-model' },
    { provider: 'other', id: 'vendor/model:tag' },
    { provider: 'unsafe', id: '<img>' },
  ];
  await worker.configureCommands({ availableModels });
  const history = await messages('work');
  const file = (await worker.workerStarts())[0].session;
  const sessionBefore = await fs.readFile(file, 'utf8').catch((err) => {
    if (err.code !== 'ENOENT') throw err;
  });
  const from = (await worker.commands()).length;
  const model = await request('/model');
  expect(model).toEqual({
    ok: true,
    choices: [
      {
        value: expect.stringMatching(/^[\da-f-]{36}$/),
        label: 'other/vendor/model:tag',
        current: false,
      },
      {
        value: expect.stringMatching(/^[\da-f-]{36}$/),
        label: 'hidden-provider/hidden-model',
        current: true,
      },
    ],
  });
  const thinking = await request('/thinking');
  expect(thinking).toEqual({
    ok: true,
    choices: [
      { value: expect.stringMatching(/^[\da-f-]{36}$/), label: 'off', current: true },
      { value: expect.stringMatching(/^[\da-f-]{36}$/), label: 'high', current: false },
    ],
  });
  expect(await messages('work')).toEqual(history);
  expect(
    await fs.readFile(file, 'utf8').catch((err) => {
      if (err.code !== 'ENOENT') throw err;
    }),
  ).toBe(sessionBefore);
  expect((await worker.commands()).slice(from).map(({ type }) => type)).toEqual([
    'get_state',
    'get_available_models',
    'get_state',
    'get_available_thinking_levels',
  ]);
  const modelChoice = model.choices![0]!.value;
  const high = thinking.choices![1]!.value;
  const foreign = { ...work, text: '/model', choice: modelChoice };
  for (const options of [
    { headers: { 'Content-Type': 'application/json', Origin: 'http://not-the-board.invalid' } },
    { headers: { 'Content-Type': 'text/plain', Origin: harness.url } },
  ]) {
    expect((await pickSettings(foreign, options)).status).toBe(
      options.headers.Origin === harness.url ? 415 : 403,
    );
  }
  for (const override of [
    { view: undefined },
    { view: 'stale' },
    { generation: undefined },
    { generation: 'stale' },
    await fence('other'),
  ])
    expect(await request('/model', { ...override, choice: modelChoice })).toEqual({
      ok: false,
      error: 'stale',
    });
  expect(await request('/model', { choice: high })).toEqual({ ok: false, error: 'stale' });
  const replaced = (await request('/model')).choices![0]!.value;
  expect(await request('/model', { choice: modelChoice })).toEqual({ ok: false, error: 'stale' });
  await worker.configureCommands({ availableModels, stateBusy: true });
  expect(await request('/model', { choice: replaced })).toEqual({ ok: false, error: 'busy' });
  expect(await request('/thinking', { choice: high })).toEqual({ ok: true, level: 'high' });
  expect(await request('/thinking', { choice: high })).toEqual({ ok: false, error: 'stale' });
  await worker.configureCommands({
    availableModels,
    availableLevels: ['off'],
    noThinkingEvent: true,
  });
  expect(
    await request('/model', { choice: replaced, provider: 'injected', modelId: 'wrong' }),
  ).toEqual({ ok: true });
  await waitFor(
    async () => (await state('work'))?.readout?.level === 'off',
    'effective model clamp',
  );
  expect(await state('work')).toMatchObject({
    readout: { provider: 'other', modelId: 'vendor/model:tag', level: 'off' },
  });
  const off = (await request('/thinking')).choices![0]!.value;
  const removed = (await request('/model')).choices![0]!.value;
  await worker.configureCommands({ availableModels: [] });
  expect(await request('/model', { choice: removed })).toEqual({ ok: false, error: 'failed' });
  expect(await request('/model', { choice: removed })).toEqual({ ok: false, error: 'stale' });
  await worker.configureCommands({});
  const recent = (await request('/model')).choices![0]!.value;
  expect(await send('work', '/model explicit/next', work.view)).toEqual({ ok: true });
  expect(await send('work', '/model other/vendor/model:tag', work.view)).toEqual({ ok: true });
  expect([
    await request('/thinking', { choice: off }),
    await request('/model', { choice: recent }),
  ]).toEqual([
    { ok: false, error: 'stale' },
    { ok: false, error: 'stale' },
  ]);
  const beforeSwitch = (await request('/thinking')).choices![0]!.value;
  expect(await request('/new')).toMatchObject({ ok: true, generation: expect.any(String) });
  expect(await request('/thinking', { choice: beforeSwitch })).toEqual({
    ok: false,
    error: 'stale',
  });
  expect(await request('/thinking', { ...(await fence('work')), choice: beforeSwitch })).toEqual({
    ok: false,
    error: 'stale',
  });
  expect(
    (await worker.commands()).filter(({ type }) =>
      ['prompt', 'set_thinking_level', 'set_model'].includes(type),
    ),
  ).toEqual([
    { id: expect.any(String), type: 'set_thinking_level', level: 'high' },
    { id: expect.any(String), type: 'set_model', provider: 'other', modelId: 'vendor/model:tag' },
    { id: expect.any(String), type: 'set_model', provider: 'other', modelId: 'vendor/model:tag' },
    { id: expect.any(String), type: 'set_model', provider: 'explicit', modelId: 'next' },
    { id: expect.any(String), type: 'set_model', provider: 'other', modelId: 'vendor/model:tag' },
  ]);
});

test('settings pickers reject unavailable, malformed, busy and empty listings without a mutation', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.2.0');
  await worker.start('work');
  await waitFor(async () => (await state('work'))?.sessionSettings, 'settings support');
  const { controlView: view, generation } = (await state('work'))!;
  const request = async (text: string, extra = {}) =>
    (await pickSettings({ channel: 'work', text, view, generation, ...extra })).data;
  const high = (await request('/thinking')).choices![1]!.value;
  await worker.configureCommands({ availableLevels: ['off'] });
  expect(await request('/thinking', { choice: high })).toEqual({ ok: false, error: 'stale' });
  const reads = (await worker.commands()).filter(
    ({ type }) => type === 'get_available_thinking_levels',
  ).length;
  await worker.configureCommands({ holdLevels: 'check-choice' });
  const pending = request('/thinking', { choice: high });
  await waitFor(
    async () =>
      (await worker.commands()).filter(({ type }) => type === 'get_available_thinking_levels')
        .length > reads,
    'checking levels before selection',
  );
  await worker.configureCommands({
    preState: { model: { provider: 'changed', id: 'while-checking' } },
  });
  await worker.releaseReply('check-choice');
  expect(await pending).toEqual({ ok: false, error: 'stale' });
  for (const [configuration, text, error] of [
    [{ availableModels: [] }, '/model', 'settings-empty'],
    [{ availableLevels: [] }, '/thinking', 'settings-empty'],
    [{ availableLevels: ['invalid'] }, '/thinking', 'settings-read'],
    [{ rejectModels: true }, '/model', 'settings-read'],
    [{ noModel: true }, '/thinking', 'settings-read'],
    [{ preState: { sessionId: 'different session' } }, '/model', 'settings-read'],
    [{ pending: 1 }, '/model', 'busy'],
  ] as const) {
    await worker.configureCommands(configuration);
    expect(await request(text)).toEqual({ ok: false, error });
  }
  expect((await worker.commands()).every(({ type }) => type.startsWith('get_'))).toBe(true);
  process.kill((await worker.workerStarts())[0].pid, 'SIGTERM');
  await waitFor(async () => (await state('work'))?.online === false, 'worker offline');
  expect(await request('/model')).toEqual({ ok: false, error: 'offline' });
});

test('a shared settings selection cannot write after losing its primary during preflight', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.9.0');
  const room = await enroll(worker, 'work');
  await waitFor(
    async () => (await sharedRoom('work')).members.every((m) => m.sessionSettings),
    'settings support',
  );
  const primary = room.members.find((m) => m.id === room.defaultMemberId)!;
  const body = {
    channel: room.name,
    ...fenced(room, 'work'),
    view: primary.controlView,
    generation: primary.generation,
    text: '/thinking',
  };
  const choice = (await pickSettings(body)).data.choices![1]!.value;
  await worker.configureCommands({ holdLevels: 'held-primary-levels' });
  const pending = pickSettings({ ...body, choice });
  await waitFor(
    async () =>
      (await worker.commands()).filter(({ type }) => type === 'get_available_thinking_levels')
        .length === 2,
    'primary selection waiting for allowed levels',
  );
  expect(await roomSend(room, '/kill --nick work', 'work')).toEqual({ ok: true });
  expect((await pending).data).toEqual({ ok: false, error: 'stale' });
  expect((await worker.commands()).every(({ type }) => type.startsWith('get_'))).toBe(true);
});

test('worker controls route prompt modes, project counts, and never echo raw model, history or provider data', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  await worker.start('work');
  try {
    expect(await control('work', 'steer', { text: 'idle prompt' })).toEqual({
      ok: true,
      disposition: 'started',
    });
    await send('work', 'hold run');
    await waitFor(async () => (await state('work'))?.status === 'thinking...', 'fixture busy');
    await send('work', 'normal still steers');
    expect(
      await control('work', 'steer', { text: 'explicit steer', streamingBehavior: 'followUp' }),
    ).toEqual({ ok: true, disposition: 'queued' });
    expect(await control('work', 'followUp', { text: 'explicit follow-up' })).toEqual({
      ok: true,
      disposition: 'queued',
    });
    expect(await control('work', 'status')).toEqual({
      ok: true,
      busy: true,
      compacting: false,
      pending: 3,
      messages: 9,
      toolCalls: 3,
      tokens: 42,
      level: 'off',
      levels: ['off', 'high'],
    });
    expect(await control('work', 'compact')).toEqual({ ok: false, error: 'busy' });
    const { controlView: view, generation } = (await state('work'))!;
    const clear = (overrides = {}) =>
      harness.request('/api/send', {
        channel: 'work',
        text: '/clearqueue',
        view,
        generation,
        ...overrides,
      });
    for (const overrides of [
      { view: 'old view' },
      { view: undefined },
      { generation: 'old generation' },
      { generation: undefined },
    ])
      expect(await clear(overrides)).toEqual({ ok: false, error: 'disconnected' });
    expect(await clear()).toEqual({ ok: true, steering: 2, followUp: 1 });
    expect((await state('work'))?.status).toBe('thinking...');
    await send('work', '/stop');
    await waitFor(async () => (await state('work'))?.status === 'idle', 'abort settles');
    expect(await control('work', 'rename', { name: '  New name  ' })).toEqual({ ok: true });
    expect(await control('work', 'thinking', { level: 'max' })).toEqual({
      ok: true,
      level: 'high',
    });
    expect(await control('work', 'model', { provider: 'known', modelId: 'owner/model' })).toEqual({
      ok: true,
    });
    expect(await control('work', 'model', { provider: 'known', modelId: 'refused' })).toEqual({
      ok: false,
      error: 'failed',
    });
    expect(await control('work', 'compact', { customInstructions: 'should not be sent' })).toEqual({
      ok: true,
    });
    for (const action of [
      'get_messages',
      'get_available_models',
      'bash',
      'switch_session',
      'set_auto_retry',
    ]) {
      expect(await control('work', action)).toEqual({ ok: false, error: 'invalid' });
    }
    for (const text of ['/private-command', '!shell', 'inline !{command}']) {
      expect(await control('work', 'followUp', { text })).toEqual({ ok: false, error: 'invalid' });
      await send('lobby', `/open unsafe ${text}`);
    }
    expect(await state('unsafe')).toBeUndefined();
    expect(JSON.stringify(await messages('work'))).not.toMatch(
      /private (?:provider|prior|compaction|wrong)|hidden\.invalid|New name/,
    );
    const wire = await worker.commands();
    expect(
      wire
        .filter((command) => command.type === 'prompt')
        .map(({ message, streamingBehavior }) => [message, streamingBehavior]),
    ).toEqual([
      ['idle prompt', 'steer'],
      ['hold run', 'steer'],
      ['normal still steers', 'steer'],
      ['explicit steer', 'steer'],
      ['explicit follow-up', 'followUp'],
    ]);
    expect(wire.filter(({ type }) => type === 'clear_queue')).toHaveLength(1);
    expect(wire).toContainEqual({
      type: 'compact',
      id: expect.stringMatching(/^troutline-control-/),
    });
    expect(wire).toContainEqual({
      type: 'set_session_name',
      name: 'New name',
      id: expect.stringMatching(/^troutline-control-/),
    });
    expect(
      wire.map(({ id }) => id).filter((id) => id?.startsWith('troutline-control-')),
    ).toHaveLength(
      new Set(wire.map(({ id }) => id).filter((id) => id?.startsWith('troutline-control-'))).size,
    );
  } finally {
    await send('work', '/kill');
  }
});

test('browser close leaves a dispatched worker follow-up pending and echoes it once on acceptance', async () => {
  await setupBoard();
  const worker = await startControlWorker();
  await worker.start('one');
  await worker.start('two');
  try {
    const text = 'held follow-up';
    await send('one', 'hold run');
    const browser = new AbortController();
    const pending = control('one', 'followUp', { text }, browser.signal).catch((err) => err);
    await waitFor(
      async () => (await worker.commands()).some((c) => c.message === text),
      'follow-up dispatched',
    );
    browser.abort();
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(await control('two', 'status')).toMatchObject({ ok: true });
    expect(await control('one', 'status')).toEqual({ ok: false, error: 'pending' });
    expect(await chatEchoes('one', text)).toHaveLength(0);
    await worker.releaseReply();
    await waitFor(async () => (await chatEchoes('one', text)).length, 'accepted follow-up echo');
    expect(await control('one', 'status')).toMatchObject({ ok: true, pending: 1 });
    expect(await chatEchoes('one', text)).toHaveLength(1);
    expect(await chatEchoes('two', text)).toHaveLength(0);
    expect((await worker.commands()).filter((c) => c.message === text)).toHaveLength(1);
  } finally {
    await send('one', '/kill');
    await send('two', '/kill');
  }
});

test('settings mutations are withheld on older workers; the follow-up deadline releases the lock without echoing a late reply', async () => {
  await setupBoard();
  const worker = await startControlWorker('1.1.0', undefined, false, startClockedBoard);
  await worker.start('one');
  await worker.start('two');
  try {
    const view = (await state('one'))!.controlView;
    expect(await control('lobby', 'status')).toEqual({ ok: false, error: 'channel' });
    expect(await control('two', 'status', { view })).toEqual({ ok: false, error: 'disconnected' });
    expect(await control('one', 'thinking', { level: 'high' })).toEqual({
      ok: false,
      error: 'unsupported',
    });
    expect(await control('one', 'model', { provider: 'known', modelId: 'model' })).toEqual({
      ok: false,
      error: 'unsupported',
    });
    const text = 'held follow-up';
    await send('one', 'hold run');
    expect(await control('one', 'status')).toMatchObject({ ok: true, busy: true });
    const pending = control('one', 'followUp', { text }, AbortSignal.timeout(15_000));
    await waitFor(
      async () => (await worker.commands()).some((c) => c.type === 'prompt' && c.message === text),
      'held follow-up on the wire',
    );
    await tickBoard(10999);
    expect(await control('one', 'status')).toEqual({ ok: false, error: 'pending' });
    await tickBoard(1);
    expect(await pending).toEqual({
      ok: false,
      error: 'timeout',
    });
    await worker.releaseReply();
    expect(await control('one', 'status')).toMatchObject({ ok: true, pending: 1 });
    expect(await chatEchoes('one', text)).toHaveLength(0);
    expect((await worker.commands()).map((c) => c.type)).not.toContain('set_model');
    expect((await worker.commands()).map((c) => c.type)).not.toContain('set_thinking_level');
    await send('one', '/kill');
    await worker.start('one');
    expect(await control('one', 'status', { view })).toEqual({ ok: false, error: 'disconnected' });
  } finally {
    await send('one', '/kill');
    await send('two', '/kill');
  }
}, 20_000);

test('attached controls recheck the selected stream and use the extension API, with no attached stats or session names', async () => {
  await setupBoard();
  await harness.startBoard();
  const terminal = extension();
  const guardedFetch = harness.fetchBoard;
  let failHead = false;
  const fetch = vi.spyOn(harness, 'fetchBoard').mockImplementation(async (...args) => {
    if (failHead && args[1]?.method === 'HEAD' && new URL(args[0]).searchParams.has('controlId'))
      throw new Error('HEAD unavailable');
    return guardedFetch(...args);
  });
  vi.stubGlobal('fetch', fetch);
  try {
    await terminal.command('desk');
    expect(await control('desk', 'status')).toEqual({ ok: true, busy: false, level: 'off' });
    expect(await control('desk', 'clearQueue')).toEqual({ ok: false, error: 'mode' });
    expect(await control('desk', 'steer', { text: 'idle' })).toEqual({ ok: false, error: 'idle' });
    expect(terminal.sendUserMessage).not.toHaveBeenCalled();
    terminal.isIdle.mockReturnValue(false);
    for (const action of ['steer', 'followUp']) {
      expect(await control('desk', action, { text: 'queued via API' })).toEqual({
        ok: true,
        disposition: 'submitted',
      });
      expect(terminal.sendUserMessage).toHaveBeenLastCalledWith('queued via API', {
        deliverAs: action,
        expandPromptTemplates: false,
      });
    }
    expect(await control('desk', 'compact')).toEqual({ ok: false, error: 'busy' });
    expect(terminal.compact).not.toHaveBeenCalled();
    terminal.isIdle.mockReturnValue(true);
    terminal.getThinkingLevel.mockReturnValue('high');
    expect(await control('desk', 'thinking', { level: 'max' })).toEqual({
      ok: true,
      level: 'high',
    });
    expect(terminal.setThinkingLevel).toHaveBeenCalledWith('max');
    failHead = true;
    expect(await control('desk', 'rename', { name: 'not written' })).toEqual({
      ok: false,
      error: 'unverified',
    });
    expect(terminal.setSessionName).not.toHaveBeenCalled();
    failHead = false;
    expect(await control('desk', 'rename', { name: 'New name' })).toEqual({ ok: true });
    expect(terminal.setSessionName).toHaveBeenCalledWith('New name');
    const model = { provider: 'known', id: 'model', baseUrl: 'https://hidden.invalid' };
    terminal.find.mockReturnValue(model);
    terminal.setModel.mockResolvedValue(true);
    expect(await control('desk', 'model', { provider: 'known', modelId: 'model' })).toEqual({
      ok: true,
    });
    expect(terminal.find).toHaveBeenCalledExactlyOnceWith('known', 'model');
    expect(terminal.setModel).toHaveBeenCalledExactlyOnceWith(model);
    const compact = control('desk', 'compact', { customInstructions: 'never sent' });
    const options = await waitFor(
      () => terminal.compact.mock.calls[0]?.[0],
      'compaction requested',
    );
    expect(options.customInstructions).toBeUndefined();
    await terminal.emit('session_before_compact', { reason: 'manual' });
    await waitFor(
      async () => (await state('desk'))?.status === 'compacting',
      'manual compaction starts',
    );
    const blocked = 'browser send during compaction';
    await send('desk', blocked);
    await send('desk', '/stop');
    await waitFor(() => terminal.abort.mock.calls.length, 'stop is not blocked by compaction');
    expect(terminal.sendUserMessage.mock.calls.some(([text]) => text === blocked)).toBe(false);
    expect(await chatEchoes('desk', blocked)).toHaveLength(0);
    expect((await state('desk'))?.queuedPromptIds).toBeUndefined();
    await terminal.emit('session_compact_failed', { reason: 'manual', aborted: false });
    options.onError(new Error('private provider error'));
    expect(await compact).toEqual({ ok: false, error: 'failed' });
    await waitFor(async () => (await state('desk'))?.status === 'idle', 'manual compaction fails');
    const success = control('desk', 'compact');
    const finished = await waitFor(
      () => terminal.compact.mock.calls[1]?.[0],
      'second compaction requested',
    );
    finished.onComplete({ summary: 'private summary', firstKeptEntryId: 'entry', tokensBefore: 5 });
    expect(await success).toEqual({ ok: true });
    expect(JSON.stringify(await messages('desk'))).not.toMatch(/New name|private|hidden\.invalid/);
  } finally {
    await terminal.command('detach');
  }
  expect(await control('desk', 'status')).toEqual({ ok: false, error: 'offline' });
});

test('attached compact and name aliases use the selected terminal controls, not messages', async () => {
  await setupBoard();
  await harness.startBoard();
  const terminal = extension();
  await terminal.command('desk');
  const view = (await state('desk'))!.controlView;
  try {
    expect(await send('desk', '/name', view)).toEqual({ ok: false, error: 'slash-usage' });
    expect(await send('desk', '/compact instructions', view)).toEqual({
      ok: false,
      error: 'slash-usage',
    });
    terminal.isIdle.mockReturnValue(false);
    expect(await send('desk', '/compact', view)).toEqual({ ok: false, error: 'busy' });
    expect(await send('desk', '/name   Private terminal name  ', view)).toEqual({ ok: true });
    expect(terminal.setSessionName).toHaveBeenCalledExactlyOnceWith('Private terminal name');
    terminal.isIdle.mockReturnValue(true);
    terminal.hasPendingMessages.mockReturnValue(true);
    expect(await send('desk', '/compact', view)).toEqual({ ok: false, error: 'busy' });
    expect(terminal.compact).not.toHaveBeenCalled();
    terminal.hasPendingMessages.mockReturnValue(false);
    const compact = send('desk', '/compact', view);
    const options = await waitFor(() => terminal.compact.mock.calls[0]?.[0], 'terminal compacts');
    expect(options.customInstructions).toBeUndefined();
    await terminal.emit('session_before_compact', { reason: 'manual' });
    await waitFor(
      async () => (await state('desk'))?.status === 'compacting',
      'terminal compaction state',
    );
    expect(await send('desk', '/name Not applied', view)).toEqual({ ok: false, error: 'pending' });
    expect(await send('desk', 'Draft stays in the browser', view)).toEqual({
      ok: false,
      error: 'pending',
    });
    expect(JSON.stringify(await messages('desk'))).not.toContain('Prompt not sent');
    await terminal.emit('session_compact', { reason: 'manual' });
    options.onComplete({ summary: 'private summary', firstKeptEntryId: 'entry', tokensBefore: 5 });
    expect(await compact).toEqual({ ok: true });
    await waitFor(async () => (await state('desk'))?.status === 'idle', 'manual compaction ends');

    await terminal.emit('agent_start');
    await terminal.emit('message_update', {
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'text_delta', delta: 'Finishing the turn.' },
    });
    expect((await state('desk'))?.status).toBe('writing response...');
    const answer = { role: 'assistant', content: [{ type: 'text', text: 'Finishing the turn.' }] };
    await terminal.emit('message_end', { message: answer });
    await terminal.emit('agent_end', { messages: [answer] });
    await terminal.emit('session_before_compact', { reason: 'threshold' });
    await waitFor(
      async () => (await state('desk'))?.status === 'compacting',
      'automatic compaction state after agent_end',
    );
    await terminal.emit('session_compact', { reason: 'threshold' });
    await waitFor(
      async () => (await state('desk'))?.status === 'busy',
      'ended writing phase does not return before settlement',
    );
    await terminal.emit('agent_settled');
    expect((await state('desk'))?.status).toBe('idle');
    expect(terminal.sendUserMessage).not.toHaveBeenCalled();
    expect(JSON.stringify(await messages('desk'))).not.toMatch(/\/name|\/compact|private/i);
  } finally {
    await terminal.command('detach');
  }
  expect(await send('desk', '/compact', view)).toEqual({ ok: false, error: 'offline' });
  expect(await send('desk', '/name No owner', view)).toEqual({ ok: false, error: 'offline' });
});

test('attach controls require capability and accept replies only from the selected owner and expected action', async () => {
  await setupBoard();
  await harness.startBoard();
  async function attach(channel: string, controls?: number, sessionSettings = true) {
    const owner = (await harness.request('/api/attach', {
      channel,
      controls,
      sessionSettings,
    })) as {
      channel: string;
      attachmentId: string;
    };
    const stream = await harness.fetchBoard(
      `${harness.url}/api/events?${new URLSearchParams(owner)}`,
    );
    const reader = stream.body!.getReader();
    return { owner, reader };
  }
  const legacy = await attach('legacy');
  const terminal = await attach('desk', 1, false);
  try {
    expect(await control('legacy', 'rename', { name: 'not allowed' })).toEqual({
      ok: false,
      error: 'legacy',
    });
    const legacyState = (await state('legacy'))!;
    expect(legacyState.sessionSettings).toBe(false);
    for (const text of ['/compact', '/name Not allowed']) {
      expect(await send('legacy', text, legacyState.controlView)).toEqual({
        ok: false,
        error: 'legacy',
      });
    }
    expect(await send('legacy', '/thinking high', legacyState.controlView)).toEqual({
      ok: false,
      error: 'slash-unavailable',
    });
    const view = (await state('desk'))!.controlView;
    async function nextId() {
      let frames = '';
      while (!/event: session-control\ndata:.*\n\n/.test(frames)) {
        const part = await terminal.reader.read();
        expect(part.done).toBe(false);
        frames += new TextDecoder().decode(part.value);
      }
      const { id } = JSON.parse(frames.match(/event: session-control\ndata: (.*)\n/)![1]!);
      expect(id).toMatch(/^troutline-control-/);
      return id;
    }
    const request = control('desk', 'status');
    const id = await nextId();
    const answer = (owner: object, action: string, result: object, replyId = id) =>
      harness.fetchBoard(`${harness.url}/api/control-result`, {
        method: 'POST',
        body: JSON.stringify({ ...owner, id: replyId, action, result }),
      });
    const result = {
      ok: true,
      busy: false,
      level: 'off',
      name: 'private',
      model: { secret: true },
    };
    const wrongOwner = await answer({ ...legacy.owner, channel: 'desk' }, 'status', result);
    expect(wrongOwner.status).toBe(409);
    await wrongOwner.body?.cancel();
    const wrongAction = await answer(terminal.owner, 'compact', result);
    expect(wrongAction.status).toBe(409);
    await wrongAction.body?.cancel();
    const badShape = await answer(terminal.owner, 'status', { ...result, level: 'private' });
    expect(badShape.status).toBe(409);
    await badShape.body?.cancel();
    const valid = await answer(terminal.owner, 'status', result);
    expect(valid.status).toBe(200);
    await valid.body?.cancel();
    expect(await request).toEqual({ ok: true, busy: false, level: 'off' });
    const duplicate = await answer(terminal.owner, 'status', result);
    expect(duplicate.status).toBe(409);
    await duplicate.body?.cancel();
    expect(JSON.stringify(await messages('desk'))).not.toContain('private');

    const text = 'terminal follow-up';
    const browser = new AbortController();
    const submitted = control('desk', 'followUp', { text }, browser.signal).catch((err) => err);
    const promptId = await nextId();
    browser.abort();
    expect(await submitted).toMatchObject({ name: 'AbortError' });
    const selected = await harness.fetchBoard(
      `${harness.url}/api/events?${new URLSearchParams({ ...terminal.owner, controlId: promptId })}`,
      { method: 'HEAD' },
    );
    expect(selected.status).toBe(200);
    expect(await control('desk', 'status')).toEqual({ ok: false, error: 'pending' });
    const accepted = await answer(
      terminal.owner,
      'followUp',
      { ok: true, disposition: 'submitted' },
      promptId,
    );
    expect(accepted.status).toBe(200);
    await accepted.body?.cancel();
    expect(await chatEchoes('desk', text)).toHaveLength(1);
    expect(await chatEchoes('legacy', text)).toHaveLength(0);

    const leaving = send('desk', '/name Pending name', view);
    const oldId = await nextId();
    await harness.request('/api/detach', terminal.owner);
    expect(await leaving).toEqual({ ok: false, error: 'disconnected' });
    const replacement = await attach('desk', 1, false);
    try {
      expect(await send('desk', '/name Stale name', view)).toEqual({
        ok: false,
        error: 'disconnected',
      });
      const late = await answer(replacement.owner, 'rename', { ok: true }, oldId);
      expect(late.status).toBe(409);
      await late.body?.cancel();
    } finally {
      await replacement.reader.cancel();
    }
  } finally {
    await terminal.reader.cancel();
    await legacy.reader.cancel();
  }
});
