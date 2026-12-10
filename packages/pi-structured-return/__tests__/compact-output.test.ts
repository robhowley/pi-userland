import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { formatResult } from '../extensions/structured-return/index';
import { nativeParse } from './native-parity-helper';
import type { ParsedResult } from '../extensions/structured-return/types';

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
async function parseFixture(parser: string, fixture: string, stderr = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-compact-'));
  directories.push(dir);
  const output = fs.readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), 'utf8');
  const stdoutPath = path.join(dir, 'stdout');
  const stderrPath = path.join(dir, 'stderr');
  fs.writeFileSync(stdoutPath, stderr ? '' : output);
  fs.writeFileSync(stderrPath, stderr ? output : '');
  return nativeParse(parser, {
    command: 'fixture', argv: [], cwd: '/project', artifactPaths: [],
    stdoutPath, stderrPath, logPath: stdoutPath,
  });
}

it('renders the complete native Cargo body once under its exact identity and coordinates', async () => {
  const parsed = await parseFixture('cargo-test', 'cargo-test/native-1.88.0.txt');
  expect(formatResult({ ...parsed, exitCode: 101, cwd: '/project', logPath: '/run.log' })).toBe([
    'cwd: /project',
    '1 failed, 0 passed, 1 ignored',
    'exit: 101',
    '  test: "multiline_values"',
    '  test id: "multiline_values"',
    '  src/lib.rs:4:5  message: detail lines 5-9',
    '  details:',
    '    before assertion',
    '      context',
    '    ',
    "    thread 'multiline_values' panicked at src/lib.rs:4:5:",
    '    assertion `left == right` failed: custom',
    '      detail',
    '      left: ["left\\nline2", "extra-left"]',
    '     right: ["right\\nline2", "extra-right"]',
    '    note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace',
    'log: /run.log',
  ].join('\n'));
});

it('rewrites only the generated assertion frame in native Node spec output', async () => {
  const parsed = await parseFixture('node-test-text', 'node-test-text/native-24.22.3.txt');
  const result = { ...parsed, exitCode: 1, cwd: '/project', logPath: '/run.log' };
  const before = formatResult(result);
  const frame = '          at TestContext.<anonymous> (/project/failures.test.cjs:3:50)';
  expect(before).toContain(frame);
  expect(formatResult(result, 'node-test-text')).toBe(before.replace(frame, frame.replace('/project/', './')));
});

it.each(['native-1.26.1.json', 'build-native-1.26.1.json'])('keeps the complete nested/build Go evidence (%s)', async (file) => {
  const parsed = await parseFixture('go-test-json', `go-test-json/${file}`);
  const result = { ...parsed, exitCode: 1, cwd: '/project', logPath: '/run.log' };
  expect(formatResult(result, 'go-test-json')).toBe(formatResult(result));
});

it('uses the full Minitest identity once without changing its exception, diff, or frame', async () => {
  const parsed = await parseFixture('minitest-text', 'minitest/diagnostics.txt');
  expect(formatResult({ ...parsed, cwd: '/project', exitCode: 1, logPath: '/run.log' }, 'minitest-text')).toBe([
    'cwd: /project', '2 failed, 0 passed', 'exit: 1',
    '  test id: "NativeEvidenceTest#test_identity"',
    '  native_test.rb:4  Expected: {nested: {expected: "right"}}  [failure]',
    '      Actual: {nested: {actual: "left"}}',
    '  test id: "NativeEvidenceTest#test_type_and_multiline"',
    '  native_test.rb:7  TypeError: outer  [TypeError]  [error]', '      detail',
    "        native_test.rb:7:in 'NativeEvidenceTest#test_type_and_multiline'", 'log: /run.log',
  ].join('\n'));
});

it('renders qualified unittest IDs once, preserving both tracebacks and primary-message ranges', async () => {
  const parsed = await parseFixture('unittest-text', 'unittest/diagnostics.txt', true);
  expect(formatResult({ ...parsed, exitCode: 1, cwd: '/project', logPath: '/run.log' }, 'unittest-text')).toBe([
    'cwd: /project',
    '2 failed, 0 passed',
    'exit: 1',
    '  test id: "test_native.NativeEvidence.test_type_and_multiline"',
    '  test_native.py:6  TypeError: outer  [error]  [error]',
    '      detail',
    '    origin: test_native.py:6',
    '    Traceback (most recent call last):',
    '      File "/project/test_native.py", line 6, in test_type_and_multiline',
    "        raise TypeError('outer\\n  detail')",
    '    TypeError: outer',
    '      detail',
    '  test id: "test_native.NativeEvidence.test_identity"',
    '  test_native.py:4  message: detail lines 5-7  [assertion]  [failure]',
    '    origin: test_native.py:4',
    '  details:',
    '    Traceback (most recent call last):',
    '      File "/project/test_native.py", line 4, in test_identity',
    "        self.assertEqual({'nested': {'actual': 'left'}}, {'nested': {'expected': 'right'}})",
    '        ~~~~~~~~~~~~~~~~^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^',
    "    AssertionError: {'nested': {'actual': 'left'}} != {'nested': {'expected': 'right'}}",
    "    - {'nested': {'actual': 'left'}}",
    "    + {'nested': {'expected': 'right'}}",
    'log: /run.log',
  ].join('\n'));
});

it.each([
  ['needle', 'notneedle', '  f:1  needle\n    notneedle'],
  ['needle', 'needle suffix', '  f:1  needle\n    needle suffix'],
  ['- left\n+ right', '+ right\n- left', '  f:1  - left\n    + right\n    + right\n    - left'],
  ['  value', ' value', '  f:1    value\n     value'],
  ['same', 'same', '  f:1  same'],
  ['', 'body', '  f:1  \n    body'],
])('does not rewrite distinct or already identical bodies (%j / %j)', (message, details, expected) => {
  expect(formatResult({
    tool: 'fixture', exitCode: 1, status: 'fail', summary: '1 failed',
    failures: [{ id: 'a', file: 'f', line: 1, message, details }],
  })).toBe(`1 failed\nexit: 1\n${expected}`);
});

it('drops only the LF split sentinel, keeping whitespace and references within displayed rows', () => {
  const primary = 'a long primary message at the end of the evidence';
  const render = (message: string, details: string) => formatResult({
    tool: 'fixture', status: 'fail', exitCode: 1, summary: '1 failed',
    failures: [{ id: 'a', file: 'f', line: 1, message, details }],
  });
  expect(render(primary, `  source  \r\n  ^\r\n\n${primary}\n`)).toBe([
    '1 failed', 'exit: 1', '  f:1  message: detail line 4', '  details:',
    '      source  \r', '      ^\r', '    ', `    ${primary}`,
  ].join('\n'));
  expect(render(`${primary}\n`, `prefix\n${primary}\n`)).toBe([
    '1 failed', 'exit: 1', `  f:1  ${primary}`, '    ', '    prefix', `    ${primary}`,
  ].join('\n'));
  expect(render(`${primary}\n`, `prefix\n${primary}\n\n`)).toBe([
    '1 failed', 'exit: 1', '  f:1  message: detail lines 2-3', '  details:',
    '    prefix', `    ${primary}`, '    ',
  ].join('\n'));
});

it('does not reuse a message from another finding or collapse repeated occurrences in a body', () => {
  expect(formatResult({
    tool: 'fixture', exitCode: 1, status: 'fail', summary: '2 failed', failures: [
      { id: 'a', file: 'a', message: 'same' },
      { id: 'b', file: 'b', message: 'same', details: 'same\ncontext\nsame' },
    ],
  })).toBe('2 failed\nexit: 1\n  a  same\n  b  same\n    same\n    context\n    same');
});

it('keeps different primary messages distinct within the same complete detail body', () => {
  const details = 'prefix\nneedle\nsuffix';
  const render = (message: string) => formatResult({
    tool: 'fixture', status: 'fail', exitCode: 1, summary: '1 failed',
    failures: [{ id: 'a', file: 'f', line: 1, message, details }],
  });
  expect(render('needle')).toBe('1 failed\nexit: 1\n  f:1  needle\n    prefix\n    needle\n    suffix');
  expect(render('prefix')).toBe('1 failed\nexit: 1\n  f:1  prefix\n    prefix\n    needle\n    suffix');
});

it('identifies different multiline primary ranges without changing any detail lines', () => {
  const first = 'first primary: ' + '🧪'.repeat(10) + '\n  first continuation';
  const second = 'second primary: ' + 'x'.repeat(40) + '\n  second continuation';
  const details = `context\n${first}\n\n${second}\ntrailer`;
  const render = (message: string) => formatResult({
    tool: 'fixture', status: 'fail', exitCode: 1, summary: '1 failed',
    failures: [{ id: 'a', file: 'f', line: 1, message, details }],
  });
  const body = [
    '  details:', '    context',
    '    first primary: ' + '🧪'.repeat(10), '      first continuation', '    ',
    '    second primary: ' + 'x'.repeat(40), '      second continuation', '    trailer',
  ].join('\n');
  expect(render(first)).toBe(`1 failed\nexit: 1\n  f:1  message: detail lines 2-3\n${body}`);
  expect(render(second)).toBe(`1 failed\nexit: 1\n  f:1  message: detail lines 5-6\n${body}`);
});

it.each([
  [32, 'full'], [33, 'reference'], [34, 'reference'], ['🧪'.repeat(10), 'reference'],
] as const)('uses a primary reference only if the complete UTF-8 row wins or ties (%j)', (input, choice) => {
  const message = typeof input === 'number' ? 'x'.repeat(input) : input;
  const details = `prefix\n${message}\nsuffix`;
  const full = `1 failed\nexit: 1\n  f:1  ${message}\n    prefix\n    ${message}\n    suffix`;
  const referenced = `1 failed\nexit: 1\n  f:1  message: detail line 2\n  details:\n    prefix\n    ${message}\n    suffix`;
  if (input === 33) expect(Buffer.byteLength(full)).toBe(Buffer.byteLength(referenced));
  if (typeof input === 'string') expect(referenced.length).toBeGreaterThan(full.length);
  const selected = choice === 'full' ? full : referenced;
  expect(Buffer.byteLength(selected)).toBeLessThanOrEqual(Buffer.byteLength(choice === 'full' ? referenced : full));
  expect(formatResult({
    tool: 'fixture', status: 'fail', exitCode: 1, summary: '1 failed',
    failures: [{ id: 'a', file: 'f', line: 1, message, details }],
  })).toBe(selected);
});

it('counts nested indentation in the complete row comparison', () => {
  const file = 'directory/with/a/very/long/name/example.py';
  const message = 'x'.repeat(33);
  expect(formatResult({
    tool: 'fixture', status: 'fail', exitCode: 1, summary: '2 failed', failures: [
      { id: 'a', file, line: 1, message, details: `prefix\n${message}\nsuffix` },
      { id: 'b', file, line: 2, message: 'other' },
    ],
  })).toBe([
    '2 failed', 'exit: 1', `  file: ${JSON.stringify(file)}`,
    `    1  ${message}`, '      prefix', `      ${message}`, '      suffix',
    '    2  other',
  ].join('\n'));
});

it.each([
  ['short', 'a', 'flat'],
  ['tie', 'a'.repeat(13), 'grouped'],
  ['long', 'a'.repeat(30), 'grouped'],
  ['UTF-8 differs from JS length', '🧪'.repeat(5), 'grouped'],
] as const)('chooses the shorter complete UTF-8 rendering (%s)', (_name, file, choice) => {
  const flat = `  ${file}:1  x\n  ${file}:2  y`;
  const grouped = `  file: ${JSON.stringify(file)}\n    1  x\n    2  y`;
  if (_name === 'tie') expect(Buffer.byteLength(grouped)).toBe(Buffer.byteLength(flat));
  if (_name === 'UTF-8 differs from JS length') expect(grouped.length).toBeGreaterThan(flat.length);
  expect(Buffer.byteLength(choice === 'grouped' ? grouped : flat)).toBeLessThanOrEqual(
    Buffer.byteLength(choice === 'grouped' ? flat : grouped),
  );
  expect(formatResult({
    tool: 'fixture', status: 'fail', exitCode: 1, summary: '2 failed', failures: [
      { id: 'a', file, line: 1, message: 'x' },
      { id: 'b', file, line: 2, message: 'y' },
    ],
  })).toBe(`2 failed\nexit: 1\n${choice === 'grouped' ? grouped : flat}`);
});

it('keeps grouped findings ordered and scoped, with every identity, note, warning and evidence path', () => {
  const file = 'directory/with/a/very/long/name/"[x],🧪.py';
  const result: ParsedResult = {
    tool: 'fixture', status: 'error', exitCode: 143, terminationSignal: 15,
    cwd: '/project', summary: '1 failed, 1 warning, 1 skipped', logPath: '/run.log',
    reportPaths: ['/report [x],🧪.xml'],
    failures: [
      { id: 'a', file, line: 1, column: 2, testId: 'case[x,y]::🧪', severity: 'error',
        problemKind: 'failure', message: 'failed', details: 'note: retained',
        origin: { file: 'helper.py', line: 9, column: 3 } },
      { id: 'b', file, line: 2, column: 7, message: 'warning', severity: 'warning', rule: 'R1' },
      { id: 'c', file: 'other/same.py', line: 3, message: 'separate' },
    ],
    skipped: [{ id: 'd', file, line: 4, testId: 'other::case', problemKind: 'skipped', message: 'reason' }],
  };
  expect(formatResult(result)).toBe([
    'cwd: /project', '1 failed, 1 warning, 1 skipped',
    'command terminated by signal 15', 'exit: 143',
    `  file: ${JSON.stringify(file)}`,
    '    test id: "case[x,y]::🧪"',
    '    1:2  failed  [error]  [failure]',
    '      origin: helper.py:9:3',
    '      note: retained',
    '    2:7  warning  [warning]  [R1]',
    '  other/same.py:3  separate',
    '  test id: "other::case"',
    `  ${file}:4  reason  [skipped]`,
    'report: "/report [x],🧪.xml"',
    'log: /run.log',
  ].join('\n'));
});

it('does not merge duplicate basenames from different directories or absent filenames', () => {
  expect(formatResult({
    tool: 'fixture', status: 'fail', exitCode: 1, summary: '4 failed', failures: [
      { id: 'a', file: 'first/same.py', line: 1, message: 'first' },
      { id: 'b', file: 'second/same.py', line: 2, message: 'second' },
      { id: 'c', line: 3, message: 'no file' },
      { id: 'd', line: 4, message: 'still no file' },
    ],
  })).toBe('4 failed\nexit: 1\n  first/same.py:1  first\n  second/same.py:2  second\n  3  no file\n  4  still no file');
});
