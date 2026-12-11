import { describe, expect, it } from 'vitest';
import {
  groupHistoryEntries,
  findHistorySessions,
  attachLinkedHistory,
} from '../extensions/chronicles/memory/history-results.js';
import {
  historyCitations,
  historyResource,
  inspectHistoryCitations,
  parseHistoryResource,
} from '../extensions/chronicles/memory/provenance.js';

const resource = (sourceId: string, entryId: string) => historyResource(sourceId, entryId);

describe('explicit OKF history provenance', () => {
  it('parses YAML frontmatter including quotes and ignores non-Chronicles sources', () => {
    const first = resource('id:one', '@line:17');
    const markdown = `---\ntype: lesson\nsources:\n  - id: debugging\n    resource: '${first}'\n    title: 'A: timeout investigation'\n  - resource: https://example.com/source\n  - resource: '${first}'\n---\n# Capture timeouts\n`;
    expect(historyCitations(markdown)).toEqual([
      {
        sourceId: 'id:one',
        entryId: '@line:17',
        resource: first,
        id: 'debugging',
        title: 'A: timeout investigation',
      },
    ]);
  });
  it('only recognizes an exact canonical source link, never a keyword mention', () => {
    expect(historyCitations('---\ntype: decision\n---\n[look](pi-chronicles://entry/a/b)')).toEqual(
      [],
    );
    expect(parseHistoryResource('pi-chronicles://entry/a/b')).toEqual({
      sourceId: 'a',
      entryId: 'b',
    });
    expect(parseHistoryResource('pi-chronicles://entry/a/b?x=1')).toBeUndefined();
    expect(parseHistoryResource('pi-chronicles://entry/a/b/extra')).toBeUndefined();
    expect(parseHistoryResource('pi-chronicles://entry/a/%2e%2e')).toBeUndefined();
    expect(parseHistoryResource('pi-chronicles://entry/a/%2F')).toBeUndefined();
    expect(historyCitations('No frontmatter')).toEqual([]);
  });
  it('reports truncation only when a distinct valid citation is omitted', () => {
    const urls = Array.from({ length: 65 }, (_, i) => resource('source', `@line:${i + 1}`));
    const inspect = (resources: string[]) =>
      inspectHistoryCitations(
        `---\nsources:\n${resources.map((url) => `  - resource: '${url}'`).join('\n')}\n---\n`,
      );
    const first = urls.slice(0, 64);
    expect(inspect([...first, urls[0]!, 'https://example.com'])).toMatchObject({
      truncated: false,
    });
    const capped = inspect(urls);
    expect(capped.truncated).toBe(true);
    expect(capped.citations.map((citation) => citation.resource)).toEqual(first);
  });
  it('rejects malformed YAML rather than fabricating provenance', () => {
    expect(() => historyCitations('---\ntype: lesson\nsources: [\n---\n# X')).toThrow(
      'Cannot inspect OKF sources',
    );
  });
});

describe('history session grouping and provenance join', () => {
  const h = (sourceId: string, entryId: string, score: number) => ({
    sourceId,
    entryId,
    score,
    sessionId: `session-${sourceId}`,
    role: 'assistant',
    timestamp: '2026-12-04T10:00:00Z',
    snippet: `message ${entryId}`,
  });
  it('groups individual matches by unique source ID and retains bounded representative entries', () => {
    const groups = groupHistoryEntries([
      h('a', '1', 10),
      h('a', '2', 9),
      h('a', '3', 8),
      h('b', '1', 7),
      h('a', '4', 6),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.matchesInWindow).toBe(4);
    expect(groups[0]?.matchingEntries).toHaveLength(3);
    expect(groups[0]?.matchingEntries[0]?.read).toEqual({
      source: 'history',
      sourceId: 'a',
      entryId: '1',
    });
    expect(groups[1]?.sessionId).toBe('session-b');
  });
  it('preserves malformed-ID excerpts without fabricating a citation or losing later readable entries', () => {
    const groups = groupHistoryEntries([
      h('a', 'old/path', 10),
      { ...h('a', '\ud800', 9), snippet: 'unpaired surrogate' },
      { ...h('b', 'x'.repeat(300), 8), snippet: 'oversized legacy ID' },
      h('b', '@line:17', 7),
    ]);
    expect(groups[0]?.matchingEntries).toEqual([
      expect.objectContaining({
        entryId: 'old/path',
        read: { source: 'history', sourceId: 'a', entryId: 'old/path' },
      }),
      expect.objectContaining({ snippet: 'unpaired surrogate' }),
    ]);
    expect(groups[0]?.matchingEntries[0]).not.toHaveProperty('resource');
    expect(groups[0]?.matchingEntries[1]).not.toHaveProperty('read');
    expect(groups[1]?.matchingEntries[0]).toMatchObject({ snippet: 'oversized legacy ID' });
    expect(groups[1]?.matchingEntries[0]).not.toHaveProperty('entryId');
    expect(groups[1]?.read?.entryId).toBe('@line:17');
    expect(groups[1]?.matchingEntries[1]?.resource).toBe(resource('b', '@line:17'));
  });
  it('nests linked query matches under memory and deduplicates the independent history list', async () => {
    const hits = [
      {
        source: 'knowledge' as const,
        bundle: 'project',
        path: 'lessons/flaky.md',
        historyCitations: [
          {
            sourceId: 'a',
            entryId: '7',
            resource: resource('a', '7'),
            title: 'Original diagnosis',
          },
        ],
      },
    ];
    const sessions = groupHistoryEntries([h('a', '7', 10), h('a', '8', 9), h('b', '1', 8)]);
    const joined = await attachLinkedHistory(hits, sessions, 5);
    expect(joined.knowledge[0]?.linkedHistory?.[0]?.references[0]?.resolution).toBe('matched');
    expect(joined.knowledge[0]?.linkedHistory?.[0]?.matchedQuery).toBe(true);
    expect(joined.knowledge[0]?.linkedHistory?.[0]?.matchingEntries).toHaveLength(2);
    expect(joined.history.map((x) => x.sourceId)).toEqual(['b']);
    expect(joined.knowledge[0]).not.toHaveProperty('historyCitations');
  });
  it('does not confuse duplicate memory provenance with two distinct historical sessions', async () => {
    const citation = { sourceId: 'a', entryId: '7', resource: resource('a', '7') };
    const hits = [
      {
        source: 'knowledge' as const,
        bundle: 'project',
        path: 'a.md',
        historyCitations: [citation],
      },
      {
        source: 'knowledge' as const,
        bundle: 'project',
        path: 'b.md',
        historyCitations: [citation],
      },
    ];
    const joined = await attachLinkedHistory(hits, groupHistoryEntries([h('a', '7', 10)]), 5);
    expect(joined.history).toEqual([]);
    expect(joined.knowledge[0]?.linkedHistory?.[0]?.matchingEntries).toHaveLength(1);
    expect(joined.knowledge[1]?.linkedHistory?.[0]?.shownUnder).toEqual({
      bundle: 'project',
      path: 'a.md',
    });
    expect(joined.knowledge[1]?.linkedHistory?.[0]?.matchingEntries).toBeUndefined();
  });
  it('preserves explicit links without historical availability or query match', async () => {
    const hits = [
      {
        source: 'knowledge' as const,
        bundle: 'project',
        path: 'lesson.md',
        historyCitations: [{ sourceId: 'a', entryId: '7', resource: resource('a', '7') }],
      },
    ];
    const joined = await attachLinkedHistory(hits, [], 5);
    expect(joined.knowledge[0]?.linkedHistory?.[0]?.matchedQuery).toBe(false);
    expect(joined.knowledge[0]?.linkedHistory?.[0]?.references[0]?.resolution).toBe('unavailable');
  });
  it('marks missing entries without dropping their provenance pointers', async () => {
    const hits = [
      {
        source: 'knowledge' as const,
        bundle: 'project',
        path: 'lesson.md',
        historyCitations: [{ sourceId: 'gone', entryId: '7', resource: resource('gone', '7') }],
      },
    ];
    const joined = await attachLinkedHistory(hits, [], 5, async () => {
      throw Object.assign(new Error('missing'), { code: 'NOT_FOUND' });
    });
    expect(joined.knowledge[0]?.linkedHistory?.[0]?.references[0]?.resolution).toBe('missing');
    expect(joined.knowledge[0]?.linkedHistory?.[0]?.references[0]?.read).toEqual({
      source: 'history',
      sourceId: 'gone',
      entryId: '7',
    });
  });
  it('overfetches when one noisy session dominates and excludes linked sessions from the requested count', async () => {
    const records = [
      ...Array.from({ length: 55 }, (_, i) => h('a', `e${i}`, 300 - i)),
      h('b', '1', 4),
      h('c', '1', 3),
    ];
    const batches: number[] = [];
    const result = await findHistorySessions(
      async (size, offset) => {
        batches.push(offset);
        return { hits: records.slice(offset, offset + size), total: records.length, offset };
      },
      2,
      0,
      new Set(['a']),
    );
    expect(batches).toEqual([0, 20]); // first 20, then a 50-record page
    expect(result.sessions.map((s) => s.sourceId)).toEqual(['a', 'b', 'c']);
    expect(result.scannedMatches).toBe(57);
    expect(result.scanTruncated).toBe(false);
  });
  it('reports a partial window instead of claiming only one historical session exists', async () => {
    const records = Array.from({ length: 500 }, (_, i) => h('same', `e${i}`, 500 - i));
    const result = await findHistorySessions(
      async (size, offset) => ({
        hits: records.slice(offset, offset + size),
        total: records.length,
        offset,
      }),
      3,
      0,
    );
    expect(result.sessions).toHaveLength(1);
    expect(result.scannedMatches).toBe(250);
    expect(result.scanTruncated).toBe(true);
    expect(result.nextOffset).toBe(250);
  });
});
