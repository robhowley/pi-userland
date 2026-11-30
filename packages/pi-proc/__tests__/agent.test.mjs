import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { afterAll as after, test, vi } from 'vitest';
import { parseArgs } from '../node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-agent-'));
const cwd = join(root, 'project');
const project = join(cwd, '.pi', 'agents');
const user = join(root, 'home', '.pi', 'agent', 'agents');
mkdirSync(project, { recursive: true });
mkdirSync(user, { recursive: true });
vi.stubEnv('HOME', join(root, 'home'));
vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
vi.stubEnv('PI_PROC_HOME', join(root, 'state'));
const binary = join(root, 'fake-pi.cjs');
writeFileSync(
  binary,
  `#!/usr/bin/env node
const fs=require('node:fs');
const argv=process.argv.slice(2);
const index=argv.indexOf('--append-system-prompt');
const input=index<0?null:argv[index+1];
const instructions=input===null?null:fs.existsSync(input)?fs.readFileSync(input,'utf8'):input;
const stdin=fs.readFileSync(0,'utf8');
const delay=/SLEEP:(\\d+)/.exec(stdin);
if(process.env.PI_PROC_TEST_READY)fs.writeFileSync(process.env.PI_PROC_TEST_READY,String(process.pid));
if(delay)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Number(delay[1]));
console.log(JSON.stringify({argv,instructions,stdin}));
if(stdin.includes('FAIL'))process.exit(31);
`,
  { mode: 0o755 },
);
vi.stubEnv('PI_PROC_BIN', binary);
const { default: piProc } = await import('../extensions/proc/index.ts');
let runner, status;
const ctx = {
  cwd,
  hasUI: true,
  ui: {
    setStatus(_key, text) {
      status = text;
    },
  },
  sessionManager: {
    getSessionId() {
      return 'main-session';
    },
  },
};
piProc({
  registerMessageRenderer() {},
  on(event, callback) {
    if (event === 'session_start') callback(undefined, ctx);
  },
  registerTool(tool) {
    runner = tool;
  },
});
const call = async (params) => {
  const result = await runner.execute('test', params, new AbortController().signal, () => {}, ctx);
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};
const run = (params = {}) => call({ action: 'run', prompt: 'TASK', ...params });
const output = async (params = {}) => JSON.parse((await run(params)).result);
const option = (out, key) => {
  const index = out.argv.indexOf(key);
  return index === -1 ? undefined : out.argv[index + 1];
};
const expectError = async (params, pattern) => {
  await assert.rejects(run(params), pattern);
};
const writeAgent = (where, body) => writeFileSync(join(where, 'worker.md'), body);
const instructions = 'Read the subsystem and address review findings.';
const agent = `---\nmodel: file/model\ntools: [read, grep]\nthinking: high\n---\n${instructions}`;
after(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

test('wait rejects agent: it is run-only', async () => {
  await assert.rejects(
    call({ action: 'wait', runIds: ['none'], agent: 'worker' }),
    /agent is only supported for run/,
  );
});

test('no agent: original native Pi launch semantics', async () => {
  const result = await output();
  assert.equal(option(result, '--model'), undefined);
  assert.equal(option(result, '--tools'), undefined);
  assert.equal(option(result, '--append-system-prompt'), undefined);
  assert.equal(result.instructions, null);
});

test('prompts reach stdin literally, never the native attachment or flag parser', async () => {
  for (const prompt of [
    '@agent.md',
    '--model=not-an-option',
    '@missing\n--help\n  keep whitespace\n',
  ]) {
    const result = await run({ prompt });
    const out = JSON.parse(result.result);
    assert.equal(out.stdin, prompt);
    const parsed = parseArgs(out.argv);
    assert.deepEqual(parsed.fileArgs, []);
    assert.deepEqual(parsed.messages, []);
    const path = join(root, 'state', 'runs', result.runId, 'prompt.txt');
    assert.equal(readFileSync(path, 'utf8'), prompt);
  }
});

test('long equals arguments normalize into native Pi options, ordinary flags survive', async () => {
  const out = await output({
    args: [
      '--model=native/model:high',
      '--thinking=low',
      '--tools=read,grep',
      '--provider=example',
      '--api-key=a=b',
      '--no-extensions',
      '-ns',
    ],
  });
  const parsed = parseArgs(out.argv);
  assert.equal(parsed.model, 'native/model:high');
  assert.equal(parsed.thinking, 'low');
  assert.deepEqual(parsed.tools, ['read', 'grep']);
  assert.equal(parsed.provider, 'example');
  assert.equal(parsed.apiKey, 'a=b');
  assert.equal(parsed.noExtensions, true);
  assert.equal(parsed.noSkills, true);
  assert.equal(parsed.unknownFlags.size, 0);
  assert.deepEqual(parsed.diagnostics, []);
  await expectError({ args: ['--session=forbidden'] }, /Pi manages --session/);
  await expectError({ model: 'one', args: ['--model=two'] }, /Specify model or --model/);
});

test('project wins; missing project falls back to user', async () => {
  writeAgent(user, agent.replace('file/model', 'user/model'));
  assert.equal(option(await output({ agent: 'worker' }), '--model'), 'user/model');
  writeAgent(project, agent);
  const result = await output({ agent: 'worker' });
  assert.equal(option(result, '--model'), 'file/model');
  assert.equal(option(result, '--tools'), 'read,grep');
  assert.equal(option(result, '--thinking'), 'high');
  assert.equal(result.instructions, instructions);
});

test('invalid names and missing files report useful errors', async () => {
  await expectError(
    { agent: 'missing' },
    /not found[\s\S]*project.*missing\.md[\s\S]*agent\/agents\/missing\.md/,
  );
  for (const name of ['../escape', 'a/b', '..', 'foo.md', '/tmp/file', '', 'a b', 'a\\b']) {
    await expectError({ agent: name }, /Invalid agent name/);
  }
});

test('invalid project file never falls back; symlinks rejected', async () => {
  writeAgent(project, '---\nmodel: 42\n---\nBad');
  await expectError({ agent: 'worker' }, /Invalid agent file.*model must be/);
  writeAgent(project, '---\nmodel: [bad\n---\nBad');
  await expectError({ agent: 'worker' }, /Invalid agent file/);
  writeAgent(project, 'missing YAML');
  await expectError({ agent: 'worker' }, /frontmatter/);
  rmSync(join(project, 'worker.md'));
  symlinkSync(join(user, 'worker.md'), join(project, 'worker.md'));
  await expectError({ agent: 'worker' }, /expected a regular file/);
  rmSync(join(project, 'worker.md'));
  writeAgent(project, agent);
});

test('native arguments override file defaults, explicit model conflict rejected', async () => {
  let result = await output({ agent: 'worker', model: 'new/model:max' });
  assert.equal(option(result, '--model'), 'new/model:max');
  assert.equal(option(result, '--thinking'), undefined);
  result = await output({
    agent: 'worker',
    args: [
      '--model',
      'native/model:low',
      '--tools',
      'bash',
      '--thinking',
      'minimal',
      '--append-system-prompt',
      'explicit',
    ],
  });
  assert.equal(option(result, '--model'), 'native/model:low');
  assert.equal(option(result, '--tools'), 'bash');
  assert.equal(option(result, '--thinking'), 'minimal');
  assert.equal(result.instructions, 'explicit');
  result = await output({
    agent: 'worker',
    args: ['--model=native/model:high', '--no-tools', '--system-prompt', 'new'],
  });
  assert.equal(option(result, '--tools'), undefined);
  assert.equal(option(result, '--thinking'), undefined);
  assert.equal(result.instructions, null);
  await expectError(
    { agent: 'worker', model: 'new/model', args: ['--model', 'other/model'] },
    /Specify model or --model/,
  );
});

test.each([
  [['--exclude-tools', 'grep'], ['read', 'grep'], ['grep']],
  [
    ['-xt', 'read,grep'],
    ['read', 'grep'],
    ['read', 'grep'],
  ],
  [['--exclude-tools=grep', '--tools', 'read,find'], ['read', 'find'], ['grep']],
  [['--exclude-tools', 'grep', '--no-tools'], undefined, ['grep']],
])('tool exclusions preserve the selected tool list (%j)', async (args, tools, excluded) => {
  writeAgent(project, agent);
  const result = await output({ agent: 'worker', args });
  const parsed = parseArgs(result.argv);
  assert.deepEqual(parsed.tools, tools);
  assert.deepEqual(parsed.excludeTools, excluded);
});

test('sync, async, detached, wait, resume, UI and failures remain functional', async () => {
  const sync = await run({ agent: 'worker' });
  assert.equal(sync.status, 'completed');
  assert.equal(status, undefined);
  const asyncRun = await run({ agent: 'worker', mode: 'async', prompt: 'SLEEP:200' });
  assert.equal(asyncRun.status, 'running');
  assert.match(status, /1 running/);
  await expectError({ sessionId: asyncRun.sessionId }, /already running/);
  const pending = await call({ action: 'wait', runIds: [asyncRun.runId], timeoutMs: 0 });
  assert.equal(pending.timedOut, true);
  const done = await call({ action: 'wait', runIds: [asyncRun.runId], timeoutMs: 3000 });
  assert.equal(done.timedOut, false);
  assert.equal(done.runs[0].status, 'completed');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(status, undefined);
  const detached = await run({ agent: 'worker', mode: 'detached', prompt: 'SLEEP:200' });
  assert.match(status, /detached/);
  const finished = await call({ action: 'wait', runIds: [detached.runId], timeoutMs: 3000 });
  assert.equal(finished.runs[0].status, 'completed');
  const resumed = await output({ sessionId: detached.sessionId, agent: 'worker' });
  assert.equal(option(resumed, '--session'), detached.sessionId);
  const failed = await run({ agent: 'worker', prompt: 'FAIL' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 31);
});

test('parent exit stops async but not detached jobs', async () => {
  writeAgent(project, agent);
  const launch = (mode) => {
    const ready = join(root, `${mode}.ready`);
    const child = spawnSync(
      process.execPath,
      ['--experimental-strip-types', join(import.meta.dirname, 'launch-and-exit.mjs'), mode],
      {
        cwd,
        env: { ...process.env, PI_PROC_TEST_CWD: cwd, PI_PROC_TEST_READY: ready },
        encoding: 'utf8',
        timeout: 5000,
      },
    );
    assert.equal(child.status, 0, child.stderr);
    return { run: JSON.parse(child.stdout.trim()), pid: Number(readFileSync(ready, 'utf8')) };
  };
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  };
  const { run: asyncRun, pid } = launch('async');
  const stopped = Date.now() + 3000;
  while (alive(pid) && Date.now() < stopped)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(alive(pid), false);
  const asyncState = (await call({ action: 'wait', runIds: [asyncRun.runId], timeoutMs: 0 }))
    .runs[0];
  assert.equal(asyncState.status, 'failed');
  assert.match(asyncState.error, /Parent Pi process exited/);
  const { run: detached, pid: detachedPid } = launch('detached');
  assert.equal(alive(detachedPid), true);
  const directory = join(root, 'state', 'runs', detached.runId);
  const deadline = Date.now() + 3000;
  while (!existsSync(join(directory, 'exit')) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(readFileSync(join(directory, 'exit'), 'utf8'), '0');
  const result = JSON.parse(readFileSync(join(directory, 'stdout.log'), 'utf8'));
  assert.equal(result.instructions, instructions);
});
