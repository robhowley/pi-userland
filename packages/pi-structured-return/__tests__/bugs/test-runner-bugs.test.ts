import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RunContext } from '../../extensions/structured-return/types';
import legacyGo from '../legacy-parsers/go-test-json';
import legacyCargo from '../legacy-parsers/cargo-test';
import { nativeParse } from '../native-parity-helper';

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-runner-bugs-'));
afterAll(() => fs.rmSync(temporary, { recursive: true, force: true }));

function context(name: string, stdout: string): RunContext {
  const directory = path.join(temporary, name);
  fs.mkdirSync(directory);
  const ctx: RunContext = {
    command: 'fixture', argv: [], cwd: '/project', artifactPaths: [],
    stdoutPath: path.join(directory, 'stdout'),
    stderrPath: path.join(directory, 'stderr'),
    logPath: path.join(directory, 'combined'),
  };
  fs.writeFileSync(ctx.stdoutPath, stdout);
  fs.writeFileSync(ctx.stderrPath, '');
  fs.writeFileSync(ctx.logPath, stdout);
  return ctx;
}

const jsonLines = (events: unknown[]) => events.map((event) => JSON.stringify(event)).join('\n');

describe('test-runner bugs: frozen prior results and individual native fixes', () => {
  it('SR-005 scopes colliding Go test names to their packages', async () => {
    const ctx = context('SR-005', jsonLines([
      { Action: 'output', Package: 'example/a', Test: 'TestSave', Output: '    a_test.go:10: A failed\n' },
      { Action: 'fail', Package: 'example/a', Test: 'TestSave' },
      { Action: 'output', Package: 'example/b', Test: 'TestSave', Output: '    b_test.go:20: B failed\n' },
      { Action: 'fail', Package: 'example/b', Test: 'TestSave' },
    ]));
    const prior = {
      tool: 'go test', status: 'fail', summary: '2 failed, 0 passed', logPath: ctx.logPath,
      failures: [
        { id: 'TestSave', file: 'a_test.go', line: 10, message: 'A failed' },
        { id: 'TestSave', file: 'a_test.go', line: 10, message: 'A failed' },
      ],
    };
    expect(await legacyGo.parse(ctx)).toEqual(prior);
    const fixed = await nativeParse('go-test-json', ctx);
    expect(fixed).toEqual({
      ...prior,
      failures: [
        { id: 'example/a::TestSave', testName: 'TestSave', testId: 'TestSave', file: 'a_test.go', line: 10, message: 'A failed', details: 'package: example/a\n    a_test.go:10: A failed\n' },
        { id: 'example/b::TestSave', testName: 'TestSave', testId: 'TestSave', file: 'b_test.go', line: 20, message: 'B failed', details: 'package: example/b\n    b_test.go:20: B failed\n' },
      ],
    });
    expect(new Set(fixed.failures?.map((failure) => failure.id)).size).toBe(2);
  });

  it('SR-006 reports a Go package build failure without inventing a failed test', async () => {
    const ctx = context('SR-006', jsonLines([
      { Action: 'output', Package: 'example/a', Output: 'FAIL\texample/a [build failed]\n' },
      { Action: 'fail', Package: 'example/a' },
    ]));
    const prior = {
      tool: 'go test', status: 'pass', summary: '0 passed', failures: [], logPath: ctx.logPath,
    };
    expect(await legacyGo.parse(ctx)).toEqual(prior);
    expect(await nativeParse('go-test-json', ctx)).toEqual({
      ...prior, status: 'fail', summary: '1 package failed, 0 passed',
      failures: [{ id: 'package::example/a', message: 'example/a: build failed', details: 'package: example/a\nFAIL\texample/a [build failed]\n' }],
    });
  });

  it('SR-006 does not count a failed test and its package terminal failure twice', async () => {
    const ctx = context('SR-006-no-double-count', jsonLines([
      { Action: 'output', Package: 'example/a', Test: 'TestSave', Output: '    a_test.go:10: A failed\n' },
      { Action: 'fail', Package: 'example/a', Test: 'TestSave' },
      { Action: 'output', Package: 'example/a', Output: 'FAIL\texample/a 0.01s\n' },
      { Action: 'fail', Package: 'example/a' },
    ]));
    const expected = {
      tool: 'go test', status: 'fail', summary: '1 failed, 0 passed', logPath: ctx.logPath,
      failures: [{ id: 'TestSave', file: 'a_test.go', line: 10, message: 'A failed' }],
    };
    expect(await legacyGo.parse(ctx)).toEqual(expected);
    expect(await nativeParse('go-test-json', ctx)).toEqual({
      ...expected, failures: [{ ...expected.failures[0], testName: 'TestSave', testId: 'TestSave', details: 'package: example/a\n    a_test.go:10: A failed\n' }],
    });
  });

  it('SR-006 retains the result of a passing package with no test-level events', async () => {
    const ctx = context('SR-006-passing-package', jsonLines([
      { Action: 'output', Package: 'example/a', Output: 'setup retry recovered\n' },
      { Action: 'output', Package: 'example/a', Output: 'ok\texample/a 0.01s\n' },
      { Action: 'pass', Package: 'example/a' },
    ]));
    const expected = {
      tool: 'go test', status: 'pass', summary: '0 passed', failures: [], logPath: ctx.logPath,
    };
    expect(await legacyGo.parse(ctx)).toEqual(expected);
    expect(await nativeParse('go-test-json', ctx)).toEqual(expected);
  });

  it.each([
    { kind: 'panic', output: 'starting test setup\npanic: setup exploded\n', message: 'example/a: panic: setup exploded' },
    { kind: 'runner', output: 'test setup database unavailable\n', message: 'example/a: test setup database unavailable' },
  ])('SR-006 preserves a compact package $kind diagnostic', async ({ kind, output, message }) => {
    const ctx = context(`SR-006-${kind}`, jsonLines([
      { Action: 'output', Package: 'example/a', Output: output },
      { Action: 'output', Package: 'example/a', Output: 'FAIL\texample/a 0.01s\n' },
      { Action: 'fail', Package: 'example/a' },
    ]));
    expect(await legacyGo.parse(ctx)).toEqual({
      tool: 'go test', status: 'pass', summary: '0 passed', failures: [], logPath: ctx.logPath,
    });
    expect(await nativeParse('go-test-json', ctx)).toEqual({
      tool: 'go test', status: 'fail', summary: '1 package failed, 0 passed',
      failures: [{ id: 'package::example/a', message, details: `package: example/a\n${output}FAIL\texample/a 0.01s\n` }], logPath: ctx.logPath,
    });
  });

  it('SR-007 retains Cargo failures when a later test binary passes', async () => {
    const ctx = context('SR-007', [
      'test result: FAILED. 0 passed; 1 failed; 0 ignored;',
      'test result: ok. 2 passed; 0 failed; 0 ignored;',
    ].join('\n'));
    const prior = {
      tool: 'cargo', status: 'pass', summary: '2 passed', failures: [], logPath: ctx.logPath,
    };
    expect(await legacyCargo.parse(ctx)).toEqual(prior);
    expect(await nativeParse('cargo-test', ctx)).toEqual({
      ...prior, status: 'fail', summary: '1 failed, 2 passed',
    });
  });

  it('SR-007 counts earlier passing targets without duplicating later failure details', async () => {
    const ctx = context('SR-007-pass-first', [
      'test result: ok. 2 passed; 0 failed; 0 ignored;',
      '',
      '---- suite::first stdout ----',
      "thread 'suite::first' panicked at src/lib.rs:10:5:",
      'first failure', '',
      '---- suite::second stdout ----',
      "thread 'suite::second' panicked at src/lib.rs:20:5:",
      'second failure', '',
      'failures:',
      '    suite::first',
      '    suite::second', '',
      'test result: FAILED. 1 passed; 2 failed; 0 ignored;',
    ].join('\n'));
    const failures = [
      { id: 'src/lib.rs:10:suite::first', file: 'src/lib.rs', line: 10, message: 'first failure' },
      { id: 'src/lib.rs:20:suite::second', file: 'src/lib.rs', line: 20, message: 'second failure' },
    ];
    const prior = {
      tool: 'cargo', status: 'fail', summary: '2 failed, 1 passed', failures, logPath: ctx.logPath,
    };
    expect(await legacyCargo.parse(ctx)).toEqual(prior);
    expect(await nativeParse('cargo-test', ctx)).toEqual({
      ...prior, summary: '2 failed, 3 passed',
      failures: failures.map((failure, index) => ({
        ...failure, testName: `suite::${index === 0 ? 'first' : 'second'}`,
        testId: `suite::${index === 0 ? 'first' : 'second'}`, column: 5,
        details: `thread 'suite::${index === 0 ? 'first' : 'second'}' panicked at src/lib.rs:${failure.line}:5:\n${failure.message}`,
      })),
    });
  });
});
