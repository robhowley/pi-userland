import { expect, it } from 'vitest';
import { formatResult } from '../extensions/structured-return/index';

it('renders supplied identities, paired coordinates, kinds and complete bodies, not internal dedup keys', () => {
  expect(
    formatResult({
      tool: 'junit',
      status: 'fail',
      exitCode: 1,
      logPath: '/run.log',
      summary: 'reported: 1 tests, 1 failures, 1 errors, 0 skipped',
      failures: [
        {
          id: 'internal-only',
          testName: 'case[x,y [z]]',
          className: 'ambiguous.module',
          testId: 'explicit::id',
          file: 'tests/call.py',
          line: 7,
          origin: { file: 'service.py', line: 8, column: 9 },
          problemKind: 'failure',
          rule: 'AssertionError',
          message: 'complete changes',
          details: 'Expected: {"a": [1, 2], "b": null}\nActual: {"a": [3, 4], "b": "🧪"}',
        },
        {
          id: 'another-internal-key',
          testName: 'case[x,y [z]]',
          problemKind: 'error',
          message: 'failed on teardown',
          details: 'teardown origin\n  full continuation',
        },
      ],
    }),
  ).toBe(
    [
      'reported: 1 tests, 1 failures, 1 errors, 0 skipped',
      'exit: 1',
      '  test: "case[x,y [z]]"',
      '  class: "ambiguous.module"',
      '  test id: "explicit::id"',
      '  tests/call.py:7  complete changes  [AssertionError]  [failure]',
      '    origin: service.py:8:9',
      '    Expected: {"a": [1, 2], "b": null}',
      '    Actual: {"a": [3, 4], "b": "🧪"}',
      '  test: "case[x,y [z]]"',
      '    failed on teardown  [error]',
      '    teardown origin',
      '      full continuation',
      'log: /run.log',
    ].join('\n'),
  );
});
