// Frozen TypeScript reader from pi-userland a38afca0cd053fa8a35d1b5bff1da3168fc787f0.
// Test-only parity oracle. Production must never import this module.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

export type Tip = { file: string; sessionId: string; entryId: string };
type Entry = {
  id: string;
  parentId: string | null;
  type: string;
  timestamp?: unknown;
  message?: { role?: string; content?: unknown };
  targetId?: string;
  replacement?: { content?: unknown } | null;
};

function timestampText(value: unknown): string {
  return typeof value === 'string' ? value : '';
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

type InvalidSessionCategory =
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

const COMPACT_HEADER_BYTES = 32;
const COMPACT_ENTRY_BYTES = 64;

function stringBytes(value: unknown): number {
  return typeof value === 'string' ? Buffer.byteLength(value) : 0;
}

function compactEntryBytes(entry: Entry): number {
  let bytes =
    COMPACT_ENTRY_BYTES +
    stringBytes(entry.id) +
    stringBytes(entry.parentId) +
    stringBytes(entry.type) +
    stringBytes(entry.timestamp);
  if (entry.message)
    bytes +=
      COMPACT_ENTRY_BYTES + stringBytes(entry.message.role) + stringBytes(entry.message.content);
  if (entry.targetId) bytes += COMPACT_ENTRY_BYTES + stringBytes(entry.targetId);
  if (entry.replacement) bytes += COMPACT_ENTRY_BYTES + stringBytes(entry.replacement.content);
  return bytes;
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

/** Read only the opening extent. Verify its bytes again without retaining them. */
function readRecords(
  file: string,
  limit: number,
  consume: (line: string, number: number) => void,
  prefix?: string,
) {
  const fd = openSync(file, 'r');
  let prefixFd: number | undefined;
  try {
    prefixFd = prefix === undefined ? undefined : openSync(prefix, 'r');
    const initial = fstatSync(fd);
    if (!initial.isFile()) throw Error('Session source is not a regular file');
    const prefixStat = prefixFd === undefined ? undefined : fstatSync(prefixFd);
    const comparison = Buffer.allocUnsafe(64 * 1024);
    if (prefixStat) {
      const last = Buffer.alloc(1);
      if (
        !prefixStat.size ||
        initial.size < prefixStat.size ||
        readSync(prefixFd!, last, 0, 1, prefixStat.size - 1) !== 1 ||
        last[0] !== 10
      )
        throw Error('Live source is not an exact extension of the retained prefix');
    }
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let parts: Buffer[] = [];
    let length = 0;
    let lineNumber = 1;
    const hash = createHash('sha256');
    for (let position = 0; position < initial.size; ) {
      const count = readSync(
        fd,
        chunk,
        0,
        Math.min(chunk.length, initial.size - position),
        position,
      );
      if (!count) throw Error('Session source truncated during read');
      if (prefixStat && position < prefixStat.size) {
        const length = Math.min(count, prefixStat.size - position);
        if (
          readSync(prefixFd!, comparison, 0, length, position) !== length ||
          !chunk.subarray(0, length).equals(comparison.subarray(0, length))
        )
          throw Error('Live source is not an exact extension of the retained prefix');
      }
      position += count;
      hash.update(chunk.subarray(0, count));
      let start = 0;
      while (start < count) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 || newline >= count ? count : newline;
        const size = end - start;
        if (length + size > limit)
          throw new InvalidSessionError('retained-limit', 'Session raw record limit exceeded');
        if (size) parts.push(Buffer.from(chunk.subarray(start, end)));
        length += size;
        if (end < count) {
          consume(Buffer.concat(parts, length).toString('utf8'), lineNumber++);
          parts = [];
          length = 0;
        }
        start = end + 1;
      }
    }
    if (length) consume(Buffer.concat(parts, length).toString('utf8'), lineNumber);
    parts = [];
    const verify = createHash('sha256');
    for (let position = 0; position < initial.size; ) {
      const count = readSync(
        fd,
        chunk,
        0,
        Math.min(chunk.length, initial.size - position),
        position,
      );
      if (!count) throw Error('Session source truncated during verification');
      verify.update(chunk.subarray(0, count));
      position += count;
    }
    if (prefixStat) {
      const finalPrefix = fstatSync(prefixFd!);
      if (
        finalPrefix.size !== prefixStat.size ||
        finalPrefix.mtimeMs !== prefixStat.mtimeMs ||
        finalPrefix.ctimeMs !== prefixStat.ctimeMs
      )
        throw Error('Retained prefix changed during verification');
    }
    const final = fstatSync(fd);
    const path = statSync(file);
    if (
      final.size < initial.size ||
      path.dev !== initial.dev ||
      path.ino !== initial.ino ||
      hash.digest('hex') !== verify.digest('hex') ||
      (final.size === initial.size &&
        (final.mtimeMs !== initial.mtimeMs || final.ctimeMs !== initial.ctimeMs))
    )
      throw Error('Session source changed during read');
  } finally {
    if (prefixFd !== undefined) closeSync(prefixFd);
    closeSync(fd);
  }
}

export function readSession(file: string, limits: ReviewLimits = REVIEW_LIMITS, prefix?: string) {
  let header: { type?: string; id?: unknown; cwd?: unknown } = {};
  const entries = new Map<string, Entry>();
  const leaves = new Set<string>();
  const depths = new Map<string, number>();
  let bytes = 0;
  let textBytes = 0;
  const bounded = (value: string, max = 256) => {
    if (Buffer.byteLength(value) > max)
      throw new InvalidSessionError('retained-limit', 'Session metadata limit exceeded');
    return value;
  };
  readRecords(
    file,
    limits.recordBytes,
    (line, lineNumber) => {
      if (lineNumber === 1) {
        let raw;
        try {
          raw = JSON.parse(line || '{}');
        } catch {
          throw new InvalidSessionError('invalid-json', 'Invalid session header JSON');
        }
        header = {
          type: raw?.type,
          id: raw?.id,
          cwd: typeof raw?.cwd === 'string' ? raw.cwd : undefined,
        };
        if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id.trim())
          throw new InvalidSessionError('invalid-identity', `Invalid session header in ${file}`);
        bounded(header.id);
        if (typeof header.cwd === 'string') bounded(header.cwd, 16 * 1024);
        bytes += COMPACT_HEADER_BYTES + stringBytes(header.id) + stringBytes(header.cwd);
        if (bytes > limits.sourceBytes)
          throw new InvalidSessionError(
            'retained-limit',
            'Session retained text/metadata limit exceeded',
          );
        return;
      }
      if (!line.trim()) return;
      let e: Entry;
      try {
        e = JSON.parse(line) as Entry;
      } catch {
        throw new InvalidSessionError('invalid-json', `Invalid JSON at ${file}:${lineNumber}`);
      }
      if (
        !e ||
        typeof e.id !== 'string' ||
        !e.id ||
        typeof e.type !== 'string' ||
        entries.has(e.id) ||
        !(e.parentId === null || entries.has(e.parentId))
      )
        throw new InvalidSessionError(
          'invalid-tree',
          `Invalid session tree at ${file}:${lineNumber}`,
        );
      if (entries.size >= limits.sourceEntries)
        throw new InvalidSessionError('retained-limit', 'Session entry limit exceeded');
      const compact: Entry = {
        id: bounded(e.id),
        parentId: e.parentId,
        type: bounded(e.type),
        timestamp: bounded(timestampText(e.timestamp)),
      };
      const projectText = (content: unknown) => {
        const text = visibleText(content, limits.sourceTextBytes - textBytes);
        textBytes += Buffer.byteLength(text);
        return text;
      };
      if (e.type === 'message' && (e.message?.role === 'user' || e.message?.role === 'assistant'))
        compact.message = { role: e.message.role, content: projectText(e.message.content) };
      if (e.type === 'context_edit') {
        if (typeof e.targetId === 'string') compact.targetId = bounded(e.targetId);
        compact.replacement =
          e.replacement === null || e.replacement === undefined
            ? null
            : { content: projectText(e.replacement.content) };
      }
      bytes += compactEntryBytes(compact);
      if (bytes > limits.sourceBytes)
        throw new InvalidSessionError(
          'retained-limit',
          'Session retained text/metadata limit exceeded',
        );
      entries.set(compact.id, compact);
      depths.set(compact.id, (compact.parentId === null ? 0 : depths.get(compact.parentId)!) + 1);
      if (compact.parentId) leaves.delete(compact.parentId);
      leaves.add(compact.id);
    },
    prefix,
  );
  if (header?.type !== 'session' || typeof header.id !== 'string' || header.id.trim() === '')
    throw new InvalidSessionError('invalid-identity', `Invalid session header in ${file}`);
  const branchEntries = [...leaves].reduce((sum, id) => sum + depths.get(id)!, 0);
  if (leaves.size > limits.sourceBranches || branchEntries * 3 > limits.sourceBranchEntries)
    throw new InvalidSessionError('retained-limit', 'Session branch/evidence limit exceeded');
  const tips: Tip[] = [...leaves].map((entryId) => ({
    file: resolve(file),
    sessionId: header.id as string,
    entryId,
  }));
  return {
    sessionId: header.id as string,
    cwd: typeof header.cwd === 'string' && header.cwd.trim() ? String(header.cwd) : '(unknown)',
    entries,
    tips,
    bytes,
    textBytes,
    branchEntries,
  };
}
