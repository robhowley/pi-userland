import { hash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { TextDecoder } from 'node:util';
import type { OkfDocumentInput, validateOkfDocument } from 'okf-search-native';
import type { MemoryBundle } from './config.js';
import {
  isReadableKnowledgePath,
  isSearchableMemoryDirectory,
  isSearchableMemoryPath,
  MAX_DOCUMENT_BYTES,
  stripLeadingBom,
} from './limits.js';
import { inspectHistoryCitations, type HistoryCitation } from './provenance.js';

const READ_BATCH_SIZE = 8;
export const bundleId = (ordinal: number) => `bundle-${ordinal}`;
export const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface Scope {
  bundle: MemoryBundle;
  id: string;
  root: string;
  directory: string | undefined;
  excludedRoots: readonly string[];
}

export interface Diagnostic {
  text: string;
  kind?: 'degraded' | 'excluded-metadata' | 'exclusion' | 'citation-cap';
}

export interface Entry {
  bundle: string;
  path: string;
  fingerprint: string;
  admitted: boolean;
  diagnostics: Diagnostic[];
  citations: HistoryCitation[];
  citationWarning?: Diagnostic;
}

export interface Candidate {
  entry: Entry;
  input?: OkfDocumentInput;
}

function within(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function resolveRoot(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    // Missing nested registrations must still exclude their paths under a root alias.
    if (errorCode(error) !== 'ENOENT' || dirname(path) === path) return path;
    return join(await resolveRoot(dirname(path)), basename(path));
  }
}

export async function resolveScopes(bundles: readonly MemoryBundle[]): Promise<Scope[]> {
  const directories = await Promise.all(
    bundles.map(async ({ path }) => {
      const root = await resolveRoot(path);
      const info = await stat(root, { bigint: true }).catch(() => undefined);
      const directory = info?.isDirectory()
        ? `${info.dev}:${info.ino}:${info.birthtimeNs}`
        : undefined;
      return { root, directory };
    }),
  );
  const roots = directories.map(({ root }) => root);
  const ids = directories.flatMap(({ directory }) => directory ?? []);
  if (new Set(roots).size !== roots.length || new Set(ids).size !== ids.length)
    throw new Error('Memory bundles must have distinct physical roots.');
  return bundles.map((bundle, ordinal) => {
    const { root, directory } = directories[ordinal]!;
    const excludedRoots = roots.filter(
      (other) =>
        within(root, other) && relative(root, other).split(sep).every(isSearchableMemoryDirectory),
    );
    return { bundle, root, directory, excludedRoots, id: bundleId(ordinal) };
  });
}

export function hitLocator(scope: Scope, nativePath: string) {
  if (!nativePath.startsWith(`${scope.id}/`)) return undefined;
  const path = nativePath.slice(scope.id.length + 1);
  if (!isReadableKnowledgePath(path) || path.includes('\0')) return undefined;
  const physical = join(scope.root, path);
  if (scope.excludedRoots.some((root) => root === physical || within(root, physical)))
    return undefined;
  return { bundle: scope.bundle.name, path, file: join(scope.bundle.path, path) };
}

async function readMarkdown(
  file: string,
  signal: AbortSignal,
): Promise<{ markdown: string; normalized: string; fingerprint: string }> {
  const handle = await open(
    file,
    // A file replaced by a FIFO before open must not block the read batch.
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    signal.throwIfAborted();
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('not a regular file');
    if (info.size > MAX_DOCUMENT_BYTES) throw new Error('larger than the 2 MiB file limit');
    // Bound reads even if another process grows the file after stat().
    let bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (true) {
      signal.throwIfAborted();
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
    signal.throwIfAborted();
    if (length > MAX_DOCUMENT_BYTES) throw new Error('larger than the 2 MiB file limit');
    const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, length),
    );
    const normalized = stripLeadingBom(markdown);
    // Valid UTF-8 round trips exactly. Omit the same three BOM bytes without re-encoding.
    const start = normalized.length === markdown.length ? 0 : 3;
    const fingerprint = `sha256:${hash('sha256', bytes.subarray(start, length), 'hex')}`;
    return { markdown, normalized, fingerprint };
  } finally {
    await handle.close();
  }
}

async function readCandidate(
  scope: Scope,
  path: string,
  previous: ReadonlyMap<string, Entry>,
  validate: typeof validateOkfDocument,
  signal: AbortSignal,
): Promise<Candidate> {
  const identity = `${scope.id}/${path}`;
  let source;
  try {
    source = await readMarkdown(join(scope.root, path), signal);
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(`${scope.bundle.name}/${path}: cannot read source: ${message(error)}`);
  }
  const { markdown, normalized, fingerprint } = source;
  const input = { path: identity, markdown: normalized };
  const old = previous.get(identity);
  if (old?.fingerprint === fingerprint) return { entry: old, ...(old.admitted && { input }) };

  const validation = validate(input);
  const label = `${scope.bundle.name}/${path}`;
  const entry: Entry = {
    bundle: scope.bundle.name,
    path,
    fingerprint,
    admitted: validation.isIndexable,
    diagnostics: [],
    citations: [],
  };
  if (!validation.isValid) {
    entry.diagnostics.push({
      text: `${label}: ${validation.isIndexable ? 'degraded metadata' : 'skipped'}: ${validation.errors.map(({ message }) => message).join('; ')}`,
      ...(validation.isIndexable && { kind: 'degraded' }),
    });
  }
  if (!entry.admitted) return { entry };
  try {
    const inspected = inspectHistoryCitations(markdown);
    entry.citations = inspected.citations;
    if (inspected.truncated)
      entry.citationWarning = {
        text: `${label}: additional history citations omitted (limit 64).`,
        kind: 'citation-cap',
      };
  } catch (error) {
    entry.citationWarning = {
      text: `${label}: cannot inspect history citations: ${message(error)}`,
    };
  }
  return { entry, input };
}

export async function scanSources(
  scopes: readonly Scope[],
  previous: ReadonlyMap<string, Entry>,
  validate: typeof validateOkfDocument,
  signal: AbortSignal,
  watchDirectory?: (scope: Scope, directory: string) => void,
): Promise<Map<string, Candidate>> {
  const found = new Map<string, Candidate>();
  for (const scope of scopes) {
    signal.throwIfAborted();
    try {
      if (!(await stat(scope.root)).isDirectory()) throw new Error('not a directory');
    } catch (error) {
      throw new Error(
        `${scope.bundle.name}: cannot read bundle ${scope.bundle.path}: ${message(error)}`,
      );
    }
    const pending: string[] = [];
    const flush = async () => {
      if (!pending.length) return;
      // Complete all bounded reads, including on abort, before letting another scan take over.
      const reads = await Promise.allSettled(
        pending.map((path) => readCandidate(scope, path, previous, validate, signal)),
      );
      for (const [index, result] of reads.entries()) {
        if (result.status === 'rejected') throw result.reason;
        found.set(`${scope.id}/${pending[index]!}`, result.value);
      }
      pending.length = 0;
    };
    const visit = async (directory: string): Promise<void> => {
      signal.throwIfAborted();
      watchDirectory?.(scope, directory);
      const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
        throw new Error(`${scope.bundle.name}: cannot read ${directory}: ${message(error)}`);
      });
      entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
      for (const entry of entries) {
        signal.throwIfAborted();
        const file = join(directory, entry.name);
        if (entry.isDirectory()) {
          if (isSearchableMemoryDirectory(entry.name) && !scope.excludedRoots.includes(file)) {
            await flush();
            await visit(file);
          }
          continue;
        }
        if (!entry.isFile()) continue;
        const path = relative(scope.root, file).split(sep).join('/');
        if (!isSearchableMemoryPath(path)) continue;
        if (!isReadableKnowledgePath(path)) {
          found.set(`${scope.id}/${path}`, {
            entry: {
              bundle: scope.bundle.name,
              path,
              fingerprint: '',
              admitted: false,
              citations: [],
              diagnostics: [
                { text: `${scope.bundle.name}/${path}: skipped: invalid knowledge path.` },
              ],
            },
          });
          continue;
        }
        pending.push(path);
        if (pending.length === READ_BATCH_SIZE) await flush();
      }
    };
    await visit(scope.root);
    await flush();
  }
  return found;
}

export async function readExactSource(
  scope: Scope,
  path: string,
  previous: ReadonlyMap<string, Entry>,
  validate: typeof validateOkfDocument,
  signal: AbortSignal,
): Promise<{ identity: string; candidate?: Candidate }> {
  if (
    !isReadableKnowledgePath(path) ||
    /^[a-z]:/iu.test(path) ||
    /[\p{Cc}\u2028\u2029]/u.test(path)
  )
    throw new Error('Expected a readable bundle-relative Markdown path.');
  if (!(await stat(scope.root)).isDirectory()) throw new Error('Memory bundle is not a directory.');
  const parts = path.split('/');
  let target = scope.root;
  for (const [index, part] of parts.entries()) {
    signal.throwIfAborted();
    const file = join(target, part);
    const info = await lstat(file).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
      return undefined;
    });
    if (info?.isSymbolicLink())
      throw new Error('Memory change cannot follow a descendant symbolic link.');
    target = info ? await realpath(file) : join(target, ...parts.slice(index));
    if (
      !within(scope.root, target) ||
      scope.excludedRoots.some((root) => root === target || within(root, target))
    )
      throw new Error('Memory change does not belong to the selected bundle.');
    path = relative(scope.root, target).split(sep).join('/');
    if (!info) {
      if (!isReadableKnowledgePath(path))
        throw new Error('Memory change target is not searchable.');
      return { identity: `${scope.id}/${path}` };
    }
    if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory())
      throw new Error('Memory change target has the wrong file type.');
  }
  if (!isReadableKnowledgePath(path)) throw new Error('Memory change target is not searchable.');
  return {
    identity: `${scope.id}/${path}`,
    candidate: await readCandidate(scope, path, previous, validate, signal),
  };
}
