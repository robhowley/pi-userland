import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RunContext } from '../extensions/structured-return/types';
import legacy from './legacy-parsers/go-test-json';
import { nativeParse } from './native-parity-helper';

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-go-boundaries-'));
afterAll(() => fs.rmSync(temporary, { recursive: true, force: true }));

const first = JSON.stringify({ Action: 'pass', Package: 'example/a', Test: 'TestFirst' });
const second = JSON.stringify({ Action: 'pass', Package: 'example/a', Test: 'TestSecond' });
const third = JSON.stringify({ Action: 'pass', Package: 'example/a', Test: 'TestThird' });

describe('Go streaming retains JavaScript global trim boundaries', () => {
  it.each([
    { name: 'leading BOM', input: `\uFEFF${first}`, summary: '1 passed', status: 'pass' },
    { name: 'leading BOM after blank lines', input: ` \t\r\n\uFEFF\n\uFEFF${first}\n${second}`, summary: '2 passed', status: 'pass' },
    { name: 'trailing BOM before trailing blank lines', input: `${first}\n${second}\uFEFF\n \t\r\n\uFEFF\n`, summary: '2 passed', status: 'pass' },
    { name: 'internal leading BOM', input: `${first}\n\uFEFF${second}\n${third}`, summary: '2 passed', status: 'pass' },
    { name: 'leading BOM on final record stays internal', input: `${first}\n\uFEFF${second}\n`, summary: '1 passed', status: 'pass' },
    { name: 'internal trailing BOM', input: `${first}\uFEFF\n\n${second}`, summary: '1 passed', status: 'pass' },
    { name: 'BOM-only input', input: '\uFEFF\n \t\r\n\uFEFF', summary: 'no output', status: 'error' },
    { name: 'U0085 is not empty JavaScript whitespace', input: '\u0085', summary: '0 passed', status: 'pass' },
    { name: 'leading U0085 is not trimmed', input: `\u0085${first}`, summary: '0 passed', status: 'pass' },
    { name: 'trailing U0085 is not trimmed', input: `${first}\u0085\n`, summary: '0 passed', status: 'pass' },
    { name: 'ordinary JSONL whitespace', input: ` \t\r\n${first} \t\r\n\n \t${second}\r\n`, summary: '2 passed', status: 'pass' },
  ])('$name', async ({ name, input, summary, status }) => {
    const directory = path.join(temporary, name.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(directory);
    const ctx: RunContext = {
      command: 'go test -json', argv: ['go', 'test', '-json'], cwd: '/project', artifactPaths: [],
      stdoutPath: path.join(directory, 'stdout'), stderrPath: path.join(directory, 'stderr'),
      logPath: path.join(directory, 'combined'),
    };
    fs.writeFileSync(ctx.stdoutPath, input);
    fs.writeFileSync(ctx.stderrPath, '');
    fs.writeFileSync(ctx.logPath, input);
    const prior = JSON.parse(JSON.stringify(await legacy.parse(ctx)));
    expect(prior).toMatchObject({ summary, status });
    expect(await nativeParse('go-test-json', ctx)).toEqual(prior);
  });
});
