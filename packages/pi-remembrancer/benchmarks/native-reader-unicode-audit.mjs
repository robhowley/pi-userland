/**
 * Independent Node/native selected-string and UTF-8 byte-accounting audit.
 * Run from packages/pi-remembrancer after npm run build:native:
 *   node benchmarks/native-reader-unicode-audit.mjs
 *
 * Covers every pair of bytes in 0x80..0xff, selected continuation/truncation
 * edges, and reproducible raw-byte / UTF-16 mixtures. This is a synthetic
 * correctness audit, not a timing benchmark or an exhaustive JSON fuzzer.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const addon = require(
  fileURLToPath(
    new URL(`../native/${process.platform}-${process.arch}/session-reader.node`, import.meta.url),
  ),
);
const directory = mkdtempSync(join(tmpdir(), 'remembrancer-unicode-audit-'));
const file = join(directory, 'session.jsonl');
const expected = [];
const rows = [Buffer.from('{"type":"session","id":"audit"}\n')];
const counts = {
  exhaustiveHighBytePairs: 0,
  continuationAndTruncationCases: 0,
  seededRawByteCases: 0,
  seededUtf16StringCases: 0,
};
let seed = 0x4287ab21;
const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);

function addRawBytes(bytes) {
  const id = String(expected.length);
  const row = Buffer.concat([
    Buffer.from(
      '{"id":"' + id + '","parentId":null,"type":"message","message":{"role":"user","content":"',
    ),
    Buffer.from(bytes),
    Buffer.from('"}}\n'),
  ]);
  expected.push(JSON.parse(row.toString('utf8')).message.content);
  rows.push(row);
}

try {
  for (let a = 0x80; a <= 0xff; ++a) {
    for (let b = 0x80; b <= 0xff; ++b) {
      addRawBytes([a, b]);
      ++counts.exhaustiveHighBytePairs;
    }
  }

  for (const a of [0xc2, 0xdf, 0xe0, 0xe1, 0xec, 0xed, 0xef, 0xf0, 0xf1, 0xf4, 0xf5]) {
    for (const b of [0x20, 0x41, 0x7f, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xaf, 0xbf, 0xc0, 0xff]) {
      for (const c of [0x20, 0x41, 0x80, 0x9f, 0xbf, 0xff]) {
        addRawBytes([a, b, c]);
        addRawBytes([a, b, c, 0xbf]);
        counts.continuationAndTruncationCases += 2;
      }
    }
  }

  for (let i = 0; i < 2000; ++i) {
    const bytes = Array.from({ length: 1 + (next() % 16) }, () => {
      const byte = next() >>> 24;
      // Keep JSON framing valid; malformed UTF-8 is the variable being tested.
      return byte < 32 || byte === 34 || byte === 92 ? 65 : byte;
    });
    addRawBytes(bytes);
    ++counts.seededRawByteCases;
  }

  const tricky = [
    0, 0x22, 0x5c, 0x7f, 0x85, 0xa0, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xfeff, 0xffff,
  ];
  for (let i = 0; i < 3000; ++i) {
    const units = Array.from({ length: 1 + (next() % 12) }, () =>
      next() % 2 ? tricky[next() % tricky.length] : next() % 65536,
    );
    const content = String.fromCharCode(...units);
    const id = String(expected.length);
    rows.push(
      Buffer.from(
        JSON.stringify({
          id,
          parentId: null,
          type: 'message',
          message: { role: 'user', content },
        }) + '\n',
      ),
    );
    expected.push(content);
    ++counts.seededUtf16StringCases;
  }

  writeFileSync(file, Buffer.concat(rows));
  // Missing limits intentionally disable caps, matching the legacy reader:
  // the exhaustive case count exceeds the production per-source entry cap.
  const result = JSON.parse(
    addon.readSession(JSON.stringify({ file, resolvedFile: file, limits: {} })),
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  const actual = result.tree.entries.map(([, entry]) => entry.message.content);
  assert.deepEqual(actual, expected);
  assert.equal(
    result.tree.textBytes,
    expected.reduce((total, content) => total + Buffer.byteLength(content), 0),
  );
  // Also verify the fixture itself is unchanged by the reader.
  assert.deepEqual(readFileSync(file), Buffer.concat(rows));
  console.log(
    JSON.stringify({
      status: 'PASS',
      cases: expected.length,
      ...counts,
      textBytes: result.tree.textBytes,
      fileBytes: statSync(file).size,
    }),
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
