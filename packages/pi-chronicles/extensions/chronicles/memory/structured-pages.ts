import type { ChroniclesRuntime, FlushResult } from '../capture.js';
import { historySearchArgs } from '../history-tools.js';
import type { SearchInput } from '../index.js';
import { resolveBundleSelection, type MemoryConfig } from './config.js';
import { digest, type PageRun } from './continuation.js';
import type { HistoryPage } from './history-results.js';
import { nativeOptions, type MemorySearchArgs } from './parameters.js';
import { inspectHistoryCitations, type HistoryCitation } from './provenance.js';
import { readKnowledgeDocument } from './read.js';
import type { MemorySearch, MemorySearchResult } from './search.js';

export function knowledgeOptions(args: SearchInput, limit: number, asOf = args.asOf) {
  return nativeOptions({
    query: args.query,
    where: args.where,
    match: args.match,
    fields: args.fields,
    boost: args.boost,
    fuzzy: args.fuzzy,
    asOf,
    snippetLength: args.snippetLength,
    limit,
  } as MemorySearchArgs);
}

export function knowledgeSearchNeedsRetry(result: MemorySearchResult): boolean {
  if (result.metadataPending) return true;
  if (!result.partial || result.completeWithExclusions) return false;
  // Match full diagnostics to capped hits. A ': ' inside the locator would make the prefix ambiguous.
  return (
    !result.warnings.length ||
    !result.warnings.every((warning) =>
      result.hits.some(({ bundle, path, historyCitations }) => {
        const locator = `${bundle}/${path}`;
        return (
          historyCitations?.length === 64 &&
          !locator.includes(': ') &&
          warning === `${locator}: additional history citations omitted (limit 64).`
        );
      }),
    )
  );
}

const RANK_WINDOW = 20;
export async function knowledgePage(
  run: PageRun,
  args: SearchInput,
  config: MemoryConfig,
  memory: Pick<MemorySearch, 'search'>,
  signal?: AbortSignal,
) {
  const selected = resolveBundleSelection(config, args.bundles);
  const asOf = run.previous?.asOf ?? args.asOf ?? new Date().toISOString();
  const result = await memory.search(
    args.query,
    selected,
    knowledgeOptions(args, RANK_WINDOW, asOf),
    signal,
    config.bundles,
  );
  signal?.throwIfAborted();
  const { bundles, warnings, partial, freshness, metadataPending } = result;
  if (knowledgeSearchNeedsRetry(result))
    return run.response(
      { knowledge: { hits: [], warnings, partial, freshness, metadataPending } },
      'retry',
    );
  const rows = result.hits.map(({ bundle, path, title, startLine, endLine, snippet, score }) => ({
    source: 'knowledge' as const,
    bundle,
    path,
    title: title?.slice(0, 512),
    startLine,
    endLine,
    snippet,
    score,
    read: {
      source: 'knowledge' as const,
      bundle,
      path,
      startLine,
      lineCount: Math.max(1, Math.min(100, endLine - startLine + 1)),
    },
  }));
  const fingerprint = digest(
    rows.map(({ bundle, path, startLine, endLine }) => [bundle, path, startLine, endLine]),
  );
  return run.list(
    rows,
    args.limit ?? 5,
    (hits) => ({ knowledge: { hits, bundles, warnings, partial } }),
    fingerprint,
    rows.length === RANK_WINDOW,
    asOf,
  );
}

export async function sessionPage(
  run: PageRun,
  args: SearchInput,
  sourceId: string,
  runtime: ChroniclesRuntime,
  { issues: partial, currentSessionSyncPending }: FlushResult,
  signal?: AbortSignal,
) {
  // A source filter contributes to native scoring. Project only AFTER scanning the original ranked stream.
  const ranks: unknown[] = [];
  const seen = new Set<string>();
  const rows = [];
  let total: number | undefined;
  for (let offset = 0; offset <= 1000; offset += 50) {
    signal?.throwIfAborted();
    const result = (await runtime.request(
      'search',
      historySearchArgs(args.query, 50, offset, args.historyFilters),
      signal,
    )) as HistoryPage;
    if (
      !Number.isSafeInteger(result.total) ||
      !Array.isArray(result.hits) ||
      result.total! < 0 ||
      (total !== undefined && result.total !== total) ||
      result.hits.length !== Math.min(50, result.total! - offset)
    )
      throw new Error('Incomplete or changed history rank window; retry the search.');
    total = result.total!;
    for (const hit of result.hits) {
      const entryId = hit['entryId'];
      ranks.push([hit['sourceId'], entryId, hit['line']]);
      if (hit['sourceId'] !== sourceId) continue;
      if (typeof entryId !== 'string' || !entryId.length)
        throw new Error('Archive returned an invalid match locator.');
      if (seen.has(entryId)) continue;
      seen.add(entryId);
      const snippet = hit['snippet'];
      rows.push({
        entryId,
        score: hit['score'],
        ...(typeof snippet === 'string' ? { snippet: snippet.slice(0, 360) } : {}),
        read: { source: 'history', sourceId, entryId },
      });
    }
    if (ranks.length >= total) break;
  }
  return run.list(
    rows,
    args.limit ?? 5,
    (matchingEntries) => ({ sourceId, matchingEntries, partial, currentSessionSyncPending }),
    digest([total, ranks]),
    ranks.length < total!,
  );
}

export async function linksPage(
  run: PageRun,
  config: MemoryConfig,
  locator: { bundle: string; path: string },
  runtime: ChroniclesRuntime,
  signal?: AbortSignal,
) {
  const text = await readKnowledgeDocument(config, locator);
  signal?.throwIfAborted();
  const fingerprint = digest(text);
  run.checkFingerprint(fingerprint);
  const { citations, truncated } = inspectHistoryCitations(text, 1024);
  const start = run.previous?.position ?? 0;
  const rows: (HistoryCitation & {
    resolution: 'missing' | 'verified';
    read: { source: 'history'; sourceId: string; entryId: string };
  })[] = [];
  for (const citation of citations.slice(start, start + 12)) {
    signal?.throwIfAborted();
    const { sourceId, entryId } = citation;
    let resolution: 'missing' | 'verified' = 'verified';
    try {
      const { entry } = (await runtime.request(
        'read',
        { sourceId, entryId, rawLimit: 1, ancestors: 0 },
        signal,
      )) as { entry?: { sourceId?: string; entryId?: string } };
      if (entry?.sourceId !== sourceId || entry.entryId !== entryId)
        throw new Error('Archive returned a different citation locator.');
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as { code?: string })?.code !== 'NOT_FOUND')
        return run.response(
          {
            ...locator,
            links: [],
            partial: [`Could not verify citation: ${String(error).slice(0, 300)}`],
          },
          'retry',
        );
      resolution = 'missing';
    }
    rows.push({ ...citation, resolution, read: { source: 'history', sourceId, entryId } });
  }
  return run.items(
    rows,
    citations.length,
    (links) => ({ ...locator, links }),
    fingerprint,
    truncated,
  );
}
