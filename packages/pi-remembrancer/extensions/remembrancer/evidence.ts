import { resolve } from 'node:path';
import { readNativeSession } from './native-reader.js';
import { createWarning, type WarningRecord } from './warnings.js';

export type Tip = { file: string; sessionId: string; entryId: string };
export type Checkpoint = Tip & { since: string | null };
export type Source = Pick<Tip, 'sessionId' | 'file'> & { seedSince?: string | null };
export type SeedDefault = { sessionId: string; since: string };
export type Evidence = Tip & {
  role: string;
  text: string;
  cwd: string;
  timestamp: string;
  branchId: string;
  reviewedThrough: string | null;
  editId: string | null;
};
export type ReviewOptions = {
  requestedSince?: string | null;
  seed?: string;
  now?: Date | string | number;
};
export type PreparedReview = {
  tips: Tip[];
  checkpoints: Checkpoint[];
  sourceDefaults: SeedDefault[];
  evidence: Evidence[];
  snapshots: SessionSnapshot[];
  successfulSources: Source[];
  warnings: WarningRecord[];
  incomplete: boolean;
  coverageChanged: boolean;
};
export type Entry = {
  id: string;
  parentId: string | null;
  type: string;
  timestamp?: unknown;
  message?: { role?: string; content?: unknown };
  targetId?: string;
  replacement?: { content?: unknown } | null;
};

const DAY_MS = 86_400_000;

function timestampText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function timestampMillis(value: string): number | null {
  if (!value) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function absoluteTimestamp(value: string): string {
  const milliseconds = timestampMillis(value);
  if (milliseconds === null) throw new Error(`Invalid review timestamp: ${value}`);
  return new Date(milliseconds).toISOString();
}

function earlierFinite(
  existing: string | null | undefined,
  requested: string | null,
): string | null {
  if (requested === null) return existing ?? null;
  if (existing === undefined || existing === null) return requested;
  return existing < requested ? existing : requested;
}

function checkpointSince(
  checkpoint: Checkpoint | undefined,
  source: Source,
  requested: string | null,
) {
  if (checkpoint) {
    if (checkpoint.since === null) return null;
    return earlierFinite(checkpoint.since, requested);
  }
  return earlierFinite(source.seedSince, requested);
}

function isEligible(item: Evidence, since: string | null): boolean {
  if (since === null) return true;
  const itemTime = timestampMillis(item.timestamp);
  return itemTime === null || itemTime >= Date.parse(since);
}

function selectionKey(item: Evidence): string {
  return `${item.entryId}\u0000${item.editId ?? ''}`;
}

function sourceKey(source: Pick<Source, 'sessionId' | 'file'>): string {
  return `${source.sessionId}\u0000${resolve(source.file)}`;
}

function normalizedOptions(options?: ReviewOptions | string): { requestedSince: string | null } {
  if (typeof options === 'string') return { requestedSince: absoluteTimestamp(options) };
  if (!options) return { requestedSince: null };
  if (options.seed !== undefined && options.requestedSince !== undefined)
    throw new Error('Use either seed or requestedSince, not both');
  if (options.seed !== undefined)
    return { requestedSince: resolveSeedSince(options.seed, options.now ?? new Date()) };
  return {
    requestedSince:
      options.requestedSince === undefined || options.requestedSince === null
        ? null
        : absoluteTimestamp(options.requestedSince),
  };
}

export function resolveSeedSince(
  duration: string,
  now: Date | string | number = new Date(),
): string {
  const match = /^([1-9]\d*)d$/.exec(duration);
  if (!match) throw new Error('Seed duration must be a positive integer such as 14d');
  const days = Number(match[1]);
  if (!Number.isSafeInteger(days) || days > Math.floor(Number.MAX_SAFE_INTEGER / DAY_MS))
    throw new Error('Seed duration is out of range');

  const nowMilliseconds =
    now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(now);
  if (!Number.isFinite(nowMilliseconds)) throw new Error('Seed start requires a valid UTC clock');
  const sinceMilliseconds = nowMilliseconds - days * DAY_MS;
  if (!Number.isFinite(sinceMilliseconds)) throw new Error('Seed duration is out of range');
  const since = new Date(sinceMilliseconds);
  if (Number.isNaN(since.getTime())) throw new Error('Seed duration is out of range');
  return since.toISOString();
}

// Internal limits, injectable only for isolated tests. Text and compact-data
// limits use UTF-8 string bytes plus small fixed slots; raw payloads exist for
// only one record at a time.
export const REVIEW_LIMITS = {
  recordBytes: 32 * 1024 * 1024,
  sourceEntries: 20_000,
  sourceBytes: 8 * 1024 * 1024,
  sourceTextBytes: 4 * 1024 * 1024,
  sourceBranches: 512,
  sourceBranchEntries: 100_000,
  totalEntries: 300_000,
  totalBytes: 64 * 1024 * 1024,
  totalTextBytes: 32 * 1024 * 1024,
  totalBranchEntries: 1_000_000,
  sources: 2048,
};
export type ReviewLimits = typeof REVIEW_LIMITS;
export class ReviewLimitError extends Error {}

export type InvalidSessionCategory =
  | 'invalid-json'
  | 'invalid-tree'
  | 'invalid-identity'
  | 'retained-limit';
class InvalidSessionError extends Error {
  constructor(
    readonly category: InvalidSessionCategory,
    message: string,
  ) {
    super(message);
  }
}

export class ReviewBudget {
  readonly limits: ReviewLimits;
  private trees = new WeakSet<SessionTree>();
  private sourcePaths = new Set<string>();
  private entries = 0;
  private bytes = 0;
  private textBytes = 0;
  private branches = 0;
  private sourceVisits = new WeakMap<SessionTree, number>();
  constructor(limits: Partial<ReviewLimits> = {}) {
    this.limits = { ...REVIEW_LIMITS, ...limits };
  }
  reserveSource(file: string) {
    const path = resolve(file);
    if (this.sourcePaths.has(path)) return;
    if (this.sourcePaths.size >= this.limits.sources)
      throw new ReviewLimitError('Aggregate review source limit exceeded');
    this.sourcePaths.add(path);
  }
  retain(tree: SessionTree) {
    if (this.trees.has(tree)) return;
    this.entries += tree.entries.size;
    this.bytes += tree.bytes;
    this.textBytes += tree.textBytes;
    if (
      this.entries > this.limits.totalEntries ||
      this.bytes > this.limits.totalBytes ||
      this.textBytes > this.limits.totalTextBytes
    )
      throw new ReviewLimitError('Aggregate review snapshot limit exceeded');
    this.trees.add(tree);
  }
  visit(tree: SessionTree) {
    const visits = (this.sourceVisits.get(tree) ?? 0) + 1;
    this.sourceVisits.set(tree, visits);
    this.branches++;
    if (this.branches > this.limits.totalBranchEntries)
      throw new ReviewLimitError('Aggregate review branch/evidence limit exceeded');
    if (visits > this.limits.sourceBranchEntries)
      throw new ReviewLimitError('Session ancestry walk limit exceeded');
  }
}

function visibleText(content: unknown, maxBytes = Number.POSITIVE_INFINITY): string {
  if (typeof content === 'string') {
    if (Buffer.byteLength(content) > maxBytes)
      throw new InvalidSessionError(
        'retained-limit',
        'Session retained text/metadata limit exceeded',
      );
    return content;
  }
  if (!Array.isArray(content)) return '';

  const texts: string[] = [];
  let bytes = 0;
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    bytes += Buffer.byteLength(block.text) + (texts.length > 0 ? 1 : 0);
    if (bytes > maxBytes)
      throw new InvalidSessionError(
        'retained-limit',
        'Session retained text/metadata limit exceeded',
      );
    texts.push(block.text);
  }
  return texts.join('\n');
}

/** Native projection retains the same compact tree consumed by review planning. */
export function readSession(
  file: string,
  limits: ReviewLimits = REVIEW_LIMITS,
  prefix?: string,
): SessionTree {
  const result = readNativeSession(file, limits, prefix);
  if (result.ok === false) {
    if (result.error.category)
      throw new InvalidSessionError(result.error.category, result.error.message);
    const error: NodeJS.ErrnoException = new Error(result.error.message);
    if (result.error.code !== undefined) error.code = result.error.code;
    throw error;
  }
  return { ...result.tree, entries: new Map(result.tree.entries) };
}

export type SessionTree = {
  sessionId: string;
  cwd: string;
  entries: Map<string, Entry>;
  tips: Tip[];
  bytes: number;
  textBytes: number;
  branchEntries: number;
};
export type SessionSnapshot = { source: Source; tree: SessionTree };

/** Include only visible user and assistant text on the immutable path to tip. */
export function branchEvidence(
  tree: SessionTree,
  tip: Tip,
  reviewedThrough: string | null = null,
  budget?: ReviewBudget,
): Evidence[] {
  if (tip.sessionId !== tree.sessionId || !tree.entries.has(tip.entryId))
    throw Error('Unknown review boundary');
  const evidence: Evidence[] = [];
  const edits = new Map<string, Entry>();
  let id: string | null = tip.entryId;
  while (id !== null) {
    budget?.visit(tree);
    const e: Entry = tree.entries.get(id)!;
    id = e.parentId;
    if (e.type === 'context_edit' && e.targetId && !edits.has(e.targetId)) edits.set(e.targetId, e);
    const edit = edits.get(e.id);
    edits.delete(e.id);
    const role = e.message?.role;
    if (e.type !== 'message' || (role !== 'user' && role !== 'assistant')) continue;
    const content = edit ? edit.replacement?.content : e.message?.content;
    const text = visibleText(content);
    if (!text) continue;
    evidence.push({
      ...tip,
      entryId: e.id,
      role,
      text,
      cwd: tree.cwd,
      timestamp: timestampText(edit ? edit.timestamp : e.timestamp),
      branchId: tip.entryId,
      reviewedThrough,
      editId: edit?.id ?? null,
    });
  }
  return evidence.reverse();
}

/** Read each source once, then freeze branch evidence and finish boundaries. */
export function prepareReview(
  sources: readonly Source[],
  reviewed: readonly (Tip | Checkpoint)[],
  options?: ReviewOptions | string,
  snapshots: readonly SessionSnapshot[] = [],
  budget = new ReviewBudget(),
): PreparedReview {
  const { requestedSince } = normalizedOptions(options);
  const tips: Tip[] = [];
  const checkpoints: Checkpoint[] = [];
  const sourceDefaults: SeedDefault[] = [];
  const evidence: Evidence[] = [];
  const frozenSnapshots: SessionSnapshot[] = [];
  const successfulSources: Source[] = [];
  const warnings: WarningRecord[] = [];
  let incomplete = false;
  const warnedUnknown = new Set<string>();

  const warnUnknown = (source: Source, item: Evidence) => {
    const key = `${source.sessionId}\u0000${item.branchId}\u0000${selectionKey(item)}`;
    if (warnedUnknown.has(key)) return;
    warnedUnknown.add(key);
    const reason = `selection timestamp unknown for ${item.entryId}${
      item.editId ? ` (edit ${item.editId})` : ''
    }`;
    warnings.push(
      createWarning(`${source.file}: ${reason}`, [source.file], reason, 'unknown-timestamp'),
    );
  };

  const snapshotsBySource = new Map<string, SessionSnapshot>();
  const treesByPath = new Map<string, SessionTree>();
  for (const snapshot of snapshots) {
    const path = resolve(snapshot.source.file);
    const key = sourceKey(snapshot.source);
    budget.reserveSource(path);
    if (snapshotsBySource.has(key)) continue;
    budget.retain(snapshot.tree);
    snapshotsBySource.set(key, snapshot);
    if (!treesByPath.has(path)) treesByPath.set(path, snapshot.tree);
  }
  const sourceKeys = new Set<string>();
  for (const source of sources) {
    const path = resolve(source.file);
    const key = sourceKey(source);
    if (sourceKeys.has(key)) continue;
    sourceKeys.add(key);
    budget.reserveSource(path);
    try {
      const sourceSince =
        source.seedSince === undefined || source.seedSince === null
          ? null
          : absoluteTimestamp(source.seedSince);
      const normalizedSource = { ...source, seedSince: sourceSince };
      const snapshot = snapshotsBySource.get(key);
      const tree =
        snapshot?.tree ?? treesByPath.get(path) ?? readSession(source.file, budget.limits);
      budget.retain(tree);
      if (!treesByPath.has(path)) treesByPath.set(path, tree);
      if (tree.sessionId !== source.sessionId) {
        const reason = 'Session header ID changed';
        incomplete = true;
        warnings.push(
          createWarning(
            `${source.file}: Error: ${reason}`,
            [source.file],
            reason,
            'identity-ambiguity',
          ),
        );
        continue;
      }
      const boundaries = new Map<string, Checkpoint>();
      for (const tip of reviewed) {
        if (tip.sessionId !== source.sessionId) continue;
        const checkpoint: Checkpoint = {
          ...tip,
          since: 'since' in tip ? tip.since : null,
        };
        checkpoint.since = checkpoint.since === null ? null : absoluteTimestamp(checkpoint.since);
        if (!tree.entries.has(checkpoint.entryId))
          throw Error(`Review boundary unavailable: ${checkpoint.entryId}`);
        boundaries.set(checkpoint.entryId, checkpoint);
      }

      const sourceEvidence: Evidence[] = [];
      const sourceTips: Tip[] = [];
      const sourceCheckpoints: Checkpoint[] = [];
      for (const tip of tree.tips) {
        let ancestorId: string | null = tip.entryId;
        let ancestor: Checkpoint | undefined;
        while (ancestorId !== null) {
          budget.visit(tree);
          ancestor = boundaries.get(ancestorId);
          if (ancestor) break;
          const entry = tree.entries.get(ancestorId);
          if (!entry) throw Error(`Review boundary unavailable: ${ancestorId}`);
          ancestorId = entry.parentId;
        }

        const effectiveSince = checkpointSince(ancestor, normalizedSource, requestedSince);
        const previous = new Map<string, string | null>();
        if (ancestor) {
          for (const item of branchEvidence(
            tree,
            { ...tip, entryId: ancestor.entryId },
            null,
            budget,
          )) {
            if (timestampMillis(item.timestamp) === null) warnUnknown(source, item);
            if (isEligible(item, ancestor.since)) previous.set(selectionKey(item), item.editId);
          }
        }

        const branch = branchEvidence(tree, tip, ancestor?.entryId ?? null, budget);
        for (const item of branch) {
          if (timestampMillis(item.timestamp) === null) warnUnknown(source, item);
          if (!isEligible(item, effectiveSince)) continue;
          if (previous.get(selectionKey(item)) === item.editId) continue;
          sourceEvidence.push(item);
        }

        const needsCheckpoint =
          ancestor === undefined ||
          ancestor.entryId !== tip.entryId ||
          (ancestor.since !== null && effectiveSince !== ancestor.since);
        if (needsCheckpoint) {
          sourceTips.push(tip);
          sourceCheckpoints.push({ ...tip, since: effectiveSince });
        }
      }

      if (requestedSince !== null) {
        const nextDefault = earlierFinite(sourceSince, requestedSince);
        if (nextDefault !== sourceSince && nextDefault !== null)
          sourceDefaults.push({ sessionId: source.sessionId, since: nextDefault });
      }
      tips.push(...sourceTips);
      checkpoints.push(...sourceCheckpoints);
      evidence.push(...sourceEvidence);
      frozenSnapshots.push({ source: normalizedSource, tree });
      successfulSources.push(normalizedSource);
    } catch (error) {
      if (error instanceof ReviewLimitError) throw error;
      incomplete = true;
      const reason = String(error);
      warnings.push(
        createWarning(`${source.file}: ${reason}`, [source.file], reason, 'source-failure'),
      );
    }
  }

  return {
    tips,
    checkpoints,
    sourceDefaults,
    evidence,
    snapshots: frozenSnapshots,
    successfulSources,
    warnings,
    incomplete,
    coverageChanged: checkpoints.length > 0 || sourceDefaults.length > 0,
  };
}

function ancestor(tree: SessionTree, before: string, after: string, budget: ReviewBudget): boolean {
  let id: string | null = after;
  while (id !== null) {
    budget.visit(tree);
    if (id === before) return true;
    const entry = tree.entries.get(id);
    if (!entry) throw Error(`Ancestry unavailable: ${id}`);
    id = entry.parentId;
  }
  return false;
}
const version = (item: Evidence) => JSON.stringify([item.entryId, item.editId]);

type HistoricalFailureCategory =
  | InvalidSessionCategory
  | 'snapshot-unavailable'
  | 'live-proof-unavailable'
  | 'checkpoint-unavailable'
  | 'invalid-checkpoint-date'
  | 'coverage-limit'
  | 'review-context';
export type HistoricalReviewResult =
  | {
      review: null;
      diagnostic: string;
      category: HistoricalFailureCategory;
      retryEligible: boolean;
    }
  | { review: PreparedReview; diagnostic: null };
export function prepareHistoricalReview(
  source: Source,
  snapshotFile: string,
  reviewed: readonly Checkpoint[],
  options?: ReviewOptions,
  liveSourceFile = source.file,
  budget = new ReviewBudget(),
): HistoricalReviewResult {
  let phase: 'snapshot' | 'coverage' | 'extraction' = 'snapshot';
  let category: HistoricalFailureCategory = 'snapshot-unavailable';
  let diagnostic = 'Historical snapshot unavailable';
  try {
    const saved = readSession(snapshotFile, budget.limits);
    if (saved.sessionId !== source.sessionId)
      throw new InvalidSessionError('invalid-identity', 'Session identity differs from snapshot');
    const tree = { ...saved, tips: saved.tips.map((tip) => ({ ...tip, file: source.file })) };
    budget.retain(tree);
    const boundaries = reviewed.filter((cp) => cp.sessionId === source.sessionId);
    let coverageTree = tree;
    phase = 'coverage';
    category = 'live-proof-unavailable';
    diagnostic = 'Historical live coverage proof unavailable';
    if (boundaries.some((cp) => !tree.entries.has(cp.entryId))) {
      // The current enrollment proves coverage only. Evidence and references keep
      // the accepted historical pathname and the immutable saved text.
      coverageTree = readSession(liveSourceFile, budget.limits, snapshotFile);
      budget.retain(coverageTree);
      if (coverageTree.sessionId !== source.sessionId)
        throw Error('Live coverage identity differs');
    }

    // Resolve all receipts before selection, charging each visited ancestor,
    // not the size of a tree that a shallow checkpoint never traverses.
    const receipts = boundaries.map((cp) => {
      category = 'checkpoint-unavailable';
      diagnostic = 'Historical committed checkpoint unavailable';
      if (!coverageTree.entries.has(cp.entryId)) throw Error(diagnostic);
      category = 'invalid-checkpoint-date';
      diagnostic = 'Historical checkpoint date invalid';
      if (cp.since !== null && !Number.isFinite(Date.parse(cp.since))) throw Error(diagnostic);
      return {
        checkpoint: cp,
        versions: new Set(
          branchEvidence(coverageTree, cp, null, budget)
            .filter((item) => isEligible(item, cp.since))
            .map(version),
        ),
      };
    });

    // Reuse current cutoff/default semantics for endpoints inside the preserved
    // tree. All other endpoints have already been mapped, not silently ignored.
    phase = 'extraction';
    category = 'review-context';
    diagnostic = 'Historical review context unavailable';
    const review = prepareReview(
      [source],
      boundaries.filter((cp) => tree.entries.has(cp.entryId)),
      options,
      [{ source, tree }],
      budget,
    );
    if (review.incomplete) throw Error(diagnostic);
    const remaining = new Map<string, Set<string>>();
    for (const item of review.evidence) {
      let versions = remaining.get(item.branchId);
      if (!versions) remaining.set(item.branchId, (versions = new Set()));
      versions.add(version(item));
    }
    for (const [branchId, versions] of remaining) {
      for (const receipt of receipts) {
        // Compare a checkpoint/branch pair once, and only if the receipt has
        // a selected version. Shallow receipts must not trigger deep walks.
        let matches = false;
        for (const candidate of receipt.versions) {
          if (versions.has(candidate)) {
            matches = true;
            break;
          }
        }
        if (!matches) continue;
        if (
          ancestor(coverageTree, receipt.checkpoint.entryId, branchId, budget) ||
          ancestor(coverageTree, branchId, receipt.checkpoint.entryId, budget)
        ) {
          for (const covered of receipt.versions) versions.delete(covered);
        }
      }
    }
    review.evidence = review.evidence.filter((item) =>
      remaining.get(item.branchId)!.has(version(item)),
    );
    if (!review.evidence.length) {
      // Match automatic capture: no evidence means no manufactured coverage,
      // including when a manual seed would have staged a default-only change.
      review.tips = [];
      review.checkpoints = [];
      review.sourceDefaults = [];
      review.successfulSources = [];
      review.coverageChanged = false;
    }
    return { diagnostic: null, review };
  } catch (error) {
    // Invalid input, limits and unknown failures require deliberate retry.
    // Only recognized temporary filesystem interruptions can recover automatically.
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const retryEligible = ['EAGAIN', 'EBUSY', 'EINTR', 'ETIMEDOUT'].includes(code ?? '');
    if (phase === 'snapshot' && error instanceof InvalidSessionError) {
      category = error.category;
      diagnostic = `Historical snapshot ${category}`;
      if (category === 'invalid-identity') diagnostic += ': Session identity differs from snapshot';
    } else if (phase === 'coverage' && error instanceof InvalidSessionError) {
      category = 'live-proof-unavailable';
      diagnostic = `Historical live coverage proof ${error.category}`;
    } else if (error instanceof ReviewLimitError) {
      category = phase === 'snapshot' ? 'retained-limit' : 'coverage-limit';
      diagnostic = `Historical ${phase} ancestry/snapshot limit exceeded`;
    }
    if (typeof code === 'string' && /^E[A-Z0-9]{1,24}$/.test(code)) diagnostic += ` (${code})`;
    return { review: null, diagnostic, category, retryEligible };
  }
}
