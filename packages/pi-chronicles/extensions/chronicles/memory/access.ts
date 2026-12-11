import { lstat, readlink, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundlesForFailedConfig, type MemoryBundle, type MemoryConfig } from './config.js';
import { isSearchableMemoryPath } from './limits.js';

function contains(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

// Match Pi's write/edit path normalization, including @ prefixes and pasted Unicode spaces.
function toolPath(path: string, cwd: string): string {
  let normalized = path
    .replace(/^@/u, '')
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/gu, ' ');
  if (process.platform === 'win32' && !normalized.startsWith('//') && !normalized.includes('\\')) {
    const drive = normalized.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/iu);
    if (drive)
      normalized = `${drive[1]!.toUpperCase()}:\\${(drive[2] ?? '').replaceAll('/', '\\')}`;
  }
  if (normalized === '~') normalized = homedir();
  else if (
    normalized.startsWith('~/') ||
    (process.platform === 'win32' && normalized.startsWith('~\\'))
  )
    normalized = join(homedir(), normalized.slice(2));
  if (normalized.startsWith('file://')) normalized = fileURLToPath(normalized);
  return resolve(cwd, normalized);
}

async function canonical(path: string, links = 0): Promise<string> {
  if (links > 40) throw new Error('Too many symbolic links while checking memory write access.');
  try {
    return await realpath(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return undefined;
  });
  if (info?.isSymbolicLink()) {
    return canonical(resolve(dirname(path), await readlink(path)), links + 1);
  }
  const parent = dirname(path);
  return parent === path ? path : join(await canonical(parent, links), basename(path));
}

function owner(
  roots: { root: string; bundle: MemoryBundle }[],
  path: string,
): MemoryBundle | undefined {
  return roots
    .filter(({ root }) => contains(root, path))
    .sort((a, b) => b.root.length - a.root.length)[0]?.bundle;
}

/** Apply only the write guard to recognizable roots; settings are still invalid. */
export async function blockedMemoryWriteWithInvalidConfig(
  path: string,
  cwd: string,
  projectTrusted: boolean,
): Promise<string | undefined> {
  return blockedMemoryWrite(
    { enabled: true, bundles: bundlesForFailedConfig(cwd, projectTrusted) },
    path,
    cwd,
  );
}

/** Route searchable notes through validation and protect all read-only bundle files. */
export async function blockedMemoryWrite(
  config: Pick<MemoryConfig, 'enabled' | 'bundles'>,
  path: string,
  cwd: string,
): Promise<string | undefined> {
  if (!config.enabled || config.bundles.length === 0) return undefined;
  const lexical = toolPath(path, cwd);
  const lexicalRoots = config.bundles.map((bundle) => ({ root: resolve(bundle.path), bundle }));
  const lexicalOwner = owner(lexicalRoots, lexical);
  if (lexicalOwner?.readOnly)
    return `Memory bundle ${JSON.stringify(lexicalOwner.name)} is read-only. This file was not changed.`;
  // An inaccessible root must not prevent unrelated work or repairing settings.
  // Keep lexical checks when canonicalization cannot traverse a path.
  const physical = await canonical(lexical).catch(() => lexical);
  const physicalRoots = await Promise.all(
    config.bundles.map(async (bundle) => ({
      root: await canonical(bundle.path).catch(() => resolve(bundle.path)),
      bundle,
    })),
  );
  const blocked = owner(physicalRoots, physical);
  if (blocked?.readOnly)
    return `Memory bundle ${JSON.stringify(blocked.name)} is read-only. This file was not changed.`;
  const candidates = [
    { bundle: lexicalOwner, file: lexical, roots: lexicalRoots },
    { bundle: blocked, file: physical, roots: physicalRoots },
  ];
  for (const { bundle, file, roots } of candidates) {
    if (!bundle) continue;
    const root = roots.find((entry) => entry.bundle === bundle)!.root;
    const path = relative(root, file).split(sep).join('/');
    if (isSearchableMemoryPath(path)) {
      return `Use memory_write for ${JSON.stringify(bundle.name)}/${path}. It validates the complete Markdown before saving. If memory_write is disabled, do not use other tools to change this note. This file was not changed.`;
    }
  }
  return undefined;
}
