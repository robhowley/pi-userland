import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  attachLinkedHistory,
  findHistorySessions,
  fitSearchResponse,
  historyBatchArgs,
  linkedSourceIds,
  MAX_HISTORY_OFFSET,
  type HistoryPage,
  type KnowledgeResultHit,
} from '../extensions/chronicles/memory/history-results.js';
import { historyResource } from '../extensions/chronicles/memory/provenance.js';

const CAP = 32 * 1024;
const record = (sourceId: string, entryId = 'one') => ({ sourceId, entryId });
function paged(records: Record<string, unknown>[]) {
  return async (limit: number, offset: number) => {
    expect(limit).toBeLessThanOrEqual(50);
    expect(offset).toBeLessThanOrEqual(1000);
    return { hits: records.slice(offset, offset + limit), total: records.length, offset };
  };
}

// The unified tool starts one native request before knowledge completes, then
// passes the joined hits and the same ranked window to the response fitter.
async function search(
  fetch: (limit: number, offset: number) => Promise<HistoryPage>,
  limit: number,
  offset = 0,
  hits: KnowledgeResultHit[] = [],
) {
  const first = historyBatchArgs(Math.min(50, Math.max(20, limit * 4)), offset);
  let cached: Awaited<ReturnType<typeof fetch>> | undefined = await fetch(
    first.limit,
    first.offset,
  );
  const scanned = await findHistorySessions(
    (size, start) => {
      if (cached && start === first.offset && size === first.limit) {
        const page = cached;
        cached = undefined;
        return Promise.resolve(page);
      }
      return fetch(size, start);
    },
    limit,
    offset,
    linkedSourceIds(hits),
  );
  const joined = await attachLinkedHistory(hits, scanned.sessions, limit);
  return fitSearchResponse(
    { query: 'test', knowledge: { hits: joined.knowledge } },
    scanned,
    limit,
    CAP,
  );
}

function knowledge(sourceId: string, count: number, snippet = ''): KnowledgeResultHit {
  return {
    source: 'knowledge',
    bundle: 'project',
    path: 'fact.md',
    snippet,
    historyCitations: Array.from({ length: count }, (_, i) => {
      const entryId = i === 0 ? 'one' : `citation-${i}`;
      return {
        sourceId,
        entryId,
        resource: historyResource(sourceId, entryId),
        title: '史'.repeat(240),
      };
    }),
  };
}

function citationHit(path: string, sourceIds: string[]): KnowledgeResultHit {
  return {
    source: 'knowledge',
    bundle: 'project',
    path,
    historyCitations: sourceIds.map((sourceId) => ({
      sourceId,
      entryId: 'one',
      resource: historyResource(sourceId, 'one'),
      title: '史📖"\\\n'.repeat(48),
    })),
  };
}

function measureFit(...args: Parameters<typeof fitSearchResponse>) {
  const stringify = vi.spyOn(JSON, 'stringify');
  try {
    const result = fitSearchResponse(...args);
    return {
      ...result,
      full: stringify.mock.calls.filter(([value]) => Object.hasOwn(value, 'truncated')).length,
      fragments: stringify.mock.calls.filter(([value]) => Object.hasOwn(value, 'references'))
        .length,
    };
  } finally {
    stringify.mockRestore();
  }
}

describe('linked history response fitting', () => {
  it('keeps the first fitting dense candidate without serializing a full result per link', async () => {
    const hits = Array.from({ length: 20 }, (_, i) =>
      citationHit(
        `note-${i}.md`,
        Array.from({ length: 64 }, (_, j) => `source-${i}-${j}`),
      ),
    );
    const joined = await attachLinkedHistory(hits, [], 20);
    const payload = { query: 'test', knowledge: { hits: joined.knowledge } };
    const first = hits[0]!;
    // Even the first hit alone exceeds the cap. The original trim order must
    // drop all later hits before taking any links off that hit.
    const candidate = (count: number) =>
      JSON.stringify({
        ...payload,
        knowledge: { hits: [{ ...first, linkedHistory: first.linkedHistory!.slice(0, count) }] },
        truncated: true,
      });
    expect(Buffer.byteLength(candidate(64), 'utf8')).toBeGreaterThan(CAP);
    let keep = 63;
    while (keep > 0 && Buffer.byteLength(candidate(keep), 'utf8') > CAP) keep--;
    expect(keep).toBeGreaterThan(0);
    const expected = candidate(keep);

    const fitted = measureFit(payload, undefined, 20, CAP);
    expect(fitted.output).toBe(expected);
    expect(fitted.data.knowledge?.hits[0]?.linkedHistory).toHaveLength(keep);
    expect(fitted.full).toBeLessThanOrEqual(2 * 20);
    expect(fitted.fragments).toBe(20 * 64 - keep);
  });

  it('uses exact UTF-8 JSON bytes at the fit threshold without sizing fragments for an initial fit', async () => {
    const hit = citationHit('unicode.md', ['a', 'b', 'c']);
    await attachLinkedHistory([hit], [], 1);
    const candidate = (count: number, truncated = true) => ({
      knowledge: { hits: [{ ...hit, linkedHistory: hit.linkedHistory!.slice(0, count) }] },
      truncated,
    });
    const initialBytes = Buffer.byteLength(JSON.stringify(candidate(3, false)), 'utf8');
    const removeOneBytes = Buffer.byteLength(JSON.stringify(candidate(2)), 'utf8');
    for (const [maxBytes, keep] of [
      [initialBytes, 3],
      [initialBytes - 1, 2], // The flag change alone fits, but removal still comes first.
      [removeOneBytes, 2], // The flag and removed comma both count at equality.
      [removeOneBytes - 1, 1],
      [Buffer.byteLength(JSON.stringify(candidate(0)), 'utf8'), 0],
    ] as const) {
      const expected = candidate(keep, keep !== 3);
      const fitted = measureFit({ knowledge: candidate(3).knowledge }, undefined, 1, maxBytes);
      expect(fitted.output).toBe(JSON.stringify(expected));
      expect(fitted.full).toBe(keep === 3 ? 1 : 2);
      expect(fitted.fragments).toBe(3 - keep);
    }
  });

  it.each([true, false])(
    'recomputes visibility and the resume rank when the expanded link is removed (retained: %s)',
    async (retained) => {
      const fetch = paged(['a', 'b', 'c'].map((id) => record(id)));
      const hit = citationHit('mixed.md', ['kept', 'a', 'suffix-1', 'suffix-2']);
      const scanned = await findHistorySessions(fetch, 1, 0, linkedSourceIds([hit]));
      await attachLinkedHistory([hit], scanned.sessions, 1);
      const payload = (keep: number) => ({
        query: 'test',
        knowledge: { hits: [{ ...hit, linkedHistory: hit.linkedHistory!.slice(0, keep) }] },
      });
      const candidate = (keep: number) =>
        JSON.stringify({
          ...fitSearchResponse(payload(keep), scanned, 1, Infinity).data,
          truncated: true,
        });
      const expected = candidate(retained ? 2 : 1);
      const maxBytes = Buffer.byteLength(expected, 'utf8');
      expect(Buffer.byteLength(candidate(retained ? 3 : 2), 'utf8')).toBeGreaterThan(maxBytes);
      const fitted = measureFit(payload(4), scanned, 1, maxBytes);
      expect(fitted.output).toBe(expected);
      expect(fitted.full).toBe(retained ? 2 : 3);
      expect(fitted.data.history?.sessions.map((group) => group.sourceId)).toEqual([
        retained ? 'b' : 'a',
      ]);
      const nextOffset = fitted.data.history?.nextOffset;
      expect(nextOffset).toBe(retained ? 2 : 1);
      const next = (await search(fetch, 1, nextOffset)).data.history;
      expect(next?.sessions.map((group) => group.sourceId)).toEqual([retained ? 'c' : 'b']);
    },
  );
});

describe('ranked history search and presentation seam', () => {
  it('continues at the first omitted distinct group even when the native batch exhausted all hits', async () => {
    const fetch = paged([
      record('a'),
      record('a', 'two'),
      record('b'),
      record('a', 'three'),
      record('c'),
      record('d'),
    ]);
    const first = (await search(fetch, 2)).data.history!;
    expect(first.sessions.map((s) => s.sourceId)).toEqual(['a', 'b']);
    expect(first.sessions[0]?.matchesInWindow).toBe(3);
    expect(first.scannedMatches).toBe(4);
    expect(first.nextOffset).toBe(4);
    const second = (await search(fetch, 2, first.nextOffset)).data.history!;
    expect(second.sessions.map((s) => s.sourceId)).toEqual(['c', 'd']);
    expect(second.nextOffset).toBeUndefined();
  });

  it('does not lose additional groups after overfetching past a noisy linked session', async () => {
    const fetch = paged([
      ...Array.from({ length: 60 }, (_, i) => record('linked', `entry-${i}`)),
      ...['a', 'b', 'c', 'd'].map((id) => record(id)),
    ]);
    const first = (await search(fetch, 2, 0, [knowledge('linked', 1)])).data;
    expect(first.knowledge?.hits[0]?.linkedHistory?.[0]?.matchedQuery).toBe(true);
    expect(first.history?.sessions.map((s) => s.sourceId)).toEqual(['a', 'b']);
    expect(first.history?.nextOffset).toBe(62);
    const second = (await search(fetch, 2, first.history?.nextOffset, [knowledge('linked', 1)]))
      .data;
    expect(second.history?.sessions.map((s) => s.sourceId)).toEqual(['c', 'd']);
  });

  it('can continue within the last native batch and reports the rank ceiling', async () => {
    const fetch = paged(Array.from({ length: 1070 }, (_, i) => record(`src-${i}`)));
    const first = (await search(fetch, 2, 1000)).data.history!;
    expect(first.nextOffset).toBe(1002);
    const second = (await search(fetch, 2, first.nextOffset)).data.history!;
    expect(second.sessions.map((s) => s.sourceId)).toEqual(['src-1002', 'src-1003']);
    const last = (await search(fetch, 2, MAX_HISTORY_OFFSET)).data.history!;
    expect(last.sessions.map((s) => s.sourceId)).toEqual(['src-1049']);
    expect(last.nextOffset).toBeUndefined();
    expect(last.scanTruncated).toBe(true);
  });

  it('recovers every independent group omitted by the 32 KiB byte cap', async () => {
    const records = Array.from({ length: 20 }, (_, i) => ({
      ...record(`src-${i}`),
      sourcePath: `/${'記'.repeat(500)}.jsonl`,
      snippet: '📖'.repeat(180),
    }));
    const fetch = paged(records);
    const first = await search(fetch, 20);
    expect(Buffer.byteLength(first.output)).toBeLessThanOrEqual(CAP);
    expect(first.data.truncated).toBe(true);
    const history = first.data.history!;
    expect(history.sessions.length).toBeGreaterThan(0);
    expect(history.sessions.length).toBeLessThan(20);
    expect(history.nextOffset).toBe(history.sessions.length);
    const second = await search(fetch, 20, history.nextOffset);
    expect(Buffer.byteLength(second.output)).toBeLessThanOrEqual(CAP);
    expect([...history.sessions, ...second.data.history!.sessions].map((s) => s.sourceId)).toEqual(
      records.map((r) => r.sourceId),
    );
    expect(second.data.history?.nextOffset).toBeUndefined();
  });

  it('restores a matched group when its only linked copy is removed and continues before the next omission', async () => {
    const fetch = paged(['a', 'b', 'c'].map((id) => record(id)));
    const oversized = () => [knowledge('a', 1, '史'.repeat(12_000))];
    const first = (await search(fetch, 1, 0, oversized())).data;
    expect(first.truncated).toBe(true);
    expect(first.knowledge?.hits).toEqual([]);
    expect(first.history?.sessions.map((s) => s.sourceId)).toEqual(['a']);
    expect(first.history?.nextOffset).toBe(1);
    const second = (await search(fetch, 1, first.history?.nextOffset, oversized())).data;
    expect(second.history?.sessions.map((s) => s.sourceId)).toEqual(['b']);
    expect(second.history?.nextOffset).toBe(2);
  });

  it('keeps useful cross-source dedup when a capped citation list retains a visible match', async () => {
    const fetch = paged([record('a'), record('b')]);
    const result = await search(fetch, 2, 0, [knowledge('a', 64)]);
    expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(CAP);
    expect(result.data.truncated).toBe(true);
    const link = result.data.knowledge?.hits[0]?.linkedHistory?.[0];
    expect(link?.references[0]).toMatchObject({
      sourceId: 'a',
      entryId: 'one',
      resolution: 'matched',
    });
    expect(link?.referencesOmitted).toBe(63);
    expect(link?.matchingEntries?.[0]?.read).toEqual({
      source: 'history',
      sourceId: 'a',
      entryId: 'one',
    });
    expect(result.data.history?.sessions.map((s) => s.sourceId)).toEqual(['b']);
    expect(result.data.history?.nextOffset).toBeUndefined();
  });
});

const native = process.env['PI_CHRONICLES_TEST_BIN'];
it.skipIf(!native)(
  'pages real archived matches with non-citation IDs and keeps exact reads usable',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chronicles-history-search-'));
    try {
      const fixture = async (name: string, ids: string[]) => {
        const file = join(dir, `${name}.jsonl`);
        const rows = [
          { type: 'session', id: name, version: 3, cwd: dir, timestamp: '2026-12-09T00:00:00Z' },
          ...ids.map((id) => ({
            type: 'message',
            id,
            parentId: null,
            message: { role: 'user', content: 'needle' },
          })),
        ];
        await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
        return file;
      };
      const request = (op: string, args: Record<string, unknown>) => {
        const child = spawnSync(native!, ['--index-dir', join(dir, 'index')], {
          input: JSON.stringify({ id: 1, op, ...args }) + '\n',
          encoding: 'utf8',
        });
        expect(child.status, child.stderr || String(child.error ?? '')).toBe(0);
        const response = JSON.parse(child.stdout) as {
          ok: boolean;
          error?: unknown;
          result: unknown;
        };
        expect(response.ok, JSON.stringify(response.error)).toBe(true);
        return response.result;
      };
      const paths = await Promise.all([fixture('old', ['old/path']), fixture('new', ['good'])]);
      request('sync', { paths });
      const fetch = async (limit: number, offset: number) =>
        request('search', { query: 'needle', limit, offset }) as HistoryPage;
      const seen = new Map<string | undefined, string | undefined>();
      let offset: number | undefined = 0;
      for (let i = 0; offset !== undefined && i < 3; i++) {
        const result: NonNullable<ReturnType<typeof fitSearchResponse>['data']['history']> = (
          await search(fetch, 1, offset)
        ).data.history!;
        for (const group of result.sessions) {
          seen.set(group.sessionId, group.read?.entryId);
          if (group.sessionId === 'old') {
            const legacy = group.matchingEntries.find((entry) => entry.entryId === 'old/path')!;
            expect(legacy).not.toHaveProperty('resource');
            const { sourceId, entryId } = legacy.read!;
            expect(request('read', { sourceId, entryId })).toMatchObject({
              entry: { entryId: 'old/path' },
            });
          }
        }
        offset = result.nextOffset;
      }
      expect(seen).toEqual(
        new Map([
          ['old', 'old/path'],
          ['new', 'good'],
        ]),
      );
      expect(offset).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
