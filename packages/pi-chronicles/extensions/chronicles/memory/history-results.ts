import { historyResource, type HistoryCitation } from './provenance.js';

const MAX_ENTRIES_PER_SESSION = 3;
const MAX_REFERENCE_LOOKUPS = 12;

type ReadArgs = { source: 'history'; sourceId: string; entryId: string };

export interface MatchingEntry {
  entryId: string;
  role?: string;
  type?: string;
  timestamp?: string;
  snippet?: string;
  score?: number;
  resource: string;
  read: ReadArgs;
}

export interface HistorySession {
  source: 'history';
  sourceId: string;
  sessionId?: string;
  sourcePath?: string;
  timestamp?: string;
  matchesInWindow: number;
  matchingEntries: MatchingEntry[];
  read: ReadArgs;
}

export interface CitedEntry extends HistoryCitation {
  read: ReadArgs;
  /** `matched` is an exact entry match, not merely a match in the same session. */
  resolution: 'matched' | 'verified' | 'missing' | 'unchecked' | 'unavailable';
}

export interface LinkedSession {
  source: 'history';
  sourceId: string;
  sessionId?: string;
  sourcePath?: string;
  timestamp?: string;
  references: CitedEntry[];
  matchedQuery: boolean;
  matchesInWindow?: number;
  matchingEntries?: MatchingEntry[];
  read: ReadArgs;
  /** Only the first memory owns the expanded session object. */
  shownUnder?: { bundle: string; path: string };
}

export interface KnowledgeResultHit extends Record<string, unknown> {
  source: 'knowledge';
  bundle: string;
  path: string;
  historyCitations?: HistoryCitation[];
  linkedHistory?: LinkedSession[];
}

function stringField(hit: Record<string, unknown>, field: string): string | undefined {
  const value = hit[field];
  return typeof value === 'string' && value.length ? value : undefined;
}

/** Group matched *records* by sourceId (the unique session-file identity).
 * Preserve the backend's best-first ranking **within history**, never compare
 * those scores against curated OKF search scores.
 */
export function groupHistoryEntries(hits: readonly Record<string, unknown>[]): HistorySession[] {
  const bySource = new Map<string, HistorySession>();
  for (const hit of hits) {
    const sourceId = stringField(hit, 'sourceId');
    const entryId = stringField(hit, 'entryId');
    if (!sourceId || !entryId) continue;
    let session = bySource.get(sourceId);
    if (!session) {
      const sessionId = stringField(hit, 'sessionId');
      const sourcePath = stringField(hit, 'sourcePath');
      const timestamp = stringField(hit, 'timestamp');
      session = {
        source: 'history',
        sourceId,
        ...(sessionId ? { sessionId } : {}),
        ...(sourcePath ? { sourcePath } : {}),
        ...(timestamp ? { timestamp } : {}),
        matchesInWindow: 0,
        matchingEntries: [],
        read: { source: 'history', sourceId, entryId },
      };
      bySource.set(sourceId, session);
    }
    session.matchesInWindow++;
    if (session.matchingEntries.length >= MAX_ENTRIES_PER_SESSION) continue;
    // A malformed duplicate should not consume a representative entry slot.
    if (session.matchingEntries.some((entry) => entry.entryId === entryId)) continue;
    const score = hit['score'];
    const snippet = stringField(hit, 'snippet');
    const role = stringField(hit, 'role');
    const type = stringField(hit, 'type');
    const timestamp = stringField(hit, 'timestamp');
    session.matchingEntries.push({
      entryId,
      ...(role ? { role } : {}),
      ...(type ? { type } : {}),
      ...(timestamp ? { timestamp } : {}),
      ...(snippet ? { snippet: snippet.slice(0, 360) } : {}),
      ...(typeof score === 'number' && Number.isFinite(score) ? { score } : {}),
      resource: historyResource(sourceId, entryId),
      read: { source: 'history', sourceId, entryId },
    });
  }
  return [...bySource.values()];
}

function referencesBySession(
  citations: readonly HistoryCitation[],
): Map<string, HistoryCitation[]> {
  const bySource = new Map<string, HistoryCitation[]>();
  for (const citation of citations) {
    const refs = bySource.get(citation.sourceId) ?? [];
    if (!refs.some((ref) => ref.entryId === citation.entryId)) refs.push(citation);
    bySource.set(citation.sourceId, refs);
  }
  return bySource;
}

export function linkedSourceIds(hits: readonly KnowledgeResultHit[]): Set<string> {
  return new Set(hits.flatMap((hit) => (hit.historyCitations ?? []).map((c) => c.sourceId)));
}

export type EntryLookup = (
  sourceId: string,
  entryId: string,
) => Promise<{ sourceId?: string; sessionId?: string; sourcePath?: string; timestamp?: string }>;

/** Attach explicit source links, enrich a bounded number with indexed metadata,
 * and suppress already-linked sessions from the independent query results.
 * Even a missing or unindexed provenance entry remains a readable pointer.
 */
export async function attachLinkedHistory(
  knowledge: KnowledgeResultHit[],
  sessions: readonly HistorySession[],
  limit: number,
  lookup?: EntryLookup,
  signal?: AbortSignal,
): Promise<{ knowledge: KnowledgeResultHit[]; history: HistorySession[]; warnings: string[] }> {
  const bySource = new Map(sessions.map((session) => [session.sourceId, session]));
  const linked = linkedSourceIds(knowledge);
  const firstAppearance = new Map<string, { bundle: string; path: string }>();
  const seenEntries = new Map<
    string,
    { sourceId?: string; sessionId?: string; sourcePath?: string; timestamp?: string } | null
  >();
  const warnings: string[] = [];
  let lookups = 0;
  for (const hit of knowledge) {
    signal?.throwIfAborted();
    const nested: LinkedSession[] = [];
    for (const [sourceId, citations] of referencesBySession(hit.historyCitations ?? [])) {
      signal?.throwIfAborted();
      const matching = bySource.get(sourceId);
      const cited: CitedEntry[] = [];
      let metadata: Awaited<ReturnType<EntryLookup>> | undefined;
      for (const citation of citations) {
        signal?.throwIfAborted();
        const key = `${sourceId}\0${citation.entryId}`;
        const matched =
          matching?.matchingEntries.some((entry) => entry.entryId === citation.entryId) ?? false;
        let resolution: CitedEntry['resolution'] = lookup ? 'unchecked' : 'unavailable';
        if (matched) resolution = 'matched';
        else if (seenEntries.has(key)) {
          const existing = seenEntries.get(key);
          resolution = existing ? 'verified' : 'missing';
          if (existing && !metadata) metadata = existing;
        } else if (lookup && lookups < MAX_REFERENCE_LOOKUPS) {
          lookups++;
          try {
            const found = await lookup(sourceId, citation.entryId);
            if (found.sourceId && found.sourceId !== sourceId)
              throw new Error('archive returned a different sourceId');
            seenEntries.set(key, found);
            if (!metadata) metadata = found;
            resolution = 'verified';
          } catch (error) {
            if (
              (error as { code?: string }).code === 'NOT_FOUND' ||
              String(error).includes('NOT_FOUND')
            ) {
              seenEntries.set(key, null);
              resolution = 'missing';
            } else {
              // Transient failures are not absence. Do not claim missing evidence.
              warnings.push(
                `Could not resolve historical source ${citation.resource}: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`,
              );
            }
          }
        }
        cited.push({
          ...citation,
          read: { source: 'history', sourceId, entryId: citation.entryId },
          resolution,
        });
      }
      const existing = firstAppearance.get(sourceId);
      if (!existing) firstAppearance.set(sourceId, { bundle: hit.bundle, path: hit.path });
      const sessionId = matching?.sessionId ?? metadata?.sessionId;
      const sourcePath = matching?.sourcePath ?? metadata?.sourcePath;
      const timestamp = matching?.timestamp ?? metadata?.timestamp;
      nested.push({
        source: 'history',
        sourceId,
        ...(sessionId ? { sessionId } : {}),
        ...(sourcePath ? { sourcePath } : {}),
        ...(timestamp ? { timestamp } : {}),
        references: cited,
        matchedQuery: matching !== undefined,
        ...(!existing && matching
          ? { matchesInWindow: matching.matchesInWindow, matchingEntries: matching.matchingEntries }
          : {}),
        read: { source: 'history', sourceId, entryId: citations[0]!.entryId },
        ...(existing ? { shownUnder: existing } : {}),
      });
    }
    delete hit.historyCitations;
    if (nested.length) hit.linkedHistory = nested;
  }
  return {
    knowledge,
    history: sessions.filter((session) => !linked.has(session.sourceId)).slice(0, limit),
    warnings,
  };
}

const MAX_SCANNED_HISTORY_RECORDS = 250;
const MAX_NATIVE_PAGE_SIZE = 50;
const MAX_BACKEND_OFFSET = 1000;

export interface HistoryPage {
  hits?: Record<string, unknown>[];
  total?: number;
  offset?: number;
  tookMs?: number;
}

export interface GroupedHistorySearch {
  sessions: HistorySession[];
  totalMatches: number;
  scannedMatches: number;
  offset: number;
  nextOffset?: number;
  scanTruncated: boolean;
  tookMs?: number;
  fetchError?: string;
}

/** Search historical *records*, collecting distinct session files without
 * changing the Rust/Tantivy index. A bounded overfetch prevents one noisy
 * session from consuming the entire history result limit.
 */
export async function findHistorySessions(
  getPage: (limit: number, offset: number) => Promise<HistoryPage>,
  limit: number,
  offset: number,
  linkedSources: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
): Promise<GroupedHistorySearch> {
  const hits: Record<string, unknown>[] = [];
  let next = offset;
  let total = 0;
  let tookMs = 0;
  let pages = 0;
  let fetchError: string | undefined;
  while (hits.length < MAX_SCANNED_HISTORY_RECORDS && next <= MAX_BACKEND_OFFSET) {
    signal?.throwIfAborted();
    const batchSize = Math.min(
      MAX_NATIVE_PAGE_SIZE,
      MAX_SCANNED_HISTORY_RECORDS - hits.length,
      pages === 0 ? Math.max(20, limit * 4) : MAX_NATIVE_PAGE_SIZE,
    );
    let page: HistoryPage;
    try {
      page = await getPage(batchSize, next);
    } catch (error) {
      if (pages === 0) throw error;
      fetchError = error instanceof Error ? error.message : String(error);
      break;
    }
    const batch = Array.isArray(page.hits) ? page.hits : [];
    if (pages === 0) total = typeof page.total === 'number' ? page.total : batch.length;
    tookMs += typeof page.tookMs === 'number' ? page.tookMs : 0;
    hits.push(...batch);
    pages++;
    const old = next;
    next += batch.length;
    if (!batch.length || next <= old || next >= total || batch.length < batchSize) break;
    const distinct = groupHistoryEntries(hits).filter(
      (group) => !linkedSources.has(group.sourceId),
    );
    if (distinct.length >= limit) break;
  }
  const groups = groupHistoryEntries(hits);
  const scanTruncated = next < total;
  return {
    sessions: groups,
    totalMatches: total,
    scannedMatches: hits.length,
    offset,
    ...(scanTruncated && next <= MAX_BACKEND_OFFSET ? { nextOffset: next } : {}),
    scanTruncated,
    ...(pages ? { tookMs } : {}),
    ...(fetchError ? { fetchError } : {}),
  };
}
