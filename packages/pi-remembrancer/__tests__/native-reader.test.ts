import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import {
  prepareHistoricalReview,
  readSession,
  REVIEW_LIMITS,
  type ReviewLimits,
} from '../extensions/remembrancer/evidence.js';
import { readSession as legacyReadSession } from './fixtures/legacy-session-reader.js';
import {
  NATIVE_READER_UNAVAILABLE_DIAGNOSTIC,
  readNativeSession,
} from '../extensions/remembrancer/native-reader.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-native-'));
  dirs.push(dir);
  return dir;
}
function file(bytes: string | Buffer) {
  const path = join(directory(), 'session.jsonl');
  writeFileSync(path, bytes);
  return path;
}
const header = { type: 'session', id: 'session', cwd: '/work' };
const message = (id: string, parentId: string | null, content: unknown = id) => ({
  type: 'message',
  id,
  parentId,
  timestamp: '2026-01-30',
  message: { role: 'user', content },
});
const lines = (...records: unknown[]) =>
  records.map((record) => JSON.stringify(record)).join('\n') + '\n';

function outcome(
  reader: typeof legacyReadSession,
  path: string,
  limits = REVIEW_LIMITS,
  prefix?: string,
) {
  try {
    const tree = reader(path, limits, prefix);
    return { ok: true, tree: { ...tree, entries: [...tree.entries] } };
  } catch (error) {
    const failure = error as Error & { category?: string; code?: string };
    // OS error wording differs between Node and Rust; classification is retained.
    return {
      ok: false,
      ...(failure.code === undefined ? { message: failure.message } : { code: failure.code }),
      category: failure.category,
    };
  }
}
function parity(bytes: string | Buffer, limits = REVIEW_LIMITS) {
  const path = file(bytes);
  const expected = outcome(legacyReadSession, path, limits);
  expect(outcome(readSession, path, limits)).toEqual(expected);
  return { path, expected };
}

describe('native session reader parity', () => {
  it('exposes compact strings and preserves absent fields and null replacements', () => {
    const { path } = parity(
      lines(
        header,
        { type: 'custom', id: 'custom', parentId: null, timestamp: 42 },
        { type: 'message', id: 'empty', parentId: 'custom', message: { role: 'user' } },
        { type: 'context_edit', id: 'delete', parentId: 'empty' },
        { type: 'context_edit', id: 'replace', parentId: 'delete', replacement: false },
      ),
    );
    const result = readNativeSession(path, REVIEW_LIMITS);
    expect(result.ok).toBe(true);
    if (!result.ok) throw Error(result.error.message);
    const entries = result.tree.entries.map(([, entry]) => entry);
    expect(entries).toEqual([
      { type: 'custom', id: 'custom', parentId: null, timestamp: '' },
      {
        type: 'message',
        id: 'empty',
        parentId: 'custom',
        timestamp: '',
        message: { role: 'user', content: '' },
      },
      {
        type: 'context_edit',
        id: 'delete',
        parentId: 'empty',
        timestamp: '',
        replacement: null,
      },
      {
        type: 'context_edit',
        id: 'replace',
        parentId: 'delete',
        timestamp: '',
        replacement: { content: '' },
      },
    ]);
    for (const entry of entries) {
      expectTypeOf(entry.timestamp).toEqualTypeOf<string>();
      expectTypeOf(entry.message).toEqualTypeOf<
        { role: 'user' | 'assistant'; content: string } | undefined
      >();
      expectTypeOf(entry.replacement).toEqualTypeOf<{ content: string } | null | undefined>();
    }
  });

  it.each([
    ['plain text', lines(header, message('root', null, 'I will follow up'))],
    ['header only', lines(header)],
    ['last line without newline', lines(header, message('root', null)).trimEnd()],
    ['CRLF', lines(header, message('root', null)).replaceAll('\n', '\r\n')],
    ['blank lines', lines(header) + '\n \t\r\n\u00a0\ufeff\n' + lines(message('root', null))],
    [
      'unknown header values',
      lines({ ...header, cwd: { ignored: true } }, { ...message('root', null), timestamp: 42 }),
    ],
    [
      'unknown entry types',
      lines(
        header,
        { type: 'custom', id: 'custom', parentId: null, content: 'ignored' },
        message('after', 'custom'),
      ),
    ],
    [
      'tool and thinking fields',
      lines(
        header,
        {
          ...message('root', null),
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'not visible' },
              { type: 'toolCall', id: 'call', name: 'bash', arguments: { command: 'ignored' } },
              { type: 'text', text: 'Visible' },
              { type: 'image', data: 'ignored', mimeType: 'image/png' },
            ],
          },
        },
        {
          ...message('tool', 'root'),
          message: { role: 'toolResult', content: 'discarded result' },
        },
      ),
    ],
    [
      'text blocks including empty text',
      lines(
        header,
        message('root', null, [
          { type: 'text', text: '' },
          null,
          3,
          false,
          { type: 'text', text: 'middle' },
          { type: 'text', text: '' },
          { type: 'text', text: 42 },
        ]),
      ),
    ],
    [
      'Unicode, escapes and lone surrogates',
      lines(
        { ...header, cwd: '/🚲/漢字' },
        message('root', null, '雪\n"\\\t🚲\ud800x\udfff'),
        message('lone-\ud800', 'root', '\u0000\r\b\f'),
      ),
    ],
    [
      'out-of-order properties',
      '{"id":"session","cwd":"/work","type":"session"}\n{"message":{"content":[{"text":"hello","type":"text"}],"role":"assistant"},"parentId":null,"id":"root","type":"message"}\n',
    ],
    [
      'duplicate JSON properties',
      '{"type":"other","type":"session","id":"bad","id":"session"}\n{"id":"old","id":"root","parentId":false,"parentId":null,"type":"custom","type":"message","message":{"role":"toolResult","content":"discarded"},"message":{"role":"assistant","content":"old","content":"retained"}}\n',
    ],
    [
      'replacement primitives',
      lines(header, message('root', null), {
        type: 'context_edit',
        id: 'edit',
        parentId: 'root',
        targetId: 'root',
        replacement: false,
      }),
    ],
    [
      'no selected message content',
      lines(
        header,
        message('a', null, false),
        message('b', 'a', null),
        message('c', 'b', { text: 'not a text block' }),
      ),
    ],
  ])('matches the frozen TS reader: %s', (_name, bytes) => {
    parity(bytes);
  });

  it('preserves branches, latest edits and replacement deletion', () => {
    const bytes = lines(
      header,
      message('root', null, 'Original'),
      message('left', 'root', 'Left'),
      {
        type: 'context_edit',
        id: 'left-edit',
        parentId: 'left',
        targetId: 'root',
        timestamp: '2026-01-31',
        replacement: { content: [{ type: 'text', text: 'Revised' }] },
      },
      message('right', 'root', 'Right'),
      {
        type: 'context_edit',
        id: 'right-delete',
        parentId: 'right',
        targetId: 'right',
        replacement: null,
      },
    );
    parity(bytes);
  });

  it('validates only final duplicate values, including escaped property names', () => {
    const oversized = JSON.stringify('x'.repeat(2048));
    const bytes =
      `{"type":"other","type":"session","id":${oversized},"\\u0069d":"session"}\n` +
      `{"id":${oversized},"id":"root","parentId":"missing","parentId":null,"type":${oversized},"type":"message","message":{"content":${oversized},"content":"kept","role":"assistant"}}\n` +
      `{"id":"tool","parentId":"root","type":"message","message":{"content":${oversized},"role":"user","role":"toolResult"}}\n` +
      `{"id":"custom","parentId":"tool","message":{"content":${oversized},"role":"user"},"type":"message","type":"custom"}\n`;
    const { expected } = parity(bytes, { ...REVIEW_LIMITS, sourceTextBytes: 4 });
    expect(expected.ok).toBe(true);
  });

  it('accepts overflow numbers in discarded fields without changing string metadata', () => {
    for (const number of ['1e400', '-1e400', '1e' + '9'.repeat(1024), '-0']) {
      const bytes =
        lines(header) +
        `{"id":"root","parentId":null,"type":"message","timestamp":${number},"unknown":{"number":${number}},"message":{"role":"user","content":"kept"}}\n`;
      const { expected } = parity(bytes);
      expect(expected.ok).toBe(true);
    }
  });

  it.each(['\u0085', '\u180e', '\ufeff', '\u2028', '\u2029', '\u00a0', '\t'])(
    'matches JavaScript trim for header identity and cwd: %j',
    (whitespace) => {
      parity(lines({ ...header, id: whitespace, cwd: whitespace }));
      parity(lines({ ...header, cwd: whitespace }, message('root', null)));
    },
  );

  it('retains nonempty whitespace IDs and type strings without trimming them', () => {
    const { expected } = parity(
      lines(header, { type: ' ', id: ' ', parentId: null }, message('\t', ' ')),
    );
    expect(expected.ok).toBe(true);
  });

  it.each([
    ['empty file', ''],
    ['empty header', '\n'],
    ['malformed header', '{'],
    ['null header', 'null\n'],
    ['array header', '[]\n'],
    ['wrong identity', lines({ ...header, type: 'message' })],
    ['empty identity', lines({ ...header, id: '' })],
    ['whitespace identity', lines({ ...header, id: '\u00a0\ufeff\t' })],
    ['BOM header', '\ufeff' + lines(header)],
    ['invalid record JSON', lines(header) + '{"id":\n'],
    ['null record', lines(header, null)],
    ['primitive record', lines(header, true)],
    ['duplicate ID', lines(header, message('root', null), message('root', 'root'))],
    [
      'missing parent',
      lines(header, { type: 'message', id: 'root', message: { role: 'user', content: 'text' } }),
    ],
    ['unknown parent', lines(header, message('root', 'missing'))],
    ['forward parent', lines(header, message('first', 'later'), message('later', null))],
    [
      'invalid discarded JSON',
      lines(header) +
        '{"id":"root","parentId":null,"type":"message","message":{"role":"toolResult","content":{"bad":[1,]}}}\n',
    ],
    [
      'invalid text escape',
      lines(header) +
        '{"id":"root","parentId":null,"type":"message","message":{"role":"user","content":"\\x00"}}\n',
    ],
    ['oversized ID', lines({ ...header, id: '漢'.repeat(86) })],
    ['oversized cwd', lines({ ...header, cwd: 'x'.repeat(16_385) })],
  ])('preserves rejection and error category: %s', (_name, bytes) => {
    const { expected } = parity(bytes);
    expect(expected.ok).toBe(false);
  });

  it('uses Node-compatible replacement for malformed UTF-8 in strings', () => {
    const prefix = Buffer.from(
      lines(header) +
        '{"id":"root","parentId":null,"type":"message","message":{"role":"user","content":"',
    );
    const suffix = Buffer.from('"}}\n');
    for (const bytes of [[0xff], [0xed, 0xa0, 0x80], [0xe2, 0x82], [0xf0, 0x80, 0x80, 0x80]])
      parity(Buffer.concat([prefix, Buffer.from(bytes), suffix]));
  });

  it.each([
    { recordBytes: 1 },
    { sourceEntries: 1 },
    { sourceBytes: 1 },
    { sourceTextBytes: 1 },
    { sourceBranches: 0 },
    { sourceBranchEntries: 5 },
  ])('preserves each custom source limit: %j', (limits) => {
    const { expected } = parity(
      lines(header, message('a', null, 'first'), message('b', 'a', 'next')),
      { ...REVIEW_LIMITS, ...limits },
    );
    expect(expected).toMatchObject({ ok: false, category: 'retained-limit' });
  });

  it('preserves exact UTF-8 selected-text limits and metadata costs', () => {
    const bytes = lines(
      header,
      message('root', null, [
        { type: 'text', text: '漢' },
        { type: 'text', text: '🚲' },
      ]),
    );
    parity(bytes, { ...REVIEW_LIMITS, sourceTextBytes: 8 });
    parity(bytes, { ...REVIEW_LIMITS, sourceTextBytes: 7 });
    const path = file(bytes);
    const cost = legacyReadSession(path).bytes;
    parity(bytes, { ...REVIEW_LIMITS, sourceBytes: cost });
    parity(bytes, { ...REVIEW_LIMITS, sourceBytes: cost - 1 });
  });

  it.each([
    {},
    { recordBytes: 2048 },
    { sourceEntries: undefined },
    { sourceEntries: Number.NaN, sourceTextBytes: Number.NaN },
    { sourceEntries: Number.POSITIVE_INFINITY, sourceTextBytes: Number.POSITIVE_INFINITY },
    { sourceEntries: Number.NEGATIVE_INFINITY },
    { sourceTextBytes: null },
    { recordBytes: null },
    { sourceEntries: '0x1' },
    { sourceEntries: '\u00a0+Infinity\ufeff' },
    { sourceEntries: 'inf' },
    { sourceEntries: [] },
    { sourceEntries: [[1]] },
    { sourceEntries: [true] },
    { sourceEntries: {} },
    { sourceTextBytes: '15' },
  ])('preserves partial and nonfinite limit semantics: %j', (limits) => {
    parity(
      lines(header, message('root', null, 'selected text')),
      limits as unknown as ReviewLimits,
    );
  });

  it('preserves transport coercion order without invoking caller valueOf', () => {
    const events: string[] = [];
    const path = file(lines(header, message('a', null), message('b', 'a')));
    const limits = {
      ...REVIEW_LIMITS,
      get sourceEntries() {
        events.push('get');
        return {
          valueOf() {
            throw new Error('must not coerce caller objects');
          },
          toJSON() {
            events.push('toJSON');
            return '1';
          },
        };
      },
    } as unknown as ReviewLimits;
    expect(outcome(readSession, path, limits)).toMatchObject({
      ok: false,
      category: 'retained-limit',
    });
    expect(events).toEqual(['get', 'toJSON']);
  });

  it('preserves BigInt transport rejection rather than converting it to a number', () => {
    const path = file(lines(header, message('root', null)));
    for (const value of [1n, { toJSON: () => 1n }]) {
      expect(() =>
        readSession(path, { ...REVIEW_LIMITS, sourceEntries: value } as unknown as ReviewLimits),
      ).toThrow(TypeError);
    }
  });

  it('preserves historical exact-prefix proof and original relative path diagnostics', () => {
    const dir = directory();
    const snapshot = join(dir, 'snapshot.jsonl');
    const live = join(dir, 'live.jsonl');
    const bytes = lines(header, message('a', null));
    writeFileSync(snapshot, bytes);
    writeFileSync(live, bytes + lines(message('b', 'a')));
    const relativeLive = relative(process.cwd(), live);
    const relativeSnapshot = relative(process.cwd(), snapshot);
    expect(outcome(readSession, relativeLive, REVIEW_LIMITS, relativeSnapshot)).toEqual(
      outcome(legacyReadSession, relativeLive, REVIEW_LIMITS, relativeSnapshot),
    );
    const source = { sessionId: 'session', file: live };
    expect(
      prepareHistoricalReview(source, snapshot, [{ ...source, entryId: 'b', since: null }]),
    ).toMatchObject({ diagnostic: null, review: { evidence: [] } });
    for (const changed of [bytes.replace('2026', '2025'), bytes.trimEnd(), '']) {
      writeFileSync(snapshot, changed);
      expect(outcome(readSession, relativeLive, REVIEW_LIMITS, relativeSnapshot)).toEqual(
        outcome(legacyReadSession, relativeLive, REVIEW_LIMITS, relativeSnapshot),
      );
    }
  });

  it('preserves missing-file codes for historical retry classification', () => {
    const missing = join(directory(), 'missing.jsonl');
    expect(outcome(readSession, missing)).toEqual(outcome(legacyReadSession, missing));
    expect(
      prepareHistoricalReview({ sessionId: 'session', file: missing }, missing, []),
    ).toMatchObject({
      review: null,
      category: 'snapshot-unavailable',
      retryEligible: false,
      diagnostic: 'Historical snapshot unavailable (ENOENT)',
    });
  });

  it('preserves invalid NUL path codes and source-before-prefix failures', () => {
    const path = file(lines(header, message('root', null)));
    const invalid = path + '\0';
    expect(outcome(readSession, invalid)).toEqual(outcome(legacyReadSession, invalid));
    expect(outcome(readSession, path, REVIEW_LIMITS, invalid)).toEqual(
      outcome(legacyReadSession, path, REVIEW_LIMITS, invalid),
    );
    const missing = path + '.missing';
    expect(outcome(readSession, missing, REVIEW_LIMITS, invalid)).toEqual(
      outcome(legacyReadSession, missing, REVIEW_LIMITS, invalid),
    );
  });

  it('matches 300 deterministic generated trees and malformed discarded values', () => {
    let seed = 0x6d656d6f;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % limit;
    };
    const pick = <T>(values: readonly T[]): T => values[random(values.length)]!;
    const shuffledObject = (groups: string[]) => {
      for (let i = groups.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [groups[i], groups[j]] = [groups[j]!, groups[i]!];
      }
      return '{' + groups.join(',') + '}';
    };
    const texts = ['', 'follow up', '\n"\\', '雪🚲', '\ud800', '\udfff', '\u0000', 'café'];
    const content = (): unknown => {
      switch (random(5)) {
        case 0:
          return pick(texts);
        case 1:
          return [
            { type: 'text', text: pick(texts) },
            { type: 'image', data: 'discarded' },
            { type: 'text', text: pick(texts) },
          ];
        case 2:
          return [
            null,
            false,
            42,
            { type: 'text', text: 42 },
            { type: 'thinking', thinking: pick(texts) },
          ];
        case 3:
          return { text: pick(texts) };
        default:
          return null;
      }
    };
    const path = join(directory(), 'generated.jsonl');
    for (let index = 0; index < 300; index++) {
      const session = shuffledObject([
        '"type":"old","type":"session"',
        `"id":"overwritten","\\u0069d":${JSON.stringify('generated-' + index)}`,
        `"cwd":${JSON.stringify(pick(['/work', ' ', '/雪🚲', '\ud800']))}`,
      ]);
      const records: string[] = [session];
      const count = 2 + random(19);
      for (let entry = 0; entry < count; entry++) {
        const id = `entry-${entry}`;
        const parent = entry === 0 || random(4) === 0 ? null : `entry-${random(entry)}`;
        const type = pick(['message', 'message', 'context_edit', 'custom']);
        const role = pick(['user', 'assistant', 'toolResult']);
        const messageJson = shuffledObject([
          `"role":"old","role":${JSON.stringify(role)}`,
          `"content":"discarded earlier value","content":${JSON.stringify(content())}`,
          '"ignored":{"array":[null,{"number":1e400}]}',
        ]);
        const replacement = pick([null, { content: content() }, {}, false]);
        const discarded =
          index % 6 === 0 && entry === count - 1
            ? '{"array":[1,]}'
            : '[{"deep":[null,true,1e400]},"ignored"]';
        records.push(
          shuffledObject([
            `"id":"overwritten","id":${JSON.stringify(id)}`,
            `"parentId":"missing","parentId":${JSON.stringify(parent)}`,
            `"type":"overwritten","type":${JSON.stringify(type)}`,
            `"message":${messageJson}`,
            `"timestamp":${JSON.stringify(pick(['2026-01-30', '', false, 7]))}`,
            `"targetId":${JSON.stringify(entry ? `entry-${random(entry)}` : '')}`,
            `"replacement":${JSON.stringify(replacement)}`,
            `"discarded":${discarded}`,
          ]),
        );
      }
      writeFileSync(path, records.join(index % 3 === 0 ? '\r\n' : '\n') + (index % 2 ? '\n' : ''));
      const limits =
        index % 7 === 0
          ? { ...REVIEW_LIMITS, sourceTextBytes: random(32), sourceBranches: 1 + random(5) }
          : REVIEW_LIMITS;
      expect(outcome(readSession, path, limits), `generated case ${index}`).toEqual(
        outcome(legacyReadSession, path, limits),
      );
    }
  });

  it.each([true, false])(
    'handles deeply nested discarded JSON without crashing: valid=%s',
    (valid) => {
      const nesting = '['.repeat(10_000) + '0' + ']'.repeat(valid ? 10_000 : 9_999);
      const path = file(
        lines(header) +
          `{"id":"root","parentId":null,"type":"message","message":{"role":"user","content":"kept"},"discarded":${nesting}}\n`,
      );
      const expected = outcome(legacyReadSession, path);
      // Isolate the addon so a recursion regression fails this test rather than
      // taking down the Vitest process or silently losing the remaining tests.
      const bridge = pathToFileURL(
        join(packageRoot, 'extensions/remembrancer/native-reader.ts'),
      ).href;
      const script = `import { readNativeSession } from ${JSON.stringify(bridge)}; console.log(JSON.stringify(readNativeSession(${JSON.stringify(path)}, ${JSON.stringify(REVIEW_LIMITS)})));`;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: dirname(path),
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(result.status, result.stderr || String(result.signal)).toBe(0);
      const actual = JSON.parse(result.stdout);
      expect(
        actual.ok
          ? actual
          : { ok: false, message: actual.error.message, category: actual.error.category },
      ).toEqual(expected);
    },
  );
});

describe('native asset loading', () => {
  function relocated(includeAddon: boolean | 'incompatible' | 'exports', historical = false) {
    const dir = directory();
    const installed = join(dir, 'installed');
    const extension = join(installed, 'extensions', 'remembrancer');
    mkdirSync(extension, { recursive: true });
    for (const name of ['native-reader', 'evidence', 'warnings']) {
      copyFileSync(
        join(packageRoot, `extensions/remembrancer/${name}.ts`),
        join(extension, `${name}.ts`),
      );
      symlinkSync(`${name}.ts`, join(extension, `${name}.js`));
    }
    writeFileSync(join(installed, 'package.json'), '{"type":"module"}\n');
    if (includeAddon) {
      const native = join(installed, 'native', `${process.platform}-${process.arch}`);
      mkdirSync(native, { recursive: true });
      copyFileSync(
        join(packageRoot, 'native', `${process.platform}-${process.arch}`, 'session-reader.node'),
        join(native, 'session-reader.node'),
      );
    }
    const asset = join(
      installed,
      'native',
      `${process.platform}-${process.arch}`,
      'session-reader.node',
    );
    if (includeAddon === 'incompatible') writeFileSync(asset, 'not a native library');
    if (includeAddon === 'exports') writeFileSync(asset, 'module.exports = {};');
    const source = join(dir, 'session.jsonl');
    writeFileSync(source, lines(header, message('root', null)));
    const runner = join(dir, 'read.mjs');
    writeFileSync(
      runner,
      `import { createRequire } from 'node:module';
${includeAddon === 'exports' ? "const require = createRequire(import.meta.url); require.extensions['.node'] = require.extensions['.js'];" : ''}
const { readNativeSession } = await import(${JSON.stringify(pathToFileURL(join(extension, 'native-reader.ts')).href)});
${
  historical
    ? `const { NativeReaderUnavailableError } = await import(${JSON.stringify(pathToFileURL(join(extension, 'native-reader.ts')).href)});
const { prepareHistoricalReview } = await import(${JSON.stringify(pathToFileURL(join(extension, 'evidence.ts')).href)});
let distinguished = false, hasCause = false;
try { readNativeSession(${JSON.stringify(source)}, ${JSON.stringify(REVIEW_LIMITS)}); }
catch (error) { distinguished = error instanceof NativeReaderUnavailableError; hasCause = error.cause instanceof Error; }
console.log(JSON.stringify({ distinguished, hasCause, result: prepareHistoricalReview({ file: ${JSON.stringify(source)}, sessionId: 'session' }, ${JSON.stringify(source)}, []) }));`
    : `console.log(JSON.stringify(readNativeSession(${JSON.stringify(source)}, ${JSON.stringify(REVIEW_LIMITS)})));`
}
`,
    );
    const cwd = join(dir, 'unrelated-cwd');
    mkdirSync(cwd);
    return spawnSync(
      process.execPath,
      [
        ...(historical
          ? ['--experimental-transform-types', '--disable-warning=ExperimentalWarning']
          : []),
        runner,
      ],
      { cwd, encoding: 'utf8', timeout: 10_000 },
    );
  }

  it('loads the addon from a relocated installed package with an unrelated cwd', () => {
    const result = relocated(true);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      tree: { sessionId: 'session', entries: [['root', { id: 'root' }]] },
    });
  });

  it.each(['incompatible', 'exports'] as const)('rejects %s addons without fallback', (mode) => {
    const result = relocated(mode);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('native session reader is unavailable');
    if (mode === 'exports') expect(result.stderr).toContain('does not expose readSession');
  });

  it.each([false, 'incompatible', 'exports'] as const)(
    'classifies %s addon failure during historical preparation without exposing its cause',
    (mode) => {
      const result = relocated(mode, true);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        distinguished: true,
        hasCause: true,
        result: {
          review: null,
          category: 'native-reader-unavailable',
          retryEligible: false,
          diagnostic: NATIVE_READER_UNAVAILABLE_DIAGNOSTIC,
        },
      });
      expect(result.stderr).toBe('');
    },
  );

  it('fails clearly when the installed addon is missing, without searching the checkout', () => {
    const result = relocated(false);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('native session reader is unavailable');
    expect(result.stderr).toContain('npm run build:native');
  });
});
