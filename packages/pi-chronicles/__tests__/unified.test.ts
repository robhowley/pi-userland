import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { unifiedSearch } from '../extensions/chronicles/index.js';
import { Continuations } from '../extensions/chronicles/memory/continuation.js';
import { historyCitations } from '../extensions/chronicles/memory/provenance.js';
import { knowledgePage } from '../extensions/chronicles/memory/structured-pages.js';
import { readKnowledge } from '../extensions/chronicles/memory/read.js';
import type { MemoryConfig } from '../extensions/chronicles/memory/config.js';
import { MemorySearch } from '../extensions/chronicles/memory/search.js';
import type { ChroniclesRuntime } from '../extensions/chronicles/capture.js';

const dirs: string[] = [];
async function config(): Promise<MemoryConfig> {
  const root = await mkdtemp(join(tmpdir(), 'pi-chronicles-joined-'));
  dirs.push(root);
  const folder = join(root, 'memory');
  await mkdir(folder);
  const guidanceFile = join(root, 'guidance.md');
  await writeFile(guidanceFile, 'Read this');
  return {
    enabled: true,
    readOnly: false,
    guidanceFile,
    defaultGuidanceFile: join(root, 'default-guidance.md'),
    bundles: [{ name: 'project', path: folder, description: 'Project', readOnly: false }],
    groups: [],
  };
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
function stubs() {
  const memory = {
    search: vi.fn(async () => ({
      hits: [
        {
          bundle: 'project',
          path: 'decisions/a.md',
          file: '/a',
          title: 'A',
          headingPath: 'A',
          startLine: 3,
          endLine: 4,
          snippet: 'decision',
          score: 4,
          conformance: 'strict',
        },
      ],
      bundles: ['project'],
      warnings: [],
      partial: false,
    })),
  } as unknown as MemorySearch;
  const runtime = {
    flush: vi.fn(async () => ({ issues: [] })),
    request: vi.fn(async () => ({
      hits: [{ sourceId: 'src', entryId: 'entry', snippet: 'original' }],
      total: 1,
      offset: 0,
    })),
  } as unknown as ChroniclesRuntime;
  return { memory, runtime };
}
function parsed(result: Awaited<ReturnType<typeof unifiedSearch>>) {
  return JSON.parse(result.content[0]!.text.split('\n')[1]!) as {
    knowledge: any;
    history: any;
    partial: string[];
    truncated: boolean;
  };
}

function historyRecords(runtime: ChroniclesRuntime, hits: Record<string, unknown>[]) {
  vi.mocked(runtime.request).mockImplementation(async (op, args) => {
    if (op === 'read') return { entry: { sourceId: args?.['sourceId'] } };
    if (op !== 'search') throw new Error(`Unexpected ${op}`);
    const offset = Number(args?.['offset']);
    const limit = Number(args?.['limit']);
    expect(offset).toBeLessThanOrEqual(1000);
    expect(limit).toBeLessThanOrEqual(50);
    return { hits: hits.slice(offset, offset + limit), offset, total: hits.length };
  });
}
const entry = (sourceId: string) => ({ sourceId, entryId: 'entry', snippet: 'original' });

describe('unified retrieval', () => {
  it('searches both stores with one invocation and keeps result sets separate', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    const res = parsed(await unifiedSearch({ query: 'timeout' }, () => cfg, true, memory, runtime));
    expect(res.knowledge.hits[0].read).toEqual({
      source: 'knowledge',
      bundle: 'project',
      path: 'decisions/a.md',
      startLine: 3,
      lineCount: 2,
    });
    expect(res.history.sessions[0].read).toEqual({
      source: 'history',
      sourceId: 'src',
      entryId: 'entry',
    });
    expect(res.partial).toEqual([]);
    expect(res).not.toHaveProperty('currentSessionSyncPending');
    expect(memory.search).toHaveBeenCalledTimes(1);
    expect(runtime.request).toHaveBeenCalledWith(
      'search',
      expect.objectContaining({ query: 'timeout', limit: 20 }),
      undefined,
    );
  });
  it.each(['knowledge', 'history'] as const)(
    'skips the disabled %s backend in an all-sources search',
    async (disabled) => {
      const cfg = await config();
      cfg.enabled = disabled !== 'knowledge';
      const history = disabled !== 'history';
      const { memory, runtime } = stubs();
      const res = parsed(
        await unifiedSearch({ query: 'timeout' }, () => cfg, history, memory, runtime),
      );
      expect(res[disabled]).toBeUndefined();
      expect(memory.search).toHaveBeenCalledTimes(cfg.enabled ? 1 : 0);
      expect(runtime.request).toHaveBeenCalledTimes(history ? 1 : 0);
    },
  );

  it('permits history-only filtered browsing, without activating OKF', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    const res = parsed(
      await unifiedSearch(
        { query: '', source: 'history', historyFilters: { role: 'user' } },
        () => cfg,
        true,
        memory,
        runtime,
      ),
    );
    expect(res.history.totalMatches).toBe(1);
    expect(res.knowledge).toBeUndefined();
    expect(memory.search).not.toHaveBeenCalled();
    expect(runtime.request).toHaveBeenCalledWith(
      'search',
      expect.objectContaining({ filters: { role: 'user' } }),
      undefined,
    );
  });
  it.each([0, 1000])(
    'continues at the first deferred group after the final native batch (offset %s)',
    async (offset) => {
      const cfg = await config();
      const { memory, runtime } = stubs();
      historyRecords(runtime, [
        ...Array.from({ length: offset }, () => entry('earlier')),
        ...['a', 'a', 'b', 'a', 'c', 'd'].map(entry),
      ]);
      const search = (historyOffset: number) =>
        unifiedSearch(
          { query: 'timeout', source: 'history', limit: 2, historyOffset },
          () => cfg,
          true,
          memory,
          runtime,
        ).then(parsed);
      const first = await search(offset);
      expect(
        first.history.sessions.map((session: { sourceId: string }) => session.sourceId),
      ).toEqual(['a', 'b']);
      expect(first.history.nextOffset).toBe(offset + 4);
      const second = await search(first.history.nextOffset);
      expect(
        second.history.sessions.map((session: { sourceId: string }) => session.sourceId),
      ).toEqual(['c', 'd']);
      expect(second.history.nextOffset).toBeUndefined();
      expect(runtime.request).toHaveBeenCalledTimes(2);
    },
  );

  it('rewinds the cursor for groups removed by the response byte cap despite a complete scan', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    const records = Array.from({ length: 20 }, (_, i) => ({
      ...entry(`source-${i}`),
      sourcePath: `/${'記'.repeat(500)}.jsonl`,
      snippet: '📖'.repeat(180),
    }));
    historyRecords(runtime, records);
    const search = async (historyOffset: number) => {
      const result = await unifiedSearch(
        { query: 'timeout', source: 'history', limit: 20, historyOffset },
        () => cfg,
        true,
        memory,
        runtime,
      );
      expect(Buffer.byteLength(result.content[0]!.text.split('\n')[1]!)).toBeLessThanOrEqual(
        32 * 1024,
      );
      return parsed(result);
    };
    const first = await search(0);
    expect(first.truncated).toBe(true);
    expect(first.history.scanTruncated).toBe(false);
    expect(first.history.sessions.length).toBeGreaterThan(0);
    expect(first.history.nextOffset).toBe(first.history.sessions.length);
    const second = await search(first.history.nextOffset);
    expect(
      [...first.history.sessions, ...second.history.sessions].map((session) => session.sourceId),
    ).toEqual(records.map((record) => record.sourceId));
    expect(second.history.nextOffset).toBeUndefined();
  });

  it('reports a failed backend rather than pretending to have no evidence', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    const failure = new Error('index corrupted');
    vi.mocked(runtime.request).mockRejectedValue(failure);
    const res = parsed(await unifiedSearch({ query: 'timeout' }, () => cfg, true, memory, runtime));
    expect(res.knowledge.hits).toHaveLength(1);
    expect(res.partial[0]).toContain('index corrupted');
    const historyOnly = () =>
      unifiedSearch({ query: 'timeout', source: 'history' }, () => cfg, true, memory, runtime);
    await expect(historyOnly()).rejects.toBe(failure);

    vi.mocked(runtime.request).mockResolvedValue({ hits: [], total: 0, offset: 0 });
    const empty = parsed(await historyOnly());
    expect(empty.history.sessions).toEqual([]);
    expect(empty.partial).toEqual([]);
  });
  it('rejects an already cancelled query without starting either backend', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    const reason = new Error('cancelled before search');
    await expect(
      unifiedSearch(
        { query: 'timeout' },
        () => cfg,
        true,
        memory,
        runtime,
        AbortSignal.abort(reason),
      ),
    ).rejects.toBe(reason);
    expect(memory.search).not.toHaveBeenCalled();
    expect(runtime.flush).not.toHaveBeenCalled();
    expect(runtime.request).not.toHaveBeenCalled();
  });
  it.each(['returns', 'throws'] as const)(
    'rejects a cancelled query when the history backend %s with no curated hits',
    async (outcome) => {
      const cfg = await config();
      const { memory, runtime } = stubs();
      const controller = new AbortController();
      const reason = new Error('cancelled during history search');
      let finishKnowledge!: () => void;
      const knowledgeFinished = new Promise<void>((resolve) => {
        finishKnowledge = resolve;
      });
      vi.mocked(memory.search).mockImplementation(async () => {
        finishKnowledge();
        return { hits: [], bundles: [], warnings: [], partial: false };
      });
      vi.mocked(runtime.request).mockImplementation(async () => {
        await knowledgeFinished;
        controller.abort(reason);
        if (outcome === 'throws') throw new Error('connection ended');
        return { hits: [], total: 0, offset: 0 };
      });
      await expect(
        unifiedSearch({ query: 'timeout' }, () => cfg, true, memory, runtime, controller.signal),
      ).rejects.toBe(reason);
      expect(runtime.request).toHaveBeenCalledWith('search', expect.anything(), controller.signal);
    },
  );
  it('rejects with the abort reason when curated search fails during cancellation', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    const controller = new AbortController();
    const reason = new Error('cancelled during curated search');
    vi.mocked(memory.search).mockImplementation(async () => {
      controller.abort(reason);
      throw new Error('connection ended');
    });
    await expect(
      unifiedSearch({ query: 'timeout' }, () => cfg, true, memory, runtime, controller.signal),
    ).rejects.toBe(reason);
    expect(memory.search).toHaveBeenCalledOnce();
  });
  it('rejects blank queries when curated knowledge would be searched', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    await expect(unifiedSearch({ query: '' }, () => cfg, true, memory, runtime)).rejects.toThrow(
      'nonblank',
    );
  });
});

describe('cross-source grouping', () => {
  it.each(['linked copy removed', 'references trimmed'] as const)(
    'preserves visible history when %s',
    async (scenario) => {
      const cfg = await config();
      const { runtime, memory } = stubs();
      historyRecords(runtime, ['a', 'b', 'c'].map(entry));
      const normal = await memory.search('timeout', cfg.bundles, {});
      const removed = scenario === 'linked copy removed';
      vi.mocked(memory.search).mockResolvedValue({
        ...normal,
        hits: [
          {
            ...normal.hits[0]!,
            snippet: removed ? '史'.repeat(12_000) : 'original',
            historyCitations: Array.from({ length: removed ? 1 : 64 }, (_, i) => {
              const entryId = i === 0 ? 'entry' : `citation-${i}`;
              return {
                sourceId: 'a',
                entryId,
                resource: `pi-chronicles://entry/a/${entryId}`,
                title: '史'.repeat(240),
              };
            }),
          },
        ],
      });
      const result = parsed(
        await unifiedSearch({ query: 'timeout', limit: 1 }, () => cfg, true, memory, runtime),
      );
      expect(result.truncated).toBe(true);
      expect(result.partial).toEqual([]);
      expect(result.knowledge.warnings).toEqual([]);
      if (removed) {
        expect(result.knowledge.hits).toEqual([]);
        expect(
          result.history.sessions.map((session: { sourceId: string }) => session.sourceId),
        ).toEqual(['a']);
        expect(result.history.nextOffset).toBe(1);
      } else {
        const link = result.knowledge.hits[0].linkedHistory[0];
        expect(link.references).toHaveLength(1);
        expect(link.references[0].resolution).toBe('matched');
        expect(link.referencesOmitted).toBe(63);
        expect(
          result.history.sessions.map((session: { sourceId: string }) => session.sourceId),
        ).toEqual(['b']);
        expect(result.history.nextOffset).toBe(2);
      }
    },
  );

  it('moves query-matching sessions under their cited memory, leaving other history sessions separately', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    vi.mocked(memory.search).mockResolvedValue({
      hits: [
        {
          bundle: 'project',
          path: 'lessons/a.md',
          file: '/a',
          title: 'A',
          headingPath: 'A',
          startLine: 1,
          endLine: 2,
          snippet: 'timeout',
          score: 8,
          conformance: 'strict',
          historyCitations: [
            {
              resource: 'pi-chronicles://entry/src/entry',
              sourceId: 'src',
              entryId: 'entry',
              title: 'Original diagnosis',
            },
          ],
        },
      ],
      bundles: ['project'],
      warnings: [],
      partial: false,
    } as never);
    vi.mocked(runtime.request).mockImplementation(async (op) =>
      op === 'search'
        ? {
            hits: [
              {
                sourceId: 'src',
                entryId: 'entry',
                sessionId: 'original',
                snippet: 'matching original',
                score: 8,
              },
              {
                sourceId: 'other',
                entryId: 'second',
                sessionId: 'other-session',
                snippet: 'independent investigation',
                score: 7,
              },
            ],
            total: 2,
            offset: 0,
          }
        : { entry: { sourceId: 'src', sessionId: 'original' } },
    );
    const res = parsed(await unifiedSearch({ query: 'timeout' }, () => cfg, true, memory, runtime));
    expect(res.knowledge.hits[0].linkedHistory[0].sourceId).toBe('src');
    expect(res.knowledge.hits[0].linkedHistory[0].matchedQuery).toBe(true);
    expect(res.knowledge.hits[0].linkedHistory[0].references[0].resolution).toBe('matched');
    expect(res.history.sessions.map((s: { sourceId: string }) => s.sourceId)).toEqual(['other']);
  });
  it('only searches curated knowledge when requested but still returns direct provenance links', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    vi.mocked(memory.search).mockResolvedValue({
      hits: [
        {
          bundle: 'project',
          path: 'note.md',
          file: '/a',
          title: 'A',
          headingPath: 'A',
          startLine: 1,
          endLine: 2,
          snippet: 'timeout',
          score: 8,
          conformance: 'strict',
          historyCitations: [
            { resource: 'pi-chronicles://entry/src/entry', sourceId: 'src', entryId: 'entry' },
          ],
        },
      ],
      bundles: ['project'],
      warnings: [],
      partial: false,
    } as never);
    vi.mocked(runtime.flush).mockResolvedValueOnce({ issues: [], currentSessionSyncPending: true });
    vi.mocked(runtime.request).mockResolvedValue({
      entry: { sourceId: 'src', sessionId: 'original', sourcePath: '/sessions/original.jsonl' },
    });
    const res = parsed(
      await unifiedSearch(
        { query: 'timeout', source: 'knowledge' },
        () => cfg,
        true,
        memory,
        runtime,
      ),
    );
    expect(res.knowledge.hits[0].linkedHistory[0].references[0].resolution).toBe('verified');
    expect(res.knowledge.hits[0].linkedHistory[0].sessionId).toBe('original');
    expect(res).toMatchObject({ partial: [], currentSessionSyncPending: true });
    expect(runtime.flush).toHaveBeenCalledExactlyOnceWith(undefined, 'search');
    expect(runtime.request).not.toHaveBeenCalledWith(
      'search',
      expect.anything(),
      expect.anything(),
    );
    expect(res.history).toBeUndefined();
  });
  it('retains historical citations if that backend is disabled', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    vi.mocked(memory.search).mockResolvedValue({
      hits: [
        {
          bundle: 'project',
          path: 'note.md',
          file: '/a',
          title: 'A',
          headingPath: 'A',
          startLine: 1,
          endLine: 2,
          snippet: 'timeout',
          score: 8,
          conformance: 'strict',
          historyCitations: [
            { resource: 'pi-chronicles://entry/src/entry', sourceId: 'src', entryId: 'entry' },
          ],
        },
      ],
      bundles: ['project'],
      warnings: [],
      partial: false,
    } as never);
    const res = parsed(
      await unifiedSearch({ query: 'timeout' }, () => cfg, false, memory, runtime),
    );
    expect(res.knowledge.hits[0].linkedHistory[0].references[0].resolution).toBe('unavailable');
    expect(res.history).toBeUndefined();
    expect(runtime.request).not.toHaveBeenCalled();
  });
});

describe('explicit continuation', () => {
  const warning = 'project/decisions/a.md: additional history citations omitted (limit 64).';
  const resources = [
    ...Array.from({ length: 63 }, (_, i) => `curated/entry-${i}`),
    'curated-tail/entry',
    'third/entry',
  ];
  const citations = historyCitations(
    `---\nsources:\n${resources.map((resource) => `  - resource: pi-chronicles://entry/${resource}`).join('\n')}\n---\n`,
  );

  it('keeps trimmed first-64 curated links and emitted sources excluded without searching knowledge again', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    historyRecords(
      runtime,
      ['curated', 'first', 'second', 'first', 'curated-tail', 'third'].map(entry),
    );
    const fixture = await memory.search('test', cfg.bundles);
    vi.mocked(memory.search)
      .mockClear()
      .mockResolvedValue({
        ...fixture,
        warnings: [warning],
        partial: true,
        hits: [{ ...fixture.hits[0]!, snippet: '史'.repeat(12000), historyCitations: citations }],
      });
    const store = new Continuations();
    const page = async (cursor?: string) => {
      const run = store.open('history', cursor, 'scope', async () => {});
      const result = await unifiedSearch(
        { query: 'test', limit: 1 },
        () => cfg,
        true,
        memory,
        runtime,
        undefined,
        { run, flush: { issues: [] } },
      );
      return JSON.parse(result.content[0]!.text.split('\n')[1]!);
    };
    const first = await page();
    expect(first.knowledge).toMatchObject({ hits: [], warnings: [warning], partial: true });
    expect(first.page.status).toBe('more');
    const second = await page(first.page.cursor);
    const third = await page(second.page.cursor);
    expect(
      [first, second, third].map((result) =>
        result.history.sessions.map((s: { sourceId: string }) => s.sourceId),
      ),
    ).toEqual([['first'], ['second'], ['third']]);
    expect([second.knowledge, third.knowledge]).toEqual([undefined, undefined]);
    expect(third.page).toEqual({ mode: 'history', status: 'done' });
    expect(memory.search).toHaveBeenCalledTimes(1);
  });

  it('continues combined pages with known exclusions and capped citations, but retries an incomplete scan', async () => {
    const cfg = await config();
    const { runtime } = stubs();
    historyRecords(runtime, [entry('first'), entry('second')]);
    const folder = cfg.bundles[0]!.path;
    await mkdir(join(folder, 'decisions'));
    const sources = resources.map((resource) => `  - resource: pi-chronicles://entry/${resource}`);
    await writeFile(
      join(folder, 'decisions/a.md'),
      `---\ntype: decision\nsources:\n${sources.join('\n')}\n---\n# Study\nsharedneedle\n`,
    );
    await writeFile(
      join(folder, 'bad.md'),
      `---\ntype: decision\n---\n# ${'x'.repeat(65520)}\nsharedneedle\n`,
    );
    const memory = new MemorySearch(join(folder, '.test-index'));
    const exclusion = expect.stringContaining('project/bad.md: skipped: sectionId');
    const store = new Continuations();
    const page = async (cursor?: string) => {
      const run = store.open('history', cursor, 'scope', async () => {});
      const response = await unifiedSearch(
        { query: 'sharedneedle', limit: 1 },
        () => cfg,
        true,
        memory,
        runtime,
        undefined,
        { run, flush: { issues: [] } },
      );
      return JSON.parse(response.content[0]!.text.split('\n')[1]!);
    };
    try {
      expect(await page()).toMatchObject({
        knowledge: { hits: [], warnings: [expect.stringContaining('not ready')] },
        page: { status: 'retry' },
      });
      await vi.waitFor(
        async () =>
          expect(await memory.refresh(cfg.bundles)).toMatchObject({
            completeWithExclusions: true,
          }),
        { timeout: 5000 },
      );
      const first = await page();
      expect(first).toMatchObject({
        knowledge: { hits: [{ path: 'decisions/a.md' }], warnings: [exclusion, warning] },
        history: { sessions: [{ sourceId: 'first' }] },
        page: { status: 'more' },
      });
      expect(await page(first.page.cursor)).toMatchObject({
        history: { sessions: [{ sourceId: 'second' }] },
        page: { status: 'done' },
      });
      await writeFile(join(folder, 'broken.md'), Buffer.from([0xff]));
      await memory.refresh(cfg.bundles);
      await vi.waitFor(async () => {
        const incomplete = await page();
        expect(incomplete).toMatchObject({
          knowledge: {
            hits: [{ path: 'decisions/a.md' }],
            warnings: [expect.stringContaining('broken.md'), exclusion, warning],
          },
          page: { status: 'retry' },
        });
        expect(incomplete.history).not.toHaveProperty('nextOffset');
      });
    } finally {
      await memory.close();
    }
  });

  it('returns provisional read locators without advancing mixed or curated pages during metadata catch-up', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    historyRecords(runtime, [entry('linked'), entry('independent'), entry('next')]);
    const fixture = await memory.search('test', cfg.bundles);
    vi.mocked(memory.search).mockResolvedValue({
      ...fixture,
      freshness: 'lagging',
      metadataPending: true,
      warnings: ['Memory citations and indexing diagnostics are pending.'],
      partial: true,
    });
    const args = { query: 'test', limit: 1 };
    const store = new Continuations();
    const page = () =>
      unifiedSearch(args, () => cfg, true, memory, runtime, undefined, {
        run: store.open('history', undefined, 'scope', async () => {}),
        flush: { issues: [] },
      });
    const pending = parsed(await unifiedSearch(args, () => cfg, true, memory, runtime));
    expect(pending.knowledge).toMatchObject({
      metadataPending: true,
      freshness: 'lagging',
      hits: [{ read: { source: 'knowledge', bundle: 'project', path: 'decisions/a.md' } }],
    });
    expect(pending.knowledge.hits[0]).not.toHaveProperty('linkedHistory');
    expect(pending.history).not.toHaveProperty('nextOffset');
    expect(JSON.parse((await page()).content[0]!.text.split('\n')[1]!)).toMatchObject({
      page: { status: 'retry' },
      knowledge: { metadataPending: true, hits: [{ path: 'decisions/a.md' }] },
    });
    const structured = await knowledgePage(
      store.open('knowledge', undefined, 'scope', async () => {}),
      args,
      cfg,
      memory,
    );
    expect(JSON.parse(structured.content[0]!.text.split('\n')[1]!)).toMatchObject({
      page: { status: 'retry' },
      knowledge: { metadataPending: true, hits: [] },
    });

    vi.mocked(memory.search).mockResolvedValue({
      ...fixture,
      hits: [
        {
          ...fixture.hits[0]!,
          historyCitations: [
            {
              sourceId: 'linked',
              entryId: 'entry',
              resource: 'pi-chronicles://entry/linked/entry',
            },
          ],
        },
      ],
    });
    expect(JSON.parse((await page()).content[0]!.text.split('\n')[1]!)).toMatchObject({
      page: { status: 'more' },
      knowledge: { hits: [{ linkedHistory: [{ sourceId: 'linked' }] }] },
      history: { sessions: [{ sourceId: 'independent' }] },
    });
  });

  it('continues curated ranks with only citation truncation and retries other partial results in place', async () => {
    const cfg = await config();
    const { memory } = stubs();
    const fixture = await memory.search('test', cfg.bundles);
    const hits = [
      { ...fixture.hits[0]!, historyCitations: citations },
      { ...fixture.hits[0]!, path: 'b.md', historyCitations: [] },
    ];
    const result = { ...fixture, hits, warnings: [warning], partial: true };
    vi.mocked(memory.search).mockResolvedValue(result);
    const store = new Continuations();
    const page = async (cursor?: string) => {
      const run = store.open('knowledge', cursor, 'scope', async () => {});
      const res = await knowledgePage(run, { query: 'test', limit: 1 }, cfg, memory);
      return JSON.parse(res.content[0]!.text.split('\n')[1]!);
    };
    const first = await page();
    expect(first.knowledge).toMatchObject({
      hits: [{ path: 'decisions/a.md' }],
      warnings: [warning],
      partial: true,
    });
    expect(first.page.status).toBe('more');

    for (const warnings of [
      [],
      [warning, 'project: cannot read bundle /missing: ENOENT'],
      [warning, '1 additional indexing warnings omitted.'],
      [warning.replace(': additional', ': skipped: additional')],
      [warning.replace('decisions/a.md', 'unreturned.md')],
    ]) {
      vi.mocked(memory.search).mockResolvedValueOnce({ ...result, warnings });
      expect(await page(first.page.cursor)).toEqual({
        knowledge: { hits: [], warnings, partial: true },
        page: { mode: 'knowledge', status: 'retry' },
      });
    }

    vi.mocked(memory.search).mockRejectedValueOnce(new Error('knowledge transport disconnected'));
    await expect(page(first.page.cursor)).rejects.toThrow('knowledge transport disconnected');
    const next = await page(first.page.cursor);
    expect(next.knowledge).toMatchObject({
      hits: [{ path: 'b.md' }],
      warnings: [warning],
      partial: true,
    });
    expect(next.page).toEqual({ mode: 'knowledge', status: 'done' });
  });

  it('pages only emitted curated hits and rejects a change at the unreturned end of the window', async () => {
    const cfg = await config();
    const { memory } = stubs();
    const fixture = await memory.search('test', cfg.bundles);
    const hits = Array.from({ length: 20 }, (_, i) => ({
      ...fixture.hits[0]!,
      path: `${i}.md`,
      snippet: '📖'.repeat(1000),
    }));
    vi.mocked(memory.search)
      .mockClear()
      .mockImplementation(async () => ({ ...fixture, hits }));
    const args = { query: 'test', limit: 20 };
    const store = new Continuations();
    const page = async (cursor?: string) => {
      const run = store.open('knowledge', cursor, 'scope', async () => {});
      const res = await knowledgePage(run, args, cfg, memory);
      expect(Buffer.byteLength(res.content[0]!.text)).toBeLessThanOrEqual(32768);
      return JSON.parse(res.content[0]!.text.split('\n')[1]!);
    };
    const first = await page();
    const visible = first.knowledge.hits.length;
    expect(visible).toBeGreaterThan(0);
    expect(visible).toBeLessThan(20);
    const next = await page(first.page.cursor);
    expect(next.knowledge.hits[0].path).toBe(`${visible}.md`);
    const asOf = vi.mocked(memory.search).mock.calls.map((call) => call[2]?.asOf);
    expect(asOf[0]).toBeInstanceOf(Date);
    expect(asOf[1]).toEqual(asOf[0]);
    hits[19]!.path = 'new-tail.md';
    await expect(page(first.page.cursor)).rejects.toThrow('restart paging');
  });
});

describe('knowledge reads', () => {
  it('reads line-addressed content from a registered bundle', async () => {
    const cfg = await config();
    const root = cfg.bundles[0]!.path;
    await mkdir(join(root, 'decisions'));
    await writeFile(join(root, 'decisions', 'a.md'), '---\ntype: decision\n---\n# A\nUseful');
    const result = await readKnowledge(cfg, {
      bundle: 'project',
      path: 'decisions/a.md',
      startLine: 4,
      lineCount: 2,
    });
    expect(result.content).toBe('# A\nUseful');
    expect(result.nextStartLine).toBeNull();
  });
  it('rejects traversal and descendant symlinks', async () => {
    const cfg = await config();
    const root = cfg.bundles[0]!.path;
    await symlink(tmpdir(), join(root, 'escape'));
    await expect(readKnowledge(cfg, { bundle: 'project', path: '../bad.md' })).rejects.toThrow(
      'Invalid',
    );
    await expect(
      readKnowledge(cfg, { bundle: 'project', path: 'escape/a.md', startLine: 0 }),
    ).rejects.toThrow('symlinks');
  });

  it('checks raw line and column arguments after ownership but before decoding', async () => {
    const cfg = await config();
    const project = cfg.bundles[0]!;
    const nested = join(project.path, 'nested');
    await mkdir(nested);
    cfg.bundles.push({ ...project, name: 'nested', path: nested });
    await writeFile(join(nested, 'invalid.md'), Buffer.from([0xff]));
    await expect(
      readKnowledge(cfg, { bundle: 'project', path: 'nested/invalid.md', startLine: 0 }),
    ).rejects.toThrow('This path belongs to bundle "nested".');
    const locator = { bundle: 'nested', path: 'invalid.md' };
    for (const args of [{ startLine: 0 }, { lineCount: 201 }]) {
      await expect(readKnowledge(cfg, { ...locator, ...args })).rejects.toThrow(
        'startLine must be positive and lineCount must be between 1 and 200.',
      );
    }
    await expect(readKnowledge(cfg, { ...locator, columnOffset: -1 })).rejects.toThrow(
      'columnOffset must be a nonnegative integer.',
    );
  });
});
