import { expect, it } from 'vitest';
import { formatResult } from '../extensions/structured-return/index';
import type { ParsedFailure, ParsedResult } from '../extensions/structured-return/types';

const run: ParsedResult = {
  tool: 'go test', cwd: '/project', status: 'fail', exitCode: 1, summary: '2 failed',
  reportPaths: ['/report'], logPath: '/run.log',
};
const evidence = ['report: "/report"', 'log: /run.log'];

it('shortens only absolute cwd paths in the outer Node assertion stack', () => {
  const message = "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n  + '/project/a.cjs'\n  - '/project/b.cjs'";
  const frames = [
    '      at exports.checkValue (/project/lib/a.cjs:2:51)',
    '      at /project/test.cjs:3:28',
    '      at fn (file:///project/external.cjs:1:8)',
    '      at fn (/project-other/b.cjs:3:4)',
    '      at fn (/project/../other/c.cjs:5:2)',
    '      at Test.run (node:internal/test_runner/test:1:2) {',
  ];
  const props = [
    '    generatedMessage: true,', "    code: 'ERR_ASSERTION',",
    "    actual: '      at fn (/project/literal.cjs:1:2)',", '    cause: Error: inner',
    '        at fn (/project/b.cjs:5:1)', '  }',
  ];
  const details = [message, '  ', ...frames, ...props].join('\n');
  const f: ParsedFailure = { id: 'test.cjs:3:1:case', testName: 'case', file: 'test.cjs', line: 3, column: 1,
    rule: 'ERR_ASSERTION', origin: { file: 'lib/a.cjs', line: 2 }, message, details };
  const result = { ...run, tool: 'node:test', summary: '1 failed', failures: [f] };
  const render = (stack: string[]) => [
    'cwd: /project', '1 failed', 'exit: 1', '  test: "case"',
    '  test.cjs:3:1  message: detail lines 1-3  [ERR_ASSERTION]', '    origin: lib/a.cjs:2', '  details:',
    ...[...message.split('\n'), '  ', ...stack, ...props].map((s) => `    ${s}`), ...evidence,
  ].join('\n');
  expect(formatResult(result, 'node-test-text')).toBe(render([
    '      at exports.checkValue (./lib/a.cjs:2:51)', '      at ./test.cjs:3:28', ...frames.slice(2),
  ]));
  expect(formatResult(result, 'other')).toBe(render(frames));
  expect(f.details).toBe(details);
  // A stack-shaped line inside a custom message is not evidence of a frame.
  const custom = { ...result, failures: [{ ...f, details: details.replace('generatedMessage: true,', 'generatedMessage: false,') }] };
  expect(formatResult(custom, 'node-test-text')).toBe(formatResult(custom));
});

it('keeps Swift markers on their numbered lines without repeating an exact primary annotation', () => {
  const a = '  1 | let a = x';
  const b = '  2 | let b = x';
  const marker = '    |         `-';
  const annotation = `${marker} error: missing x`;
  const note = 'else.swift:1:9: note: elsewhere';
  const record = (line: number, rows: string[]): ParsedFailure => ({
    id: `main.swift:${line}:9:error:missing x`, file: 'main.swift', line, column: 9,
    message: 'missing x', severity: 'error', details: rows.join('\n') + '\n',
  });
  const failures = [record(1, [a, annotation, b, annotation, '']), record(2, [a, b, annotation, note, a, annotation])];
  const rows = (mark: string) => [
    'cwd: /project', '2 errors', 'exit: 1', '  main.swift:1:9  missing x  [error]',
    ...[a, mark, b, annotation, ''].map((s) => `    ${s}`),
    '  main.swift:2:9  missing x  [error]', ...[a, b, mark, note, a, annotation].map((s) => `    ${s}`), ...evidence,
  ].join('\n');
  const result = { ...run, tool: 'swiftc', summary: '2 errors', failures };
  expect(formatResult(result, 'swiftc-text')).toBe(rows(marker));
  expect(formatResult(result, 'other')).toBe(rows(annotation));
});

it.each([
  ['  1 | x', '    | `- error: different'], ['  1 | x', '    | `- warning: missing x'],
  ['  1 | x', '    |  `- error: missing x'], ['  1 | x', '   | `- error: missing x'],
  ['  1 | x', '    | `- note: missing x'], ['other.swift:1:1: note: also here', '  1 | x', '    | `- error: missing x'],
  ['let a = x', '^~~~~~~~~~~~~'],
])('keeps distinct or unrecognized Swift evidence: %s, %s', (...rows) => {
  const failure: ParsedFailure = { id: 'a', file: 's', line: 1, column: 1, severity: 'error', message: 'missing x', details: rows.join('\n') + '\n' };
  expect(formatResult({ ...run, summary: '1 error', failures: [failure] }, 'swiftc-text')).toBe([
    'cwd: /project', '1 error', 'exit: 1', '  s:1:1  missing x  [error]', ...rows.map((s) => `    ${s}`), ...evidence,
  ].join('\n'));
});

it.each([
  ['minitest-text', 'C', 'another ID'], ['minitest-text', 'C#nested', 'C#nested#method'],
  ['minitest-text', '', '#method'], ['other', 'C', 'C#method'],
])('keeps identity fields which a Minitest ID cannot reconstruct (%s %j %j)', (parser, className, testId) => {
  const failures = [{ id: testId, testId, className, testName: 'method', file: 'a.rb', line: 2, message: 'error' }];
  expect(formatResult({ ...run, tool: 'minitest', summary: '1 error', failures }, parser)).toBe([
    'cwd: /project', '1 error', 'exit: 1', '  test: "method"', `  class: ${JSON.stringify(className)}`,
    `  test id: ${JSON.stringify(testId)}`, '  a.rb:2  error', ...evidence,
  ].join('\n'));
});

it.each([
  ['unittest-text', 'suite.C', 'test.part', 'suite.C.test.part'],
  ['unittest-text', 'suite.C', 'test_x', 'suite.C.test_x (n=1)'],
  ['unittest-text', 'suite.C', 'test_x', 'explicit ID'],
  ['unittest-text', '', 'test_x', '.test_x'],
  ['unittest-text', 'suite.C', '', 'suite.C.'],
  ['other', 'suite.C', 'test_x', 'suite.C.test_x'],
])('keeps separate unittest fields for %s, %j, %j, %j', (parser, className, testName, testId) => {
  const failures = [{ id: testId, testId, className, testName, file: 'a.py', line: 7, message: 'error' }];
  expect(formatResult({ ...run, tool: 'unittest', summary: '1 failed', failures }, parser)).toBe([
    'cwd: /project', '1 failed', 'exit: 1', `  test: ${JSON.stringify(testName)}`, `  class: ${JSON.stringify(className)}`,
    `  test id: ${JSON.stringify(testId)}`, '  a.py:7  error', ...evidence,
  ].join('\n'));
});

const file = 'directory/with/a/long/name/contract_test.go';
function goFailure(pkg: string): ParsedFailure {
  return {
    id: `${pkg}::TestSame`, testName: 'TestSame', testId: 'TestSame',
    file, line: 9, message: 'expected [x], got [y]',
    details: `package: ${pkg}\n=== RUN   TestSame\n    ${file}:9: expected [x], got [y]\n--- FAIL: TestSame (0.07s)\n`,
  };
}

it('renders each exact Go envelope once, with its own package and elapsed time', () => {
  const failures = [goFailure('example.test/a'), goFailure('example.test/b')];
  const before = structuredClone(failures);
  expect(formatResult({ ...run, failures }, 'go-test-json')).toBe([
    'cwd: /project', '2 failed', 'exit: 1', `  file: "${file}"`,
    '    test: "TestSame" (0.07s)', '    9  expected [x], got [y]', '      package: example.test/a',
    '    test: "TestSame" (0.07s)', '    9  expected [x], got [y]', '      package: example.test/b',
    ...evidence,
  ].join('\n'));
  expect(failures).toEqual(before);
});

it.each([
  ['=== RUN   TestSame', '=== RUN   TestOther'], ['--- FAIL: TestSame', '--- FAIL: TestOther'],
  ['(0.07s)', '(other timing)'], ['package: example.test/a', 'package: example.test/b'],
])('does not fold unmatched Go markers or packages (%s)', (from, to) => {
  const f = goFailure('example.test/a');
  f.details = f.details!.replace(from, to);
  const result = { ...run, failures: [f] };
  expect(formatResult(result, 'go-test-json')).toBe(formatResult(result));
});

it.each([
  ['go-test-json', '    contract_test.go:9: expected [x], got [y]'],
  ['go-test-json', `    ${file}:9: expected [x], got [y] `],
  ['go-test-json', `    ${file}:9: expected [x], got [y]\n--- FAIL: TestSame (0.07s)`],
  ['go-test-json', `    ${file}:9: expected [x], got [y]\n    ${file}:10: additional evidence`],
  ['other', `    ${file}:9: expected [x], got [y]`],
])('preserves nonmatching or rich Go bodies and other parsers (%s, %j)', (parser, assertion) => {
  const f = goFailure('example.test/a');
  const rows = ['package: example.test/a', '=== RUN   TestSame', assertion, '--- FAIL: TestSame (0.07s)'];
  f.details = rows.join('\n') + '\n';
  expect(formatResult({ ...run, summary: '1 failed', failures: [f] }, parser)).toBe([
    'cwd: /project', '1 failed', 'exit: 1', '  test: "TestSame"', '  test id: "TestSame"',
    `  ${file}:9  expected [x], got [y]`, ...rows.join('\n').split('\n').map((s) => `    ${s}`), ...evidence,
  ].join('\n'));
});
