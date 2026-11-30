import fs from 'node:fs';

/**
 * Safely read a file, returning empty string if it doesn't exist.
 * Handles the case where a command was killed before writing output.
 */
export function safeReadFile(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return '';
    throw err;
  }
}

/** Preserve the last 200 lines without loading the whole command log into Pi. */
export function readTail(filePath: string): string {
  let descriptor: number;
  try {
    descriptor = fs.openSync(filePath, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  try {
    let position = fs.fstatSync(descriptor).size;
    let newlines = 0;
    const chunks: Buffer[] = [];
    while (position > 0 && newlines < 200) {
      const length = Math.min(65536, position);
      position -= length;
      const chunk = Buffer.allocUnsafe(length);
      const bytes = fs.readSync(descriptor, chunk, 0, length, position);
      const read = chunk.subarray(0, bytes);
      for (const byte of read) if (byte === 10) newlines++;
      chunks.push(read);
    }
    return Buffer.concat(chunks.reverse()).toString('utf8').split(/\r?\n/).slice(-200).join('\n');
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Extract the first user-code file:line from a JS/TS stack trace string.
 * Skips node_modules and Node.js internal frames.
 *
 * Handles both formats:
 *   at functionName (file.ts:10:5)
 *   at file.ts:10:5
 */
export function extractJsStackLocation(stack: string | undefined): {
  file?: string;
  line?: number;
} {
  if (!stack) return {};
  for (const line of stack.split('\n')) {
    // "at name (file:line:col)"
    const withParens = line.match(/at\s+\S+\s+\(([^)]+\.(?:[jt]sx?|mjs|cjs)):(\d+):\d+\)/);
    if (withParens && isUserFrame(withParens[1])) {
      return { file: withParens[1], line: Number(withParens[2]) };
    }
    // "at file:line:col" (no parens)
    const bare = line.match(/at\s+([^\s(]+\.(?:[jt]sx?|mjs|cjs)):(\d+):\d+/);
    if (bare && isUserFrame(bare[1])) {
      return { file: bare[1], line: Number(bare[2]) };
    }
  }
  return {};
}

function isUserFrame(filePath: string): boolean {
  return !filePath.includes('node_modules') && !filePath.includes('node:');
}
