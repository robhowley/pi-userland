import { tryHistoryResource, type HistoryCitation } from './provenance.js';

const MAX_ENTRIES_PER_SESSION = 3;
const MAX_REFERENCE_LOOKUPS = 12;

type ReadArgs = { source: 'history'; sourceId: string; entryId: string };

export interface MatchingEntry {
  entryId?: string;
  role?: string;
  type?: string;
  timestamp?: string;
  snippet?: string;
  score?: number;
  resource?: string;
  read?: ReadArgs;
}

export interface HistorySession {
  source: 'history';
  sourceId: string;
  sessionId?: string;
  sourcePath?: string;
  timestamp?: string;
  matchesInWindow: number;
  matchingEntries: MatchingEntry[];
  read?: ReadArgs;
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
  referencesOmitted?: number;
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

function stringField(
  hit: Record<string, unknown>,
  field: string,
  maxLength = Number.POSITIVE_INFINITY,
): string | undefined {
  const value = hit[field];
  return typeof value === 'string' && value.length && value.length <= maxLength ? value : undefined;
}

/** Group matched *records* by sourceId (the unique session-file identity).
 * Preserve the backend's best-first ranking **within history**, never compare
 * those scores against curated OKF search scores.
 */
export function groupHistoryEntries(hits: readonly Record<string, unknown>[]): HistorySession[] {
  const bySource = new Map<string, HistorySession>();
  for (const hit of hits) {
    const sourceId = stringField(hit, 'sourceId', 256);
    if (!sourceId) continue;
    const id = stringField(hit, 'entryId', 256);
    // Native reads use exact keys, not paths. An ID may be readable without
    // being a valid URI segment. Keep the match even when neither form is safe.
    const entryId = id && !/\p{Cs}/u.test(id) ? id : undefined;
    const read = entryId ? ({ source: 'history', sourceId, entryId } as const) : undefined;
    const resource = entryId && tryHistoryResource(sourceId, entryId);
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
      };
      bySource.set(sourceId, session);
    }
    session.matchesInWindow++;
    if (read && !session.read) session.read = read;
    if (session.matchingEntries.length >= MAX_ENTRIES_PER_SESSION) continue;
    // A duplicate locator should not consume a representative entry slot.
    if (entryId && session.matchingEntries.some((entry) => entry.entryId === entryId)) continue;
    const score = hit['score'];
    const snippet = stringField(hit, 'snippet');
    const role = stringField(hit, 'role');
    const type = stringField(hit, 'type');
    const timestamp = stringField(hit, 'timestamp');
    session.matchingEntries.push({
      ...(entryId ? { entryId } : {}),
      ...(role ? { role } : {}),
      ...(type ? { type } : {}),
      ...(timestamp ? { timestamp } : {}),
      ...(snippet ? { snippet: snippet.slice(0, 360) } : {}),
      ...(typeof score === 'number' && Number.isFinite(score) ? { score } : {}),
      ...(resource ? { resource } : {}),
      ...(read ? { read } : {}),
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
export const MAX_HISTORY_OFFSET = MAX_BACKEND_OFFSET + MAX_NATIVE_PAGE_SIZE - 1;

/** Ranks in the final native batch are still valid tool cursors. */
export function historyBatchArgs(limit: number, offset: number) {
  const nativeOffset = Math.min(offset, MAX_BACKEND_OFFSET);
  return {
    limit: Math.min(MAX_NATIVE_PAGE_SIZE, limit + offset - nativeOffset),
    offset: nativeOffset,
  };
}

export interface HistoryPage {
  hits?: Record<string, unknown>[];
  total?: number;
  offset?: number;
  tookMs?: number;
}

export interface GroupedHistorySearch {
  sessions: HistorySession[];
  /** Rank of the first record for each group in this window; not tool output. */
  firstOffsets: ReadonlyMap<string, number>;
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
  scanLimit = MAX_SCANNED_HISTORY_RECORDS,
): Promise<GroupedHistorySearch> {
  const hits: Record<string, unknown>[] = [];
  const firstOffsets = new Map<string, number>();
  let independent = 0;
  let next = offset;
  let total = 0;
  let tookMs = 0;
  let pages = 0;
  let fetchError: string | undefined;
  scan: while (hits.length < scanLimit && next <= MAX_HISTORY_OFFSET) {
    signal?.throwIfAborted();
    const batchSize = Math.min(
      MAX_NATIVE_PAGE_SIZE,
      scanLimit - hits.length,
      pages === 0 ? Math.max(20, limit * 4) : MAX_NATIVE_PAGE_SIZE,
    );
    const batchArgs = historyBatchArgs(batchSize, next);
    let page: HistoryPage;
    try {
      page = await getPage(batchArgs.limit, batchArgs.offset);
    } catch (error) {
      signal?.throwIfAborted();
      if (pages === 0) throw error;
      fetchError = error instanceof Error ? error.message : String(error);
      break;
    }
    const skip = next - batchArgs.offset;
    const records = Array.isArray(page.hits) ? page.hits : [];
    const batch = records.slice(skip, skip + batchSize);
    if (pages === 0)
      total = typeof page.total === 'number' ? page.total : batchArgs.offset + records.length;
    tookMs += typeof page.tookMs === 'number' ? page.tookMs : 0;
    pages++;
    for (const hit of batch) {
      const sourceId = stringField(hit, 'sourceId', 256);
      if (sourceId && !firstOffsets.has(sourceId)) {
        if (!linkedSources.has(sourceId)) {
          // Do not consume the first record belonging to the next distinct group.
          if (independent === limit) break scan;
          independent++;
        }
        firstOffsets.set(sourceId, next);
      }
      hits.push(hit);
      next++;
    }
    if (!batch.length || next >= total || records.length < batchArgs.limit) break;
  }
  const scanTruncated = next < total;
  return {
    sessions: groupHistoryEntries(hits),
    firstOffsets,
    totalMatches: total,
    scannedMatches: hits.length,
    offset,
    ...(scanTruncated && next > offset && next <= MAX_HISTORY_OFFSET ? { nextOffset: next } : {}),
    scanTruncated,
    ...(pages ? { tookMs } : {}),
    ...(fetchError ? { fetchError } : {}),
  };
}

function showsHistoryMatch(link: LinkedSession): boolean {
  return Boolean(link.matchedQuery && link.matchingEntries && link.references.length);
}

/** Fit the joined response in bytes, then advance only past groups still visible
 * independently or as expanded query matches under a retained knowledge hit.
 * May trim the input's knowledge hits and matching entry arrays in place.
 */
export function fitSearchResponse(
  payload: {
    knowledge?: { hits: KnowledgeResultHit[]; [key: string]: unknown };
    [key: string]: unknown;
  },
  scanned: GroupedHistorySearch | undefined,
  limit: number,
  maxBytes: number,
  excluded?: ReadonlySet<string>,
) {
  const history: Omit<GroupedHistorySearch, 'firstOffsets' | 'fetchError'> | undefined =
    scanned && {
      sessions: [],
      totalMatches: scanned.totalMatches,
      scannedMatches: scanned.scannedMatches,
      offset: scanned.offset,
      scanTruncated: scanned.scanTruncated,
      ...(scanned.tookMs !== undefined ? { tookMs: scanned.tookMs } : {}),
    };
  const data = { ...payload, history, truncated: false };
  const knowledge = data.knowledge?.hits ?? [];
  let independentLimit = limit;
  let compact = false;
  while (true) {
    const links = knowledge.flatMap((hit) => hit.linkedHistory ?? []);
    if (history && scanned) {
      // Explicit continuation excludes the ORIGINAL curated scope even when fitting trims links.
      const shown = new Set(
        excluded ?? links.filter(showsHistoryMatch).map((link) => link.sourceId),
      );
      history.sessions = scanned.sessions
        .filter((group) => !shown.has(group.sourceId))
        .slice(0, independentLimit)
        .map((group) =>
          compact
            ? {
                source: group.source,
                sourceId: group.sourceId,
                matchesInWindow: group.matchesInWindow,
                matchingEntries: [],
                ...(group.read ? { read: group.read } : {}),
              }
            : group,
        );
      for (const group of history.sessions) shown.add(group.sourceId);
      const omitted = scanned.sessions.find((group) => !shown.has(group.sourceId));
      const next = omitted ? scanned.firstOffsets.get(omitted.sourceId) : scanned.nextOffset;
      // The provisional join cannot know which sessions should be independent.
      if (next === undefined || data.knowledge?.['metadataPending'] === true)
        delete history.nextOffset;
      else history.nextOffset = next;
    }
    const output = JSON.stringify(data);
    const outputBytes = Buffer.byteLength(output, 'utf8');
    if (outputBytes <= maxBytes) return { data, output };
    const truncationSaved = data.truncated ? 0 : 1; // false -> true
    data.truncated = true;

    const extra = [...(history?.sessions ?? []), ...links].find(
      (group) => (group.matchingEntries?.length ?? 0) > 1,
    );
    const extraReferences = links.find((link) => link.references.length > 1);
    if (extra?.matchingEntries) {
      extra.matchingEntries.pop();
    } else if (extraReferences) {
      extraReferences.referencesOmitted = extraReferences.references.length - 1;
      extraReferences.references.length = 1;
    } else if (history && history.sessions.length > 1) {
      independentLimit = history.sessions.length - 1;
    } else if (knowledge.length) {
      const tail = knowledge[knowledge.length - 1]!.linkedHistory;
      if (tail?.length) {
        let keep = tail.length;
        let bytes = outputBytes - truncationSaved;
        do {
          const link = tail[keep - 1]!;
          // Removing an expanded match can change independent history and its cursor.
          if (history && showsHistoryMatch(link)) break;
          keep--;
          bytes -= Buffer.byteLength(JSON.stringify(link), 'utf8') + (keep > 0 ? 1 : 0);
        } while (keep > 0 && bytes > maxBytes);
        // Always make the first removal, even when it needs a fresh history pass.
        tail.length = Math.min(keep, tail.length - 1);
      } else knowledge.pop();
    } else if (history?.sessions.length && !compact) {
      // Keep the first group to guarantee forward progress, even when its
      // excerpt and optional metadata must be omitted.
      compact = true;
    } else {
      throw new Error('Memory result metadata exceeds the response budget; narrow the query.');
    }
  }
}
