import { hash } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { lstat, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  OkfPersistentBatchOperation,
  OkfPersistentReader,
  OkfPersistentWriter,
  OkfSearchHit,
  OkfSearchOptions,
} from 'okf-search-native';
import type { MemoryBundle } from './config.js';
import {
  isReadableKnowledgePath,
  isSearchableMemoryDirectory,
  MAX_SELECTED_BUNDLES,
} from './limits.js';
import { isSectionIdRejection, rejectedUpserts, SECTION_ID_LIMIT } from './persistence-check.js';
import type { HistoryCitation } from './provenance.js';
import {
  errorCode,
  hitLocator,
  message,
  readExactSource,
  resolveScopes,
  scanSources,
  type Candidate,
  type Diagnostic,
  type Entry,
  type Scope,
} from './search-source.js';

const MAX_CORPORA = 8;
const MAX_WARNINGS = 20;
const MAX_WARNING_LENGTH = 500;
const WATCH_DEBOUNCE_MS = 150;
const MAX_WATCH_CHANGES = 128;
const RECONCILE_INTERVAL_MS = 60_000;
const PENDING = 'Memory index has pending source changes.';
const UNREADY = 'Memory index is not ready; a complete reconciliation is pending.';
const METADATA_PENDING = 'Memory citations and indexing diagnostics are pending.';

type Native = typeof import('okf-search-native');
type ScopedOptions = OkfSearchOptions & { where: { bundlesAny: string[] } };
export type MemoryFreshness = 'unready' | 'lagging';
export interface MemoryHit extends OkfSearchHit {
  bundle: string;
  file: string;
  /** Omitted when citations for this committed hit are not yet known. */
  historyCitations?: HistoryCitation[];
}

export interface MemorySearchResult {
  hits: MemoryHit[];
  bundles: string[];
  warnings: string[];
  partial: boolean;
  freshness?: MemoryFreshness;
  metadataPending?: true;
  /** There were native exclusions, but no warning that makes the ranked page incomplete. */
  completeWithExclusions?: true;
}

type Summary = Pick<
  MemorySearchResult,
  'partial' | 'warnings' | 'freshness' | 'metadataPending' | 'completeWithExclusions'
>;
interface Diagnostics {
  texts: string[];
  exclusions: string[];
  count: number;
  excluded: boolean;
  blocked: boolean;
}
interface View {
  reader: OkfPersistentReader;
  entries: ReadonlyMap<string, Entry>;
  scopes: readonly Scope[];
  diagnostics: ReadonlyMap<string, Diagnostics>;
  metadataPending?: true;
}

function scopeBinding(scopes: readonly Scope[]): string | undefined {
  if (scopes.some(({ directory }) => !directory)) return undefined;
  return hash(
    'sha256',
    JSON.stringify(
      scopes.map(({ bundle, root, directory, excludedRoots }) => [
        bundle.name,
        bundle.path,
        root,
        directory,
        excludedRoots,
      ]),
    ),
    'hex',
  );
}

function* inventoryEntries(reader: OkfPersistentReader) {
  let cursor: string | undefined;
  do {
    const page = reader.listInventory({ limit: 1000, ...(cursor ? { cursor } : {}) });
    yield* page.entries;
    cursor = page.nextCursor;
  } while (cursor);
}

function compact(text: string): string {
  return text.length > MAX_WARNING_LENGTH ? `${text.slice(0, MAX_WARNING_LENGTH)}…` : text;
}

function addDiagnostic(summary: Diagnostics, { text, kind }: Diagnostic): void {
  const group = kind === 'exclusion' ? summary.exclusions : summary.texts;
  if (group.length < MAX_WARNINGS) group.push(compact(text));
  summary.count++;
  summary.excluded ||= kind === 'exclusion';
  summary.blocked ||= kind === undefined || kind === 'degraded';
}

function summarize(
  view: View | undefined,
  bundles: readonly string[],
  issue: string | undefined,
  writerWarning: string | undefined,
  hitWarnings: readonly Diagnostic[] = [],
): Summary {
  const metadataPending = view?.metadataPending;
  const freshness = !view ? 'unready' : issue || metadataPending ? 'lagging' : undefined;
  const warnings: string[] = [];
  if (!view) warnings.push(UNREADY);
  if (metadataPending) warnings.push(METADATA_PENDING);
  if (issue) warnings.push(compact(issue));
  if (writerWarning) warnings.push(writerWarning);
  const diagnostics: Diagnostics = {
    texts: warnings,
    exclusions: [],
    count: warnings.length,
    excluded: false,
    blocked: !!freshness || !!writerWarning,
  };
  for (const name of bundles) {
    const recorded = view?.diagnostics.get(name);
    if (!recorded) continue;
    warnings.push(...recorded.texts.slice(0, MAX_WARNINGS - warnings.length));
    diagnostics.count += recorded.count;
    diagnostics.excluded ||= recorded.excluded;
    diagnostics.blocked ||= recorded.blocked;
  }
  for (const name of bundles) {
    const recorded = view?.diagnostics.get(name);
    if (recorded) warnings.push(...recorded.exclusions.slice(0, MAX_WARNINGS - warnings.length));
  }
  for (const warning of hitWarnings) addDiagnostic(diagnostics, warning);
  if (diagnostics.count > warnings.length)
    warnings.push(`${diagnostics.count - warnings.length} additional indexing warnings omitted.`);
  return {
    warnings,
    partial: diagnostics.count > 0,
    ...(freshness && { freshness }),
    ...(metadataPending && { metadataPending }),
    ...(diagnostics.excluded && !diagnostics.blocked && { completeWithExclusions: true }),
  };
}

interface Locator {
  bundle: string;
  path: string;
}

interface WatchedRoot {
  scope: Scope;
  directories: Map<string, FSWatcher>;
}

// Require selector support before opening this versioned index. An older
// native package may reject or ignore the filter, and neither is a fallback.
async function loadNative(): Promise<Native> {
  const api = await import('okf-search-native');
  const probe = api.createOkfSearch([
    { path: 'probe/note.md', markdown: '---\ntype: decision\n---\n# chroniclesselectorprobe\n' },
  ]);
  const scoped: ScopedOptions = { where: { bundlesAny: [] } };
  const unsupported = 'Installed okf-search-native does not support exact bundle selection.';
  try {
    if (
      probe.search('chroniclesselectorprobe').length &&
      !probe.search('chroniclesselectorprobe', scoped).length
    )
      return api;
  } catch (error) {
    throw new Error(unsupported, { cause: error });
  }
  throw new Error(unsupported);
}

/** One writer, one pinned published view, one reconciliation loop per corpus. */
class Corpus {
  private view: View | undefined;
  private readonly restoring: Promise<void>;
  private readonly marker: string;
  private binding: string | undefined;
  private writer: OkfPersistentWriter | undefined;
  private writerProblem: { diagnostic: string; failure?: string } | undefined;
  private repair = false;
  private issue: string | undefined;
  private revision = 0;
  private exactPending = 0;
  private tail = Promise.resolve();
  private scan: Promise<Summary> | undefined;
  private requestedScan: Promise<Summary> | undefined;
  private wake: NodeJS.Timeout | undefined;
  private fullRefresh = true;
  private publishingScan = false;
  private watchingChanges = false;
  private readonly pendingChanges = new Map<string, Locator>();
  private readonly watchers = new Map<string, WatchedRoot>();
  private readonly periodic: NodeJS.Timeout;
  private readonly lifetime = new AbortController();
  private closing: Promise<void> | undefined;

  constructor(
    private readonly indexPath: string,
    readonly bundles: readonly MemoryBundle[],
    private readonly native: () => Promise<Native>,
    interval: number,
  ) {
    this.marker = join(indexPath, 'chronicles-published');
    this.restoring = this.restore().catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT' && !this.lifetime.signal.aborted)
        this.issue = `Cannot reopen published memory index: ${message(error)}`;
    });
    this.periodic = setInterval(() => void this.scanOnce(), interval).unref();
    this.schedule(0);
  }

  // CURRENT identifies the native target, not completion: creation publishes an empty target.
  // Chronicles only applies batches within that target. One marker binds its first complete
  // publication (including an empty corpus) to the registered bundles and physical roots.
  private async publishedBinding(binding: string): Promise<string> {
    const current = await readFile(join(this.indexPath, 'CURRENT'), 'utf8');
    return hash('sha256', `${binding}\0${current}`, 'hex');
  }

  private async restore(): Promise<void> {
    const marker = await readFile(this.marker, 'utf8');
    const scopes = await resolveScopes(this.bundles);
    const binding = scopeBinding(scopes);
    if (!binding || marker !== (await this.publishedBinding(binding))) return;
    const reader = await (await this.native()).openPersistentReader(this.indexPath);
    try {
      this.lifetime.signal.throwIfAborted();
      if (
        marker !== (await this.publishedBinding(binding)) ||
        binding !== scopeBinding(await resolveScopes(this.bundles))
      )
        return;
      this.lifetime.signal.throwIfAborted();
      this.binding = binding;
      this.view = {
        reader,
        scopes,
        entries: new Map(),
        diagnostics: new Map(),
        metadataPending: true,
      };
    } finally {
      if (this.view?.reader !== reader) await reader.close();
    }
  }

  private async checkedScopes(): Promise<Scope[]> {
    const scopes = await resolveScopes(this.bundles).catch(async (error: unknown) => {
      await this.dropView();
      throw error;
    });
    const old = this.view?.scopes;
    if (
      old &&
      scopes.some(({ root, directory, excludedRoots }, i) => {
        const previous = old[i]!;
        // A temporarily inaccessible root still has a pinned view. A new owner does not.
        return (
          root !== previous.root ||
          (directory !== undefined && directory !== previous.directory) ||
          excludedRoots.join('\0') !== previous.excludedRoots.join('\0')
        );
      })
    )
      await this.dropView();
    return scopes;
  }

  private async dropView(): Promise<void> {
    const previous = this.view;
    this.view = undefined;
    await previous?.reader.close();
  }

  private async invalidateMarker(): Promise<void> {
    try {
      await unlink(this.marker);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    // A commit for different roots must not survive a crash with the old binding.
    const dir = await open(this.indexPath, 'r');
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }

  private schedule(delay = WATCH_DEBOUNCE_MS): void {
    if (this.lifetime.signal.aborted || this.wake) return;
    this.wake = setTimeout(() => {
      this.wake = undefined;
      if (this.fullRefresh || this.repair || !this.view) void this.scanOnce();
      else void this.ingestWatchChanges();
    }, delay).unref();
  }

  private invalidate(key?: string, locator?: Locator): void {
    if (this.lifetime.signal.aborted) return;
    this.revision++;
    if (locator && key !== undefined && !this.fullRefresh) this.pendingChanges.set(key, locator);
    if (!locator || this.pendingChanges.size > MAX_WATCH_CHANGES) {
      this.pendingChanges.clear();
      this.fullRefresh = true;
    }
    this.schedule();
  }

  private watchEvent(scope: Scope, filename: string | null): void {
    if (!filename || isAbsolute(filename)) return this.invalidate();
    const parts = filename.split(sep);
    if (parts.some((part) => !part || part === '.' || part === '..')) return this.invalidate();
    // The final rename emits the real locator independently of the hidden save temp file.
    if (
      !parts.slice(0, -1).every(isSearchableMemoryDirectory) ||
      (!isSearchableMemoryDirectory(parts.at(-1)!) && !filename.endsWith('.md'))
    )
      return;
    const file = join(scope.root, filename);
    if (scope.excludedRoots.some((root) => file.startsWith(`${root}${sep}`))) return;
    if (scope.excludedRoots.includes(file) || !isReadableKnowledgePath(parts.join('/')))
      return this.invalidate();
    const path = parts.join('/');
    this.invalidate(`${scope.id}/${path}`, { bundle: scope.bundle.name, path });
  }

  private unwatch(root: string): void {
    const previous = this.watchers.get(root);
    this.watchers.delete(root);
    for (const watcher of previous?.directories.values() ?? []) watcher.close();
  }

  private watchDirectory(watched: WatchedRoot, directory: string): void {
    const { root } = watched.scope;
    const { directories } = watched;
    const prefix = relative(root, directory);
    try {
      const watcher = watch(
        directory,
        { recursive: process.platform !== 'linux', persistent: false },
        (_event, filename) => {
          if (this.watchers.get(root) !== watched || directories.get(directory) !== watcher) return;
          const path =
            filename && prefix && !isAbsolute(filename) ? `${prefix}${sep}${filename}` : filename;
          this.watchEvent(watched.scope, path);
        },
      );
      const lost = () => {
        if (this.watchers.get(root) !== watched || directories.get(directory) !== watcher) return;
        this.unwatch(root);
        this.invalidate();
      };
      const previous = directories.get(directory);
      directories.set(directory, watcher);
      watcher.on('error', lost).on('close', lost);
      previous?.close();
    } catch {
      // Reconciliation still works; the view reports lag until a later scan re-arms the watch.
      this.unwatch(root);
    }
  }

  private watch(scopes: readonly Scope[]): void {
    const roots = new Set(scopes.map(({ root }) => root));
    for (const root of this.watchers.keys()) if (!roots.has(root)) this.unwatch(root);
    for (const scope of scopes) {
      const { root, directory } = scope;
      const previous = this.watchers.get(root);
      if (directory && previous?.scope.directory === directory) {
        previous.scope = scope;
        continue;
      }
      this.unwatch(root);
      if (!directory) continue;
      // Node's recursive Linux watcher can keep watching the old inode after an
      // atomic replacement and omit the source name of the next rename.
      const watched = { scope, directories: new Map<string, FSWatcher>() };
      this.watchers.set(root, watched);
      this.watchDirectory(watched, root);
    }
  }

  private async ingestWatchChanges(): Promise<void> {
    if (this.watchingChanges || !this.pendingChanges.size) return;
    this.watchingChanges = true;
    const locators = [...this.pendingChanges.values()];
    this.pendingChanges.clear();
    try {
      await this.enqueueExact(locators, 'Memory watcher reconciliation pending');
    } finally {
      this.watchingChanges = false;
      if (this.fullRefresh || this.pendingChanges.size) this.schedule();
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async openWriter(api: Native): Promise<OkfPersistentWriter> {
    if (!this.writer) {
      const current = await lstat(join(this.indexPath, 'CURRENT')).catch((error: unknown) => {
        if (errorCode(error) !== 'ENOENT') throw error;
        return undefined;
      });
      if (!current) await mkdir(dirname(this.indexPath), { recursive: true });
      // Native initializes a missing CURRENT under its writer lease, including
      // an interrupted first initialization. It never replaces an existing one.
      this.writer = await (current
        ? api.openPersistentWriter(this.indexPath)
        : api.createPersistentIndex(this.indexPath));
      this.writerProblem = undefined;
    }
    return this.writer;
  }

  private async closeWriter(): Promise<void> {
    const writer = this.writer;
    this.writer = undefined;
    await writer?.close();
  }

  private async reopenWriter(): Promise<void> {
    const problem = this.writerProblem;
    if (!problem) return;
    try {
      await this.openWriter(await this.native());
    } catch (error) {
      problem.failure = `writer reopen failed: ${message(error)}`;
    }
  }

  private writerWarning(): string | undefined {
    const problem = this.writerProblem;
    return (
      problem &&
      compact(problem.failure ? `${problem.diagnostic}; ${problem.failure}` : problem.diagnostic)
    );
  }

  private async inventory(api: Native): Promise<Map<string, string>> {
    const view = this.repair ? undefined : this.view;
    if (view && !view.metadataPending) {
      return new Map(
        [...view.entries].flatMap(([path, entry]) =>
          entry.admitted ? [[path.slice(0, -3), entry.fingerprint]] : [],
        ),
      );
    }
    const reader = view?.reader ?? (await api.openPersistentReader(this.indexPath));
    try {
      const result = new Map<string, string>();
      for (const { documentId, fingerprint } of inventoryEntries(reader))
        result.set(documentId, fingerprint);
      return result;
    } finally {
      if (!view) await reader.close();
    }
  }

  private async commit(
    api: Native,
    writer: OkfPersistentWriter,
    old: ReadonlyMap<string, string>,
    changes: ReadonlyMap<string, Candidate | undefined>,
    ops: OkfPersistentBatchOperation[],
  ): Promise<void> {
    if (!ops.length) return;
    let refreshError: string | undefined;
    try {
      try {
        ({ refreshError } = await writer.applyBatch(ops));
      } catch (error) {
        if (!isSectionIdRejection(api, error, this.indexPath)) throw error;
        const rejected = await rejectedUpserts(
          api,
          ops.filter((op) => op.type === 'upsert'),
          this.lifetime.signal,
        );
        if (!rejected.size) throw error;
        const accepted = ops.flatMap<OkfPersistentBatchOperation>((op) => {
          if (op.type !== 'upsert' || !rejected.has(op)) return [op];
          const id = op.input.path.slice(0, -3);
          return old.has(id) ? [{ type: 'remove', documentId: id }] : [];
        });
        this.lifetime.signal.throwIfAborted();
        if (accepted.length) ({ refreshError } = await writer.applyBatch(accepted));
        for (const {
          input: { path },
        } of rejected) {
          const record = changes.get(path)!;
          const { entry } = record;
          record.entry = {
            ...entry,
            admitted: false,
            diagnostics: [
              ...entry.diagnostics.map(({ text }) => ({
                text,
                kind: 'excluded-metadata' as const,
              })),
              {
                text: `${entry.bundle}/${entry.path}: skipped: ${SECTION_ID_LIMIT}.`,
                kind: 'exclusion',
              },
            ],
          };
        }
      }
    } catch (error) {
      // A rejected commit can be uncertain. Never join its inventory to old source metadata.
      await this.closeWriter();
      throw error;
    }
    if (refreshError !== undefined) {
      // The commit is durable. Writer recovery must not prevent publishing its reader.
      const problem = {
        diagnostic: `OKF committed, writer needs reopen: ${refreshError}`,
        failure: '',
      };
      this.writerProblem = problem;
      try {
        await this.closeWriter();
      } catch (error) {
        problem.failure = `writer close failed: ${message(error)}`;
      }
    }
  }

  private async publish(
    api: Native,
    entries: ReadonlyMap<string, Entry>,
    scopes: readonly Scope[],
    openReader: boolean,
    binding: string,
    metadataPending?: true,
  ): Promise<void> {
    const diagnostics = new Map<string, Diagnostics>();
    const warned = [...entries.values()].filter(({ diagnostics }) => diagnostics.length);
    // Exact changes may append entries. Preserve depth-first source warning order.
    warned.sort((left, right) => {
      const a = left.path.replaceAll('/', '\0');
      const b = right.path.replaceAll('/', '\0');
      return a < b ? -1 : a > b ? 1 : 0;
    });
    for (const entry of warned) {
      let summary = diagnostics.get(entry.bundle);
      if (!summary) {
        summary = { texts: [], exclusions: [], count: 0, excluded: false, blocked: false };
        diagnostics.set(entry.bundle, summary);
      }
      for (const diagnostic of entry.diagnostics) addDiagnostic(summary, diagnostic);
    }
    const previous = this.view?.reader;
    const reader =
      !openReader && previous ? previous : await api.openPersistentReader(this.indexPath);
    try {
      if (scopeBinding(await this.checkedScopes()) !== binding) {
        this.invalidate();
        throw new Error('Memory bundle ownership changed during publication.');
      }
      if (this.binding !== binding) {
        // A partial marker cannot match the digest, and is discarded on reconciliation.
        await writeFile(this.marker, await this.publishedBinding(binding), {
          flag: 'wx',
          mode: 0o600,
        });
        this.binding = binding;
      }
    } catch (error) {
      if (reader !== previous) await reader.close();
      throw error;
    }
    // Install reader, diagnostics and provenance in one synchronous operation.
    this.view = {
      reader,
      scopes,
      entries,
      diagnostics,
      ...(metadataPending && { metadataPending }),
    };
    this.repair = false;
    if (previous && reader !== previous) await previous.close();
  }

  refresh(): Promise<Summary> {
    const scan = this.scan;
    if (!scan) return this.scanOnce();
    // The working scan may have already read the source before this request's edit.
    return (this.requestedScan ??= scan.then(() => {
      this.requestedScan = undefined;
      return this.scanOnce();
    }));
  }

  private scanOnce(): Promise<Summary> {
    if (this.scan) return this.scan;
    clearTimeout(this.wake);
    this.wake = undefined;
    if (this.lifetime.signal.aborted) return Promise.resolve(this.summary());
    const revision = this.revision;
    this.scan = this.reconcile(revision)
      .catch((error: unknown) => {
        if (!this.lifetime.signal.aborted)
          this.issue = `Memory reconciliation failed: ${message(error)}`;
      })
      .then(() => {
        this.scan = undefined;
        if (revision !== this.revision) {
          // A full walk fenced out after discovery must retry independently of any exact events.
          this.fullRefresh = true;
          this.schedule();
        }
        return this.summary();
      });
    return this.scan;
  }

  private async reconcile(revision: number): Promise<void> {
    const signal = this.lifetime.signal;
    await this.restoring;
    const api = await this.native();
    const scopes = await this.enqueue(() => this.checkedScopes());
    signal.throwIfAborted();
    this.watch(scopes);
    const previous = this.view?.entries;
    const visited = new Set<string>();
    const found = await scanSources(
      scopes,
      previous ?? new Map(),
      api.validateOkfDocument,
      signal,
      process.platform === 'linux'
        ? ({ root }, directory) => {
            if (directory === root) return;
            const watched = this.watchers.get(root);
            // Subscribe before listing, even if this directory replaced an older inode.
            if (watched) this.watchDirectory(watched, directory);
            visited.add(directory);
          }
        : undefined,
    );
    for (const { scope, directories } of this.watchers.values()) {
      for (const [directory, watcher] of directories) {
        if (directory === scope.root || visited.has(directory)) continue;
        directories.delete(directory);
        watcher.close();
      }
    }
    await this.enqueue(async () => {
      signal.throwIfAborted();
      if (revision !== this.revision) return;
      // A pinned generation supplies inventory without acquiring the writer lease.
      let writer = this.writer;
      if (!this.view && !this.writerProblem) writer = await this.openWriter(api);
      const old = await this.inventory(api);
      const ops: OkfPersistentBatchOperation[] = [];
      for (const [path, { entry, input }] of found) {
        const id = path.slice(0, -3);
        if (input && old.get(id) !== entry.fingerprint) ops.push({ type: 'upsert', input });
      }
      for (const id of old.keys()) {
        if (!found.get(`${id}.md`)?.input) ops.push({ type: 'remove', documentId: id });
      }
      if (ops.length && !writer) writer = await this.openWriter(api);
      const binding = scopeBinding(scopes);
      if (!binding || binding !== scopeBinding(await this.checkedScopes())) {
        this.invalidate();
        throw new Error('Memory bundle ownership changed during reconciliation.');
      }
      if (revision !== this.revision) return;
      if (this.binding !== binding) {
        this.binding = undefined;
        await this.invalidateMarker();
        if (revision !== this.revision) return;
      }
      const openReader = !this.view || this.repair || !!ops.length;
      this.repair ||= !!ops.length;
      this.publishingScan =
        !!previous &&
        (previous.size !== found.size ||
          [...found].some(([path, { entry }]) => previous.get(path) !== entry));
      try {
        if (writer) await this.commit(api, writer, old, found, ops);
        const entries = new Map([...found].map(([path, { entry }]) => [path, entry]));
        await this.publish(api, entries, scopes, openReader, binding);
        if (revision === this.revision) {
          this.issue = undefined;
          this.fullRefresh = false;
          this.pendingChanges.clear();
        }
      } finally {
        this.publishingScan = false;
      }
      await this.reopenWriter();
    });
  }

  private async ingest(locators: readonly Locator[]): Promise<string[]> {
    const signal = this.lifetime.signal;
    signal.throwIfAborted();
    await this.restoring;
    const view = this.view;
    if (!view || this.repair) throw new Error('A complete reconciliation is required.');
    const api = await this.native();
    const scopes = await this.checkedScopes();
    const binding = scopeBinding(scopes);
    if (!binding || binding !== this.binding)
      throw new Error('Memory bundle ownership changed; a complete reconciliation is required.');

    const records = new Map<string, Candidate | undefined>();
    const read = (scope: Scope, path: string) =>
      readExactSource(scope, path, view.entries, api.validateOkfDocument, signal);
    for (const { bundle, path } of locators) {
      const scope = scopes.find((scope) => scope.bundle.name === bundle)!;
      let { identity, candidate } = await read(scope, path);
      if (
        !candidate &&
        !view.entries.has(identity) &&
        !(view.metadataPending && view.reader.lookup(identity.slice(0, -3)))
      ) {
        // A vanished .md directory is indistinguishable from a file by name alone.
        const equivalent = (value: string) => value.normalize('NFC').toLowerCase();
        const key = equivalent(identity);
        const aliases = [];
        let paths: Iterable<string> = view.entries.keys();
        if (view.metadataPending) {
          const combined = new Set(paths);
          for (const { path } of inventoryEntries(view.reader)) combined.add(path);
          paths = combined;
        }
        for (const existing of paths) {
          const folded = equivalent(existing);
          if (folded.startsWith(`${key}/`)) throw new Error('A memory directory disappeared.');
          if (folded === key) aliases.push(existing);
        }
        if (aliases.length > 1) throw new Error('Memory change path spelling is ambiguous.');
        // Confirm absence under an alternate spelling rather than assuming deletion.
        if (aliases.length === 1)
          ({ identity, candidate } = await read(scope, aliases[0]!.slice(scope.id.length + 1)));
      }
      records.set(identity, candidate);
    }

    const old = new Map<string, string>();
    const ops: OkfPersistentBatchOperation[] = [];
    let entries: Map<string, Entry> | undefined;
    for (const [identity, candidate] of records) {
      const existing = view.entries.get(identity);
      if (existing && existing === candidate?.entry) continue;
      const id = identity.slice(0, -3);
      const fingerprint = existing?.admitted
        ? existing.fingerprint
        : view.metadataPending
          ? view.reader.lookup(id)?.fingerprint
          : undefined;
      if (!existing && !candidate && !fingerprint) continue;
      entries ??= new Map(view.entries);
      if (fingerprint) old.set(id, fingerprint);
      if (candidate?.input && candidate.entry.fingerprint !== fingerprint)
        ops.push({ type: 'upsert', input: candidate.input });
      else if (!candidate?.input && fingerprint) ops.push({ type: 'remove', documentId: id });
    }
    if (entries) {
      if (ops.length) {
        const writer = await this.openWriter(api);
        if (scopeBinding(await this.checkedScopes()) !== binding)
          throw new Error('Memory bundle ownership changed during ingestion.');
        this.repair = true;
        await this.commit(api, writer, old, records, ops);
      }
      for (const [identity, candidate] of records) {
        if (candidate) entries.set(identity, candidate.entry);
        else entries.delete(identity);
      }
      await this.publish(api, entries, scopes, !!ops.length, binding, view.metadataPending);
      // A scan that started during exact ingestion must not overwrite it either.
      this.revision++;
    }
    return [...records.values()].flatMap((candidate) =>
      candidate && !candidate.entry.admitted
        ? candidate.entry.diagnostics.map(({ text }) => compact(text))
        : [],
    );
  }

  private enqueueExact(locators: readonly Locator[], pendingMessage: string): Promise<Summary> {
    this.exactPending++;
    return this.enqueue(async () => {
      let warnings: string[];
      try {
        warnings = await this.ingest(locators);
      } catch (error) {
        this.issue = `${pendingMessage}: ${message(error)}`;
        this.invalidate();
        return this.summary();
      } finally {
        this.exactPending--;
      }
      // Once the source is published or confirmed unchanged, only writer health is pending.
      // Reopen in the same writer queue before acknowledging these locators.
      await this.reopenWriter();
      const writerWarning = this.writerWarning();
      if (writerWarning) warnings.unshift(writerWarning);
      return { partial: warnings.length > 0, warnings };
    });
  }

  changed(bundle: MemoryBundle, path: string): Promise<Summary> {
    this.revision++;
    return this.enqueueExact([{ bundle: bundle.name, path }], 'Memory change is pending');
  }

  private problem(): string | undefined {
    if (this.issue) return this.issue;
    if (this.view?.metadataPending) return PENDING;
    if (this.view && this.watchers.size < this.bundles.length)
      return 'Memory watcher unavailable; changes will be checked by background reconciliation.';
    if (
      this.view &&
      (this.fullRefresh || this.publishingScan || this.pendingChanges.size || this.exactPending)
    )
      return PENDING;
    return undefined;
  }

  private summary(): Summary {
    return summarize(
      this.view,
      this.bundles.map(({ name }) => name),
      this.problem(),
      this.writerWarning(),
    );
  }

  async search(
    query: string,
    names: string[],
    options?: OkfSearchOptions,
    signal?: AbortSignal,
  ): Promise<MemorySearchResult> {
    await this.restoring;
    signal?.throwIfAborted();
    const view = this.view;
    const hits: MemoryHit[] = [];
    const hitWarnings: Diagnostic[] = [];
    if (view) {
      const selected = new Set(names);
      const scopes = new Map(
        view.scopes
          .filter(({ bundle }) => selected.has(bundle.name))
          .map((scope) => [scope.id, scope]),
      );
      const scoped: ScopedOptions = {
        ...options,
        where: {
          ...options?.where,
          bundlesAny: [...scopes.keys()],
        },
      };
      for (const hit of view.reader.search(query, scoped)) {
        const scope = scopes.get(hit.path.slice(0, hit.path.indexOf('/')));
        const locator = scope && hitLocator(scope, hit.path);
        const source = view.entries.get(hit.path);
        if (
          !locator ||
          hit.documentId !== hit.path.slice(0, -3) ||
          (source ? !source.admitted : !view.metadataPending)
        )
          throw new Error('Memory index returned a hit outside the published selection.');
        if (source?.citationWarning) hitWarnings.push(source.citationWarning);
        hits.push({
          ...hit,
          ...locator,
          ...(source && { historyCitations: structuredClone(source.citations) }),
        });
      }
    }
    return {
      hits,
      bundles: names,
      ...summarize(view, names, this.problem(), this.writerWarning(), hitWarnings),
    };
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.lifetime.abort();
      clearInterval(this.periodic);
      clearTimeout(this.wake);
      for (const root of this.watchers.keys()) this.unwatch(root);
      this.pendingChanges.clear();
      this.closing = (async () => {
        await this.restoring;
        await this.scan;
        await this.tail;
        try {
          await this.closeWriter();
        } finally {
          await this.view?.reader.close();
        }
      })();
    }
    return this.closing;
  }
}

/** Owns all open curated corpora for the daemon, independent of search selections. */
export class MemorySearch {
  private readonly corpora = new Map<string, Corpus>(); // Least recently used first.
  private retiring: Promise<void> | undefined;
  private native: Promise<Native> | undefined;
  private closing: Promise<void> | undefined;

  constructor(
    private readonly indexRoot: string,
    private readonly interval = RECONCILE_INTERVAL_MS,
  ) {}

  private corpus(registered: readonly MemoryBundle[]): Corpus {
    if (this.closing) throw new Error('Memory search is shut down.');
    const bundles = registered.map((bundle) => ({ ...bundle, path: resolve(bundle.path) }));
    bundles.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    const seen = new Set<string>();
    for (const { name } of bundles) {
      if (seen.has(name)) throw new Error(`Duplicate registered bundle: ${name}`);
      seen.add(name);
    }
    const key = hash(
      'sha256',
      JSON.stringify(bundles.map(({ name, path }) => [name, path])),
      'hex',
    );
    let corpus = this.corpora.get(key);
    if (corpus) this.corpora.delete(key);
    else {
      if (this.corpora.size >= MAX_CORPORA) {
        if (this.retiring)
          throw new Error('Memory corpus capacity reached; retry after an inactive corpus closes.');
        const [oldKey, oldCorpus] = this.corpora.entries().next().value!;
        this.corpora.delete(oldKey);
        this.retiring = oldCorpus
          .close()
          .catch(() => undefined)
          .finally(() => {
            this.retiring = undefined;
          });
      }
      // Let the retired writer close before opening a possibly identical native root.
      const retiring = this.retiring;
      corpus = new Corpus(
        join(this.indexRoot, 'okf-single-v1', key),
        bundles,
        async () => {
          await retiring;
          return (this.native ??= loadNative());
        },
        this.interval,
      );
    }
    this.corpora.set(key, corpus);
    return corpus;
  }

  register(registered: readonly MemoryBundle[]): void {
    this.corpus(registered);
  }

  refresh(registered: readonly MemoryBundle[]): Promise<Summary> {
    return this.corpus(registered).refresh();
  }

  changed(
    registered: readonly MemoryBundle[],
    bundle: MemoryBundle,
    path: string,
  ): Promise<Summary> {
    this.selection([bundle], registered);
    if (!isReadableKnowledgePath(path)) throw new Error('Invalid memory change path.');
    return this.corpus(registered).changed(bundle, path);
  }

  private selection(
    selected: readonly MemoryBundle[],
    registered: readonly MemoryBundle[],
  ): string[] {
    if (selected.length > MAX_SELECTED_BUNDLES) throw new Error('Invalid memory bundle list.');
    const allowed = new Map(registered.map(({ name, path }) => [name, resolve(path)]));
    const names = new Set<string>();
    for (const { name, path } of selected) {
      if (allowed.get(name) !== resolve(path))
        throw new Error(`Memory bundle ${name} is not registered at that path.`);
      names.add(name);
    }
    return [...names].sort();
  }

  async search(
    query: string,
    bundles: readonly MemoryBundle[],
    options?: OkfSearchOptions,
    signal?: AbortSignal,
    registered: readonly MemoryBundle[] = bundles,
  ): Promise<MemorySearchResult> {
    signal?.throwIfAborted();
    const names = this.selection(bundles, registered);
    return this.corpus(registered).search(query, names, options, signal);
  }

  close(): Promise<void> {
    return (this.closing ??= Promise.allSettled([
      this.retiring,
      ...[...this.corpora.values()].map((corpus) => corpus.close()),
    ]).then((outcomes) => {
      this.corpora.clear();
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
    }));
  }
}
