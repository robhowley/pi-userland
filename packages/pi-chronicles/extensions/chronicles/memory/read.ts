import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { TextDecoder } from 'node:util';
import type { MemoryConfig } from './config.js';
import { isReadableKnowledgePath, MAX_DOCUMENT_BYTES } from './limits.js';

export interface KnowledgeReadInput {
  bundle: string;
  path: string;
  startLine?: number;
  /** Zero-based UTF-16 offset in startLine, excluding its newline. */
  columnOffset?: number;
  lineCount?: number;
}

const MAX_PAGE_CHARS = 28_000;

function splitsSurrogatePair(line: string, offset: number): boolean {
  return offset > 0 && (line.codePointAt(offset - 1) ?? 0) > 0xffff;
}

function assertBundleOwner(file: string, other: { name: string; root: string }): void {
  const rel = relative(other.root, file);
  if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)))
    throw new Error(`This path belongs to bundle ${JSON.stringify(other.name)}.`);
}

async function knowledgeFile(
  config: MemoryConfig,
  input: Pick<KnowledgeReadInput, 'bundle' | 'path'>,
) {
  if (!config.enabled) throw new Error('Curated knowledge is disabled.');
  const bundle = config.bundles.find((item) => item.name === input.bundle);
  if (!bundle) throw new Error('Unknown memory bundle; use a bundle returned by memory_search.');
  const path = input.path;
  if (!isReadableKnowledgePath(path)) throw new Error('Invalid knowledge path.');
  const root = await realpath(bundle.path);
  const file = resolve(root, ...path.split('/'));
  const fromRoot = relative(root, file);
  if (!fromRoot || fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot))
    throw new Error('Knowledge path escapes its bundle.');
  // The most specific registered bundle owns a nested path.
  const nested: { name: string; root: string }[] = [];
  for (const other of config.bundles) {
    if (other.name === bundle.name) continue;
    const otherRoot = await realpath(other.path).catch(() => resolve(other.path));
    if (otherRoot.length <= root.length) continue;
    const candidate = { name: other.name, root: otherRoot };
    assertBundleOwner(file, candidate);
    nested.push(candidate);
  }
  let cursor = root;
  for (const component of path.split('/')) {
    cursor = join(cursor, component);
    const info = await lstat(cursor);
    if (info.isSymbolicLink())
      throw new Error('Knowledge reads do not follow descendant symlinks.');
  }
  const physicalFile = nested.length ? await realpath(file).catch(() => file) : file;
  if (physicalFile !== file) for (const other of nested) assertBundleOwner(physicalFile, other);
  return { bundle: bundle.name, path, file };
}

async function readDocument(file: string) {
  // Do not wait for a FIFO writer before stat() can reject a non-regular file.
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const info = await handle.stat();
    const sizeError = 'Knowledge file is not a regular file or exceeds 2 MiB.';
    if (!info.isFile() || info.size > MAX_DOCUMENT_BYTES) throw new Error(sizeError);
    // One extra byte detects growth past the limit after stat().
    const readLimit = MAX_DOCUMENT_BYTES + 1;
    let bytes = Buffer.allocUnsafe(info.size + 1);
    let length = 0;
    while (length < readLimit) {
      if (length === bytes.length) {
        const expanded = Buffer.allocUnsafe(Math.min(readLimit, Math.max(4096, bytes.length * 2)));
        bytes.copy(expanded);
        bytes = expanded;
      }
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_DOCUMENT_BYTES) throw new Error(sizeError);
    // Treat a leading BOM as content.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, length),
    );
  } finally {
    await handle.close();
  }
}

export async function readKnowledgeDocument(
  config: MemoryConfig,
  input: Pick<KnowledgeReadInput, 'bundle' | 'path'>,
) {
  const { file } = await knowledgeFile(config, input);
  return readDocument(file);
}

/** Read one registered, real-path-contained file; return bounded, line-addressable content. */
export async function readKnowledge(config: MemoryConfig, input: KnowledgeReadInput) {
  const { bundle, path, file } = await knowledgeFile(config, input);
  const startLine = input.startLine ?? 1;
  const lineCount = input.lineCount ?? 100;
  const columnOffset = input.columnOffset ?? 0;
  if (
    !Number.isSafeInteger(startLine) ||
    startLine < 1 ||
    !Number.isInteger(lineCount) ||
    lineCount < 1 ||
    lineCount > 200
  )
    throw new Error('startLine must be positive and lineCount must be between 1 and 200.');
  if (!Number.isSafeInteger(columnOffset) || columnOffset < 0)
    throw new Error('columnOffset must be a nonnegative integer.');
  const lines = (await readDocument(file)).split('\n');
  const firstLine = lines[startLine - 1] ?? '';
  if (columnOffset > firstLine.length || splitsSurrogatePair(firstLine, columnOffset))
    throw new Error('columnOffset must be on a character boundary within startLine.');
  let content = '';
  let lineNumber = startLine;
  let offset = columnOffset;
  let endLine = startLine - 1;
  while (
    lineNumber <= lines.length &&
    lineNumber - startLine < lineCount &&
    content.length < MAX_PAGE_CHARS
  ) {
    const line = lines[lineNumber - 1]!;
    let end = Math.min(line.length, offset + MAX_PAGE_CHARS - content.length);
    if (splitsSurrogatePair(line, end)) end--;
    if (end === offset && end < line.length) break;
    // Emit the original newline on the same page as the line, or resume just before it.
    content += line.slice(offset, end);
    endLine = lineNumber;
    offset = end;
    if (end < line.length) break;
    if (lineNumber < lines.length) {
      if (content.length === MAX_PAGE_CHARS) break;
      content += '\n';
    }
    lineNumber++;
    offset = 0;
  }
  const hasNext = lineNumber <= lines.length;
  return {
    source: 'knowledge',
    bundle,
    path,
    file,
    startLine,
    columnOffset,
    endLine,
    totalLines: lines.length,
    content,
    nextStartLine: hasNext ? lineNumber : null,
    nextColumnOffset: hasNext ? offset : null,
  };
}
