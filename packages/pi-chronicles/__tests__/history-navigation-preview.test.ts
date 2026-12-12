import { expect, it } from 'vitest';
import { readHistoricalContext } from '../extensions/chronicles/memory/history-navigation.js';

const sourceId = 'synthetic-source';
const rows = Array.from({ length: 41 }, (_, i) => ({
  sourceId,
  entryId: `row-${i}`,
  parentId: i === 0 ? null : `row-${i - 1}`,
  line: i + 2,
}));
const anchor = { sourceId, entryId: 'row-20' };

function archive(beforePreview: (signal?: AbortSignal) => Promise<void>) {
  const readIds: string[] = [];
  const request: Parameters<typeof readHistoricalContext>[0] = async (op, args, signal) => {
    if (op === 'search') {
      const hits = rows.filter(
        (row) =>
          row.parentId !== null &&
          args['query'] === `data.parentId:${JSON.stringify(row.parentId)}`,
      );
      return { hits, total: hits.length };
    }
    const index = rows.findIndex((row) => row.entryId === args['entryId']);
    if (op !== 'read' || args['sourceId'] !== sourceId || index < 0)
      throw new Error(`Unexpected archive request: ${op} ${JSON.stringify(args)}`);
    const entry = rows[index]!;
    readIds.push(entry.entryId);
    const before = args['ancestors'];
    if (before === undefined) await beforePreview(signal);
    const raw = JSON.stringify(entry);
    return {
      entry,
      raw,
      rawEncoding: 'utf8',
      totalRawBytes: Buffer.byteLength(raw),
      rawOffset: 0,
      ancestors: typeof before === 'number' ? rows.slice(Math.max(0, index - before), index) : [],
    };
  };
  return { request, readIds };
}

it('returns the full ordered 20/20 window without filling its own reader queue', async () => {
  let outstanding = 0;
  let peak = 0;
  const { request, readIds } = archive(async () => {
    if (outstanding === 32)
      throw Object.assign(new Error('Chronicles request queue is full; retry shortly.'), {
        code: 'BUSY',
      });
    peak = Math.max(peak, ++outstanding);
    await Promise.resolve();
    outstanding--;
  });

  const result = await readHistoricalContext(request, { ...anchor, before: 20, after: 20 });

  expect(result.context).toMatchObject({ anchorIndex: 20, beforeReturned: 20, afterReturned: 20 });
  expect(result.context?.entries.map(({ entryId, raw }) => [entryId, raw])).toEqual(
    rows.map((row) => [row.entryId, JSON.stringify(row)]),
  );
  expect(readIds).toEqual([
    anchor.entryId,
    ...rows.filter((row) => row.entryId !== anchor.entryId).map((row) => row.entryId),
  ]);
  expect(peak).toBe(1);
  expect(outstanding).toBe(0);
});

it('schedules no further preview if aborted during a preview that still completes', async () => {
  const controller = new AbortController();
  const reason = new Error('History read cancelled');
  let previewStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    previewStarted = resolve;
  });
  let finishPreview!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    finishPreview = resolve;
  });
  let previewSignal: AbortSignal | undefined;
  const { request, readIds } = archive(async (signal) => {
    previewSignal = signal;
    previewStarted();
    await inFlight;
  });

  const read = readHistoricalContext(request, { ...anchor, before: 2 }, controller.signal);
  await started;
  controller.abort(reason);
  finishPreview();

  await expect(read).rejects.toBe(reason);
  expect(previewSignal).toBe(controller.signal);
  expect(readIds).toEqual([anchor.entryId, 'row-18']);
});
