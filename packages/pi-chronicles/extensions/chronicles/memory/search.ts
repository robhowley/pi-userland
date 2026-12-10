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
} from 'okf-search-native';

import type { MemoryBundle } from './config.js';
import { MAX_DOCUMENT_BYTES } from './limits.js';
import { historyCitations, type HistoryCitation } from './provenance.js';

const MAX_WARNINGS = 20;
const MAX_WARNING_LENGTH = 500;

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
  indexPath: string;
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
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
  } finally {
    await handle.close();
  }
}

/** Shared, mmap-backed persistent views with Markdown as authoritative source. */
export class MemorySearch {
  // Each bundle selection has a persistent index so filtering is applied before
  // scoring, not to an arbitrarily truncated cross-bundle result set.
  private readonly views = new Map<string, LiveView>();
  private tail: Promise<void> = Promise.resolve();
  private closed = false;
  constructor(private readonly indexRoot: string) {}

  /** Force next search to reconcile source Markdown; leaves mapped readers reusable. */
  reset(): void {
    /* A source scan and inventory comparison already happen per search. */
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.tail;
    await Promise.all(
      [...this.views.values()].map(async (v) => {
        await v.writer?.close();
        await v.reader.close();
      }),
    );
    this.views.clear();
  }

  /** Serialize shared-daemon search/reconcile to avoid overlapping writer commits. */
  private async serialize<T>(work: () => Promise<T>): Promise<T> {
    const before = this.tail;
    let release!: () => void;
    const completed = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tail = before.then(
      () => completed,
      () => completed,
    );
    await before;
    try {
      if (this.closed) throw new Error('Memory search is shut down.');
      return await work();
    } finally {
      release();
    }
  }

  private async persistentSearch(
    selected: readonly MemoryBundle[],
    documents: readonly OkfDocumentInput[],
    options: OkfSearchOptions | undefined,
    query: string,
    warnings: string[],
    allowDeletes: boolean,
    signal?: AbortSignal,
  ): Promise<OkfSearchHit[]> {
    const api = await import('okf-search-native');
    if (typeof api.openPersistentReader !== 'function') {
      throw new Error('okf-search-native >=0.9.0 is required for shared mmap readers/writers.');
    }
    const key = createHash('sha256')
      .update(JSON.stringify(selected.map((b) => [b.name, resolve(b.path)])))
      .digest('hex');
    const indexPath = join(this.indexRoot, 'okf-live', key);
    await mkdir(join(this.indexRoot, 'okf-live'), { recursive: true });
    signal?.throwIfAborted();

    let view = this.views.get(key);
    // Only initialize when genuinely absent. An existing malformed root must be
    // repaired explicitly using rebuildPersistentIndex; never silently clobber it.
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
        (e) => {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw e;
        },
      );
      if (!folderExists) {
        // The daemon is the only initializer. No Pi client ever opens a writer.
        createdWriter = await api.createPersistentIndex(indexPath);
      } else {
        // Never replace or silently repair an index missing CURRENT.
        throw new Error(
          `Persistent OKF root has no CURRENT; inspect before recovery: ${indexPath}`,
        );
      }
    }
    if (!view) {
      try {
        view = {
          reader: await api.openPersistentReader(indexPath),
          writer: createdWriter,
          indexPath,
        };
        this.views.set(key, view);
      } catch (error) {
        await createdWriter?.close();
        throw error;
      }
    } else {
      await createdWriter?.close();
      await view.reader.refresh();
    }
    const reader = view.reader;
    const desired = new Map(documents.map((doc) => [doc.path.slice(0, -3), doc]));
    const changes = (): OkfPersistentBatchOperation[] => {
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
      return ops;
    };
    const ops = changes();
    if (ops.length) {
      // A persistent writer handle belongs exclusively to this daemon.
      // It stays open across searches and commits; other processes use mmap
      // readers without contending on the writer lock.
      const writer = view.writer ?? (await api.openPersistentWriter(indexPath));
      view.writer = writer;
      try {
        const outcome = await writer.applyBatch(ops);
        if (outcome.refreshError) {
          warnings.push(`OKF committed, writer needs reopen: ${outcome.refreshError}`);
          await writer.close();
          view.writer = undefined;
        }
      } catch (error) {
        // An uncertain or unusable commit must be reconciled from the
        // published inventory on a subsequent call; never blindly replay.
        await writer.close().catch(() => undefined);
        view.writer = undefined;
        throw error;
      }
      await reader.refresh();
    }
    signal?.throwIfAborted();
    return reader.search(query, options);
  }

  async search(
    query: string,
    bundles: readonly MemoryBundle[],
    options?: OkfSearchOptions,
    signal?: AbortSignal,
    registeredBundles: readonly MemoryBundle[] = bundles,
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
    const documents: OkfDocumentInput[] = [];
    const markdownByPath = new Map<string, string>();
    const sources = new Map<string, Source>();
    const seen = new Set<string>();

    for (const [bundleIndex, bundle] of selected.entries()) {
      signal?.throwIfAborted();
      const configuredRoot = resolve(bundle.path);
      const root = roots.get(configuredRoot) ?? configuredRoot;
      const excludedRoots = new Set([...roots.values()].filter((other) => isWithin(root, other)));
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
            if (
              !entry.name.startsWith('.') &&
              entry.name !== 'node_modules' &&
              !excludedRoots.has(file)
            ) {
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
          const document = { path: identity, markdown };
          const validation = validateOkfDocument(document);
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
    const hits = await this.serialize(async () => {
      const found = await this.persistentSearch(
        selected,
        documents,
        options,
        query,
        warnings,
        !scanIncomplete,
        signal,
      );
      return found.flatMap((hit): MemoryHit[] => {
        const source = sources.get(hit.path);
        if (!source) {
          warn(`Indexed document ${hit.path} no longer maps to a readable source; skipped.`);
          return [];
        }
        let historyCitationsForHit: HistoryCitation[] = [];
        try {
          historyCitationsForHit = historyCitations(markdownByPath.get(hit.path) ?? '');
        } catch (error) {
          warn(
            `${source.bundle}/${source.path}: cannot inspect history citations: ${message(error)}`,
          );
        }
        return [{ ...hit, ...source, historyCitations: historyCitationsForHit }];
      });
    });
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
