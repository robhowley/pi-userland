import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';
import structuredReturn, { formatResult } from '../extensions/structured-return/index';
import type { NativeRun } from '../extensions/structured-return/native';
import parser from '../extensions/structured-return/parsers/unittest-text';
import type { ObservedRunArgs, ParsedResult } from '../extensions/structured-return/types';

// CPython 3.13.18 captures: default discovery (five), quiet discovery (one, rich, chains).
// Only the original cwd and golden log path were replaced with placeholders.
const fixture = (name: string) =>
  fs.readFileSync(new URL(`./fixtures/unittest/${name}.txt`, import.meta.url), 'utf8');
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function replay(
  capture: string,
  options: {
    stderr?: (s: string) => string;
    stdout?: string;
    exit?: number;
    report?: boolean;
  } = {},
) {
  const cwd = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'sr-unittest-display-')),
  );
  directories.push(cwd);
  const stdout = options.stdout ?? '';
  const input = fixture(capture);
  const stderr = (options.stderr ? options.stderr(input) : input).replaceAll('@cwd@', cwd);
  fs.writeFileSync(path.join(cwd, 'stdout'), stdout);
  fs.writeFileSync(path.join(cwd, 'stderr'), stderr);
  const artifactPaths = options.report ? [path.join(cwd, 'report.txt')] : [];
  const command = [
    'cat stdout',
    'cat stderr >&2',
    ...(options.report ? ['echo "extra report evidence" > report.txt'] : []),
    `exit ${options.exit ?? 1}`,
  ].join('; ');
  let execute!: (
    id: string,
    args: ObservedRunArgs,
    signal: undefined,
    update: undefined,
    ctx: ExtensionContext,
  ) => Promise<{
    content: { text: string }[];
    details: NativeRun & { parser: string; reportPaths: string[] };
  }>;
  structuredReturn({
    registerTool(value: { execute: typeof execute }) {
      execute = value.execute;
    },
  } as unknown as ExtensionAPI);
  const { content, details } = await execute(
    'capture',
    { cwd, command, parseAs: parser.id, artifactPaths },
    undefined,
    undefined,
    { cwd } as ExtensionContext,
  );
  const logStem = details.logPath.slice(0, -'.combined.log'.length);
  expect(logStem).toMatch(/\/[0-9a-f-]{36}$/);
  expect(path.dirname(logStem)).toBe(path.join(cwd, '.pi', 'structured-returns'));
  expect(details).toEqual({
    exitCode: options.exit ?? 1,
    cancelled: false,
    terminationSignal: null,
    parser: 'unittest-text',
    logPath: `${logStem}.combined.log`,
    stdoutPath: `${logStem}.stdout.log`,
    stderrPath: `${logStem}.stderr.log`,
    reportPaths: artifactPaths,
  });
  expect(fs.readFileSync(details.stdoutPath, 'utf8')).toBe(stdout);
  expect(fs.readFileSync(details.stderrPath, 'utf8')).toBe(stderr);
  expect(fs.readFileSync(details.logPath, 'utf8')).toBe(stdout ? `${stdout}\n${stderr}` : stderr);
  const parsed = await parser.parse({ ...details, command, argv: [], cwd, artifactPaths });
  return { cwd, stderr, text: content[0].text, parsed, details };
}

it.each([
  ['shared-one', [101]],
  ['shared-five', [101, 102, 103, 101, 102]],
] as const)(
  'renders the exact %s golden without changing failure fields or logs',
  async (name, operands) => {
    const { cwd, stderr, parsed, details, text } = await replay(name);
    expect(text).toBe(
      fixture(`${name}.expected`).replaceAll('@cwd@', cwd).replace('@log@', details.logPath),
    );
    const { unittestDisplay, ...unchanged } = parsed;
    const traceback = 'Traceback (most recent call last):\n';
    const blocks = stderr.split(traceback).slice(1);
    expect(unchanged).toEqual({
      tool: 'unittest',
      status: 'fail',
      summary: `${operands.length} failed, ${500 - operands.length} passed`,
      logPath: details.logPath,
      failures: operands.map((operand, i) => {
        const testName = `test_contract_${i}00`;
        const className = `test_contract_${i}.ContractTests`;
        const testId = `${className}.${testName}`;
        return {
          id: testId,
          testId,
          testName,
          className,
          file: `test_contract_${i}.py`,
          line: 6,
          origin: { file: 'helpers.py', line: 2 },
          problemKind: 'failure',
          rule: 'assertion',
          message: `AssertionError: expected ${operand}, got 100`,
          details: traceback + blocks[i].split('\n\n')[0],
        };
      }),
    });
    expect(unittestDisplay).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThan(
      Buffer.byteLength(formatResult({ ...unchanged, ...details, cwd }, parser.id)),
    );
  },
);

it.each([
  ['different origin path', 'helpers.py", line 2', 'other.py", line 2'],
  ['different origin function', 'in check_value\n', 'in check_other\n'],
  ['different origin source', 'assert actual == expected', 'assert actual != expected'],
  ['different origin marker', '       ^^^^^^^^^^^^^^^^^^', '       ^^^^^^^^^^^^^^^^^'],
  ['outside cwd (prefix sibling)', '@cwd@/helpers.py', '@cwd@-other/helpers.py'],
  ['non-normalized frame', '@cwd@/helpers.py', '@cwd@/./helpers.py'],
  ['wrong caller function', 'in test_contract_000\n', 'in run_test\n'],
  ['unqualified ID', 'test_contract_0.ContractTests.', 'ContractTests.'],
  [
    'duplicate ID',
    /test_contract_100 \(test_contract_1\.ContractTests\.test_contract_100\)([\s\S]*?, in )test_contract_100/,
    'test_contract_000 (test_contract_0.ContractTests.test_contract_000)$1test_contract_000',
  ],
  ['missing span', '    ~~~~~~~~~~~^^^^^^^^^^\n', ''],
  [
    'third complete frame',
    '  File "@cwd@/helpers.py"',
    '  File "@cwd@/test_rich.py", line 17, in intermediate\n    deepest()\n    ~~~~~~~^^\n  File "@cwd@/helpers.py"',
  ],
  [
    'exception note',
    'AssertionError: expected 101, got 100\n',
    'AssertionError: expected 101, got 100\nRetain this note verbatim.\n',
  ],
  [
    'header doc',
    'ContractTests.test_contract_000)\n',
    'ContractTests.test_contract_000)\nRefund regression test.\n',
  ],
  ['unexpected prelude', /^/, 'diagnostic before traceback\n'],
  ['unexpected epilogue', /$/, 'diagnostic after footer\n'],
  ['wrong progress total', /^F\./, 'F'],
  ['wrong progress failure count', /^F\./, '..'],
  ['unexpected progress marker', /^F\./, 'Fs'],
  ['wrong failure total', 'failures=5', 'failures=4'],
  ['invalid elapsed time', /in [\d.]+s\n\nFAILED/, 'in user text\n\nFAILED'],
  ['skipped footer count', 'failures=5', 'failures=5, skipped=1'],
  ['duration section', /\n(-{70}\nRan)/, '\nSlowest test durations\n\n$1'],
  ['incomplete footer', 'FAILED (failures=5)\n', ''],
] as const)('keeps detailed fallback for %s', async (_label, before, after) => {
  const { cwd, text, parsed, details } = await replay('shared-five', {
    stderr: (s) => s.replace(before, after),
  });
  expect(parsed.unittestDisplay).toBeUndefined();
  expect(text).toBe(formatResult({ ...parsed, ...details, cwd }, parser.id));
  expect(text).toContain(`log: ${details.logPath}`);
});

it.each([
  [
    'rich-quiet',
    [
      'The above exception was the direct cause',
      'in tearDown',
      'in intermediate',
      "- {'region': 'us'",
      'Retain this note verbatim.',
      'test_subtest (value=2)',
    ],
  ],
  [
    'chains-quiet',
    [
      'The above exception was the direct cause',
      'During handling of the above exception',
      'received keys: other',
      'fallback.sanitize()',
    ],
  ],
] as const)('keeps all inline evidence for %s', async (name, evidence) => {
  const { cwd, parsed, details, text } = await replay(name);
  expect(parsed.unittestDisplay).toBeUndefined();
  expect(text).toBe(formatResult({ ...parsed, ...details, cwd }, parser.id));
  for (const line of evidence) expect(text).toContain(line);
  if (name === 'rich-quiet') {
    expect(
      parsed.failures
        ?.filter((f) => f.testName === 'test_same_id_two_problems')
        .map((f) => f.problemKind),
    ).toEqual(['error', 'failure']);
  }
});

it.each([
  ['nonempty stdout', { stdout: 'unbuffered diagnostic\n' }],
  ['whitespace stdout', { stdout: ' ' }],
  ['a separate report', { report: true }],
  ['nonordinary exit', { exit: 2 }],
] as const)('keeps detailed fallback for %s', async (_label, options) => {
  const {
    cwd,
    parsed: { unittestDisplay, ...parsed },
    details,
    text,
  } = await replay('shared-one', options);
  expect(text).toBe(formatResult({ ...parsed, ...details, cwd }, parser.id));
  if ('exit' in options) expect(unittestDisplay).toBe(true);
  else expect(unittestDisplay).toBeUndefined();
  for (const report of details.reportPaths) {
    expect(text).toContain(`report: ${JSON.stringify(report)}`);
    expect(fs.readFileSync(report, 'utf8')).toBe('extra report evidence\n');
  }
});

it('requires the expected parser, ordinary exit and discoverable paths for the handoff', async () => {
  const {
    cwd,
    parsed: { unittestDisplay, ...parsed },
    details,
  } = await replay('shared-one');
  const original = { ...parsed, ...details, cwd };
  for (const overrides of [
    { tool: 'another-tool' },
    { exitCode: 0 },
    { cancelled: true },
    { terminationSignal: 15 },
    { cwd: 'relative-cwd' },
    { cwd: 77 },
    { logPath: 'relative.log' },
    { logPath: 77 },
    { reportPaths: ['/other-report.xml'] },
  ]) {
    const result = { ...original, ...overrides } as ParsedResult;
    expect(formatResult({ ...result, unittestDisplay }, parser.id), JSON.stringify(overrides)).toBe(
      formatResult(result, parser.id),
    );
  }
  expect(formatResult({ ...original, unittestDisplay }, 'other-parser')).toBe(
    formatResult(original, 'other-parser'),
  );
});

it('does not let malformed display hints replace any of the detailed findings', async () => {
  const { cwd, parsed, details } = await replay('shared-five');
  const base = { ...parsed, ...details, cwd, unittestDisplay: undefined };
  const detailed = formatResult(base, parser.id);
  const golden = fixture('shared-five.expected');
  const [, origin, ...entries] = golden.split('\n\n').slice(0, -1);
  const hints: [string, unknown][] = [
    ['blank', ' '],
    ['arbitrary text', 'x'],
    ['origin only', origin],
    ['missing finding', [origin, ...entries.slice(0, -1)].join('\n\n')],
    [
      'wrong finding',
      [origin, ...entries].join('\n\n').replace('test_contract_400"', 'test_contract_499"'),
    ],
    ['object posing as a display', { origin, entries }],
  ];
  for (const [label, hint] of hints) {
    const result = { ...base, unittestDisplay: hint } as ParsedResult;
    expect(formatResult(result, parser.id), label).toBe(detailed);
  }
  expect(formatResult({ ...parsed, ...details, cwd }, parser.id)).toBe(
    golden.replaceAll('@cwd@', cwd).replace('@log@', details.logPath),
  );

  const [first, ...rest] = parsed.failures ?? [];
  for (const [label, overrides] of [
    ['missing record', { failures: rest }],
    ['unexpected summary', { summary: '5 failed, 495 passed, 1 skipped' }],
  ] as const) {
    const result = { ...base, ...overrides };
    expect(formatResult({ ...result, unittestDisplay: true }, parser.id), label).toBe(
      formatResult(result, parser.id),
    );
  }
  for (const [label, finding] of [
    [
      'missing frame evidence',
      { ...first, details: first.details?.split('\n').slice(0, -2).join('\n') },
    ],
    ['wrong call location', { ...first, file: 'other.py' }],
    ['numeric call path', { ...first, file: 77 }],
    ['numeric origin path', { ...first, origin: { ...first.origin, file: 77 } }],
    ['string call line', { ...first, line: String(first.line) }],
    [
      'string origin line',
      { ...first, origin: { ...first.origin, line: String(first.origin?.line) } },
    ],
    [
      'different origin span',
      {
        ...first,
        details: first.details?.replace('       ^^^^^^^^^^^^^^^^^^', '       ^^^^^^^^^^^^^^^^^'),
      },
    ],
  ] as const) {
    const result = { ...base, failures: [finding, ...rest] } as ParsedResult;
    expect(formatResult({ ...result, unittestDisplay: true }, parser.id), label).toBe(
      formatResult(result, parser.id),
    );
  }
});
