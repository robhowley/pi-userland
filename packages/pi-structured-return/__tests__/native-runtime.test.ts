import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeExecutable, runNative } from '../extensions/structured-return/native';
import structuredReturn from '../extensions/structured-return/index';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';

vi.mock('../extensions/structured-return/storage/session-stats', () => ({
  appendRun: vi.fn(),
  readLifetimeStats: vi.fn(),
  formatStatsBlock: vi.fn(),
}));

const version = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function temporary() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-native-runtime-'));
  directories.push(dir);
  return dir;
}
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
const nodeCommand = (script: string) => `${quote(process.execPath)} -e ${quote(script)}`;
function tool() {
  let registered: {
    execute: (
      ...args: unknown[]
    ) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }>;
  };
  structuredReturn({
    registerCommand() {},
    registerTool(value: typeof registered) {
      registered = value;
    },
  } as unknown as ExtensionAPI);
  return registered!;
}
function context(cwd: string) {
  return { cwd, sessionManager: {}, ui: {} } as unknown as ExtensionContext;
}

it('preserves exact stdout/stderr bytes, split UTF-8, combined ordering and exit status', async () => {
  const cwd = temporary();
  const output = 'A€😀Z';
  const command = nodeCommand(
    `const b=Buffer.from(${JSON.stringify(output)}); process.stdout.write(b.subarray(0,2)); setTimeout(()=>{process.stdout.write(b.subarray(2));process.stderr.write('err');process.exitCode=7;},25);`,
  );
  const result = await runNative(command, cwd, cwd, 'unicode');
  expect(fs.readFileSync(result.stdoutPath)).toEqual(Buffer.from(output));
  expect(fs.readFileSync(result.stderrPath, 'utf8')).toBe('err');
  expect(fs.readFileSync(result.logPath, 'utf8')).toBe(output + '\nerr');
  expect(result.rawBytes).toBe(Buffer.byteLength(output) + 3);
  expect(result.exitCode).toBe(7);
});

it('preserves arbitrary non-UTF-8 log bytes', async () => {
  const cwd = temporary();
  const result = await runNative(
    nodeCommand('process.stdout.write(Buffer.from([0xff,0,0xfe]));'),
    cwd,
    cwd,
    'binary',
  );
  expect(fs.readFileSync(result.stdoutPath)).toEqual(Buffer.from([0xff, 0, 0xfe]));
  expect(result.rawBytes).toBe(3);
});

it('isolates four concurrent command captures and parser executions', async () => {
  const cwd = temporary();
  const calls = Array.from({ length: 4 }, (_, index) => {
    const output = JSON.stringify([
      {
        filePath: path.join(cwd, `f${index}.js`),
        messages: [{ line: index + 1, message: `error${index}`, ruleId: 'fixture' }],
      },
    ]);
    return tool().execute(
      'parallel',
      {
        command: nodeCommand(`process.stdout.write(${JSON.stringify(output)});`),
        parseAs: 'eslint-json',
      },
      undefined,
      undefined,
      context(cwd),
    );
  });
  const results = await Promise.all(calls);
  expect(new Set(results.map((r) => r.details.logPath)).size).toBe(4);
  for (const [index, result] of results.entries()) {
    expect(result.content[0].text).toContain(`f${index}.js:${index + 1}`);
    expect(result.content[0].text).toContain(`error${index}`);
  }
});

it('expands JUnit artifact globs after the command creates its reports', async () => {
  const cwd = temporary();
  const xml =
    '<testsuite tests="1" failures="1"><testcase name="test_total"><failure message="bad total"/></testcase></testsuite>';
  const command = nodeCommand(
    `const fs=require('node:fs');fs.mkdirSync('reports');fs.writeFileSync('reports/result.xml',${JSON.stringify(xml)});process.exitCode=1;`,
  );
  const result = await tool().execute(
    'junit',
    { command, parseAs: 'junit-xml', artifactPaths: ['reports/*.xml'] },
    undefined,
    undefined,
    context(cwd),
  );
  expect(result.details.parser).toBe('junit-xml');
  expect(result.content[0].text).toContain('1 failed, 0 passed');
  expect(result.content[0].text).toContain('bad total');
});

it.each([0, 7])(
  'unmatched exit %s preserves logs and only shows a tail on error',
  async (exitCode) => {
    const cwd = temporary();
    const command = `printf 'fallback-%s' output; exit ${exitCode}`;
    const result = await tool().execute(
      'fallback',
      { command },
      undefined,
      undefined,
      context(cwd),
    );
    expect(result.details).toMatchObject({ parser: 'tail-fallback', exitCode });
    expect(fs.readFileSync(String(result.details.logPath), 'utf8')).toBe('fallback-output');
    if (exitCode === 0) {
      expect(result.content[0].text).toBe(
        `${command} → cwd: ${fs.realpathSync.native(cwd)}\ncommand completed; no parser matched`,
      );
    } else {
      expect(result.content[0].text).toContain('no parser matched; returning tail + log path');
      expect(result.content[0].text).toContain(`log: ${result.details.logPath}`);
      expect(result.content[0].text).toContain('fallback-output');
    }
  },
);

it('keeps project-local JavaScript parser modules working with native capture', async () => {
  const cwd = temporary();
  fs.mkdirSync(path.join(cwd, '.pi/parsers'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, '.pi/structured-return.json'),
    JSON.stringify({
      parsers: [
        { id: 'fixture', match: { argvIncludes: ['custom-report'] }, module: 'parsers/custom.mjs' },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(cwd, '.pi/parsers/custom.mjs'),
    `import fs from 'node:fs'; export default {id:'custom-fixture',async parse(ctx){return {tool:'custom',status:'pass',summary:'custom: '+fs.readFileSync(ctx.stdoutPath,'utf8'),logPath:ctx.logPath};}};`,
  );
  const result = await tool().execute(
    'custom',
    { command: nodeCommand("process.stdout.write('hello')") + ' custom-report' },
    undefined,
    undefined,
    context(cwd),
  );
  expect(result.details.parser).toBe('custom-fixture');
  expect(result.content[0].text).toContain('custom: hello');
});

it('cancels a running process group and preserves partial logs', async () => {
  const cwd = temporary();
  const abort = new AbortController();
  const heartbeat = path.join(cwd, 'heartbeat');
  const command =
    'exec ' +
    nodeCommand(
      `const fs=require('node:fs');process.on('SIGTERM',()=>{});process.stdout.write('started\\n');setInterval(()=>fs.writeFileSync(${JSON.stringify(heartbeat)},String(Date.now())),10);`,
    );
  const running = runNative(command, cwd, cwd, 'cancel', abort.signal);
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(heartbeat) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(fs.existsSync(heartbeat)).toBe(true);
  abort.abort();
  const result = await running;
  expect(result.cancelled).toBe(true);
  expect(result.exitCode).toBe(130);
  expect(fs.readFileSync(result.logPath, 'utf8')).toContain('started');
  const stopped = fs.readFileSync(heartbeat, 'utf8');
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(fs.readFileSync(heartbeat, 'utf8')).toBe(stopped);
}, 5000);

it('cancels when the parent control pipe closes', async () => {
  const cwd = temporary();
  const helper = spawn(nativeExecutable(), [], { stdio: ['pipe', 'pipe', 'pipe'] });
  const messages: Record<string, unknown>[] = [];
  let buffered = '';
  const completed = new Promise<void>((resolve, reject) => {
    helper.on('error', reject);
    helper.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`helper exited ${code}`)),
    );
    helper.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buffered += chunk;
      let index: number;
      while ((index = buffered.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffered.slice(0, index));
        buffered = buffered.slice(index + 1);
        messages.push(message.result ?? message);
        if (message.event === 'started') helper.stdin.end();
      }
    });
  });
  helper.stdin.write(
    JSON.stringify({
      protocol: 1,
      version,
      op: 'run',
      command: nodeCommand('setInterval(()=>{},1000)'),
      cwd,
      runDir: cwd,
      runId: 'parent-exit',
    }) + '\n',
  );
  await completed;
  expect(messages.at(-1)).toMatchObject({ cancelled: true, exitCode: 130 });
}, 5000);

it('rejects cancellation before launch without starting the command', async () => {
  const cwd = temporary();
  const signal = AbortSignal.abort();
  await expect(
    runNative(
      nodeCommand("require('node:fs').writeFileSync('ran','yes')"),
      cwd,
      cwd,
      'never',
      signal,
    ),
  ).rejects.toThrow('cancelled');
  expect(fs.existsSync(path.join(cwd, 'ran'))).toBe(false);
});
