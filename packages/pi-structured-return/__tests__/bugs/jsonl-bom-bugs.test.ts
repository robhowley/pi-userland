import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { RunContext } from '../../extensions/structured-return/types';
import legacyCargo from '../legacy-parsers/cargo-build';
import legacyDbt from '../legacy-parsers/dbt-json';
import { nativeParse } from '../native-parity-helper';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function context(stdout: string, argv = ['cargo', 'build', '--message-format=json']): RunContext {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-jsonl-bom-bug-'));
  directories.push(directory);
  const stdoutPath = path.join(directory, 'stdout.log');
  const stderrPath = path.join(directory, 'stderr.log');
  const logPath = path.join(directory, 'combined.log');
  fs.writeFileSync(stdoutPath, stdout);
  fs.writeFileSync(stderrPath, '');
  fs.writeFileSync(logPath, stdout);
  return {
    command: argv.join(' '), argv,
    cwd: '/project', artifactPaths: [], stdoutPath, stderrPath, logPath,
  };
}

const compilerDiagnostic = JSON.stringify({
  reason: 'compiler-message',
  message: { message: 'input contract diagnostic', level: 'error', code: null, spans: [] },
});

it('SR-018 retains the first Cargo compiler diagnostic after a stream BOM', async () => {
  const ctx = context('\uFEFF' + compilerDiagnostic + '\n');
  expect(await legacyCargo.parse(ctx)).toEqual({
    tool: 'cargo', status: 'pass', summary: 'build succeeded', failures: [], logPath: ctx.logPath,
  });
  expect(await nativeParse('cargo-build', ctx)).toEqual({
    tool: 'cargo', status: 'fail', summary: '1 error',
    failures: [{ id: ':0', severity: 'error', message: 'input contract diagnostic' }], logPath: ctx.logPath,
  });
});

it('SR-018 preserves malformed-record handling for a BOM inside a Cargo stream', async () => {
  const ctx = context(JSON.stringify({ reason: 'build-finished', success: true }) + '\n\uFEFF' + compilerDiagnostic + '\n');
  const prior = await legacyCargo.parse(ctx);
  expect(prior.status).toBe('pass');
  expect(prior.failures).toEqual([]);
  expect(await nativeParse('cargo-build', ctx)).toEqual(prior);
});

const compilationError = JSON.stringify({
  data: {},
  info: { name: 'CompilationError', level: 'error', msg: 'Compilation error in model orders: missing relation' },
});
const dbtArgv = ['dbt', 'compile', '--log-format', 'json'];

it('SR-019 retains the first DBT compilation error after a stream BOM', async () => {
  const ctx = context('\uFEFF' + compilationError + '\n', dbtArgv);
  expect(await legacyDbt.parse(ctx)).toEqual({
    tool: 'dbt', status: 'error', summary: 'failed', failures: [], logPath: ctx.logPath,
  });
  expect(await nativeParse('dbt-json', ctx)).toEqual({
    tool: 'dbt', status: 'error', summary: '1 error',
    failures: [{ id: '0', message: 'Compilation error in model orders: missing relation' }],
    logPath: ctx.logPath,
  });
});

it('SR-019 preserves malformed-record handling for a BOM inside a DBT stream', async () => {
  const first = JSON.stringify({ data: {}, info: { name: 'LogNote', level: 'info', msg: 'starting' } });
  const ctx = context(first + '\n\uFEFF' + compilationError + '\n', dbtArgv);
  const prior = await legacyDbt.parse(ctx);
  expect(prior.summary).toBe('failed');
  expect(prior.failures).toEqual([]);
  expect(await nativeParse('dbt-json', ctx)).toEqual(prior);
});
