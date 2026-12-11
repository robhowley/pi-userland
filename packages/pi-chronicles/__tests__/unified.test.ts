import { mkdtemp, mkdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { unifiedSearch } from '../extensions/chronicles/index.js';
import { readKnowledge } from '../extensions/chronicles/memory/read.js';
import type { MemoryConfig } from '../extensions/chronicles/memory/config.js';
import type { MemorySearch } from '../extensions/chronicles/memory/search.js';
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
    flush: vi.fn(async () => undefined),
    request: vi.fn(async () => ({
      hits: [{ sourceId: 'src', entryId: 'entry', snippet: 'original' }],
      total: 1,
      offset: 0,
    })),
  } as unknown as ChroniclesRuntime;
  return { memory, runtime };
}
function parsed(result: Awaited<ReturnType<typeof unifiedSearch>>) {
  return JSON.parse((result.content[0]!.text as string).split('\n').slice(1).join('\n')) as {
    knowledge: any;
    history: any;
    partial: string[];
  };
}

describe('unified retrieval', () => {
  it('searches both stores with one invocation and keeps result sets separate', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    const res = parsed(await unifiedSearch({ query: 'timeout' }, cfg, true, memory, runtime));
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
      const res = parsed(await unifiedSearch({ query: 'timeout' }, cfg, history, memory, runtime));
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
        cfg,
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
  it('reports a failed backend rather than pretending to have no evidence', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    vi.mocked(runtime.request).mockRejectedValueOnce(new Error('index corrupted'));
    const res = parsed(await unifiedSearch({ query: 'timeout' }, cfg, true, memory, runtime));
    expect(res.knowledge.hits).toHaveLength(1);
    expect(res.partial[0]).toContain('index corrupted');
    await expect(
      unifiedSearch({ query: 'timeout', source: 'history' }, cfg, true, memory, runtime),
    ).resolves.toBeDefined();
  });
  it('rejects blank queries when curated knowledge would be searched', async () => {
    const cfg = await config();
    const { memory, runtime } = stubs();
    await expect(unifiedSearch({ query: '' }, cfg, true, memory, runtime)).rejects.toThrow(
      'nonblank',
    );
  });
});

describe('cross-source grouping', () => {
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
    const res = parsed(await unifiedSearch({ query: 'timeout' }, cfg, true, memory, runtime));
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
    vi.mocked(runtime.request).mockResolvedValue({
      entry: { sourceId: 'src', sessionId: 'original', sourcePath: '/sessions/original.jsonl' },
    });
    const res = parsed(
      await unifiedSearch({ query: 'timeout', source: 'knowledge' }, cfg, true, memory, runtime),
    );
    expect(res.knowledge.hits[0].linkedHistory[0].references[0].resolution).toBe('verified');
    expect(res.knowledge.hits[0].linkedHistory[0].sessionId).toBe('original');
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
    const res = parsed(await unifiedSearch({ query: 'timeout' }, cfg, false, memory, runtime));
    expect(res.knowledge.hits[0].linkedHistory[0].references[0].resolution).toBe('unavailable');
    expect(res.history).toBeUndefined();
    expect(runtime.request).not.toHaveBeenCalled();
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
    await expect(readKnowledge(cfg, { bundle: 'project', path: 'escape/a.md' })).rejects.toThrow(
      'symlinks',
    );
  });
});
