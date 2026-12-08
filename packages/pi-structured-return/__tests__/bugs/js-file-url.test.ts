import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RunContext } from '../../extensions/structured-return/types';
import legacyMocha from '../legacy-parsers/mocha-json';
import legacyAva from '../legacy-parsers/ava-text';
import { nativeParse } from '../native-parity-helper';

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-js-url-bug-'));
afterAll(() => fs.rmSync(temporary, { recursive: true, force: true }));

function context(name: string, output: string): RunContext {
  const directory = path.join(temporary, name);
  fs.mkdirSync(directory);
  const ctx: RunContext = {
    command: 'fixture', argv: [], cwd: '/project', artifactPaths: [],
    stdoutPath: path.join(directory, 'stdout'), stderrPath: path.join(directory, 'stderr'),
    logPath: path.join(directory, 'combined'),
  };
  fs.writeFileSync(ctx.stdoutPath, output);
  fs.writeFileSync(ctx.stderrPath, '');
  fs.writeFileSync(ctx.logPath, output);
  return ctx;
}

describe('SR-011 decodes local JavaScript file URLs before relativizing paths', () => {
  it.each(['foo.mjs', 'space%20name.mjs', 'caf%C3%A9.mjs'])('Mocha file URL %s', async (filename) => {
    const ctx = context(`mocha-${filename}`, JSON.stringify({
      stats: { passes: 0, failures: 1 },
      failures: [{
        fullTitle: 'fails', file: `/project/${filename}`,
        err: { message: 'bad', stack: `Error: bad\n    at Context.<anonymous> (file:///project/${filename}:5:3)` },
      }],
    }));
    const prior = {
      tool: 'mocha', status: 'fail', summary: '1 failed, 0 passed', logPath: ctx.logPath,
      failures: [{ id: 'fails', file: `file:/project/${filename}`, line: 5, message: 'bad' }],
    };
    expect(JSON.parse(JSON.stringify(await legacyMocha.parse(ctx)))).toEqual(prior);
    const parsed = await nativeParse('mocha-json', ctx);
    expect(parsed).toMatchObject({
      ...prior, failures: [{ id: 'fails', testId: 'fails', file: filename,
        origin: { file: decodeURIComponent(filename), line: 5 }, message: 'bad' }],
    });
    expect(parsed.failures![0].line).toBe(filename === decodeURIComponent(filename) ? 5 : undefined);
    expect(JSON.parse(parsed.failures![0].details!)).toEqual(JSON.parse(fs.readFileSync(ctx.stdoutPath, 'utf8')).failures[0].err);
  });

  it('AVA uses the same file URL stack handling', async () => {
    const ctx = context('ava', [
      '  ✘ [fail]: fails Error thrown in test',
      '  ─', '', '  fails', '', '  Error thrown in test:',
      "    message: 'bad',",
      '    at Context.<anonymous> (file:///project/foo.mjs:5:3)',
      '  ─', '  1 test failed',
    ].join('\n'));
    const prior = {
      tool: 'ava', status: 'fail', summary: '1 failed, 0 passed', logPath: ctx.logPath,
      failures: [{ id: 'fails', file: 'file:/project/foo.mjs', line: 5, message: 'bad' }],
    };
    expect(await legacyAva.parse(ctx)).toEqual(prior);
    expect(await nativeParse('ava-text', ctx)).toMatchObject({
      ...prior, failures: [{ id: 'fails', file: 'foo.mjs', line: 5,
        message: "Error thrown in test:\n    message: 'bad',\n    at Context.<anonymous> (file:///project/foo.mjs:5:3)" }],
    });
  });

  it('accepts localhost file URLs as local stack frames', async () => {
    const ctx = context('localhost', JSON.stringify({
      stats: { passes: 0, failures: 1 },
      failures: [{ fullTitle: 'fails', err: { message: 'bad', stack: 'Error: bad\n    at Context.<anonymous> (file://localhost/project/foo.mjs:5:3)' } }],
    }));
    const prior = {
      tool: 'mocha', status: 'fail', summary: '1 failed, 0 passed', logPath: ctx.logPath,
      failures: [{ id: 'fails', file: 'file:/localhost/project/foo.mjs', line: 5, message: 'bad' }],
    };
    expect(JSON.parse(JSON.stringify(await legacyMocha.parse(ctx)))).toEqual(prior);
    expect(await nativeParse('mocha-json', ctx)).toMatchObject({
      ...prior, failures: [{ id: 'fails', file: 'foo.mjs', line: 5, origin: { file: 'foo.mjs', line: 5 }, message: 'bad' }],
    });
  });

  it('skips remote file authorities instead of inventing a local source path', async () => {
    const ctx = context('remote-host', JSON.stringify({
      stats: { passes: 0, failures: 1 },
      failures: [{ fullTitle: 'fails', err: { message: 'bad', stack: [
        'Error: bad',
        '    at Context.<anonymous> (file://remote.example/project/foo.mjs:5:3)',
        '    at Context.<anonymous> (/project/local.mjs:8:3)',
      ].join('\n') } }],
    }));
    const prior = {
      tool: 'mocha', status: 'fail', summary: '1 failed, 0 passed', logPath: ctx.logPath,
      failures: [{ id: 'fails', file: 'file:/remote.example/project/foo.mjs', line: 5, message: 'bad' }],
    };
    expect(JSON.parse(JSON.stringify(await legacyMocha.parse(ctx)))).toEqual(prior);
    expect(await nativeParse('mocha-json', ctx)).toMatchObject({
      ...prior, failures: [{ id: 'fails', file: 'local.mjs', line: 8, origin: { file: 'local.mjs', line: 8 }, message: 'bad' }],
    });
  });
});
