import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RunContext } from '../../extensions/structured-return/types';
import { nativeParse } from '../native-parity-helper';

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-test-build-diagnostics-'));
afterAll(() => fs.rmSync(temporary, { recursive: true, force: true }));

function context(stdout = '', stderr = '', artifacts: string[] = []): RunContext {
  const directory = fs.mkdtempSync(path.join(temporary, 'case-'));
  const ctx: RunContext = {
    command: 'fixture',
    argv: [],
    cwd: '/project',
    artifactPaths: [],
    stdoutPath: path.join(directory, 'stdout'),
    stderrPath: path.join(directory, 'stderr'),
    logPath: path.join(directory, 'combined'),
  };
  fs.writeFileSync(ctx.stdoutPath, stdout);
  fs.writeFileSync(ctx.stderrPath, stderr);
  fs.writeFileSync(ctx.logPath, stdout + stderr);
  for (const [index, xml] of artifacts.entries()) {
    const artifact = path.join(directory, `${index}.xml`);
    fs.writeFileSync(artifact, xml);
    ctx.artifactPaths.push(artifact);
  }
  return ctx;
}
const ndjson = (events: object[]) => events.map((event) => JSON.stringify(event)).join('\n');

// Producer-shaped fixtures follow the captured Node, Go, Cargo, compiler,
// Vitest and unittest reproductions cited in the vetted PR 253 claims.
describe('R030 ESM stack locations', () => {
  it.each(['foo.mjs?v=2', 'foo.mjs#variant', 'foo)bar.mjs', 'space%20name.mjs?v=2#variant'])(
    'Mocha and AVA retain the throwing frame for %s, not its caller',
    async (filename) => {
      const stack = `Error: bad\n    at fail (file:///project/${filename}:5:3)\n    at caller (file:///project/caller.mjs:9:2)`;
      const expected = {
        file: filename.split(/[?#]/)[0].replace('%20', ' '),
        line: 5,
        message: 'bad',
      };
      const mocha = await nativeParse(
        'mocha-json',
        context(
          JSON.stringify({
            stats: { passes: 0, failures: 1 },
            failures: [{ fullTitle: 'fails', err: { message: 'bad', stack } }],
          }),
        ),
      );
      const ava = await nativeParse(
        'ava-text',
        context(
          [
            '  ✘ [fail]: fails Error thrown in test',
            '  ─',
            '',
            '  fails',
            '',
            '  Error thrown in test:',
            "    message: 'bad',",
            stack,
            '  ─',
            '  1 test failed',
          ].join('\n'),
        ),
      );
      expect(mocha.failures).toEqual([{
        id: 'fails', testId: 'fails', ...expected,
        origin: { file: expected.file, line: 5 },
        details: JSON.stringify({ message: 'bad', stack }, null, 2),
      }]);
      expect(ava.failures).toEqual([{
        id: 'fails', testName: 'fails', ...expected, problemKind: 'error',
        message: `Error thrown in test:\n    message: 'bad',\n${stack}`,
      }]);
    },
  );

  it('accepts a bare frame containing a right parenthesis and URL suffix', async () => {
    const result = await nativeParse(
      'mocha-json',
      context(
        JSON.stringify({
          stats: { passes: 0, failures: 1 },
          failures: [
            {
              fullTitle: 'fails',
              err: {
                message: 'bad',
                stack: 'Error: bad\n    at file:///project/foo)bar.mjs?v=2:5:3',
              },
            },
          ],
        }),
      ),
    );
    expect(result.failures?.[0]).toMatchObject({ file: 'foo)bar.mjs', line: 5 });
  });
});

describe('R055-R057 Go build, package and attempt evidence', () => {
  it('R055 associates modern build output through FailedBuild, preserving all diagnostics', async () => {
    const result = await nativeParse(
      'go-test-json',
      context(
        ndjson([
          { ImportPath: 'example/dep', Action: 'build-output', Output: '# example/dep\n' },
          {
            ImportPath: 'example/dep',
            Action: 'build-output',
            Output: './bad.go:3:30: undefined: missing\n',
          },
          {
            ImportPath: 'example/dep',
            Action: 'build-output',
            Output: './bad.go:4:30: undefined: other\n',
          },
          { ImportPath: 'example/dep', Action: 'build-fail' },
          { Action: 'start', Package: 'example/repro' },
          {
            Action: 'output',
            Package: 'example/repro',
            Output: 'FAIL\texample/repro [build failed]\n',
          },
          { Action: 'fail', Package: 'example/repro', FailedBuild: 'example/dep' },
        ]),
      ),
    );
    expect(result).toMatchObject({ status: 'fail', summary: '1 package failed, 0 passed' });
    expect(result.failures).toEqual([
      {
        id: 'package::example/repro',
        message:
          'example/repro: ./bad.go:3:30: undefined: missing\n./bad.go:4:30: undefined: other',
        details: 'package: example/repro\nFAIL\texample/repro [build failed]\n# example/dep\n./bad.go:3:30: undefined: missing\n./bad.go:4:30: undefined: other\n',
      },
    ]);
  });

  it.each(['panic: cleanup exploded', 'fatal error: cleanup exploded'])(
    'R056 retains an independent package %s after a failed test',
    async (panic) => {
      const result = await nativeParse(
        'go-test-json',
        context(
          ndjson([
            { Action: 'run', Package: 'example/repro', Test: 'TestBad' },
            {
              Action: 'output',
              Package: 'example/repro',
              Test: 'TestBad',
              Output: '    bad_test.go:3: assertion failed\n',
            },
            { Action: 'fail', Package: 'example/repro', Test: 'TestBad' },
            { Action: 'output', Package: 'example/repro', Output: `${panic}\n` },
            { Action: 'output', Package: 'example/repro', Output: 'FAIL\texample/repro\t0.185s\n' },
            { Action: 'fail', Package: 'example/repro' },
          ]),
        ),
      );
      expect(result).toMatchObject({
        status: 'fail',
        summary: '1 failed, 1 package failed, 0 passed',
      });
      expect(result.failures?.map(({ message }) => message)).toEqual([
        'assertion failed',
        `example/repro: ${panic}`,
      ]);
    },
  );

  it('R057 snapshots each failed attempt and resets evidence before the next run', async () => {
    const events: object[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      events.push({ Action: 'run', Package: 'example/repro', Test: 'TestBad' });
      if (attempt < 3)
        events.push({
          Action: 'output',
          Package: 'example/repro',
          Test: 'TestBad',
          Output: `    bad_test.go:${attempt + 3}: attempt ${attempt}\n`,
        });
      events.push({ Action: 'fail', Package: 'example/repro', Test: 'TestBad' });
    }
    events.push({ Action: 'fail', Package: 'example/repro' });
    const result = await nativeParse('go-test-json', context(ndjson(events)));
    expect(result).toMatchObject({ status: 'fail', summary: '3 failed, 0 passed' });
    expect(result.failures).toEqual([
      { id: 'TestBad', testName: 'TestBad', testId: 'TestBad', file: 'bad_test.go', line: 4, message: 'attempt 1', details: 'package: example/repro\n    bad_test.go:4: attempt 1\n' },
      { id: 'TestBad', testName: 'TestBad', testId: 'TestBad', file: 'bad_test.go', line: 5, message: 'attempt 2', details: 'package: example/repro\n    bad_test.go:5: attempt 2\n' },
      { id: 'TestBad', testName: 'TestBad', testId: 'TestBad', message: 'test failed', details: 'package: example/repro\n' },
    ]);
  });
});

describe('R061 JUnit bodies are text', () => {
  it.each(['0', 'false', '42', 'true'])(
    'keeps %s in bare and typed bodies without losing another artifact',
    async (body) => {
      const artifacts = ['', ' type="AssertionError"', ' message=""', ' message="failed"'].map(
        (attr, index) =>
          `<testsuite tests="1" failures="1"><testcase name="case${index}"><failure${attr}>${body}</failure></testcase></testsuite>`,
      );
      artifacts.unshift(
        '<testsuite tests="1" errors="1"><testcase name="first"><error>ordinary failure</error></testcase></testsuite>',
      );
      const result = await nativeParse('junit-xml', context('', '', artifacts));
      expect(result).toMatchObject({ status: 'fail', summary: 'reported: 5 tests, 4 failures, 1 errors, 0 skipped' });
      expect(result.failures?.map(({ message }) => message)).toEqual([
        'ordinary failure',
        body,
        body,
        body,
        body,
      ]);
    },
  );

  it('uses an empty-text fallback for typed and bare problems', async () => {
    const result = await nativeParse(
      'junit-xml',
      context(
        '<testsuite tests="2" failures="1" errors="1"><testcase name="a"><failure type="AssertionError" message=""/></testcase><testcase name="b"><error/></testcase></testsuite>',
      ),
    );
    expect(result.failures?.map(({ message }) => message)).toEqual(['test failed', 'test error']);
  });
});

describe('R063-R065 build and compiler diagnostics', () => {
  it.each([true, false])(
    'R063 honors Cargo build-finished success=%s without compiler messages',
    async (success) => {
      const result = await nativeParse(
        'cargo-build',
        context(
          ndjson([
            { reason: 'compiler-artifact', target: { kind: ['custom-build'] } },
            { reason: 'build-finished', success },
          ]),
        ),
      );
      expect(result).toMatchObject(
        success
          ? { status: 'pass', summary: 'build succeeded' }
          : { status: 'error', summary: 'build failed' },
      );
    },
  );

  it.each([
    [
      'clang-text',
      "clang: error: no such file or directory: 'missing.c'\nclang: error: no input files",
      ["no such file or directory: 'missing.c'", 'no input files'],
    ],
    [
      'javac-text',
      'error: file not found: Missing.java\nUsage: javac <options> <source files>',
      ['file not found: Missing.java'],
    ],
    ['swiftc-text', 'error: no input files', ['no input files']],
    [
      'dotnet-build-text',
      'MSBUILD : error MSB1009: Project file does not exist.\nSwitch: missing.csproj',
      ['Project file does not exist.'],
    ],
  ])('R064 retains locationless %s failures', async (parser, stderr, messages) => {
    const result = await nativeParse(parser as string, context('', stderr as string));
    expect(result.status).toBe('fail');
    expect(result.failures?.map(({ message }) => message)).toEqual(messages);
    for (const failure of result.failures ?? []) {
      expect(failure.file).toBeUndefined();
      expect(failure.line).toBeUndefined();
    }
  });

  it('R065 keeps diagnostics differing only in column or message, collapsing exact repeats', async () => {
    const diagnostics = [
      "/project/a.cs(1,20): error CS0103: The name 'foo' does not exist [/project/a.csproj]",
      "/project/a.cs(1,26): error CS0103: The name 'foo' does not exist [/project/a.csproj]",
      "/project/a.cs(1,26): error CS0103: The name 'bar' does not exist [/project/a.csproj]",
    ];
    const result = await nativeParse(
      'dotnet-build-text',
      context([...diagnostics, 'Build FAILED.', ...diagnostics].join('\n')),
    );
    expect(result).toMatchObject({ status: 'fail', summary: '3 errors' });
    expect(result.failures?.map(({ message }) => message)).toEqual([
      "The name 'foo' does not exist",
      "The name 'foo' does not exist",
      "The name 'bar' does not exist",
    ]);
  });
});

describe('R068 suite and runner failures', () => {
  it('reports Vitest suite-load failures separately from failed assertions, without double counting', async () => {
    const result = await nativeParse(
      'vitest-json',
      context(
        JSON.stringify({
          numFailedTests: 1,
          numPassedTests: 0,
          numFailedTestSuites: 2,
          success: false,
          testResults: [
            {
              name: '/project/load.test.ts',
              status: 'failed',
              assertionResults: [],
              message: "Cannot find module './missing-local-module'",
            },
            {
              name: '/project/assert.test.ts',
              status: 'failed',
              message: 'assertion suite',
              assertionResults: [
                {
                  status: 'failed',
                  fullName: 'fails',
                  failureMessages: ['expected true to be false'],
                },
              ],
            },
          ],
        }),
      ),
    );
    expect(result).toMatchObject({ status: 'fail', summary: '1 failed, 1 suite failed, 0 passed' });
    expect(result.failures?.map(({ message }) => message)).toEqual([
      "Cannot find module './missing-local-module'",
      'expected true to be false',
    ]);
  });

  it('does not report zero passed as success when Vitest has no assertions but a failed suite', async () => {
    const result = await nativeParse(
      'vitest-json',
      context(
        JSON.stringify({
          numFailedTests: 0,
          numPassedTests: 0,
          success: false,
          testResults: [
            {
              name: '/project/a.test.ts',
              status: 'failed',
              assertionResults: [],
              message: 'Cannot find module',
            },
          ],
        }),
      ),
    );
    expect(result).toMatchObject({ status: 'fail', summary: '1 suite failed, 0 passed' });
    expect(result.failures?.[0]).toMatchObject({
      file: 'a.test.ts',
      message: 'Cannot find module',
    });
  });

  it('retains representative RSpec errors outside examples without inventing failed examples', async () => {
    const result = await nativeParse(
      'rspec-json',
      context(
        JSON.stringify({
          examples: [],
          summary: {
            example_count: 0,
            failure_count: 0,
            pending_count: 0,
            errors_outside_of_examples_count: 1,
          },
          summary_line: '0 examples, 0 failures, 1 error occurred outside of examples',
        }),
      ),
    );
    expect(result).toMatchObject({ status: 'fail', summary: '1 error outside examples, 0 passed' });
    expect(result.failures?.[0].message).toBe(
      '0 examples, 0 failures, 1 error occurred outside of examples',
    );
  });
});

const unittestBlock = (method: string, owner: string, message: string, subtest = '') =>
  [
    '='.repeat(70),
    `FAIL: ${method} (${owner}.${method})${subtest}`,
    '-'.repeat(70),
    'Traceback (most recent call last):',
    '  File "/project/test_bad.py", line 5, in test_bad',
    `AssertionError: ${message}`,
    '',
  ].join('\n');
const footer = (total: number, status: string) =>
  `\n${'-'.repeat(70)}\nRan ${total} ${total === 1 ? 'test' : 'tests'} in 0.001s\n\n${status}\n`;

describe('R069-R070 unittest footer and method counts', () => {
  it('R069 reads the terminal footer, not OK, Ran or skipped fragments in the traceback', async () => {
    const result = await nativeParse(
      'unittest-text',
      context(
        '',
        unittestBlock(
          'test_bad',
          'test_bad.T',
          'first line\nOK to retry\nRan 99 tests in 0.0s\nskipped=98',
        ) + footer(2, 'FAILED (failures=1)'),
      ),
    );
    expect(result).toMatchObject({ status: 'fail', summary: '1 failed, 1 passed' });
    expect(result.failures).toHaveLength(1);
  });

  it.each([1, 2])(
    'R070 counts two failed subtests as one failed method with %s methods run',
    async (total) => {
      const result = await nativeParse(
        'unittest-text',
        context(
          '',
          unittestBlock('test_bad', 'test_bad.T', 'bad 1', ' (n=1)') +
            unittestBlock('test_bad', 'test_bad.T', 'bad 2', ' (n=2)') +
            footer(total, 'FAILED (failures=2)'),
        ),
      );
      expect(result).toMatchObject({ status: 'fail', summary: `1 failed, ${total - 1} passed` });
      expect(result.failures?.map(({ message }) => message)).toEqual(['AssertionError: bad 1', 'AssertionError: bad 2']);
    },
  );

  it('R070 distinguishes identically named methods in different classes', async () => {
    const result = await nativeParse(
      'unittest-text',
      context(
        '',
        unittestBlock('test_bad', 'test_bad.A', 'bad A') +
          unittestBlock('test_bad', 'test_bad.B', 'bad B') +
          footer(3, 'FAILED (failures=2)'),
      ),
    );
    expect(result).toMatchObject({ status: 'fail', summary: '2 failed, 1 passed' });
  });
});
