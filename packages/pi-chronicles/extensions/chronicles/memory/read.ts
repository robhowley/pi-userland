import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { MemoryConfig } from './config.js';
import { isSearchableMemoryPath, MAX_DOCUMENT_BYTES } from './limits.js';

export interface KnowledgeReadInput {
  bundle: string;
  path: string;
  startLine?: number;
  lineCount?: number;
}

/** Read one registered, real-path-contained file; return bounded, line-addressable content. */
export async function readKnowledge(config: MemoryConfig, input: KnowledgeReadInput) {
  if (!config.enabled) throw new Error('Curated knowledge is disabled.');
  const bundle = config.bundles.find((item) => item.name === input.bundle);
  if (!bundle) throw new Error('Unknown memory bundle; use a bundle returned by memory_search.');
  const path = input.path;
  if (
    typeof path !== 'string' ||
    !isSearchableMemoryPath(path) ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.split('/').some((part) => part === '.' || part === '..' || part === '')
  )
    throw new Error('Invalid knowledge path.');
  const root = await realpath(bundle.path);
  const file = resolve(root, ...path.split('/'));
  const fromRoot = relative(root, file);
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot))
    throw new Error('Knowledge path escapes its bundle.');
  // The most specific registered bundle owns a nested path.
  for (const other of config.bundles) {
    if (other.name === bundle.name) continue;
    const otherRoot = await realpath(other.path).catch(() => resolve(other.path));
    const rel = relative(otherRoot, file);
    if (
      (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) &&
      otherRoot.length > root.length
    )
      throw new Error(`This path belongs to bundle ${JSON.stringify(other.name)}.`);
  }
  let cursor = root;
  for (const component of path.split('/')) {
    cursor = join(cursor, component);
    const info = await lstat(cursor);
    if (info.isSymbolicLink())
      throw new Error('Knowledge reads do not follow descendant symlinks.');
  }
  const startLine = input.startLine ?? 1;
  const lineCount = input.lineCount ?? 100;
  if (
    !Number.isInteger(startLine) ||
    startLine < 1 ||
    !Number.isInteger(lineCount) ||
    lineCount < 1 ||
    lineCount > 200
  )
    throw new Error('startLine must be positive and lineCount must be between 1 and 200.');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let text: string;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_DOCUMENT_BYTES)
      throw new Error('Knowledge file is not a regular file or exceeds 2 MiB.');
    text = await handle.readFile({ encoding: 'utf8' });
  } finally {
    await handle.close();
  }
  const lines = text.split('\n');
  const selected = lines.slice(startLine - 1, startLine - 1 + lineCount);
  const maxChars = 28_000;
  let content = selected.join('\n');
  let nextStartLine =
    startLine - 1 + selected.length < lines.length ? startLine + selected.length : null;
  if (content.length > maxChars) {
    content = content.slice(0, maxChars);
    // Repeat this line with smaller page for unusually long lines; no silent truncation.
    nextStartLine = startLine;
  }
  return {
    source: 'knowledge',
    bundle: bundle.name,
    path,
    file,
    startLine,
    endLine: startLine + selected.length - 1,
    totalLines: lines.length,
    content,
    nextStartLine,
  };
}
