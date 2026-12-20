import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  chatEchoes,
  control,
  emitMemberEvents,
  harness,
  send,
  setupBoard,
  startControlWorker,
  state,
  tickBoard,
} from './board-fixture.ts';
import { waitFor } from './harness.mjs';

async function start(name: string) {
  await setupBoard();
  const file = path.join(process.env['TEST_QUEUE_EVIDENCE'] ?? harness.root, `${name}.jsonl`);
  await fs.writeFile(file, '', { flag: 'wx' });
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    harness.startBoard({
      ...options,
      TEST_RPC_TRAFFIC: file,
      TEST_RPC_UI: '1',
      TEST_RPC_DEADLINE_CLOCK: '1',
    }),
  );
  await worker.start('work');
  const [{ pid }] = await worker.workerStarts();
  const frames = async () =>
    (await fs.readFile(file, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line).record);
  const written = async () =>
    (await worker.commands()).filter((r) => ['prompt', 'steer', 'follow_up'].includes(r.type));
  const nextState = (offset: number) =>
    waitFor(
      async () => (await frames()).slice(offset).find((r) => r.type === 'get_state'),
      'fresh state request',
    );
  const response = (id: string, command = 'get_state') =>
    waitFor(
      async () =>
        (await frames()).find(
          (r) =>
            r.type === 'response' && r.command === command && r.id === id && r.success === true,
        ),
      'exact response',
    );
  const idle = async (id: string) => {
    const { data } = await response('troutline-ready');
    expect((await response(id)).data).toMatchObject({
      sessionId: data.sessionId,
      sessionFile: data.sessionFile,
      isStreaming: false,
      isCompacting: false,
      pendingMessageCount: 0,
    });
  };
  return {
    worker,
    frames,
    written,
    nextState,
    response,
    idle,
    publish: (...events: object[]) => emitMemberEvents(pid, ...events),
  };
}

test('B is already written when A rejects; B alone settles and one held Return drains', async () => {
  const { worker, frames, written, idle, nextState } = await start('prepare');
  await worker.configureCommands({
    preparationRace: true,
    holdControls: true,
    handlePrompt: 'held',
  });
  await send('work', 'A');
  expect(await control('work', 'status')).toMatchObject({ busy: true });
  const before = (await frames()).length;
  await send('work', 'B');
  const [a, b] = await waitFor(async () => {
    const w = await written();
    return w.length === 2 && w;
  }, 'both written');
  expect((await frames()).slice(before).filter((r) => r.type === 'get_state')).toEqual([]);
  await worker.releaseReply('reject-A');
  await waitFor(
    async () =>
      (await frames()).some((r) => r.command === 'prompt' && r.id === a.id && r.success === false),
    'A rejected',
  );
  await worker.releaseReply('admit-B');
  await waitFor(
    async () => (await chatEchoes('work', 'fixture received: B', 'work')).length,
    'B ran',
  );
  const runtime = await frames();
  expect(
    runtime
      .filter((r) => r.type === 'agent_start' || r.type === 'agent_settled')
      .map((r) => r.type),
  ).toEqual(['agent_start', 'agent_settled']);
  const accepted = runtime.findIndex((r) => r.id === b.id && r.data?.disposition === 'started');
  expect(accepted).toBeGreaterThan(runtime.findIndex((r) => r.id === a.id && r.success === false));
  expect(accepted).toBeLessThan(runtime.findIndex((r) => r.type === 'agent_start'));
  const compact = control('work', 'compact');
  await waitFor(
    async () => (await state('work'))?.status === 'compacting',
    'manual compact admitted',
  );
  expect(await send('work', 'held')).toMatchObject({ disposition: 'queued' });
  const compactId = (await worker.commands()).find((r) => r.type === 'compact').id;
  await worker.releaseReply('compact');
  expect(await compact).toEqual({ ok: true });
  await waitFor(async () => !(await state('work'))?.queuedPromptIds, 'held receipt');
  const all = await frames();
  const check = await nextState(
    all.findIndex((r) => r.command === 'compact' && r.id === compactId) + 1,
  );
  await idle(check.id);
  expect(all.findIndex((r) => r.command === 'get_state' && r.id === check.id)).toBeLessThan(
    all.findIndex((r) => r.message === 'held'),
  );
  expect((await written()).map((r) => r.message)).toEqual(['A', 'B', 'held']);
});

test('a paused stdout delivers compact start, end and its exact receipt together after the browser deadline', async () => {
  const { worker, frames, written, response, nextState, idle } = await start('paused');
  const view = (await state('work'))!.controlView;
  await worker.configureCommands({ pauseCompactOutput: true, handlePrompt: 'held' });
  const compact = control('work', 'compact');
  const wire = await waitFor(
    async () => (await worker.commands()).find((r) => r.type === 'compact'),
    'compact written',
  );
  expect((await response(wire.id, 'compact')).data.tokensBefore).toBe(123); // In the child's corked stdout, not at the board.
  expect(await send('work', 'held')).toEqual({ ok: true, disposition: 'queued' });
  await tickBoard(180000);
  expect(await compact).toEqual({ ok: false, error: 'timeout' });
  expect((await state('work'))?.queuedPromptIds).toHaveLength(1);
  expect(await written()).toEqual([]);
  await worker.configureCommands({ holdState: true, handlePrompt: 'held' });
  const offset = (await frames()).length;
  await worker.releaseReply('stdout');
  const fresh = await nextState(offset);
  expect(await written()).toEqual([]);
  await worker.releaseReply('state-reply');
  await idle(fresh.id);
  await waitFor(async () => !(await state('work'))?.queuedPromptIds, 'exact held receipt');
  expect((await state('work'))?.controlView).toBe(view);
  expect((await written()).map((r) => r.message)).toEqual(['held']);
});

test('ordinary busy Returns reach Pi before any of their acknowledgements, including during run retry', async () => {
  const { worker, publish, frames, written } = await start('burst');
  await send('work', 'hold run');
  await waitFor(async () => (await state('work'))?.status === 'thinking...', 'running');
  await publish(
    { type: 'agent_end', willRetry: true },
    { type: 'auto_retry_start', attempt: 1, maxAttempts: 1, delayMs: 100, errorMessage: 'retry' },
  );
  await worker.configureCommands({ holdQueuedReceipts: true });
  const texts = Array.from({ length: 24 }, (_, i) => `Return ${i}`);
  const posts = [];
  for (const [i, text] of texts.entries()) {
    posts.push(
      harness
        .fetchBoard(harness.url + '/api/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            channel: 'work',
            text,
            submissionId: i.toString(16).padStart(32, '0'),
          }),
          signal: AbortSignal.timeout(7000),
        })
        .then((r) => r.json()),
    );
    // Observe only the stdin write. All HTTP requests still await native acceptance.
    await waitFor(async () => (await written()).length === i + 2, 'Return reached stdin');
  }
  const follow = control('work', 'followUp', { text: 'afterwards' });
  const writes: { message: string; streamingBehavior: string; id: string }[] = await waitFor(
    async () => {
      const w = (await written()).slice(1);
      return w.length === 25 && w;
    },
    'busy burst reached stdin',
  );
  expect(writes.map((w) => w.message)).toEqual([...texts, 'afterwards']);
  expect(writes.map((w) => w.streamingBehavior)).toEqual([...texts.map(() => 'steer'), 'followUp']);
  const ids = new Set(writes.map((w) => w.id));
  expect(ids.size).toBe(25);
  expect((await frames()).filter((r) => ids.has(r.id) && r.type === 'response')).toEqual([]);
  await worker.releaseReply('queued-acks');
  for (const receipt of await Promise.all(posts))
    expect(receipt).toMatchObject({ ok: true, promptAccepted: true });
  expect(await follow).toMatchObject({ ok: true, disposition: 'queued' });
  expect(await control('work', 'clearQueue')).toEqual({ ok: true, steering: 24, followUp: 1 });
});

test('compact end and idle cannot stand in for a late compact reply, nor can a crossed drain snapshot release text', async () => {
  const { worker, publish, nextState, frames, written, idle, response } =
    await start('late-compact');
  await worker.configureCommands({
    holdControls: true,
    holdCompactReceipt: true,
    handlePrompt: 'held',
  });
  const compact = control('work', 'compact');
  await waitFor(async () => (await state('work'))?.status === 'compacting', 'manual compact');
  const command = (await worker.commands()).find((r) => r.type === 'compact');
  await send('work', 'held');
  await worker.releaseReply('compact');
  await waitFor(async () => (await state('work'))?.status === 'idle', 'compaction ended');
  await publish({
    type: 'response',
    command: 'compact',
    id: command.id + '-wrong',
    success: true,
    data: { tokensBefore: 2 },
  });
  await tickBoard(180000);
  expect(await compact).toEqual({ ok: false, error: 'timeout' });
  expect(await control('work', 'status')).toMatchObject({ ok: true, busy: false, pending: 0 });
  expect(await written()).toEqual([]);
  await worker.configureCommands({ holdState: true, handlePrompt: 'held' });
  const offset = (await frames()).length;
  await worker.releaseReply('compact-reply');
  const old = await nextState(offset);
  expect((await response(command.id, 'compact')).data.tokensBefore).toBe(123);
  await worker.configureCommands({ pending: 1, handlePrompt: 'held' });
  await publish(
    { type: 'queue_update', steering: ['newer'], followUp: [] },
    {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'queue observed' }] },
    },
  );
  await waitFor(
    async () => (await chatEchoes('work', 'queue observed', 'work')).length,
    'queue event parsed',
  );
  const changed = (await frames()).length;
  await worker.releaseReply('state-reply');
  await idle(old.id);
  expect((await response((await nextState(changed)).id)).data.pendingMessageCount).toBe(1);
  expect(await written()).toEqual([]);
  const empty = (await frames()).length;
  await worker.configureCommands({ handlePrompt: 'held' });
  await publish({ type: 'queue_update', steering: [], followUp: [] });
  await idle((await nextState(empty)).id);
  await waitFor(async () => !(await state('work'))?.queuedPromptIds, 'late held receipt');
  expect((await written()).map((r) => r.message)).toEqual(['held']);
});
