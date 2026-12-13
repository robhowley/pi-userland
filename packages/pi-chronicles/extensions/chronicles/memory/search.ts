import { createHash } from 'node:crypto';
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
import { inspectHistoryCitations, type HistoryCitation } from './provenance.js';

const MAX_LIVE_VIEWS = 8;
const MAX_WARNINGS = 20;
const MAX_WARNING_LENGTH = 500;
const MAX_PREFLIGHT_ENTRIES = 128;
const MAX_PREFLIGHT_BYTES = 4 * 1024 * 1024;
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
}

interface Source {
  bundle: string;
  file: string;
  path: string;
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

async function readMarkdown(file: string, signal?: AbortSignal): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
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
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, length),
    );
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
    { markdown: string; validation: OkfValidationResult; bytes: number }
  >();
  private preflightBytes = 0;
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
      const outcomes = await Promise.allSettled(
        [...this.views].map(([key, view]) => this.closeView(key, view)),
      );
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') throw outcome.reason;
      }
    }));
  }

  private async persistentSearch(
    key: string,
    documents: readonly OkfDocumentInput[],
    options: OkfSearchOptions | undefined,
    query: string,
    warn: (text: string) => void,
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
    const desired = new Map(documents.map((doc) => [doc.path.slice(0, -3), doc]));
    const changes = () => {
      const old = new Map<string, string>();
      let cursor: string | undefined;
      do {
        const page = reader.listInventory({ limit: 1000, ...(cursor ? { cursor } : {}) });
        for (const item of page.entries) old.set(item.documentId, item.fingerprint);
        cursor = page.nextCursor;
      } while (cursor);
      const ops: OkfPersistentBatchOperation[] = [];
      for (const [id, doc] of desired) {
        const fingerprint = `sha256:${createHash('sha256').update(doc.markdown, 'utf8').digest('hex')}`;
        if (old.get(id) !== fingerprint) ops.push({ type: 'upsert', input: doc });
        old.delete(id);
      }
      // Source read warnings must not cause a destructive mass deletion.
      if (allowDeletes) for (const id of old.keys()) ops.push({ type: 'remove', documentId: id });
      return { ops, staleCount: allowDeletes ? 0 : old.size };
    };
    const { ops, staleCount } = changes();
    if (ops.length) {
      // A persistent writer handle belongs exclusively to this daemon.
      // It stays open across searches and commits; other processes use mmap
      // readers without contending on the writer lock.
      const writer = view.writer ?? (await api.openPersistentWriter(indexPath));
      view.writer = writer;
      try {
        const outcome = await writer.applyBatch(ops);
        if (outcome.refreshError) {
          warn(`OKF committed, writer needs reopen: ${outcome.refreshError}`);
          await writer.close();
          view.writer = undefined;
        }
      } catch (error) {
        // An uncertain or unusable commit must be reconciled from the
        // published inventory on a subsequent call; never blindly replay.
        await writer.close();
        view.writer = undefined;
        throw error;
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
    validate: (input: OkfDocumentInput) => OkfValidationResult,
  ): OkfValidationResult {
    const { path, markdown } = document;
    const previous = this.preflights.get(path);
    if (previous?.markdown === markdown) return previous.validation;

    const validation = validate(document);
    // Budget retained string payload at two bytes per UTF-16 code unit.
    const diagnosticLength = validation.errors.reduce(
      (sum, { code, path, field, message }) =>
        sum + code.length + path.length + (field?.length ?? 0) + message.length,
      0,
    );
    const bytes = 2 * (path.length + markdown.length + diagnosticLength);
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
      this.preflights.set(path, { markdown, validation, bytes });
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
    let scanIncomplete = false;
    const warn = (text: string): void => {
      warningCount += 1;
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
    const documents: OkfDocumentInput[] = [];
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
            warn(`${bundle.name}/${path}: skipped: invalid knowledge path.`);
            continue;
          }
          const identity = `bundle-${bundleIndex}/${path}`;
          let markdown: string;
          try {
            markdown = await readMarkdown(file, signal);
          } catch (error) {
            signal?.throwIfAborted();
            scanIncomplete = true;
            warn(`${bundle.name}/${path}: skipped: ${message(error)}`);
            continue;
          }
          signal?.throwIfAborted();
          const document = { path: identity, markdown: stripLeadingBom(markdown) };
          const validation = this.validateForScan(document, validateOkfDocument);
          if (!validation.isValid) {
            warn(
              `${bundle.name}/${path}: ${validation.isIndexable ? 'degraded metadata' : 'skipped'}: ${validation.errors.map((error) => error.message).join('; ')}`,
            );
            if (!validation.isIndexable) continue;
          }
          documents.push(document);
          markdownByPath.set(identity, markdown);
          sources.set(identity, { bundle: bundle.name, file: resolve(configuredRoot, path), path });
        }
      };
      await visit(root);
    }

    signal?.throwIfAborted();
    const found = await this.persistentSearch(
      key,
      documents,
      options,
      query,
      warn,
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
          warn(`${source.bundle}/${source.path}: additional history citations omitted (limit 64).`);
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
      partial: warningCount > 0 || warnings.length > 0,
    };
  }
}
