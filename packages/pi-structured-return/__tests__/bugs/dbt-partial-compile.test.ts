import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, expect, it } from 'vitest';
import type { RunContext } from '../../extensions/structured-return/types';
import legacy from '../legacy-parsers/dbt-json';
import { nativeParse } from '../native-parity-helper';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-dbt-compile-bug-'));
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

it('SR-010 reports a partial DBT compile error while retaining successful SQL', async () => {
  const ctx: RunContext = {
    command: 'dbt compile --log-format json', argv: [], cwd: '/project', artifactPaths: [],
    stdoutPath: path.join(directory, 'stdout'), stderrPath: path.join(directory, 'stderr'),
    logPath: path.join(directory, 'combined'),
  };
  const output = [
    { info: { name: 'CompiledNode', level: 'info', msg: 'compiled' }, data: { node_info: { node_name: 'good' }, compiled: 'select 1' } },
    { info: { name: 'CompilationError', level: 'error', msg: 'bad.sql has invalid syntax' }, data: {} },
  ].map((event) => JSON.stringify(event)).join('\n');
  fs.writeFileSync(ctx.stdoutPath, output);
  fs.writeFileSync(ctx.stderrPath, '');
  fs.writeFileSync(ctx.logPath, output);
  const prior = {
    tool: 'dbt', status: 'pass', summary: 'compiled 1 model: good', failures: [],
    rawTail: '-- good\nselect 1', logPath: ctx.logPath,
  };
  expect(await legacy.parse(ctx)).toEqual(prior);
  expect(await nativeParse('dbt-json', ctx)).toEqual({
    ...prior, status: 'error', summary: '1 error; compiled 1 model: good',
    failures: [{ id: '0', message: 'bad.sql has invalid syntax' }],
  });
});
