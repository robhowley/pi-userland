import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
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
  registerCommand() {},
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
const assertForwarded = (out, args) => {
  assert.ok(
    out.argv.some((_, index) => args.every((arg, offset) => out.argv[index + offset] === arg)),
    `Caller args changed: ${JSON.stringify({ args, argv: out.argv })}`,
  );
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
    const path = join(root, 'state', 'ledger', 'runs', result.runId, 'prompt.txt');
    assert.equal(readFileSync(path, 'utf8'), prompt);
  }
});

test('native separate-token options and ordinary flags survive unchanged', async () => {
  const args = [
    '--model',
    'native/model:high',
    '--thinking',
    'low',
    '--tools',
    'read,grep',
    '--provider',
    'example',
    '--api-key',
    'a=b',
    '--no-extensions',
    '-ns',
  ];
  const out = await output({ args });
  assertForwarded(out, args);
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
  await expectError({ args: ['--session', 'forbidden'] }, /Pi manages --session/);
  await expectError({ model: 'one', args: ['--model', 'two'] }, /Specify model or --model/);
});

test.each(['@note', '', 'a=b'])('native extension assignment preserves %j', async (value) => {
  const args = [`--custom=${value}`];
  const out = await output({ args });
  assertForwarded(out, args);
  const parsed = parseArgs(out.argv);
  assert.equal(parsed.unknownFlags.get('custom'), value);
  assert.deepEqual(parsed.fileArgs, []);
  assert.deepEqual(parsed.messages, []);
});

test('built-in equals spelling is not translated or treated as a model override', async () => {
  writeAgent(project, agent);
  const args = ['--model=extension-value'];
  const out = await output({ agent: 'worker', model: 'explicit/model', args });
  assertForwarded(out, args);
  const parsed = parseArgs(out.argv);
  assert.equal(parsed.model, 'explicit/model');
  assert.equal(parsed.unknownFlags.get('model'), 'extension-value');
  assert.deepEqual(parsed.fileArgs, []);
});

test.each([
  '--session=example',
  '--session',
  '--model',
  '--tools',
  '--thinking',
  '--system-prompt',
  '--',
])('append-system-prompt value stays literal: %s', async (value) => {
  writeAgent(project, agent);
  const args = ['--append-system-prompt', value];
  const result = await run({ agent: 'worker', model: 'explicit/model', args });
  const out = JSON.parse(result.result);
  assertForwarded(out, args);
  const parsed = parseArgs(out.argv);
  assert.equal(parsed.model, 'explicit/model');
  assert.deepEqual(parsed.tools, ['read', 'grep']);
  assert.equal(parsed.thinking, 'high');
  assert.equal(parsed.systemPrompt, undefined);
  assert.equal(parsed.session, undefined);
  assert.equal(parsed.sessionId, result.sessionId);
  assert.equal(parsed.print, true);
  assert.deepEqual(parsed.fileArgs, []);
  assert.deepEqual(parsed.appendSystemPrompt, [value]);
  assert.equal(out.instructions, value);
});

test.each(['--model', '--tools', '--thinking', '--system-prompt'])(
  'literal %s does not suppress agent defaults',
  async (value) => {
    writeAgent(project, agent);
    const args = ['--api-key', value];
    const out = await output({ agent: 'worker', args });
    assertForwarded(out, args);
    const parsed = parseArgs(out.argv);
    assert.equal(parsed.apiKey, value);
    assert.equal(parsed.model, 'file/model');
    assert.deepEqual(parsed.tools, ['read', 'grep']);
    assert.equal(parsed.thinking, 'high');
    assert.equal(out.instructions, instructions);
  },
);

test.each([
  ['--print'],
  ['-p'],
  ['--mode', 'json'],
  ['--session', 'other'],
  ['--session-id', 'other'],
  ['--no-session'],
  ['--continue'],
  ['-c'],
  ['--resume'],
  ['-r'],
  ['--fork', 'other'],
])('actual wrapper-owned option remains blocked: %j', async (...args) => {
  await expectError({ args }, /Pi manages/);
});

test('standalone -- preserves launch controls for fresh and resumed sessions', async () => {
  const args = ['--'];
  const fresh = await run({ args });
  const out = JSON.parse(fresh.result);
  assertForwarded(out, args);
  const parsed = parseArgs(out.argv);
  assert.equal(parsed.print, true);
  assert.equal(parsed.sessionId, fresh.sessionId);
  assert.equal(parsed.session, undefined);
  assert.deepEqual(parsed.messages, []);

  const resumed = await run({ sessionId: fresh.sessionId, args });
  const resumedOut = JSON.parse(resumed.result);
  assertForwarded(resumedOut, args);
  const resumedArgs = parseArgs(resumedOut.argv);
  assert.equal(resumedArgs.print, true);
  assert.equal(resumedArgs.session, fresh.sessionId);
  assert.equal(resumedArgs.sessionId, undefined);
  assert.deepEqual(resumedArgs.messages, []);
});

test('fork preserves the source and caller tokens without turning literal --fork into an option', async () => {
  const forkFrom = './sessions/source file.jsonl ';
  const args = ['--append-system-prompt', '--fork', '--', '--fork', 'literal'];
  const result = await run({ forkFrom, args });
  const { argv } = JSON.parse(result.result);
  assert.deepEqual(argv, [
    '--print',
    '--fork',
    forkFrom,
    '--session-id',
    result.sessionId,
    ...args,
  ]);
  const parsed = parseArgs(argv);
  assert.equal(parsed.fork, forkFrom);
  assert.equal(parsed.sessionId, result.sessionId);
  assert.equal(parsed.session, undefined);
  assert.deepEqual(parsed.appendSystemPrompt, ['--fork']);
  assert.deepEqual(parsed.messages, ['--fork', 'literal']);
});

test.each([
  ['--provider'],
  ['--append-system-prompt'],
  ['--model', 'native/model', '--api-key'],
  ['--session-dir'],
])('trailing value option cannot swallow launch controls: %j', async (...args) => {
  let result;
  try {
    result = await run({ args });
  } catch (error) {
    assert.match(error.message, /value|argument|requires|missing|incomplete|print|session/i);
    return;
  }
  const out = JSON.parse(result.result);
  assertForwarded(out, args);
  const parsed = parseArgs(out.argv);
  assert.equal(parsed.print, true);
  assert.equal(parsed.sessionId, result.sessionId);
  assert.equal(parsed.session, undefined);
  const resumed = await run({ sessionId: result.sessionId, args });
  const resumedArgs = parseArgs(JSON.parse(resumed.result).argv);
  assert.equal(resumedArgs.print, true);
  assert.equal(resumedArgs.session, resumed.sessionId);
  assert.equal(resumedArgs.sessionId, undefined);
});

test('project wins; missing project falls back to user', async () => {
  rmSync(join(project, 'worker.md'), { force: true });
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

test('invalid project file never falls back', async () => {
  writeAgent(project, '---\nmodel: 42\n---\nBad');
  await expectError({ agent: 'worker' }, /Invalid agent file.*model must be/);
  writeAgent(project, '---\nmodel: [bad\n---\nBad');
  await expectError({ agent: 'worker' }, /Invalid agent file/);
  writeAgent(project, 'missing YAML');
  await expectError({ agent: 'worker' }, /frontmatter/);
  writeAgent(project, agent);
});

test.each([
  ['project', 'relative'],
  ['project', 'absolute'],
  ['user', 'relative'],
  ['user', 'absolute'],
])(
  'agent Markdown symlinks load %s %s targets outside the agents directory',
  async (scope, kind) => {
    const name = `linked-${scope}-${kind}`;
    const directory = scope === 'project' ? project : user;
    const target = join(root, `${name}.md`);
    writeFileSync(target, agent);
    if (scope === 'project') {
      writeFileSync(join(user, `${name}.md`), agent.replace('file/model', 'user/model'));
    }
    symlinkSync(
      kind === 'relative' ? relative(directory, target) : target,
      join(directory, `${name}.md`),
    );
    const result = await output({ agent: name });
    assert.equal(option(result, '--model'), 'file/model');
    assert.equal(option(result, '--tools'), 'read,grep');
    assert.equal(option(result, '--thinking'), 'high');
    assert.equal(result.instructions, instructions);
    assert.equal(result.stdin, 'TASK');
  },
);

test.each([
  ['broken', /ENOENT/],
  ['directory', /expected a regular file/],
  ['malformed', /frontmatter/],
])('invalid project agent symlink never falls back: %s', async (kind, pattern) => {
  const name = `invalid-${kind}`;
  const target = join(root, `${name}.md`);
  if (kind === 'directory') mkdirSync(target);
  if (kind === 'malformed') writeFileSync(target, 'missing YAML');
  writeFileSync(join(user, `${name}.md`), agent.replace('file/model', 'user/model'));
  symlinkSync(target, join(project, `${name}.md`));
  await expectError(
    { agent: name },
    new RegExp(`Invalid agent file.*${name}\\.md.*${pattern.source}`),
  );
});

test.each(['project', 'user', 'broken project'])(
  'symlinked agents directory behavior is unchanged: %s',
  async (scope) => {
    const taskCwd = join(root, `directory-${scope}`);
    const profile = join(root, `profile-${scope}`);
    const shared = join(root, `shared-${scope}`);
    mkdirSync(join(taskCwd, '.pi'), { recursive: true });
    mkdirSync(profile);
    mkdirSync(shared);
    writeAgent(shared, agent);
    if (scope === 'user') {
      symlinkSync(shared, join(profile, 'agents'));
    } else {
      symlinkSync(
        scope === 'project' ? shared : join(root, 'missing-directory'),
        join(taskCwd, '.pi', 'agents'),
      );
      mkdirSync(join(profile, 'agents'));
      writeAgent(join(profile, 'agents'), agent.replace('file/model', 'user/model'));
    }
    vi.stubEnv('PI_CODING_AGENT_DIR', profile);
    try {
      const result = await output({ agent: 'worker', cwd: taskCwd });
      assert.equal(
        option(result, '--model'),
        scope === 'broken project' ? 'user/model' : 'file/model',
      );
      assert.equal(option(result, '--tools'), 'read,grep');
      assert.equal(option(result, '--thinking'), 'high');
      assert.equal(result.instructions, instructions);
    } finally {
      vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
    }
  },
);

test('native arguments override file defaults, explicit model conflict rejected', async () => {
  writeAgent(project, agent);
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
    args: ['--model', 'native/model:high', '--no-tools', '--system-prompt', 'new'],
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
  [['--exclude-tools', 'grep', '--tools', 'read,find'], ['read', 'find'], ['grep']],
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
  const resumed = await run({
    sessionId: detached.sessionId,
    agent: 'worker',
    args: ['--append-system-prompt', 'resumed instructions'],
  });
  const resumedArgs = parseArgs(JSON.parse(resumed.result).argv);
  assert.equal(resumedArgs.session, resumed.sessionId);
  assert.equal(resumedArgs.session, detached.sessionId);
  assert.equal(resumedArgs.sessionId, undefined);
  assert.equal(resumedArgs.print, true);
  assert.deepEqual(resumedArgs.appendSystemPrompt, ['resumed instructions']);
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
  const asyncState = (await call({ action: 'wait', runIds: [asyncRun.runId], timeoutMs: 3000 }))
    .runs[0];
  assert.equal(asyncState.status, 'failed');
  assert.match(asyncState.error, /Parent Pi process exited/);
  const { run: detached, pid: detachedPid } = launch('detached');
  assert.equal(alive(detachedPid), true);
  const directory = join(root, 'state', 'ledger', 'runs', detached.runId);
  const deadline = Date.now() + 3000;
  while (!existsSync(join(directory, 'exit')) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(readFileSync(join(directory, 'exit'), 'utf8'), '0');
  const result = JSON.parse(readFileSync(join(directory, 'stdout.log'), 'utf8'));
  assert.equal(result.instructions, instructions);
});
