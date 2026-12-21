import { createHash, hash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, realpath, stat, mkdir, access } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { TextDecoder } from 'node:util';
import type {
  OkfDocumentInput,
  OkfPersistentReader,
  OkfPersistentWriter,
  OkfPersistentBatchOperation,
  OkfSearchHit,
  OkfSearchOptions,
  OkfValidationResult,
} from 'okf-search-native';

import type { MemoryBundle } from './config.js';
import {
  isReadableKnowledgePath,
  isSearchableMemoryDirectory,
  MAX_DOCUMENT_BYTES,
  stripLeadingBom,
} from './limits.js';
import { isSectionIdRejection, rejectedUpserts, SECTION_ID_LIMIT } from './persistence-check.js';
import { inspectHistoryCitations, type HistoryCitation } from './provenance.js';

const MAX_LIVE_VIEWS = 8;
const MAX_WARNINGS = 20;
const MAX_WARNING_LENGTH = 500;
// At most eight open files, each with a read buffer capped at 2 MiB + 1.
const READ_BATCH_SIZE = 8;
const MAX_PREFLIGHT_ENTRIES = 24_000;
const MAX_PREFLIGHT_BYTES = 8 * 1024 * 1024;
const MAX_REJECTED_ENTRIES = 128;
const MAX_REJECTED_BYTES = 4 * 1024 * 1024;
const DEFAULT_SEARCH_LIMIT = 10; // okf-search-native 0.9
const MAX_STALE_BACKFILL_HITS = 20;

export interface MemoryHit extends OkfSearchHit {
  bundle: string;
  file: string;
  historyCitations: HistoryCitation[];
}

export interface MemorySearchResult {
  hits: MemoryHit[];
  bundles: string[];
  warnings: string[];
  partial: boolean;
  /** There were native exclusions, but no warning that makes the ranked page incomplete. */
  completeWithExclusions?: true;
}

interface Source {
  bundle: string;
  file: string;
  path: string;
}

interface ScannedDocument {
  input: OkfDocumentInput;
  fingerprint: string;
}

interface LiveView {
  reader: OkfPersistentReader;
  writer: OkfPersistentWriter | undefined;
}

function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readMarkdown(
  file: string,
  signal?: AbortSignal,
): Promise<{ markdown: string; normalizedMarkdown: string; fingerprint: string }> {
  const handle = await open(
    file,
    // A file replaced by a FIFO before open must not block the read batch.
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    signal?.throwIfAborted();
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('not a regular file');
    if (info.size > MAX_DOCUMENT_BYTES) throw new Error('larger than the 2 MiB file limit');
    // Bound reads even if another process grows the file after stat().
    let bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (true) {
      signal?.throwIfAborted();
      if (length === bytes.length) {
        if (length > MAX_DOCUMENT_BYTES) throw new Error('larger than the 2 MiB file limit');
        const expanded = Buffer.alloc(
          Math.min(MAX_DOCUMENT_BYTES + 1, Math.max(4096, bytes.length * 2)),
        );
        bytes.copy(expanded);
        bytes = expanded;
      }
      const read = await handle.read(bytes, length, bytes.length - length, null);
      if (read.bytesRead === 0) break;
      length += read.bytesRead;
    }
    signal?.throwIfAborted();
    if (length > MAX_DOCUMENT_BYTES) throw new Error('larger than the 2 MiB file limit');
    const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, length),
    );
    const normalizedMarkdown = stripLeadingBom(markdown);
    // Valid UTF-8 round trips exactly. Omit the same three BOM bytes without re-encoding.
    const start = normalizedMarkdown.length === markdown.length ? 0 : 3;
    const fingerprint = `sha256:${hash('sha256', bytes.subarray(start, length), 'hex')}`;
    return { markdown, normalizedMarkdown, fingerprint };
  } finally {
    await handle.close();
  }
}

/** Shared, mmap-backed persistent views with Markdown as authoritative source. */
export class MemorySearch {
  // Each bundle selection has a persistent index so filtering is applied before
  // scoring, not to an arbitrarily truncated cross-bundle result set.
  private readonly views = new Map<string, LiveView>(); // Least recently used first.
  // Scan preflight only. Each reconciliation still discovers and reads the sources.
  private readonly preflights = new Map<
    string,
    { fingerprint: string; validation: OkfValidationResult; bytes: number }
  >();
  private preflightBytes = 0;
  // Healthy scans must not evict the evidence for unchanged rejected inputs.
  private readonly rejected = new Map<string, string>();
  private rejectedBytes = 0;
  private tail: Promise<void> = Promise.resolve();
  private closing: Promise<void> | undefined;
  constructor(private readonly indexRoot: string) {}

  private async closeView(key: string, view: LiveView): Promise<void> {
    const outcomes = await Promise.allSettled([view.writer?.close(), view.reader.close()]);
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') throw outcome.reason;
    }
    this.views.delete(key);
  }

  close(): Promise<void> {
    return (this.closing ??= this.tail.then(async () => {
      this.preflights.clear();
      this.preflightBytes = 0;
      this.rejected.clear();
      this.rejectedBytes = 0;
      const outcomes = await Promise.allSettled(
        [...this.views].map(([key, view]) => this.closeView(key, view)),
      );
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') throw outcome.reason;
      }
    }));
  }

  private rememberRejected({ path, markdown }: OkfDocumentInput): void {
    const bytes = 2 * (path.length + markdown.length);
    if (bytes > MAX_REJECTED_BYTES) return;
    const previous = this.rejected.get(path);
    if (previous !== undefined) {
      this.rejected.delete(path);
      this.rejectedBytes -= 2 * (path.length + previous.length);
    }
    while (
      this.rejected.size >= MAX_REJECTED_ENTRIES ||
      this.rejectedBytes + bytes > MAX_REJECTED_BYTES
    ) {
      const [oldPath, oldMarkdown] = this.rejected.entries().next().value!;
      this.rejected.delete(oldPath);
      this.rejectedBytes -= 2 * (oldPath.length + oldMarkdown.length);
    }
    this.rejected.set(path, markdown);
    this.rejectedBytes += bytes;
  }

  private async persistentSearch(
    key: string,
    documents: readonly ScannedDocument[],
    options: OkfSearchOptions | undefined,
    query: string,
    warn: (text: string) => void,
    exclude: (input: OkfDocumentInput) => void,
    allowDeletes: boolean,
    signal?: AbortSignal,
  ): Promise<OkfSearchHit[]> {
    const api = await import('okf-search-native');
    if (typeof api.openPersistentReader !== 'function') {
      throw new Error('okf-search-native >=0.9.0 is required for shared mmap readers/writers.');
    }
    const indexPath = join(this.indexRoot, 'okf-live', key);
    signal?.throwIfAborted();

    let view = this.views.get(key);
    if (view) {
      await view.reader.refresh();
      this.views.delete(key);
    } else {
      if (this.views.size >= MAX_LIVE_VIEWS) {
        const oldest = this.views.entries().next().value!;
        await this.closeView(...oldest);
      }
      await mkdir(join(this.indexRoot, 'okf-live'), { recursive: true });
      // Only initialize when genuinely absent. Never silently repair a malformed root.
      const currentExists = await access(join(indexPath, 'CURRENT')).then(
        () => true,
        (error) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw error;
        },
      );
      let createdWriter: OkfPersistentWriter | undefined;
      if (!currentExists) {
        const folderExists = await stat(indexPath).then(
          () => true,
          (error) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
            throw error;
          },
        );
        if (folderExists)
          throw new Error(
            `Persistent OKF root has no CURRENT; inspect before recovery: ${indexPath}`,
          );
        createdWriter = await api.createPersistentIndex(indexPath);
      }
      try {
        view = { reader: await api.openPersistentReader(indexPath), writer: createdWriter };
      } catch (error) {
        await createdWriter?.close();
        throw error;
      }
    }
    this.views.set(key, view);
    const reader = view.reader;
    const desired = new Map(documents.map((doc) => [doc.input.path.slice(0, -3), doc]));
    const changes = () => {
      const old = new Map<string, string>();
      let cursor: string | undefined;
      do {
        const page = reader.listInventory({ limit: 1000, ...(cursor ? { cursor } : {}) });
        for (const item of page.entries) old.set(item.documentId, item.fingerprint);
        cursor = page.nextCursor;
      } while (cursor);
      const ops: OkfPersistentBatchOperation[] = [];
      const replaced = new Set<string>();
      for (const [id, { input, fingerprint }] of desired) {
        const previous = old.get(id);
        old.delete(id);
        if (this.rejected.get(input.path) === input.markdown) {
          exclude(input);
          if (previous !== undefined) ops.push({ type: 'remove', documentId: id });
          continue;
        }
        if (previous !== fingerprint) {
          ops.push({ type: 'upsert', input });
          if (previous !== undefined) replaced.add(id);
        }
      }
      // Source read warnings must not cause a destructive mass deletion.
      if (allowDeletes) for (const id of old.keys()) ops.push({ type: 'remove', documentId: id });
      return { ops, replaced, staleCount: allowDeletes ? 0 : old.size };
    };
    const { ops, replaced, staleCount } = changes();
    if (ops.length) {
      // A persistent writer handle belongs exclusively to this daemon.
      // It stays open across searches and commits; other processes use mmap
      // readers without contending on the writer lock.
      const writer = view.writer ?? (await api.openPersistentWriter(indexPath));
      view.writer = writer;
      let refreshError: string | undefined;
      try {
        try {
          ({ refreshError } = await writer.applyBatch(ops));
        } catch (error) {
          if (!isSectionIdRejection(api, error, indexPath)) throw error;
          const rejected = await rejectedUpserts(
            api,
            ops.filter((op) => op.type === 'upsert'),
            signal,
          );
          if (!rejected.size) throw error;
          // A readable but unindexable source supersedes its own stale hit.
          // Unknown/absent sources still obey the incomplete-scan delete rule.
          const accepted = ops.flatMap<OkfPersistentBatchOperation>((op) => {
            if (op.type !== 'upsert' || !rejected.has(op)) return [op];
            const id = op.input.path.slice(0, -3);
            return replaced.has(id) ? [{ type: 'remove', documentId: id }] : [];
          });
          signal?.throwIfAborted();
          if (accepted.length) ({ refreshError } = await writer.applyBatch(accepted));
          for (const { input } of rejected) {
            this.rememberRejected(input);
            exclude(input);
          }
        }
      } catch (error) {
        // An uncertain or unusable commit must be reconciled from the
        // published inventory on a subsequent call; never blindly replay.
        view.writer = undefined;
        try {
          await writer.close();
        } catch (closeError) {
          throw new AggregateError(
            [error, closeError],
            `${message(error)}; writer close failed: ${message(closeError)}`,
          );
        }
        throw error;
      }
      if (refreshError) {
        const diagnostic = `OKF committed, writer needs reopen: ${refreshError}`;
        view.writer = undefined;
        try {
          await writer.close();
        } catch (error) {
          throw new Error(`${diagnostic}; writer close failed: ${message(error)}`, {
            cause: error,
          });
        }
        warn(diagnostic);
      }
      await reader.refresh();
    }
    signal?.throwIfAborted();
    const { limit = DEFAULT_SEARCH_LIMIT } = options ?? {};
    const extraHits = Math.min(staleCount, MAX_STALE_BACKFILL_HITS);
    // Native ranks one hit per document. Keep zero and invalid limits on its validation path.
    if (
      extraHits &&
      options !== null &&
      Number.isSafeInteger(limit) &&
      limit > 0 &&
      Number.isSafeInteger(limit + extraHits)
    ) {
      return reader.search(query, { ...options, limit: limit + extraHits });
    }
    return reader.search(query, options);
  }

  async search(
    query: string,
    bundles: readonly MemoryBundle[],
    options?: OkfSearchOptions,
    signal?: AbortSignal,
    registeredBundles: readonly MemoryBundle[] = bundles,
    dispatchSignal?: AbortSignal,
  ): Promise<MemorySearchResult> {
    if (this.closing) throw new Error('Memory search is shut down.');
    // Queue before reading any source. A stale scan must not publish after a newer one.
    // The same queue keeps eviction and shutdown away from in-use handles.
    const result = this.tail.then(() => {
      dispatchSignal?.throwIfAborted();
      return this.reconcile(query, bundles, options, signal, registeredBundles);
    });
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private validateForScan(
    document: OkfDocumentInput,
    fingerprint: string,
    validate: (input: OkfDocumentInput) => OkfValidationResult,
  ): OkfValidationResult {
    const { path } = document;
    const previous = this.preflights.get(path);
    if (previous?.fingerprint === fingerprint) return previous.validation;

    const validation = validate(document);
    // Budget retained string payload at two bytes per UTF-16 code unit.
    const diagnosticLength = validation.errors.reduce(
      (sum, { code, path, field, message }) =>
        sum + code.length + path.length + (field?.length ?? 0) + message.length,
      0,
    );
    const bytes = 2 * (path.length + fingerprint.length + diagnosticLength);
    if (previous) {
      this.preflights.delete(path);
      this.preflightBytes -= previous.bytes;
    }
    if (bytes <= MAX_PREFLIGHT_BYTES) {
      while (
        this.preflights.size >= MAX_PREFLIGHT_ENTRIES ||
        this.preflightBytes + bytes > MAX_PREFLIGHT_BYTES
      ) {
        const [oldestPath, oldest] = this.preflights.entries().next().value!;
        this.preflights.delete(oldestPath);
        this.preflightBytes -= oldest.bytes;
      }
      this.preflights.set(path, { fingerprint, validation, bytes });
      this.preflightBytes += bytes;
    }
    return validation;
  }

  private async reconcile(
    query: string,
    bundles: readonly MemoryBundle[],
    options: OkfSearchOptions | undefined,
    signal: AbortSignal | undefined,
    registeredBundles: readonly MemoryBundle[],
  ): Promise<MemorySearchResult> {
    signal?.throwIfAborted();
    const { validateOkfDocument } = await import('okf-search-native');
    signal?.throwIfAborted();
    const selected = [...new Map(bundles.map((bundle) => [bundle.name, bundle])).values()].sort(
      (left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
    );
    const warnings: string[] = [];
    let warningCount = 0;
    const paging = { hasExclusions: false, blocked: false, degraded: new Set<string>() };
    let scanIncomplete = false;
    const warn = (text: string, kind?: 'exclusion' | 'citation-cap' | 'degraded'): void => {
      warningCount += 1;
      // An undisplayed warning still counts when deciding whether the page is complete.
      paging.hasExclusions ||= kind === 'exclusion';
      paging.blocked ||= kind === undefined;
      if (warnings.length < MAX_WARNINGS) {
        warnings.push(
          text.length > MAX_WARNING_LENGTH ? `${text.slice(0, MAX_WARNING_LENGTH)}…` : text,
        );
      }
    };
    const roots = new Map<string, string>();
    for (const bundle of [...registeredBundles, ...selected]) {
      signal?.throwIfAborted();
      const configured = resolve(bundle.path);
      if (!roots.has(configured)) {
        roots.set(configured, await realpath(configured).catch(() => configured));
      }
    }
    signal?.throwIfAborted();
    const scopes = selected.map((bundle) => {
      const configuredRoot = resolve(bundle.path);
      const root = roots.get(configuredRoot) ?? configuredRoot;
      const candidates = [...new Set(roots.values())].filter(
        (other) =>
          isWithin(root, other) &&
          relative(root, other).split(sep).every(isSearchableMemoryDirectory),
      );
      // Neither the scan nor its key sees registrations behind an already pruned directory.
      const excludedRoots = new Set(
        candidates.filter((other) => !candidates.some((parent) => isWithin(parent, other))).sort(),
      );
      return { bundle, configuredRoot, root, excludedRoots };
    });
    const key = createHash('sha256')
      .update(
        JSON.stringify(
          scopes.map(({ bundle, configuredRoot, root, excludedRoots }) =>
            excludedRoots.size
              ? [
                  bundle.name,
                  configuredRoot,
                  [...excludedRoots].map((other) => relative(root, other)),
                ]
              : [bundle.name, configuredRoot],
          ),
        ),
      )
      .digest('hex');
    const documents: ScannedDocument[] = [];
    const markdownByPath = new Map<string, string>();
    const sources = new Map<string, Source>();
    const seen = new Set<string>();

    for (const [bundleIndex, { bundle, configuredRoot, root, excludedRoots }] of scopes.entries()) {
      signal?.throwIfAborted();
      try {
        if (!(await stat(root)).isDirectory()) throw new Error('not a directory');
      } catch (error) {
        signal?.throwIfAborted();
        scanIncomplete = true;
        warn(`${bundle.name}: cannot read bundle ${configuredRoot}: ${message(error)}`);
        continue;
      }

      const pending: { file: string; path: string }[] = [];
      const flush = async (): Promise<void> => {
        if (!pending.length) return;
        signal?.throwIfAborted();
        // Wait for every handle to close, including on abort, before advancing the queue.
        const reads = await Promise.allSettled(
          pending.map(({ file }) => readMarkdown(file, signal)),
        );
        for (const [i, read] of reads.entries()) {
          signal?.throwIfAborted();
          const { path } = pending[i]!;
          if (read.status === 'rejected') {
            scanIncomplete = true;
            warn(`${bundle.name}/${path}: skipped: ${message(read.reason)}`);
            continue;
          }
          const { markdown, normalizedMarkdown, fingerprint } = read.value;
          const identity = `bundle-${bundleIndex}/${path}`;
          const document = { path: identity, markdown: normalizedMarkdown };
          const validation = this.validateForScan(document, fingerprint, validateOkfDocument);
          if (!validation.isValid) {
            if (validation.isIndexable) paging.degraded.add(identity);
            warn(
              `${bundle.name}/${path}: ${validation.isIndexable ? 'degraded metadata' : 'skipped'}: ${validation.errors.map((error) => error.message).join('; ')}`,
              validation.isIndexable ? 'degraded' : undefined,
            );
            if (!validation.isIndexable) continue;
          }
          documents.push({ input: document, fingerprint });
          markdownByPath.set(identity, markdown);
          sources.set(identity, { bundle: bundle.name, file: resolve(configuredRoot, path), path });
        }
        pending.length = 0;
      };
      const visit = async (directory: string): Promise<void> => {
        signal?.throwIfAborted();
        let entries;
        try {
          entries = await readdir(directory, { withFileTypes: true });
        } catch (error) {
          signal?.throwIfAborted();
          scanIncomplete = true;
          warn(`${bundle.name}: cannot read ${directory}: ${message(error)}`);
          return;
        }
        entries.sort((left, right) =>
          left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
        );
        for (const entry of entries) {
          signal?.throwIfAborted();
          const file = join(directory, entry.name);
          if (entry.isDirectory()) {
            if (isSearchableMemoryDirectory(entry.name) && !excludedRoots.has(file)) {
              if (pending.length) await flush();
              await visit(file);
            }
            continue;
          }
          if (
            !entry.isFile() ||
            !entry.name.endsWith('.md') ||
            entry.name === 'index.md' ||
            entry.name === 'log.md' ||
            seen.has(file)
          ) {
            continue;
          }
          seen.add(file);
          const path = relative(root, file).split(sep).join('/');
          if (!isReadableKnowledgePath(path)) {
            if (pending.length) await flush();
            warn(`${bundle.name}/${path}: skipped: invalid knowledge path.`);
            continue;
          }
          pending.push({ file, path });
          if (pending.length === READ_BATCH_SIZE) await flush();
        }
      };
      await visit(root);
      if (pending.length) await flush();
    }

    signal?.throwIfAborted();
    const found = await this.persistentSearch(
      key,
      documents,
      options,
      query,
      warn,
      ({ path }) => {
        const source = sources.get(path)!;
        warn(`${source.bundle}/${source.path}: skipped: ${SECTION_ID_LIMIT}.`, 'exclusion');
        // Keep the note's metadata diagnostic, but it no longer describes an admitted input.
        paging.degraded.delete(path);
        sources.delete(path);
        markdownByPath.delete(path);
      },
      !scanIncomplete,
      signal,
    );
    const { limit = DEFAULT_SEARCH_LIMIT } = options ?? {};
    const hits: MemoryHit[] = [];
    for (const hit of found) {
      if (hits.length >= limit) break;
      const source = sources.get(hit.path);
      if (!source) {
        warn(`Indexed document ${hit.path} no longer maps to a readable source; skipped.`);
        continue;
      }
      let historyCitationsForHit: HistoryCitation[] = [];
      try {
        const inspected = inspectHistoryCitations(markdownByPath.get(hit.path) ?? '');
        historyCitationsForHit = inspected.citations;
        if (inspected.truncated)
          warn(
            `${source.bundle}/${source.path}: additional history citations omitted (limit 64).`,
            'citation-cap',
          );
      } catch (error) {
        warn(
          `${source.bundle}/${source.path}: cannot inspect history citations: ${message(error)}`,
        );
      }
      hits.push({ ...hit, ...source, historyCitations: historyCitationsForHit });
    }
    signal?.throwIfAborted();
    if (warningCount > warnings.length) {
      warnings.push(`${warningCount - warnings.length} additional indexing warnings omitted.`);
    }
    return {
      hits,
      bundles: selected.map((bundle) => bundle.name),
      warnings,
      partial: warningCount > 0,
      ...(paging.hasExclusions &&
        !paging.blocked &&
        paging.degraded.size === 0 && {
          completeWithExclusions: true,
        }),
    };
  }
}
