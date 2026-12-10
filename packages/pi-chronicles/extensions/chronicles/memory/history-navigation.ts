/** Conversation navigation over the existing, lossless history archive.
 *
 * The native v1 archive already indexes the original JSONL's `data.parentId`.
 * We use that inverted field to find children and `read` for original bytes;
 * neither the session file nor its filesystem ordering is needed at read time.
 * Pi forks that create a new file carry `parentSession` in the header, which
 * is projected into each child's indexed metadata. Copy-on-fork entries are
 * NOT new branches: only previously unseen child entry IDs are exposed.
 */

import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

type NativeRequest = (
  op: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;

export interface HistoryEntryRef {
  sourceId: string;
  entryId: string;
}
export interface ConversationBranch extends HistoryEntryRef {
  kind: 'in-session' | 'forked-session';
  sessionId?: string;
}

interface EntryMeta extends HistoryEntryRef {
  sourcePath?: string;
  sessionId?: string;
  parentId?: string | null;
  parentSession?: string | null;
  line?: number;
  sessionVersion?: number;
  type?: string;
  role?: string | null;
  timestamp?: string | null;
  rawEncoding?: string;
}
interface ReadRecord {
  entry: EntryMeta;
  raw: string;
  rawEncoding: string;
  totalRawBytes: number;
  rawOffset: number;
  nextRawOffset?: number;
  ancestors?: EntryMeta[];
  ancestorsTruncated?: boolean;
  ancestorWarning?: string;
}
interface SearchPage {
  hits: EntryMeta[];
  total: number;
}
export interface ContextEntry extends HistoryEntryRef {
  sessionId?: string;
  parentId?: string | null;
  line?: number;
  type?: string;
  role?: string | null;
  timestamp?: string | null;
  raw: string;
  rawEncoding: string;
  totalRawBytes: number;
  nextRawOffset?: number;
  branches: ConversationBranch[];
  branchesTruncated?: boolean;
}

export interface HistoryContext {
  entries: ContextEntry[];
  anchorIndex: number;
  beforeReturned: number;
  afterReturned: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  /** Read the first/last returned entry to page backward/forward, without a separate branch ID. */
  previous?: HistoryEntryRef;
  next?: HistoryEntryRef;
  warnings: string[];
}

export interface HistoryReadInput extends HistoryEntryRef {
  before?: number | undefined;
  after?: number | undefined;
  ancestors?: number | undefined;
  rawOffset?: number | undefined;
  rawLimit?: number | undefined;
}

const MAX_SIBLINGS = 150;
const PAGE_SIZE = 50; // Existing native search protocol limit.
const MAX_SEARCH_OFFSET = 1000; // Existing native pagination bound.
const PREVIEW_BYTES = 1200;
const MAX_BRANCHES = 12;

function record(value: unknown): ReadRecord {
  if (!value || typeof value !== 'object' || !('entry' in value))
    throw new Error('Archive returned an invalid history record.');
  return value as ReadRecord;
}
function pathEquals(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  // Ingestion canonicalizes sourcePath, while parentSession retains Pi's path.
  // Resolve only the parent directory so reads still work after JSONL removal.
  try {
    return (
      join(realpathSync(dirname(a)), basename(a)) === join(realpathSync(dirname(b)), basename(b))
    );
  } catch {
    return false;
  }
}
function byLine(a: EntryMeta, b: EntryMeta): number {
  return (
    (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER) ||
    a.entryId.localeCompare(b.entryId)
  );
}
function key(value: HistoryEntryRef): string {
  return `${value.sourceId}\0${value.entryId}`;
}
function quoted(value: string): string {
  return JSON.stringify(value);
}

async function searchAll(
  request: NativeRequest,
  query: string,
  filters: Record<string, string> | undefined,
  signal: AbortSignal | undefined,
  maxHits = MAX_SIBLINGS,
): Promise<{ hits: EntryMeta[]; truncated: boolean }> {
  const hits: EntryMeta[] = [];
  let total = 0;
  for (let offset = 0; offset <= MAX_SEARCH_OFFSET && hits.length < maxHits; offset += PAGE_SIZE) {
    signal?.throwIfAborted();
    const page = (await request(
      'search',
      {
        query,
        limit: Math.min(PAGE_SIZE, maxHits - hits.length),
        offset,
        ...(filters ? { filters } : {}),
      },
      signal,
    )) as SearchPage;
    if (!Array.isArray(page.hits)) throw new Error('Archive search returned invalid hits.');
    total = page.total;
    hits.push(...page.hits);
    if (offset + page.hits.length >= total || page.hits.length === 0) break;
  }
  return { hits, truncated: total > hits.length };
}

/** Find direct children indexed under a parentId. The first-created child in
 * the same source is the default continuation. Other in-file branches and
 * verified newly created children in a `parentSession` file are references.
 */
async function childrenOf(
  request: NativeRequest,
  parent: EntryMeta,
  signal: AbortSignal | undefined,
  legacyCache: Map<string, { hits: EntryMeta[]; truncated: boolean }>,
): Promise<{ local: EntryMeta[]; forks: EntryMeta[]; truncated: boolean }> {
  let local: EntryMeta[] = [];
  const forks: EntryMeta[] = [];
  let truncated = false;
  if (parent.entryId === '@header') {
    // Session headers aren't tree nodes. Expose the earliest root as the first
    // continuation; other roots (e.g. /tree reset) remain branch references.
    const roots = await searchAll(
      request,
      'line:[2 TO 250]',
      { sourceId: parent.sourceId },
      signal,
    );
    local = roots.hits
      .filter(
        (hit) =>
          hit.entryId !== '@header' &&
          (hit.parentId === null || hit.parentId === undefined || hit.parentId === '@header'),
      )
      .sort(byLine);
    return { local, forks: [], truncated: roots.truncated };
  }
  if (parent.sessionVersion !== undefined && parent.sessionVersion < 2) {
    // v1 files lack parentId in their JSON, although ingestion reconstructs it.
    let source = legacyCache.get(parent.sourceId);
    if (!source) {
      source = await searchAll(
        request,
        '',
        { sourceId: parent.sourceId },
        signal,
        MAX_SEARCH_OFFSET + PAGE_SIZE,
      );
      legacyCache.set(parent.sourceId, source);
    }
    local = source.hits.filter((hit) => hit.parentId === parent.entryId);
    truncated = source.truncated;
    return { local: local.sort(byLine), forks: [], truncated };
  }
  const query = `data.parentId:${quoted(parent.entryId)}`;
  const global = await searchAll(request, query, undefined, signal);
  const candidates = global.hits.filter((hit) => hit.parentId === parent.entryId);
  local = candidates.filter((hit) => hit.sourceId === parent.sourceId);
  truncated = global.truncated;
  if (global.truncated) {
    // Cross-source copies can dominate the global search. Always recover the
    // complete local sibling set from an exact sourceId-filtered query.
    const own = await searchAll(request, query, { sourceId: parent.sourceId }, signal);
    local = own.hits.filter((hit) => hit.parentId === parent.entryId);
    truncated ||= own.truncated;
  }
  const originalIds = new Set(local.map((hit) => hit.entryId));
  const visited = new Set<string>();
  for (const hit of candidates) {
    if (
      hit.sourceId === parent.sourceId ||
      !pathEquals(hit.parentSession ?? undefined, parent.sourcePath)
    )
      continue;
    if (originalIds.has(hit.entryId)) continue; // Pi's copied ancestry isn't a new branch.
    if (visited.has(key(hit))) continue;
    visited.add(key(hit));
    forks.push(hit);
  }
  local.sort(byLine);
  forks.sort(
    (a, b) =>
      (a.timestamp ?? '').localeCompare(b.timestamp ?? '') ||
      a.sourceId.localeCompare(b.sourceId) ||
      byLine(a, b),
  );
  return { local, forks, truncated };
}

function brief(meta: EntryMeta, read: ReadRecord): ContextEntry {
  return {
    sourceId: meta.sourceId,
    entryId: meta.entryId,
    ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
    ...(meta.parentId !== undefined ? { parentId: meta.parentId } : {}),
    ...(meta.line !== undefined ? { line: meta.line } : {}),
    ...(meta.type ? { type: meta.type } : {}),
    ...(meta.role !== undefined ? { role: meta.role } : {}),
    ...(meta.timestamp !== undefined ? { timestamp: meta.timestamp } : {}),
    raw: read.raw,
    rawEncoding: read.rawEncoding,
    totalRawBytes: read.totalRawBytes,
    ...(read.nextRawOffset !== undefined ? { nextRawOffset: read.nextRawOffset } : {}),
    branches: [],
  };
}

/** Preserve the exact native read API when context was not requested. */
export async function readHistoricalContext(
  request: NativeRequest,
  args: HistoryReadInput,
  signal?: AbortSignal,
): Promise<ReadRecord & { context?: HistoryContext }> {
  const before = args.before ?? 0;
  const after = args.after ?? 0;
  if (
    !Number.isInteger(before) ||
    before < 0 ||
    before > 20 ||
    !Number.isInteger(after) ||
    after < 0 ||
    after > 20
  ) {
    throw new Error('before and after must be integers from 0 to 20.');
  }
  const withContext = args.before !== undefined || args.after !== undefined;
  const rawLimit = args.rawLimit ?? (withContext ? PREVIEW_BYTES : 16_384);
  const initial = record(
    await request(
      'read',
      {
        sourceId: args.sourceId,
        entryId: args.entryId,
        ancestors: Math.max(before, args.ancestors ?? 0),
        rawOffset: args.rawOffset ?? 0,
        rawLimit,
      },
      signal,
    ),
  );
  if (!withContext) return initial;
  const warnings: string[] = [];
  if (initial.ancestorWarning) warnings.push(initial.ancestorWarning);
  const ancestors = before > 0 ? (initial.ancestors ?? []).slice(-before) : [];
  const metas: EntryMeta[] = [...ancestors, initial.entry];
  const visited = new Set(metas.map(key));
  const legacyCache = new Map<string, { hits: EntryMeta[]; truncated: boolean }>();
  const childCache = new Map<string, Awaited<ReturnType<typeof childrenOf>>>();
  async function children(meta: EntryMeta) {
    const k = key(meta);
    let result = childCache.get(k);
    if (!result) {
      result = await childrenOf(request, meta, signal, legacyCache);
      childCache.set(k, result);
    }
    return result;
  }
  let cursor = initial.entry;
  for (let i = 0; i < after; i++) {
    signal?.throwIfAborted();
    const direct = await children(cursor);
    const next = direct.local.find((value) => !visited.has(key(value)));
    if (!next) break; // Cross-session forks remain alternatives, never followed implicitly.
    visited.add(key(next));
    metas.push(next);
    cursor = next;
  }
  // The anchor index is the count of returned ancestors, not the count of requested ancestors.
  const actualAnchorIndex = ancestors.length;
  const raws = await Promise.all(
    metas.map(async (meta) => {
      signal?.throwIfAborted();
      if (
        key(meta) === key(initial.entry) &&
        (args.rawOffset ?? 0) === 0 &&
        rawLimit <= PREVIEW_BYTES
      )
        return initial;
      return record(
        await request(
          'read',
          { sourceId: meta.sourceId, entryId: meta.entryId, rawOffset: 0, rawLimit: PREVIEW_BYTES },
          signal,
        ),
      );
    }),
  );
  const entries: ContextEntry[] = [];
  for (let i = 0; i < metas.length; i++) {
    signal?.throwIfAborted();
    const meta = metas[i]!;
    const direct = await children(meta);
    if (direct.truncated)
      warnings.push(
        `Branch search for ${meta.sourceId}/${meta.entryId} was bounded; additional forks may exist.`,
      );
    const followed = metas[i + 1];
    const alternatives = [
      ...direct.local
        .filter((child) => !followed || key(child) !== key(followed))
        .map((child) => ({
          sourceId: child.sourceId,
          entryId: child.entryId,
          kind: 'in-session' as const,
          ...(child.sessionId ? { sessionId: child.sessionId } : {}),
        })),
      ...direct.forks.map((child) => ({
        sourceId: child.sourceId,
        entryId: child.entryId,
        kind: 'forked-session' as const,
        ...(child.sessionId ? { sessionId: child.sessionId } : {}),
      })),
    ];
    const entry = brief(meta, raws[i]!);
    entry.branches = alternatives.slice(0, MAX_BRANCHES);
    if (alternatives.length > MAX_BRANCHES || direct.truncated) entry.branchesTruncated = true;
    entries.push(entry);
  }
  const first = metas[0]!;
  const last = metas[metas.length - 1]!;
  const moreChildren = await children(last);
  const context: HistoryContext = {
    entries,
    anchorIndex: actualAnchorIndex,
    beforeReturned: actualAnchorIndex,
    afterReturned: metas.length - actualAnchorIndex - 1,
    hasMoreBefore: Boolean(first.parentId),
    hasMoreAfter: moreChildren.local.length > 0,
    previous: { sourceId: first.sourceId, entryId: first.entryId },
    next: { sourceId: last.sourceId, entryId: last.entryId },
    warnings: [...new Set(warnings)],
  };
  return { ...initial, context };
}
