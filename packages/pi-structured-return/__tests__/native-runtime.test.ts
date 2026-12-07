import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import { nativeExecutable, runNative } from '../extensions/structured-return/native';
import structuredReturn from '../extensions/structured-return/index';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';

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
    renderCall: (args: { command: string }) => { render: (width: number) => string[] };
    execute: (
      ...args: unknown[]
    ) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }>;
  };
  structuredReturn({
    registerTool(value: typeof registered) {
      registered = value;
    },
  } as unknown as ExtensionAPI);
  return registered!;
}
function context(cwd: string) {
  return { cwd } as unknown as ExtensionContext;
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
  expect(result.exitCode).toBe(7);
});

it('retains both complete live Node spec diagnostics from the published three-test fixture', async () => {
  const cwd = temporary();
  fs.copyFileSync(
    new URL('../benchmarks/test-runners/node-test/test_math.mjs', import.meta.url),
    path.join(cwd, 'test_math.mjs'),
  );
  const command = `${quote(process.execPath)} --test --test-reporter=spec test_math.mjs`;
  const result = await tool().execute(
    'guidance-node',
    { command, parseAs: 'node-test-text' },
    undefined,
    undefined,
    context(cwd),
  );
  expect(result.details).toMatchObject({
    exitCode: 1,
    parser: 'node-test-text',
    cancelled: false,
    terminationSignal: null,
  });
  const raw = fs.readFileSync(String(result.details.logPath), 'utf8');
  expect(raw).toMatch(/ℹ tests 3\nℹ suites 1\nℹ pass 1\nℹ fail 2\n/);
  // Compare each entire diagnostic body, including every frame and operand, to its
  // own returned identity/location. Do not reduce this to substring assertions.
  const failures = raw
    .split('✖ failing tests:\n\n')[1]
    .trimEnd()
    .split(/\n\ntest at /);
  expect(failures).toHaveLength(2);
  const bodies = failures.map((block) => block.slice(block.indexOf('  AssertionError')));
  expect(result.content[0].text).toBe(
    [
      `cwd: ${fs.realpathSync.native(cwd)}`,
      '2 failed, 1 passed',
      'exit: 1',
      '  test: "multiplies two numbers correctly"',
      '  test_math.mjs:9:3  message: detail lines 1-3  [ERR_ASSERTION]',
      '    origin: test_math.mjs:10',
      '  details:',
      ...bodies[0].split('\n').map((line) => `    ${line}`),
      '  test: "does not divide by zero"',
      '  test_math.mjs:13:3  message: detail lines 1-3  [ERR_ASSERTION]',
      '    origin: test_math.mjs:15',
      '  details:',
      ...bodies[1].split('\n').map((line) => `    ${line}`),
      `log: ${result.details.logPath}`,
    ].join('\n'),
  );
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

it('retains the full invocation in the call, runs once and returns only complete grouped diagnostics', async () => {
  const cwd = temporary();
  const file = 'directory/with/a/long/name/[x],🧪.js';
  const output = JSON.stringify([{ filePath: file, messages: [
    { line: 1, column: 3, severity: 2, ruleId: 'R1', message: 'first' },
    { line: 2, column: 7, severity: 1, ruleId: 'R2', message: 'second' },
  ] }]);
  const command = nodeCommand(
    `require('node:fs').appendFileSync('runs','1');process.stdout.write(${JSON.stringify(output)});process.exitCode=1;`,
  );
  const registered = tool();
  expect(registered.renderCall({ command }).render(10000).join('\n')).toContain(`structured_return ${command}`);
  const result = await registered.execute(
    'compact', { command, parseAs: 'eslint-json' }, undefined, undefined, context(cwd),
  );
  expect(fs.readFileSync(path.join(cwd, 'runs'), 'utf8')).toBe('1');
  expect(fs.readFileSync(String(result.details.logPath), 'utf8')).toBe(output);
  expect(result.details).toMatchObject({ exitCode: 1, parser: 'eslint-json', cancelled: false, terminationSignal: null });
  expect(result.content[0].text).toBe([
    `cwd: ${fs.realpathSync.native(cwd)}`, '2 lint errors', 'exit: 1',
    `  file: ${JSON.stringify(file)}`,
    '    1:3  first  [error]  [R1]',
    '    2:7  second  [warning]  [R2]',
    `log: ${result.details.logPath}`,
  ].join('\n'));
});

it('returns a complete multiline Cargo primary-message reference with unchanged native log bytes', async () => {
  const cwd = temporary();
  const output = fs.readFileSync(new URL('./fixtures/cargo-test/native-1.88.0.txt', import.meta.url), 'utf8');
  const command = nodeCommand(
    `require('node:fs').appendFileSync('runs','1');process.stdout.write(${JSON.stringify(output)});process.exitCode=101;`,
  );
  const result = await tool().execute(
    'cargo-reference', { command, parseAs: 'cargo-test' }, undefined, undefined, context(cwd),
  );
  expect(fs.readFileSync(path.join(cwd, 'runs'), 'utf8')).toBe('1');
  expect(fs.readFileSync(String(result.details.logPath), 'utf8')).toBe(output);
  expect(result.details).toMatchObject({ exitCode: 101, parser: 'cargo-test', cancelled: false, terminationSignal: null });
  expect(result.content[0].text).toBe([
    `cwd: ${fs.realpathSync.native(cwd)}`,
    '1 failed, 0 passed, 1 ignored', 'exit: 101',
    '  test: "multiline_values"', '  test id: "multiline_values"',
    '  src/lib.rs:4:5  message: detail lines 5-9', '  details:',
    '    before assertion', '      context', '    ',
    "    thread 'multiline_values' panicked at src/lib.rs:4:5:",
    '    assertion `left == right` failed: custom', '      detail',
    '      left: ["left\\nline2", "extra-left"]',
    '     right: ["right\\nline2", "extra-right"]',
    '    note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace',
    `log: ${result.details.logPath}`,
  ].join('\n'));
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
        `cwd: ${fs.realpathSync.native(cwd)}\ncommand completed; no parser matched`,
      );
    } else {
      expect(result.content[0].text).toContain('no parser matched; returning tail + log path');
      expect(result.content[0].text).toContain(`log: ${result.details.logPath}`);
      expect(result.content[0].text).toContain('fallback-output');
    }
  },
);

it.each(['module', 'built-in-id', 'remap', 'bad-json', 'invalid-regex', 'missing-module'])(
  'ignores %s configuration during registration and execution in either cwd',
  async (kind) => {
    const cwd = temporary();
    const other = temporary();
    const marker = path.join(cwd, 'imported');
    fs.mkdirSync(path.join(cwd, '.pi'));
    fs.writeFileSync(
      path.join(cwd, '.pi/custom.mjs'),
      `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)},'yes');throw new Error('must not import');`,
    );
    const registration = {
      id: kind === 'built-in-id' ? 'ruff-json' : 'fixture',
      match: { regex: kind === 'invalid-regex' ? '[' : '.' },
      ...(kind === 'remap'
        ? { parseAs: 'eslint-json' }
        : { module: kind === 'missing-module' ? 'missing.mjs' : 'custom.mjs' }),
    };
    fs.writeFileSync(
      path.join(cwd, '.pi/structured-return.json'),
      kind === 'bad-json' ? '{' : JSON.stringify({ parsers: [registration] }),
    );
    const registered = tool();
    expect(fs.existsSync(marker)).toBe(false);
    for (const executionCwd of [cwd, other]) {
      const result = await registered.execute(
        'inert-config',
        {
          command: nodeCommand("process.stdout.write('[]')") + ' ruff --output-format=json',
          cwd: executionCwd,
        },
        undefined,
        undefined,
        context(executionCwd === cwd ? other : cwd),
      );
      expect(result.details).toMatchObject({ parser: 'ruff-json', exitCode: 0, cancelled: false });
      expect(result.content[0].text).not.toContain('could not parse');
      expect(result.content[0].text).toContain(`cwd: ${fs.realpathSync.native(executionCwd)}`);
      expect(fs.readFileSync(String(result.details.logPath), 'utf8')).toBe('[]');
      expect(String(result.details.logPath)).toContain(fs.realpathSync.native(executionCwd));
      expect(fs.existsSync(marker)).toBe(false);
    }
    const explicit = await registered.execute(
      'explicit',
      { command: 'printf "[]"', parseAs: 'eslint-json', cwd },
      undefined,
      undefined,
      context(other),
    );
    expect(explicit.details.parser).toBe('eslint-json');
    expect(explicit.content[0].text).toContain('no lint errors');
    expect(fs.existsSync(marker)).toBe(false);
  },
);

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
  expect(result).toMatchObject({ exitCode: 137, terminationSignal: 9 });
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
  expect(messages.at(-1)).toMatchObject({ cancelled: true, exitCode: 143, terminationSignal: 15 });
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
