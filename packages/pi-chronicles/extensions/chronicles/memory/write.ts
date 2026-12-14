import { randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  rmdir,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { OkfDiagnostic } from 'okf-search-native';
import { isDefaultPersonalBundle, type MemoryConfig } from './config.js';
import {
  isSearchableMemoryPath,
  MAX_DOCUMENT_BYTES,
  MAX_SELECTED_BUNDLES,
  stripLeadingBom,
} from './limits.js';
import { SECTION_ID_LIMIT, withScratchIndex } from './persistence-check.js';

export interface MemoryWriteArgs {
  action?: 'save' | 'delete';
  bundle: string;
  path: string;
  markdown?: string;
}

export interface MemoryWriteResult {
  action: 'save' | 'delete';
  bundle: string;
  path: string;
  file: string;
  bytes?: number;
  conformance?: 'strict';
  changed: boolean;
}

function contains(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

async function inspect(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Resolve existing ancestors too, so a new folder under a root alias has the same owner.
async function canonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if ((await inspect(path))?.isSymbolicLink()) {
      throw new Error(`Cannot use a dangling symbolic link as a memory folder: ${path}`);
    }
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonical(parent), basename(path));
  }
}

function validatePath(path: string): string[] {
  if (
    typeof path !== 'string' ||
    !path ||
    path.startsWith('/') ||
    /^[a-z]:/iu.test(path) ||
    path.includes('\\') ||
    /[\p{Cc}\u2028\u2029]/u.test(path) ||
    Buffer.from(path, 'utf8').toString('utf8') !== path
  ) {
    throw new Error(
      'Memory path must be a relative POSIX .md path without control characters or backslashes.',
    );
  }
  const parts = path.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error('Memory path must not contain empty, . or .. segments.');
  }
  if (!isSearchableMemoryPath(path)) {
    throw new Error(
      'Memory documents must use lowercase .md files outside hidden folders and node_modules; index.md and log.md are reserved.',
    );
  }
  return parts;
}

async function checkTarget(
  root: string,
  parts: string[],
  signal?: AbortSignal,
): Promise<BigIntStats | undefined> {
  let path = root;
  const rootInfo = await inspect(root);
  if (rootInfo && !rootInfo.isDirectory())
    throw new Error(`Memory folder is not a directory: ${root}`);
  let info: BigIntStats | undefined;
  for (const [index, part] of parts.entries()) {
    signal?.throwIfAborted();
    path = join(path, part);
    info = await inspect(path);
    if (info?.isSymbolicLink())
      throw new Error(`Memory writes cannot follow a descendant symbolic link: ${path}`);
    if (info && (index === parts.length - 1 ? !info.isFile() : !info.isDirectory())) {
      throw new Error(`Memory path has the wrong file type: ${path}`);
    }
  }
  signal?.throwIfAborted();
  return info;
}

const TARGET_CHANGED = 'Memory target or its permissions changed during save. Retry the write.';

function assertSameTarget(before: BigIntStats, after: BigIntStats | undefined): void {
  // A read may change atime even when no writer touched the file.
  if (
    !after?.isFile() ||
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mode !== after.mode ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  ) {
    throw new Error(TARGET_CHANGED);
  }
}

async function matchesBytes(
  file: string,
  bytes: Buffer,
  expected: BigIntStats,
  signal?: AbortSignal,
): Promise<boolean> {
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch((error: NodeJS.ErrnoException) => {
    // A writable directory may still allow replacing a file we cannot read.
    if (error.code === 'EACCES' || error.code === 'EPERM') return undefined;
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP')
      throw new Error(TARGET_CHANGED);
    throw error;
  });
  if (!handle) return false;
  try {
    assertSameTarget(expected, await handle.stat({ bigint: true }));
    const buffer = Buffer.alloc(bytes.length + 1);
    let length = 0;
    while (length < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    assertSameTarget(expected, await handle.stat({ bigint: true }));
    if (length !== bytes.length) throw new Error(TARGET_CHANGED);
    return bytes.equals(buffer.subarray(0, length));
  } finally {
    await handle.close();
  }
}

function validationMessage(errors: readonly OkfDiagnostic[]): string {
  const compact = (value: string, length: number) =>
    value.replace(/[\p{Cc}\u2028\u2029]/gu, ' ').slice(0, length);
  const messages = errors
    .slice(0, 5)
    .map(
      (error) =>
        `${error.code}${error.field ? ` (${compact(error.field, 80)})` : ''}: ${compact(error.message, 240)}`,
    );
  if (errors.length > 5) messages.push(`${errors.length - 5} additional diagnostics omitted.`);
  return `Memory document must pass strict OKF validation. ${messages.join(' ')} No file was changed.`;
}

async function removeCreatedDirectories(
  parent: string,
  firstCreated: string | undefined,
): Promise<void> {
  if (!firstCreated) return;
  for (let path = parent; contains(firstCreated, path); path = dirname(path)) {
    try {
      await rmdir(path);
    } catch {
      break;
    } // Preserve directories another writer has used.
    if (path === firstCreated) break;
  }
}

function belongsToBundle(name: string): Error {
  return new Error(
    `This path belongs to bundle ${JSON.stringify(name)}. Select that bundle explicitly.`,
  );
}

/** Validate the full OKF content before creating directories or publishing any bytes. */
export async function writeMemory(
  config: MemoryConfig,
  args: MemoryWriteArgs,
  signal?: AbortSignal,
): Promise<MemoryWriteResult> {
  const { action: requestedAction, bundle: bundleName, path: documentPath, markdown } = args;
  signal?.throwIfAborted();
  if (!config.enabled) throw new Error('pi-chronicles memory is disabled.');
  const bundle = config.bundles.find((candidate) => candidate.name === bundleName);
  if (!bundle)
    throw new Error(
      'Choose one registered folder bundle for memory writes; groups are search selections.',
    );
  if (config.readOnly || bundle.readOnly)
    throw new Error(`Memory bundle ${JSON.stringify(bundle.name)} is read-only.`);
  const parts = validatePath(documentPath);
  const action = requestedAction ?? 'save';
  if (action !== 'save' && action !== 'delete')
    throw new Error('Memory action must be save or delete.');
  let normalized: string | undefined;
  let bytes: Buffer | undefined;
  if (action === 'delete') {
    if (markdown !== undefined) throw new Error('Delete does not accept Markdown content.');
  } else {
    if (typeof markdown !== 'string')
      throw new Error('Save requires the complete Markdown document.');
    if (Buffer.byteLength(markdown, 'utf8') > MAX_DOCUMENT_BYTES) {
      throw new Error(`Memory document exceeds the ${MAX_DOCUMENT_BYTES}-byte file limit.`);
    }
    bytes = Buffer.from(markdown, 'utf8');
    if (bytes.toString('utf8') !== markdown)
      throw new Error(
        'Memory Markdown must be representable as valid UTF-8 without replacement characters.',
      );
    const { validateOkfDocument } = await import('okf-search-native');
    signal?.throwIfAborted();
    normalized = stripLeadingBom(markdown);
    const validation = validateOkfDocument({ path: documentPath, markdown: normalized });
    if (!validation.isValid) throw new Error(validationMessage(validation.errors));
  }
  signal?.throwIfAborted();
  const configuredRoot = resolve(bundle.path);
  const configuredFile = resolve(configuredRoot, ...parts);
  const root = await canonical(configuredRoot);
  const file = join(root, ...parts);
  const nested: { name: string; root: string }[] = [];
  for (const other of config.bundles) {
    signal?.throwIfAborted();
    if (other.name === bundle.name) continue;
    const configuredOtherRoot = resolve(other.path);
    // Retain lexical ownership checks when an unrelated registration is inaccessible.
    const otherRoot = await canonical(configuredOtherRoot).catch(() => configuredOtherRoot);
    if (
      contains(configuredRoot, configuredOtherRoot) &&
      contains(configuredOtherRoot, configuredFile)
    )
      throw belongsToBundle(other.name);
    if (contains(root, otherRoot)) {
      if (contains(otherRoot, file)) throw belongsToBundle(other.name);
      nested.push({ name: other.name, root: otherRoot });
    }
  }
  const existing = await checkTarget(root, parts, signal);
  const physicalFile = nested.length ? await canonical(file).catch(() => file) : file;
  signal?.throwIfAborted();
  if (physicalFile !== file) {
    for (const other of nested) {
      if (contains(other.root, physicalFile)) throw belongsToBundle(other.name);
    }
  }
  const result = {
    action,
    bundle: bundle.name,
    path: documentPath,
    file: configuredFile,
  };
  if (action === 'delete') {
    signal?.throwIfAborted();
    if (!existing) return { ...result, changed: false };
    try {
      await unlink(file);
      return { ...result, changed: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      signal?.throwIfAborted();
      return { ...result, changed: false };
    }
  }

  const contents = bytes!;
  const saved = { ...result, bytes: contents.length, conformance: 'strict' as const };
  const compared = existing?.size === BigInt(contents.length) ? existing : undefined;
  if (compared && (await matchesBytes(file, contents, compared, signal))) {
    assertSameTarget(compared, await checkTarget(root, parts, signal));
    return { ...saved, changed: false };
  }

  // Discovery uses directory-entry spelling, which can differ from the write
  // locator even when both resolve to the same file. Keep the authorized locator
  // for publication and use the stored spelling of existing components to probe.
  signal?.throwIfAborted();
  const discoveredPath = relative(root, await canonical(file))
    .split(sep)
    .join('/');

  // Use the identity of the post-save all-bundle refresh when that selection is
  // admitted. Otherwise check the bundle on its own, not an unreachable rank
  // or an arbitrary larger selection. Search checks each actual selection.
  const ordinal =
    config.bundles.length <= MAX_SELECTED_BUNDLES
      ? config.bundles.filter(({ name }) => name < bundle.name).length
      : 0;
  const api = await import('okf-search-native');
  signal?.throwIfAborted();
  await withScratchIndex(api, async (check) => {
    signal?.throwIfAborted();
    const input = { path: `bundle-${ordinal}/${discoveredPath}`, markdown: normalized! };
    const rejection = await check([{ type: 'upsert', input }]);
    if (rejection)
      throw new Error(
        `${bundle.name}/${documentPath}: cannot persist OKF document: ${SECTION_ID_LIMIT}. No file was changed.`,
        { cause: rejection },
      );
  });

  const parent = dirname(file);
  const personal = isDefaultPersonalBundle(config, bundle);
  let firstCreated: string | undefined;
  let temporary: string | undefined;
  let handle: FileHandle | undefined;
  let published = false;
  try {
    signal?.throwIfAborted();
    firstCreated = await mkdir(parent, { recursive: true, ...(personal ? { mode: 0o700 } : {}) });
    const current = await checkTarget(root, parts, signal);
    if (compared) assertSameTarget(compared, current);
    const candidate = join(parent, `.okf-memory-${randomUUID()}.tmp`);
    handle = await open(
      candidate,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      current || personal ? 0o600 : 0o666,
    );
    temporary = candidate; // Cleanup owns the path only after the exclusive create succeeds.
    signal?.throwIfAborted();
    await handle.writeFile(contents);
    if (current) await handle.chmod(Number(current.mode & 0o7777n));
    await handle.sync();
    await handle.close();
    handle = undefined;
    const latest = await checkTarget(root, parts, signal);
    if (compared) assertSameTarget(compared, latest);
    else if (latest?.mode !== current?.mode) throw new Error(TARGET_CHANGED);
    signal?.throwIfAborted();
    await rename(temporary, file);
    // Once publication succeeds, report success even if cancellation arrives concurrently.
    published = true;
    temporary = undefined;
    return { ...saved, changed: true };
  } finally {
    try {
      await handle?.close();
    } finally {
      if (temporary) {
        await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
      if (!published) await removeCreatedDirectories(parent, firstCreated);
    }
  }
}
