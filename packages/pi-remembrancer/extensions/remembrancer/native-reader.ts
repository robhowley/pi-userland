import { createRequire } from 'node:module';
import { closeSync, openSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Entry, InvalidSessionCategory, ReviewLimits, SessionTree } from './evidence.js';

type NativeReader = { readSession(request: string): string };
type NativeTree = Omit<SessionTree, 'entries'> & { entries: [string, Entry][] };
export type NativeSessionResult =
  | { ok: true; tree: NativeTree }
  | {
      ok: false;
      error: { message: string; category?: InvalidSessionCategory; code?: string };
    };

export const NATIVE_READER_UNAVAILABLE_DIAGNOSTIC =
  'Remembrancer native session reader is unavailable. Install the pi-remembrancer package with its native addon, or run npm run build:native in the pi-remembrancer package directory, then restart Pi.';

export class NativeReaderUnavailableError extends Error {
  constructor(cause: unknown) {
    super(NATIVE_READER_UNAVAILABLE_DIAGNOSTIC, { cause });
    this.name = 'NativeReaderUnavailableError';
  }
}

const loadAddon = createRequire(import.meta.url);
let native: NativeReader | undefined;

function reader(): NativeReader {
  if (native) return native;
  const target = `${process.platform}-${process.arch}`;
  // Installed assets are always relative to this module, never the caller's cwd.
  const file = fileURLToPath(
    new URL(`../../native/${target}/session-reader.node`, import.meta.url),
  );
  try {
    const loaded = loadAddon(file) as Partial<NativeReader>;
    if (typeof loaded.readSession !== 'function')
      throw new Error('Native addon does not expose readSession');
    native = loaded as NativeReader;
  } catch (cause) {
    throw new NativeReaderUnavailableError(cause);
  }
  return native;
}

export function readNativeSession(
  file: string,
  limits: ReviewLimits,
  prefix?: string,
): NativeSessionResult {
  // Preserve Node's invalid-path error (and source-before-prefix ordering).
  // Valid sources are opened only by Rust.
  if (file.includes('\0') || prefix?.includes('\0')) {
    const fd = openSync(file, 'r');
    try {
      if (prefix !== undefined) closeSync(openSync(prefix, 'r'));
    } finally {
      closeSync(fd);
    }
  }
  // JSON turns nonfinite numbers into null; null is a zero limit in the old
  // reader, while missing/NaN disable comparison and Infinity stays unbounded.
  const encodedLimits = Object.fromEntries(
    Object.entries(limits).map(([name, value]) => [
      name,
      typeof value === 'number' && !Number.isFinite(value) ? String(value) : value,
    ]),
  );
  // Coerce the JSON snapshot, not caller objects: the existing transport runs
  // getters/toJSON once, ignores valueOf, and rejects BigInt before native code.
  const request = JSON.parse(
    JSON.stringify({
      file,
      resolvedFile: resolve(file),
      ...(prefix === undefined ? {} : { prefix }),
      limits: encodedLimits,
    }),
  );
  const transported = request.limits;
  if (transported && typeof transported === 'object' && !Array.isArray(transported)) {
    for (const name of [
      'recordBytes',
      'sourceEntries',
      'sourceBytes',
      'sourceTextBytes',
      'sourceBranches',
      'sourceBranchEntries',
    ]) {
      let value = Number.NaN;
      try {
        value = Number(transported[name]);
      } catch {
        // JSON objects with non-callable toString/valueOf still disable limits.
      }
      transported[name] = Number.isFinite(value) ? value : String(value);
    }
  }
  return JSON.parse(reader().readSession(JSON.stringify(request))) as NativeSessionResult;
}
