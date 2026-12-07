import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunContext } from '../../extensions/structured-return/types';
import { nativeParse } from '../native-parity-helper';
import legacyClang from '../legacy-parsers/clang-text';
import legacyTsc from '../legacy-parsers/tsc-text';
import legacyTidy from '../legacy-parsers/tidy-text';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function context(options: { stdout?: string; stderr?: string; cwd?: string; argv: string[] }): RunContext {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-frozen-compiler-bug-'));
  temporaryDirectories.push(directory);
  const stdout = options.stdout ?? '';
  const stderr = options.stderr ?? '';
  const stdoutPath = path.join(directory, 'stdout.log');
  const stderrPath = path.join(directory, 'stderr.log');
  const logPath = path.join(directory, 'combined.log');
  fs.writeFileSync(stdoutPath, stdout);
  fs.writeFileSync(stderrPath, stderr);
  fs.writeFileSync(logPath, [stdout, stderr].filter(Boolean).join('\n'));
  return {
    command: options.argv.join(' '), argv: options.argv, cwd: options.cwd ?? '/project',
    artifactPaths: [], stdoutPath, stderrPath, logPath,
  };
}

describe('documented compiler bug regressions', () => {
  it('SR-001 resolves relative paths against the command cwd', async () => {
    const ctx = context({
      cwd: path.join(process.cwd(), 'fixture-project'),
      argv: ['clang', '-c', 'src/main.c'],
      stderr: 'src/main.c:4:9: error: use of undeclared identifier',
    });
    expect((await legacyClang.parse(ctx)).failures?.[0].file).toBe('../src/main.c');
    expect((await nativeParse('clang-text', ctx)).failures?.[0].file).toBe('src/main.c');
  });

  it('SR-002 retains every CRLF TypeScript diagnostic', async () => {
    const ctx = context({
      argv: ['tsc', '--pretty', 'false'],
      stdout: 'a.ts(1,1): error TS2304: first\r\nb.ts(2,1): error TS2304: second\r\n',
    });
    const prior = await legacyTsc.parse(ctx);
    expect(prior.summary).toBe('1 type errors');
    expect(prior.failures).toEqual([
      { id: 'b.ts:2:TS2304', file: 'b.ts', line: 2, message: 'second', rule: 'TS2304' },
    ]);
    const result = await nativeParse('tsc-text', ctx);
    expect(result.status).toBe('fail');
    expect(result.summary).toBe('2 type errors');
    expect(result.failures).toEqual([
      { id: 'a.ts:1:1:TS2304', file: 'a.ts', line: 1, column: 1, severity: 'error', message: 'first', rule: 'TS2304' },
      { id: 'b.ts:2:1:TS2304', file: 'b.ts', line: 2, column: 1, severity: 'error', message: 'second', rule: 'TS2304' },
    ]);
  });

  it('SR-003 reports a TypeScript error without a source location', async () => {
    const ctx = context({
      argv: ['tsc', '--pretty', 'false'],
      stdout: "error TS18003: No inputs were found in config file '/project/tsconfig.json'.",
    });
    const prior = await legacyTsc.parse(ctx);
    expect(prior.status).toBe('pass');
    expect(prior.summary).toBe('no type errors');
    expect(prior.failures).toEqual([]);
    const result = await nativeParse('tsc-text', ctx);
    expect(result.status).toBe('fail');
    expect(result.summary).toBe('1 type errors');
    expect(result.failures).toEqual([
      {
        id: 'TS18003', rule: 'TS18003', severity: 'error',
        message: "No inputs were found in config file '/project/tsconfig.json'.",
      },
    ]);
  });

  it('SR-003 preserves order when source diagnostics surround a global error', async () => {
    const ctx = context({
      argv: ['tsc', '--pretty', 'false'],
      stdout: [
        "src/a.ts(4,2): error TS2304: Cannot find name 'missing'.",
        "error TS6053: File 'missing.ts' not found.",
        "src/b.ts(9,1): error TS2322: Type 'number' is not assignable to type 'string'.",
      ].join('\n'),
    });
    const prior = await legacyTsc.parse(ctx);
    expect(prior.summary).toBe('2 type errors');
    expect(prior.failures?.map((failure) => failure.id)).toEqual([
      'src/a.ts:4:TS2304', 'src/b.ts:9:TS2322',
    ]);
    const result = await nativeParse('tsc-text', ctx);
    expect(result.status).toBe('fail');
    expect(result.summary).toBe('3 type errors');
    expect(result.failures).toEqual([
      { id: 'src/a.ts:4:2:TS2304', file: 'src/a.ts', line: 4, column: 2, severity: 'error', rule: 'TS2304', message: "Cannot find name 'missing'." },
      { id: 'TS6053', rule: 'TS6053', severity: 'error', message: "File 'missing.ts' not found." },
      { id: 'src/b.ts:9:1:TS2322', file: 'src/b.ts', line: 9, column: 1, severity: 'error', rule: 'TS2322', message: "Type 'number' is not assignable to type 'string'." },
    ]);
  });

  it('SR-004 reports a Tidy error when the final summary is absent', async () => {
    const ctx = context({
      argv: ['tidy', '-errors', 'src/index.html'],
      stderr: 'line 7 column 3 - Error: unexpected end of file\n',
    });
    const prior = await legacyTidy.parse(ctx);
    expect(prior.status).toBe('pass');
    expect(prior.summary).toBe('no issues found');
    const failures = [
      {
        id: 'src/index.html:7:unexpected end of file', file: 'src/index.html', line: 7,
        message: 'unexpected end of file', rule: 'error',
      },
    ];
    expect(prior.failures).toEqual(failures);
    const result = await nativeParse('tidy-text', ctx);
    expect(result.status).toBe('fail');
    expect(result.summary).toBe('1 error');
    expect(result.failures).toEqual(failures.map(failure => ({ ...failure, id: 'src/index.html:7:3:unexpected end of file', column: 3, severity: 'error' })));
  });

  it('SR-004 counts warnings without a summary while preserving passing status', async () => {
    const ctx = context({
      argv: ['tidy', '-errors', 'src/index.html'],
      stderr: 'line 1 column 1 - Warning: missing <!DOCTYPE> declaration\n',
    });
    const prior = await legacyTidy.parse(ctx);
    expect(prior.status).toBe('pass');
    expect(prior.summary).toBe('no issues found');
    const result = await nativeParse('tidy-text', ctx);
    expect(result.status).toBe('pass');
    expect(result.summary).toBe('1 warning');
    expect(result.failures).toEqual(prior.failures.map(failure => ({ ...failure, id: 'src/index.html:1:1:missing <!DOCTYPE> declaration', column: 1, severity: 'warning' })));
  });
});
