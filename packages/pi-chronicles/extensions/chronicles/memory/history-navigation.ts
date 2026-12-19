/** Conversation navigation over the existing, lossless history archive.
 *
 * Use indexed `data.parentId` and stored computed v1 links for children.
 * `read` returns original bytes from the archive, so the
 * session file and its filesystem ordering are not needed at read time.
 * Pi forks that create a new file carry `parentSession` in the header, which
 * is projected into each child's indexed metadata. Copy-on-fork entries are
 * NOT new branches: only previously unseen child entry IDs are exposed.
 */

import { basename, isAbsolute, normalize } from 'node:path';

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
  parentSourceId?: string;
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
  /** Null means search was bounded and no local continuation was verified. */
  hasMoreAfter: boolean | null;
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
const MAX_SEARCH_OFFSET = 1000;
const MAX_QUERY_BYTES = 8192;
const MAX_ROOT_SCAN_ENTRIES = 1050;
const PREVIEW_BYTES = 1200;
const MAX_BRANCHES = 12;

function record(value: unknown): ReadRecord {
  if (!value || typeof value !== 'object' || !('entry' in value))
    throw new Error('Archive returned an invalid history record.');
  return value as ReadRecord;
}
function archivedPathEquals(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  // Redundant separators and dot components need no live directory. Do not
  // collapse '..': if a preceding component was a symlink that changes meaning.
  const parentTraversal = /[\\/]\.\.(?:[\\/]|$)/u;
  return (
    isAbsolute(a) &&
    isAbsolute(b) &&
    basename(a) === basename(b) &&
    !parentTraversal.test(a) &&
    !parentTraversal.test(b) &&
    normalize(a) === normalize(b)
  );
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
function hasSearchToken(id: string): boolean {
  // The archive tokenizer splits on non-alphanumeric characters and drops
  // tokens over 256 UTF-8 bytes. A surviving token is needed to prove absence.
  return (id.match(/[\p{Alphabetic}\p{Number}]+/gu) ?? []).some(
    (token) => Buffer.byteLength(token) <= 256,
  );
}

async function readChildren(
  request: NativeRequest,
  parent: EntryMeta,
  selector: { childrenOf: string } | { roots: true },
  signal: AbortSignal | undefined,
  limit = MAX_BRANCHES + 1,
): Promise<{ local: EntryMeta[]; localTruncated: boolean }> {
  signal?.throwIfAborted();
  const page = (await request(
    'read',
    {
      sourceId: parent.sourceId,
      entryId: { ...selector, limit },
    },
    signal,
  )) as { children: EntryMeta[]; childrenTruncated: boolean };
  if (!Array.isArray(page?.children) || typeof page.childrenTruncated !== 'boolean')
    throw new Error('Archive returned invalid history children.');
  return { local: page.children, localTruncated: page.childrenTruncated };
}

async function searchAll(
  request: NativeRequest,
  query: string,
  signal: AbortSignal | undefined,
  maxHits = MAX_SIBLINGS,
  filters?: Record<string, string>,
): Promise<{ hits: EntryMeta[]; truncated: boolean }> {
  const hits: EntryMeta[] = [];
  let total = 0;
  for (let offset = 0; offset <= MAX_SEARCH_OFFSET && hits.length < maxHits; ) {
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
    offset += page.hits.length;
    if (offset >= total || page.hits.length === 0) break;
  }
  return { hits, truncated: total > hits.length };
}

async function readRoots(
  request: NativeRequest,
  header: EntryMeta,
  signal?: AbortSignal,
  limit = MAX_BRANCHES + 1,
) {
  try {
    return await readChildren(request, header, { roots: true }, signal, limit);
  } catch (error) {
    const native = error as { code?: string; message?: string } | null;
    if (
      native?.code !== 'INVALID_ARGUMENT' ||
      native.message !== 'INVALID_ARGUMENT: childrenOf must be a string'
    )
      throw error;
  }
  // An old helper can rank hits, but it cannot rank any row out of this
  // source-scoped physical prefix: the entire range fits the search window.
  const prefix = await searchAll(
    request,
    `line:[2 TO ${MAX_ROOT_SCAN_ENTRIES + 1}]`,
    signal,
    MAX_ROOT_SCAN_ENTRIES,
    { sourceId: header.sourceId },
  );
  if (prefix.truncated) return { local: [], localTruncated: true };
  const roots = prefix.hits
    .filter(
      (hit) =>
        hit.entryId !== '@header' &&
        (hit.parentId === null || hit.parentId === undefined || hit.parentId === '@header'),
    )
    .sort(byLine);
  return {
    local: roots.slice(0, limit),
    localTruncated: prefix.hits.length === MAX_ROOT_SCAN_ENTRIES || roots.length > limit,
  };
}

async function originalHasEntry(
  request: NativeRequest,
  ref: HistoryEntryRef,
  signal: AbortSignal | undefined,
  originalEntries: Map<string, boolean>,
): Promise<boolean> {
  const id = key(ref);
  const known = originalEntries.get(id);
  if (known !== undefined) return known;
  signal?.throwIfAborted();
  let present = true;
  try {
    record(await request('read', { ...ref, rawLimit: 1, ancestors: 0 }, signal));
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'NOT_FOUND') throw error;
    present = false;
  }
  signal?.throwIfAborted();
  originalEntries.set(id, present);
  return present;
}

/** Find direct children indexed under a parentId. The first-created child in
 * the same source is the default continuation. Other in-file branches and
 * verified newly created children in a `parentSession` file are references.
 */
async function childrenOf(
  request: NativeRequest,
  parent: EntryMeta,
  signal: AbortSignal | undefined,
  parentIds: Map<string, string | undefined>,
  originalEntries: Map<string, boolean>,
  orderedPage = false,
): Promise<{
  local: EntryMeta[];
  forks: EntryMeta[];
  localTruncated: boolean;
  forksTruncated?: boolean;
}> {
  const forks: EntryMeta[] = [];
  const localLimit = orderedPage ? PAGE_SIZE : MAX_BRANCHES + 1;
  if (parent.entryId === '@header') {
    // Session headers aren't tree nodes. Follow the first root in source order.
    return { ...(await readRoots(request, parent, signal, localLimit)), forks };
  }
  const selector = { childrenOf: parent.entryId };
  if (parent.sessionVersion !== undefined && parent.sessionVersion < 2)
    return { ...(await readChildren(request, parent, selector, signal, localLimit)), forks };
  // Tantivy quotes escape the next literal character, not JSON control codes.
  const query = `data.parentId:"${parent.entryId.replace(/["\\]/gu, '\\$&')}"`;
  const global =
    Buffer.byteLength(query) <= MAX_QUERY_BYTES
      ? await searchAll(request, query, signal)
      : { hits: [], truncated: true };
  const candidates = global.hits.filter((hit) => hit.parentId === parent.entryId);
  const forksTruncated =
    global.truncated || (candidates.length === 0 && !hasSearchToken(parent.entryId));
  const { local, localTruncated } = forksTruncated
    ? await readChildren(request, parent, selector, signal, localLimit)
    : {
        local: candidates.filter((hit) => hit.sourceId === parent.sourceId).sort(byLine),
        localTruncated: false,
      };
  // A relevance-truncated candidate set cannot prove the timestamp-ordered fork prefix.
  if (orderedPage && forksTruncated) return { local, forks, localTruncated, forksTruncated };
  const originalIds = new Set(local.map((hit) => hit.entryId));
  const visited = new Set<string>();
  for (const hit of candidates) {
    if (hit.sourceId === parent.sourceId || !hit.parentSession || originalIds.has(hit.entryId))
      continue; // Same-source children and Pi's copied ancestry aren't forks.
    if (visited.has(key(hit))) continue;
    if (!parentIds.has(hit.sourceId)) {
      signal?.throwIfAborted();
      const header = record(
        await request(
          'read',
          { sourceId: hit.sourceId, entryId: '@header', rawLimit: 1, ancestors: 0 },
          signal,
        ),
      );
      signal?.throwIfAborted();
      parentIds.set(hit.sourceId, header.entry.parentSourceId);
    }
    const parentId = parentIds.get(hit.sourceId);
    if (
      parentId !== undefined
        ? parentId !== parent.sourceId
        : !archivedPathEquals(hit.parentSession, parent.sourcePath)
    )
      continue;
    visited.add(key(hit));
    // Pi can copy an entry with a different parent (for example when removing
    // a label), and the local sibling list can be capped. Check the source ID
    // and entry ID together rather than inferring absence from that list.
    if (
      await originalHasEntry(
        request,
        { sourceId: parent.sourceId, entryId: hit.entryId },
        signal,
        originalEntries,
      )
    )
      continue;
    forks.push(hit);
  }
  forks.sort(
    (a, b) =>
      (a.timestamp ?? '').localeCompare(b.timestamp ?? '') ||
      a.sourceId.localeCompare(b.sourceId) ||
      byLine(a, b),
  );
  return { local, forks, localTruncated, forksTruncated };
}

function alternatives(
  direct: Awaited<ReturnType<typeof childrenOf>>,
  followed?: HistoryEntryRef,
): ConversationBranch[] {
  function branch(child: EntryMeta, kind: ConversationBranch['kind']) {
    return {
      sourceId: child.sourceId,
      entryId: child.entryId,
      kind,
      ...(child.sessionId ? { sessionId: child.sessionId } : {}),
    };
  }
  return [
    ...direct.local
      .filter((child) => !followed || key(child) !== key(followed))
      .map((child) => branch(child, 'in-session')),
    ...direct.forks.map((child) => branch(child, 'forked-session')),
  ];
}

export async function orderedBranches(
  request: NativeRequest,
  ref: HistoryEntryRef,
  followedEntryId?: string,
  signal?: AbortSignal,
) {
  const anchor = record(await request('read', { ...ref, rawLimit: 1, ancestors: 0 }, signal));
  const direct = await childrenOf(request, anchor.entry, signal, new Map(), new Map(), true);
  const rows = alternatives(
    direct,
    followedEntryId === undefined
      ? undefined
      : { sourceId: ref.sourceId, entryId: followedEntryId },
  );
  const seen = new Set<string>();
  return {
    rows: rows.filter((row) => !seen.has(key(row)) && seen.add(key(row))),
    capped: Boolean(direct.localTruncated || direct.forksTruncated),
  };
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
  const parentIds = new Map<string, string | undefined>();
  const originalEntries = new Map<string, boolean>();
  const childCache = new Map<string, Awaited<ReturnType<typeof childrenOf>>>();
  async function children(meta: EntryMeta) {
    const k = key(meta);
    let result = childCache.get(k);
    if (!result) {
      result = await childrenOf(request, meta, signal, parentIds, originalEntries);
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
  // A full window can exceed the shared reader's queue if previews start together.
  const raws: ReadRecord[] = [];
  for (const meta of metas) {
    signal?.throwIfAborted();
    if (
      key(meta) === key(initial.entry) &&
      (args.rawOffset ?? 0) === 0 &&
      rawLimit <= PREVIEW_BYTES
    ) {
      raws.push(initial);
      continue;
    }
    raws.push(
      record(
        await request(
          'read',
          { sourceId: meta.sourceId, entryId: meta.entryId, rawOffset: 0, rawLimit: PREVIEW_BYTES },
          signal,
        ),
      ),
    );
  }
  const entries: ContextEntry[] = [];
  for (let i = 0; i < metas.length; i++) {
    signal?.throwIfAborted();
    const meta = metas[i]!;
    const direct = await children(meta);
    const bounded = direct.localTruncated || direct.forksTruncated;
    if (bounded)
      warnings.push(
        `Branch search for ${meta.sourceId}/${meta.entryId} was bounded; additional successors or forks may exist.`,
      );
    const branches = alternatives(direct, metas[i + 1]);
    const entry = brief(meta, raws[i]!);
    entry.branches = branches.slice(0, MAX_BRANCHES);
    if (branches.length > MAX_BRANCHES || bounded) entry.branchesTruncated = true;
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
    hasMoreAfter: moreChildren.local.some((child) => !visited.has(key(child)))
      ? true
      : moreChildren.localTruncated
        ? null
        : false,
    previous: { sourceId: first.sourceId, entryId: first.entryId },
    next: { sourceId: last.sourceId, entryId: last.entryId },
    warnings: [...new Set(warnings)],
  };
  return { ...initial, context };
}
