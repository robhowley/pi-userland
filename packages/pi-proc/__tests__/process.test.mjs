import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterAll, test, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-process-'));
const home = join(root, 'state');
const runs = join(home, 'runs');
const locks = join(home, 'locks');
mkdirSync(runs, { recursive: true });
mkdirSync(locks);
process.env.PI_PROC_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(root, 'profile');
const binary = join(root, 'fake-pi.cjs');
writeFileSync(
  binary,
  `#!/usr/bin/env node
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
if (stdin.startsWith('TERM_GATE:')) {
  const path = stdin.slice(10);
  process.on('SIGTERM', () => fs.writeFileSync(path + '.term', 'terminating'));
  fs.writeFileSync(path + '.ready', String(process.pid));
  setInterval(() => { if (fs.existsSync(path)) process.exit(0); }, 10);
} else if (stdin.startsWith('GATE:')) {
  const path = stdin.slice(5);
  while (!fs.existsSync(path)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
if (stdin.startsWith('BACKGROUND:')) {
  const [, code, path] = stdin.split(':');
  const child = require('node:child_process').spawn(process.execPath, ['-e', \`
    const fs = require('node:fs');
    const path = process.argv[1];
    fs.writeFileSync(path + '.ready', String(process.pid));
    setInterval(() => { if (fs.existsSync(path)) process.exit(0); }, 10);
  \`, path], { stdio: 'ignore' });
  child.unref();
  while (!fs.existsSync(path + '.ready')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  process.exitCode = Number(code);
}
if (stdin === 'LARGE_FAIL') {
  fs.writeFileSync(1, 'x'.repeat(32768) + 'OUT_END');
  fs.writeFileSync(2, 'y'.repeat(8192) + 'ERR_END');
  process.exit(31);
}
console.log(JSON.stringify({ stdin, argv: process.argv.slice(2), cwd: process.cwd() }));
`,
  { mode: 0o755 },
);
process.env.PI_PROC_BIN = binary;
const { default: piProc } = await import('../extensions/proc/index.ts');
let tool;
const hooks = new Map();
const notifications = [];
piProc({
  registerCommand() {},
  registerMessageRenderer() {},
  on: (event, callback) => hooks.set(event, callback),
  sendMessage(message, options) {
    for (const run of message.details.runs) {
      const saved = JSON.parse(readFileSync(join(runs, run.runId, 'status.json'), 'utf8'));
      assert.equal(saved.status, run.status);
      assert.ok(existsSync(run.logPath));
    }
    notifications.push({ message, options });
  },
  registerTool(value) {
    tool = value;
  },
});
const ctx = {
  cwd: root,
  hasUI: false,
  sessionManager: { getSessionId: () => 'process-tests' },
};
await hooks.get('session_start')({}, ctx);
const execute = (params, signal = new AbortController().signal) =>
  tool.execute('test', params, signal, () => {}, ctx);
const decode = (response) => {
  assert.notEqual(response.isError, true, response.content[0].text);
  const output = JSON.parse(response.content[0].text);
  assert.deepEqual(response.structuredContent, output);
  assert.ok(
    Value.Check(tool.outputSchema, output),
    JSON.stringify([...Value.Errors(tool.outputSchema, output)]),
  );
  return output;
};
const call = async (params) => decode(await execute(params));
const run = (params = {}) => call({ action: 'run', prompt: 'TASK', ...params });
const processes = new Set();
const gates = new Set();
const gate = () => {
  const path = join(root, randomUUID());
  gates.add(path);
  return path;
};
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

async function worker(ready, env = {}) {
  const child = fork(join(import.meta.dirname, 'process-child.mjs'), [], {
    cwd: root,
    env: { ...process.env, PI_PROC_TEST_CWD: root, PI_PROC_TEST_READY: ready, ...env },
    execArgv: ['--experimental-strip-types'],
    silent: true,
  });
  processes.add(child);
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.stdout.resume();
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  const message = () =>
    Promise.race([
      once(child, 'message').then(([value]) => value),
      exited.then((code) => {
        throw new Error(`Worker exited (${code}): ${stderr}`);
      }),
    ]);
  assert.equal(await message(), 'ready');
  return async (params) => {
    const response = message();
    child.send(params);
    const value = await response;
    assert.equal(await exited, 0, stderr);
    processes.delete(child);
    return value;
  };
}

function syntheticRun({ exit = false, sessionId = randomUUID() } = {}) {
  const runId = randomUUID();
  const dir = join(runs, runId);
  mkdirSync(dir);
  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({
      runId,
      sessionId,
      cwd: root,
      mode: 'detached',
      status: 'running',
      pid: process.pid,
      startedAt: new Date().toISOString(),
    }),
  );
  if (exit) writeFileSync(join(dir, 'exit'), '0');
  return { runId, dir, sessionId };
}

function savedSession(sessionDir, id) {
  const session = SessionManager.create(root, sessionDir, id ? { id } : undefined);
  writeFileSync(session.getSessionFile(), JSON.stringify(session.getHeader()) + '\n');
  return session;
}

function lockPath(sessionId) {
  return join(locks, createHash('sha256').update(`${root}\0${sessionId}`).digest('hex') + '.lock');
}

afterAll(async () => {
  vi.useRealTimers();
  await hooks.get('session_shutdown')({}, ctx);
  for (const path of gates) writeFileSync(path, 'release');
  for (const child of processes) child.kill();
  // Let released detached wrappers record completion before removing their files.
  await pause();
  rmSync(root, { force: true, recursive: true });
});

test('relative PI_PROC_HOME supports a different child cwd and later run access', async () => {
  const cwd = join(realpathSync(root), 'relative-home-child');
  mkdirSync(cwd);
  const env = { PI_PROC_HOME: 'state' };
  const send = await worker(undefined, env);
  const result = decode(await send({ action: 'run', prompt: 'RELATIVE_HOME', cwd }));
  assert.equal(result.status, 'completed');
  assert.equal(result.exitCode, 0);
  const output = JSON.parse(result.result);
  assert.equal(output.stdin, 'RELATIVE_HOME');
  assert.equal(output.cwd, cwd);
  const dir = join(realpathSync(runs), result.runId);
  assert.equal(result.logPath, join(dir, 'stdout.log'));
  assert.equal(readFileSync(join(dir, 'prompt.txt'), 'utf8'), 'RELATIVE_HOME');
  assert.equal(readFileSync(join(dir, 'exit'), 'utf8'), '0');
  assert.equal(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')).status, 'completed');
  const reader = await worker(undefined, env);
  const waited = decode(await reader({ action: 'wait', runIds: [result.runId], timeoutMs: 0 }));
  assert.equal(waited.runs[0].status, 'completed');
  assert.equal(waited.runs[0].exitCode, 0);
  assert.equal(waited.runs[0].result, result.result);
  assert.equal(waited.runs[0].logPath, result.logPath);
});

test.each(['TASK', 'LARGE_FAIL'])(
  'real sync %s retains JSON diagnostics and adds display-only log paths',
  async (prompt) => {
    const args = { action: 'run', prompt };
    const response = await execute(args);
    const completed = decode(response);
    const failed = prompt === 'LARGE_FAIL';
    const logs = {
      stdout: join(runs, completed.runId, 'stdout.log'),
      stderr: join(runs, completed.runId, 'stderr.log'),
    };
    assert.equal(completed.status, failed ? 'failed' : 'completed');
    assert.equal(completed.exitCode, failed ? 31 : 0);
    const waited = await call({ action: 'wait', runIds: [completed.runId] });
    assert.equal(
      response.content[0].text,
      JSON.stringify({ action: 'run', ...waited.runs[0] }),
      'Sync model JSON keeps the original wait result shape and key order',
    );
    assert.equal(completed.mode, undefined);
    assert.deepEqual(response.details, {
      promptPath: join(runs, completed.runId, 'prompt.txt'),
      logs,
    });
    assert.equal(readFileSync(response.details.promptPath, 'utf8'), args.prompt);
    const render = (value, expanded) =>
      tool
        .renderResult(
          value,
          { expanded, isPartial: false },
          { fg: (_color, text) => text },
          { args, isError: false },
        )
        .render(120)
        .join('\n');
    assert.equal(render(response, false), render({ ...response, details: undefined }, false));
    const expanded = render(response, true);
    const text = stripVTControlCharacters(expanded);
    assert.ok(text.indexOf('Files:') < text.indexOf('Output:'));
    assert.ok(text.includes(`  Exit code: ${completed.exitCode}`));
    for (const [label, path] of Object.entries({ prompt: response.details.promptPath, ...logs })) {
      assert.ok(existsSync(path));
      assert.ok(expanded.includes(pathToFileURL(path).href));
      assert.ok(expanded.includes(`\x1b[4m${label}\x1b[24m`));
    }
    if (failed) {
      assert.match(text, /✕ Failed · exit 31/);
      assert.match(text, /OUT_END/);
      assert.match(text, /Error:/);
      assert.match(text, /ERR_END/);
      assert.ok(completed.error.includes('ERR_END'));
    } else {
      assert.match(text, /✓ Completed/);
      assert.match(text, /TASK/);
    }
  },
);

test.each(['complete', 'abort', 'throw'])(
  'real sync publishes one display-only running snapshot before %s',
  async (outcome) => {
    const release = gate();
    const args = { action: 'run', prompt: `GATE:${release}` };
    const controller = new AbortController();
    const updates = [];
    const order = [];
    let response;
    try {
      response = await tool.execute(
        'preview',
        args,
        controller.signal,
        (update) => {
          updates.push(update);
          order.push('preview');
          if (outcome === 'abort') controller.abort();
          else writeFileSync(release, 'release');
          if (outcome === 'throw') throw new Error('UI failed');
        },
        ctx,
      );
      order.push('result');
      if (outcome === 'abort') {
        assert.equal(existsSync(release), false, 'Process gate remains closed after cancellation');
        assert.equal(decode(response).status, 'running');
      }
    } finally {
      writeFileSync(release, 'release');
    }
    assert.deepEqual(order, ['preview', 'result']);
    assert.equal(updates.length, 1);
    const [preview] = updates;
    assert.deepEqual(preview.content, []);
    const completed = decode(response);
    const { runId, sessionId } = completed;
    const logs = {
      stdout: join(runs, runId, 'stdout.log'),
      stderr: join(runs, runId, 'stderr.log'),
    };
    assert.deepEqual(preview.details, {
      runningPreview: { runId, sessionId, status: 'running' },
      promptPath: join(runs, runId, 'prompt.txt'),
      logs,
    });
    const render = (expanded, value = preview, isPartial = true) =>
      tool
        .renderResult(
          value,
          { expanded, isPartial },
          { fg: (_color, text) => text },
          { args, isError: false, executionStarted: true },
        )
        .render(120)
        .join('\n');
    assert.equal(render(false), '');
    const raw = render(true);
    assert.equal(
      stripVTControlCharacters(raw)
        .split('\n')
        .map((line) => line.trimEnd())
        .join('\n'),
      `  Run:     ${runId}\n  Session: ${sessionId}\n  Status:  running\n  Files:   prompt  stdout  stderr`,
    );
    for (const [label, path] of Object.entries({ prompt: response.details.promptPath, ...logs })) {
      assert.ok(raw.includes(pathToFileURL(path).href));
      assert.ok(raw.includes(`\x1b[4m${label}\x1b[24m`));
    }
    if (outcome === 'abort') {
      const final = render(true, response, false);
      const text = stripVTControlCharacters(final);
      assert.match(text, /^Still running · /);
      assert.match(text, /Status:\s+running/);
      assert.doesNotMatch(text, /Completed|Failed|Exit code:|Status:\s+(?:completed|failed)/);
      const links = [
        ...final.matchAll(
          /\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)\x1b\[4m(prompt|stdout|stderr)\x1b\[24m\x1b\]8;;(?:\x07|\x1b\\)/g,
        ),
      ];
      assert.deepEqual(
        links.map(([, url, label]) => [label, url]),
        Object.entries({ prompt: response.details.promptPath, ...logs }).map(([label, path]) => [
          label,
          pathToFileURL(path).href,
        ]),
      );
      assert.equal(
        render(false, response, false).trimEnd(),
        `Still running · ${runId.slice(0, 8)}`,
      );
    }
    assert.equal(completed.status, outcome === 'abort' ? 'running' : 'completed');
    assert.equal(completed.mode, undefined);
    assert.deepEqual(response.details, {
      promptPath: join(runs, completed.runId, 'prompt.txt'),
      logs,
    });
    assert.equal(readFileSync(response.details.promptPath, 'utf8'), args.prompt);
    assert.equal(notifications.length, 0);
    const final = await call({ action: 'wait', runIds: [runId] });
    assert.equal(final.runs[0].status, 'completed');
  },
);

test('aborted sync returns a starting status if the final read sees that persisted status', async () => {
  const release = gate();
  const controller = new AbortController();
  try {
    const response = await tool.execute(
      'reread-starting',
      { action: 'run', prompt: `GATE:${release}` },
      controller.signal,
      ({ details: { runningPreview } }) => {
        controller.abort();
        const path = join(runs, runningPreview.runId, 'status.json');
        const state = JSON.parse(readFileSync(path, 'utf8'));
        writeFileSync(path, JSON.stringify({ ...state, status: 'starting' }));
      },
      ctx,
    );
    const output = decode(response);
    const { runId, sessionId } = output;
    assert.deepEqual(output, { action: 'run', runId, sessionId, status: 'starting' });
    writeFileSync(release, 'release');
    await call({ action: 'wait', runIds: [runId] });
  } finally {
    writeFileSync(release, 'release');
    controller.abort();
  }
});

test('real wait snapshots link the exact written prompt without adding model fields', async () => {
  const release = gate();
  const prompt = `GATE:${release}`;
  const launchedResponse = await execute({ action: 'run', mode: 'async', prompt });
  const launched = decode(launchedResponse);
  const promptPath = join(runs, launched.runId, 'prompt.txt');
  const updates = [];
  let response;
  try {
    response = await tool.execute(
      'wait-links',
      { action: 'wait', runIds: [launched.runId] },
      new AbortController().signal,
      (update) => {
        updates.push(update);
        writeFileSync(release, 'release');
      },
      ctx,
    );
  } finally {
    writeFileSync(release, 'release');
  }
  assert.ok(updates.length > 0);
  assert.ok(updates.every((update) => update.content.length === 0));
  for (const update of updates) {
    assert.equal(update.details.waitPreview[0].promptPath, promptPath);
    assert.equal(readFileSync(update.details.waitPreview[0].promptPath, 'utf8'), prompt);
  }
  const [row] = response.details.waitPreview;
  assert.equal(row.promptPath, promptPath);
  assert.equal(readFileSync(row.promptPath, 'utf8'), prompt);
  const output = decode(response);
  assert.equal(output.runs[0].status, 'completed');
  assert.equal(
    response.content[0].text,
    JSON.stringify(await call({ action: 'wait', runIds: [launched.runId], timeoutMs: 0 })),
  );
  assert.ok(!response.content[0].text.includes('promptPath'));
  for (const snapshot of [updates[0], response]) {
    const raw = tool
      .renderResult(
        snapshot,
        { expanded: true, isPartial: snapshot !== response },
        { fg: (_color, text) => text },
        { args: { action: 'wait' } },
      )
      .render(120)
      .join('\n');
    assert.ok(raw.includes(pathToFileURL(promptPath).href));
    assert.match(stripVTControlCharacters(raw), /prompt  stdout  stderr/);
  }
});

test('wait without a written prompt keeps log metadata but invents no prompt link', async () => {
  const { runId } = syntheticRun();
  const response = await execute({ action: 'wait', runIds: [runId], timeoutMs: 0 });
  const [row] = response.details.waitPreview;
  assert.equal(row.promptPath, undefined);
  assert.equal(existsSync(join(runs, runId, 'prompt.txt')), false);
  const raw = tool
    .renderResult(
      response,
      { expanded: true, isPartial: false },
      { fg: (_color, text) => text },
      { args: { action: 'wait' } },
    )
    .render(120)
    .join('\n');
  assert.ok(!raw.includes('\x1b[4mprompt'));
  assert.ok(raw.includes(pathToFileURL(join(runs, runId, 'stdout.log')).href));
});

test('real async exits persist and notify without wait, including failure diagnostics', async () => {
  for (const prompt of ['TASK', 'LARGE_FAIL']) {
    const before = notifications.length;
    const args = { action: 'run', mode: 'async', prompt };
    const response = await execute(args);
    const launched = decode(response);
    assert.deepEqual(launched, {
      action: 'run',
      runId: launched.runId,
      sessionId: launched.sessionId,
      status: 'running',
      mode: 'async',
    });
    assert.equal(response.content[0].text, JSON.stringify(launched));
    const logs = {
      stdout: join(runs, launched.runId, 'stdout.log'),
      stderr: join(runs, launched.runId, 'stderr.log'),
    };
    assert.deepEqual(response.details, {
      promptPath: join(runs, launched.runId, 'prompt.txt'),
      logs,
    });
    assert.equal(readFileSync(response.details.promptPath, 'utf8'), args.prompt);
    const render = (expanded) =>
      tool
        .renderResult(
          response,
          { expanded, isPartial: false },
          { fg: (_color, text) => text },
          {
            args,
            isError: false,
          },
        )
        .render(120)
        .join('\n');
    const expanded = render(true);
    assert.equal(
      stripVTControlCharacters(expanded)
        .split('\n')
        .map((line) => line.trimEnd())
        .join('\n'),
      `↗ Launched · ${launched.runId.slice(0, 8)}\n  Run:     ${launched.runId}\n  Session: ${launched.sessionId}\n  Status:  running\n  Files:   prompt  stdout  stderr\n  /proc ${launched.runId}`,
    );
    for (const [label, path] of Object.entries({ prompt: response.details.promptPath, ...logs })) {
      assert.ok(expanded.includes(pathToFileURL(path).href));
      assert.ok(expanded.includes(`\x1b[4m${label}\x1b[24m`));
    }
    assert.equal(render(false), `↗ Launched · ${launched.runId.slice(0, 8)}`);
    assert.equal(notifications.length, before);
    const deadline = Date.now() + 3000;
    while (notifications.length === before && Date.now() < deadline) await pause();
    assert.equal(notifications.length, before + 1);
    const { message, options } = notifications.at(-1);
    assert.deepEqual(options, { deliverAs: 'followUp', triggerTurn: true });
    const notice = message.details.runs[0];
    assert.equal(notice.runId, launched.runId);
    assert.equal(notice.status, prompt === 'TASK' ? 'completed' : 'failed');
    if (prompt === 'LARGE_FAIL') {
      assert.equal(notice.exitCode, 31);
      assert.match(notice.summary, /y/);
    }
    const full = await call({ action: 'wait', runIds: [launched.runId] });
    assert.equal(full.runs[0].status, notice.status);
    assert.equal(notifications.length, before + 1);
  }
});

test('real timeout and cancellation stop waiting, not the child or eventual notification', async () => {
  const before = notifications.length;
  const release = gate();
  const launched = await run({ mode: 'async', prompt: `GATE:${release}` });
  const timed = await call({ action: 'wait', runIds: [launched.runId], timeoutMs: 10 });
  assert.equal(timed.timedOut, true);
  const controller = new AbortController();
  const waiting = execute({ action: 'wait', runIds: [launched.runId] }, controller.signal);
  controller.abort();
  assert.equal(decode(await waiting).runs[0].status, 'running');
  writeFileSync(release, 'release');
  const deadline = Date.now() + 3000;
  while (notifications.length === before && Date.now() < deadline) await pause();
  assert.equal(notifications.length, before + 1);
  assert.equal(notifications.at(-1).message.details.runs[0].runId, launched.runId);
});

test('pre-aborted and blank-session runs create no run and spawn nothing', async () => {
  const before = readdirSync(runs);
  const signal = AbortSignal.abort();
  const response = await execute({ action: 'run', prompt: 'TASK' }, signal);
  assert.equal(response.isError, true);
  assert.equal(response.content[0].text, 'pi_process: Run aborted before launch');
  for (const sessionId of ['', ' \n\t']) {
    const invalid = await execute({ action: 'run', prompt: 'TASK', sessionId });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.content[0].text, 'pi_process: sessionId cannot be empty');
  }
  assert.deepEqual(readdirSync(runs), before);
});

test.each([false, true])(
  'result retrieval errors retain stored IDs (resumed: %s)',
  async (resumed) => {
    const sessionId = resumed ? savedSession().getSessionId() : undefined;
    const release = gate();
    const before = new Set(readdirSync(runs));
    const pending = execute({ action: 'run', prompt: `TERM_GATE:${release}`, sessionId });
    const deadline = Date.now() + 3000;
    while (!existsSync(`${release}.ready`) && Date.now() < deadline) await pause();
    assert.ok(existsSync(`${release}.ready`), 'Pi child started');
    const added = readdirSync(runs).filter((id) => !before.has(id));
    assert.equal(added.length, 1);
    const dir = join(runs, added[0]);
    const state = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
    if (resumed) assert.equal(state.sessionId, sessionId);
    const stdout = join(dir, 'stdout.log');
    rmSync(stdout);
    mkdirSync(stdout);
    writeFileSync(release, 'release');
    try {
      const response = await pending;
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /^pi_process: EISDIR: .*read/);
      assert.ok(
        response.content[0].text.endsWith(`\nrunId: ${state.runId}\nsessionId: ${state.sessionId}`),
      );
      assert.doesNotMatch(response.content[0].text, /status:/);
      assert.equal(readFileSync(lockPath(state.sessionId), 'utf8'), state.runId);
    } finally {
      rmSync(stdout, { recursive: true });
      writeFileSync(stdout, '');
    }
    const recovered = await call({ action: 'wait', runIds: [state.runId] });
    assert.equal(recovered.runs[0].runId, state.runId);
    assert.equal(recovered.runs[0].sessionId, state.sessionId);
    assert.equal(recovered.runs[0].status, 'completed');
  },
);

test('output tails are bounded while full logs and private prompt remain on disk', async () => {
  const result = await run({ prompt: 'LARGE_FAIL' });
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 31);
  assert.match(result.result, /^\[truncated; see log\]\n/);
  assert.match(result.result, /OUT_END$/);
  assert.ok(Buffer.byteLength(result.result) <= 24 * 1024 + 21);
  assert.match(result.error, /^\[truncated; see log\]\n/);
  assert.match(result.error, /ERR_END$/);
  assert.ok(Buffer.byteLength(result.error) <= 4096 + 21);
  assert.ok(statSync(result.logPath).size > 24 * 1024);
  assert.equal(statSync(join(runs, result.runId, 'prompt.txt')).mode & 0o777, 0o600);
});

test('filesystem wait rejects I/O errors and releases its watcher and abort listener', async () => {
  const state = syntheticRun();
  const signal = new AbortController().signal;
  const resources = () =>
    process.getActiveResourcesInfo().filter((type) => type === 'FSEventWrap').length;
  const before = resources();
  const pending = execute({ action: 'wait', runIds: [state.runId], timeoutMs: 2000 }, signal);
  assert.equal(getEventListeners(signal, 'abort').length, 1);
  rmSync(join(state.dir, 'status.json'));
  writeFileSync(join(state.dir, 'exit'), '0');
  const response = await pending;
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /ENOENT/);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  await pause();
  assert.equal(resources(), before);
  rmSync(state.dir, { recursive: true });
});

test('polling wait rejects I/O errors and clears timers and abort listeners', async () => {
  const state = syntheticRun();
  const signal = new AbortController().signal;
  vi.useFakeTimers();
  try {
    const pending = execute({ action: 'wait', runIds: [state.runId] }, signal);
    rmSync(join(state.dir, 'status.json'));
    await vi.advanceTimersByTimeAsync(5000);
    const response = await pending;
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /ENOENT/);
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
  } finally {
    vi.useRealTimers();
    rmSync(state.dir, { recursive: true });
  }
});

test('admission reclaims historical pointers but preserves history and skips it on later sweeps', async () => {
  const session = savedSession();
  const transcript = session.getSessionFile();
  const source = readFileSync(transcript, 'utf8');
  const history = [
    syntheticRun({ exit: true, sessionId: session.getSessionId() }),
    syntheticRun({ exit: true }),
    syntheticRun(),
  ];
  const completed = join(history[0].dir, 'status.json');
  writeFileSync(
    completed,
    JSON.stringify({
      ...JSON.parse(readFileSync(completed, 'utf8')),
      status: 'completed',
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    }),
  );
  writeFileSync(join(history[1].dir, 'exit'), '31');
  const dead = join(history[2].dir, 'status.json');
  writeFileSync(
    dead,
    JSON.stringify({
      ...JSON.parse(readFileSync(dead, 'utf8')),
      status: 'starting',
      pid: undefined,
      startedAt: '2000-01-01T00:00:00.000Z',
    }),
  );
  const absent = lockPath(randomUUID());
  writeFileSync(absent, randomUUID());
  const missing = join(locks, 'missing.lock');
  symlinkSync(join(root, 'absent-pointer-target'), missing);
  for (const state of history) {
    writeFileSync(lockPath(state.sessionId), state.runId);
    for (const file of ['prompt.txt', 'stdout.log', 'stderr.log', 'final.json'])
      writeFileSync(join(state.dir, file), `${state.runId}:${file}`);
  }
  try {
    await run();
    for (const state of history) {
      assert.ok(!existsSync(lockPath(state.sessionId)), 'historical pointer was reclaimed');
      for (const file of ['prompt.txt', 'stdout.log', 'stderr.log', 'final.json'])
        assert.equal(readFileSync(join(state.dir, file), 'utf8'), `${state.runId}:${file}`);
    }
    assert.ok(!readdirSync(locks).includes('missing.lock'));
    assert.ok(!existsSync(absent));
    const waited = await call({ action: 'wait', runIds: history.map((state) => state.runId) });
    assert.deepEqual(
      waited.runs.map((state) => state.status),
      ['completed', 'failed', 'failed'],
    );
    assert.deepEqual(
      waited.runs.map((state) => state.exitCode),
      [0, 31, null],
    );
    const statuses = history.map((state) => readFileSync(join(state.dir, 'status.json'), 'utf8'));
    try {
      // Any historical status read would now fail admission, not merely cost more time.
      for (const state of history) writeFileSync(join(state.dir, 'status.json'), '{');
      await run();
    } finally {
      history.forEach((state, index) =>
        writeFileSync(join(state.dir, 'status.json'), statuses[index]),
      );
    }
    const resumed = await run({ sessionId: session.getSessionId() });
    assert.equal(resumed.status, 'completed');
    assert.ok(JSON.parse(resumed.result).argv.includes(session.getSessionId()));
    assert.equal(readFileSync(transcript, 'utf8'), source);
  } finally {
    rmSync(absent, { force: true });
    rmSync(missing, { force: true });
    for (const state of history) rmSync(lockPath(state.sessionId), { force: true });
  }
});

test('admission retains startup-grace and live pointers', async () => {
  const live = syntheticRun();
  const starting = syntheticRun();
  const status = join(starting.dir, 'status.json');
  writeFileSync(
    status,
    JSON.stringify({
      ...JSON.parse(readFileSync(status, 'utf8')),
      status: 'starting',
      pid: undefined,
    }),
  );
  for (const state of [live, starting]) writeFileSync(lockPath(state.sessionId), state.runId);
  try {
    await run();
    for (const state of [live, starting])
      assert.equal(readFileSync(lockPath(state.sessionId), 'utf8'), state.runId);
    assert.equal(JSON.parse(readFileSync(status, 'utf8')).status, 'starting');
  } finally {
    for (const state of [live, starting]) {
      rmSync(lockPath(state.sessionId), { force: true });
      rmSync(state.dir, { recursive: true });
    }
  }
});

test('concurrent processes replace a terminal session pointer once, then wait and resume', async () => {
  const sessionId = randomUUID();
  const first = await run({ sessionId });
  assert.equal(first.status, 'completed');
  const pointer = lockPath(sessionId);
  assert.equal(readFileSync(pointer, 'utf8'), first.runId);
  const release = gate();
  const workers = await Promise.all(Array.from({ length: 4 }, () => worker()));
  const responses = await Promise.all(
    workers.map((send) =>
      send({ action: 'run', prompt: `GATE:${release}`, sessionId, mode: 'detached' }),
    ),
  );
  const accepted = responses.filter((response) => !response.isError);
  assert.equal(accepted.length, 1);
  for (const response of responses.filter((response) => response.isError))
    assert.match(response.content[0].text, /already running/);
  const active = decode(accepted[0]);
  assert.equal(readFileSync(pointer, 'utf8'), active.runId);
  const historical = await call({ action: 'wait', runIds: [first.runId], timeoutMs: 0 });
  assert.equal(historical.runs[0].status, 'completed');
  assert.equal(readFileSync(pointer, 'utf8'), active.runId);
  const timed = await call({ action: 'wait', runIds: [active.runId], timeoutMs: 30 });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.runs[0].status, 'running');
  const pending = call({ action: 'wait', runIds: [active.runId], timeoutMs: 3000 });
  writeFileSync(release, 'release');
  const completed = await pending;
  assert.equal(completed.timedOut, false);
  assert.equal(completed.runs[0].status, 'completed');
  assert.equal(readFileSync(pointer, 'utf8'), active.runId);
  const resumed = await run({ sessionId });
  assert.equal(resumed.status, 'completed');
  const argv = JSON.parse(resumed.result).argv;
  assert.equal(argv[argv.indexOf('--session') + 1], sessionId);
  assert.equal(readFileSync(pointer, 'utf8'), resumed.runId);
  assert.equal(statSync(join(home, 'admission.sqlite')).mode & 0o777, 0o600);
}, 20000);

// Give each cold worker startup its own test budget, retaining the full alias matrix.
test.each(['id', 'file', 'relative file', 'prefix', 'link', 'relative link', 'file URL'])(
  'native %s excludes all session aliases without changing stored pointers',
  async (selector) => {
    const session = savedSession();
    const id = session.getSessionId();
    const file = session.getSessionFile();
    const source = readFileSync(file, 'utf8');
    const link = join(root, `${id}-link.jsonl`);
    symlinkSync(file, link);
    const aliases = {
      id,
      file,
      'relative file': relative(root, file),
      prefix: id.slice(0, 8),
      link,
      'relative link': relative(root, link),
      'file URL': pathToFileURL(file).href,
    };
    const sessionId = aliases[selector];
    const release = gate();
    const send = await worker();
    const first = decode(
      await send({ action: 'run', prompt: `GATE:${release}`, sessionId, mode: 'detached' }),
    );
    try {
      for (const alias of Object.values(aliases)) {
        const response = await execute({ action: 'run', prompt: 'TASK', sessionId: alias });
        assert.equal(
          response.isError,
          true,
          `accepted ${alias} while ${sessionId} owns the session`,
        );
        assert.match(response.content[0].text, /already running/);
        assert.doesNotMatch(response.content[0].text, /runId:|sessionId:/);
      }
      const otherCwd = await execute({ action: 'run', prompt: 'TASK', sessionId: file, cwd: '..' });
      assert.equal(otherCwd.isError, true);
      assert.match(otherCwd.content[0].text, /already running/);
    } finally {
      writeFileSync(release, 'release');
      await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
    }
    assert.equal(readFileSync(file, 'utf8'), source);
  },
);

test.each(['cli', 'env', 'settings'])(
  '%s session storage resolves ID/path aliases using native precedence',
  async (option) => {
    const sessionDir = join(root, `sessions-${option}`);
    const session = savedSession(sessionDir);
    const settings = join(root, '.pi', 'settings.json');
    mkdirSync(join(root, '.pi'), { recursive: true });
    writeFileSync(
      settings,
      JSON.stringify({
        sessionDir:
          option === 'settings' ? relative(root, sessionDir) : join(root, 'unused-settings'),
      }),
    );
    const previous = process.env.PI_CODING_AGENT_SESSION_DIR;
    if (option !== 'settings')
      process.env.PI_CODING_AGENT_SESSION_DIR =
        option === 'env' ? relative(root, sessionDir) : join(root, 'unused-env');
    else delete process.env.PI_CODING_AGENT_SESSION_DIR;
    const args = option === 'cli' ? ['--session-dir', relative(root, sessionDir)] : [];
    const release = gate();
    let first;
    try {
      const send = await worker();
      first = decode(
        await send({
          action: 'run',
          prompt: `GATE:${release}`,
          sessionId: session.getSessionId().slice(0, 8),
          mode: 'detached',
          args,
        }),
      );
      const response = await execute({
        action: 'run',
        prompt: 'TASK',
        sessionId: session.getSessionFile(),
        args,
      });
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /already running/);
    } finally {
      writeFileSync(release, 'release');
      if (first) await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
      rmSync(settings);
      if (previous === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previous;
    }
  },
);

test('path-based admission reads only the header of a large saved transcript', async () => {
  const session = savedSession();
  const file = session.getSessionFile();
  // Sparse, larger than readFileSync can load. Native discovery only needs the header.
  truncateSync(file, 3 * 1024 ** 3);
  const release = gate();
  const send = await worker();
  const first = decode(
    await send({ action: 'run', prompt: `GATE:${release}`, sessionId: file, mode: 'detached' }),
  );
  try {
    const response = await execute({
      action: 'run',
      prompt: 'TASK',
      sessionId: session.getSessionId(),
    });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /already running/);
  } finally {
    writeFileSync(release, 'release');
    await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
    rmSync(file);
  }
});

test.each(['prefix', 'utf8', 'no-newline', 'limit-eof', 'limit-newline', 'empty'])(
  'path admission preserves native header handling (%s)',
  async (variant) => {
    const session = savedSession();
    const file = session.getSessionFile();
    const header = JSON.stringify({ ...session.getHeader(), note: '🦉'.repeat(4096) });
    const source = {
      prefix: `\nmalformed JSON\nnull\nfalse\n0\n${header}\n`,
      utf8: `${header}\n`,
      'no-newline': header,
      'limit-eof': ' '.repeat(1024 ** 2 - Buffer.byteLength(header)) + header,
      'limit-newline': ' '.repeat(1024 ** 2 - Buffer.byteLength(header) - 1) + header + '\n',
      empty: '',
    }[variant];
    writeFileSync(file, source);
    const state = syntheticRun({ sessionId: file });
    const pointer = lockPath(file);
    writeFileSync(pointer, state.runId);
    try {
      const response = await execute({ action: 'run', prompt: 'TASK', sessionId: file });
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /already running/);
      assert.equal(readFileSync(file, 'utf8'), source);
    } finally {
      rmSync(pointer);
      rmSync(state.dir, { recursive: true });
      rmSync(file);
    }
  },
);

test.each([
  ['oversized', ' '.repeat(1024 ** 2 + 1), /Session header exceeds/],
  ['non-header', '{"type":"message","id":"wrong"}\n', /Invalid session file/],
  ['invalid ID', '{"type":"session","id":42}\n', /Invalid session file/],
])('path admission fails closed on an %s header', async (_name, source, pattern) => {
  const session = savedSession();
  const file = session.getSessionFile();
  writeFileSync(file, source + JSON.stringify(session.getHeader()) + '\n');
  const state = syntheticRun({ sessionId: file });
  const pointer = lockPath(file);
  writeFileSync(pointer, state.runId);
  try {
    const response = await execute({ action: 'run', prompt: 'TASK', sessionId: file });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, pattern);
    assert.equal(readFileSync(pointer, 'utf8'), state.runId);
  } finally {
    rmSync(pointer);
    rmSync(state.dir, { recursive: true });
    rmSync(file);
  }
});

test('an active prefix cannot resolve through a different caller storage directory', async () => {
  const session = savedSession(join(root, 'custom-prefix-sessions'));
  const prefix = session.getSessionId().slice(0, 8);
  savedSession(undefined, prefix + randomUUID().slice(8));
  const release = gate();
  const send = await worker();
  const first = decode(
    await send({
      action: 'run',
      prompt: `GATE:${release}`,
      mode: 'detached',
      sessionId: prefix,
      args: ['--session-dir', session.getSessionDir()],
    }),
  );
  try {
    const response = await execute({
      action: 'run',
      prompt: 'TASK',
      sessionId: session.getSessionFile(),
    });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /already running/);
  } finally {
    writeFileSync(release, 'release');
    await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
  }
});

test('fresh-run exclusion survives native session file creation', async () => {
  const release = gate();
  const send = await worker();
  const first = decode(await send({ action: 'run', prompt: `GATE:${release}`, mode: 'detached' }));
  try {
    for (const byPath of [false, true]) {
      const sessionId = byPath
        ? savedSession(undefined, first.sessionId).getSessionFile()
        : first.sessionId;
      const response = await execute({ action: 'run', prompt: 'TASK', sessionId });
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /already running/);
    }
  } finally {
    writeFileSync(release, 'release');
    await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
  }
});

test('admission retains an unreadable or invalid active pointer and rejects a second launch', async () => {
  for (const corrupt of [
    (path) => {
      chmodSync(path, 0);
      return /EACCES|EPERM/;
    },
    (path) => {
      rmSync(path);
      mkdirSync(path);
      return /EISDIR/;
    },
    (path) => {
      writeFileSync(path, '{');
      return /JSON/;
    },
    (path) => {
      writeFileSync(path, JSON.stringify({ status: 'completed' }));
      return /Invalid run state/;
    },
    (path) => {
      rmSync(path);
      return /ENOENT/;
    },
  ]) {
    const state = syntheticRun();
    const pointer = lockPath(state.sessionId);
    const status = join(state.dir, 'status.json');
    writeFileSync(pointer, state.runId);
    const pattern = corrupt(status);
    try {
      for (const sessionId of [state.sessionId, randomUUID()]) {
        const response = await execute({
          action: 'run',
          prompt: 'TASK',
          sessionId,
          mode: 'detached',
        });
        assert.equal(response.isError, true);
        assert.match(response.content[0].text, pattern);
        assert.equal(readFileSync(pointer, 'utf8'), state.runId);
      }
    } finally {
      chmodSync(state.dir, 0o700);
      if (existsSync(status)) chmodSync(status, 0o600);
      rmSync(pointer, { force: true });
      rmSync(state.dir, { recursive: true, force: true });
    }
  }
});

test.each(['unreadable', 'directory', 'invalid ID'])(
  'admission fails closed and keeps an %s pointer',
  async (variant) => {
    const pointer = lockPath(randomUUID());
    writeFileSync(pointer, 'not-a-run-id');
    if (variant === 'unreadable') chmodSync(pointer, 0);
    if (variant === 'directory') {
      rmSync(pointer);
      mkdirSync(pointer);
    }
    try {
      const response = await execute({ action: 'run', prompt: 'TASK' });
      assert.equal(response.isError, true);
      assert.match(
        response.content[0].text,
        { unreadable: /EACCES|EPERM/, directory: /EISDIR/, 'invalid ID': /Invalid run ID/ }[
          variant
        ],
      );
      assert.ok(existsSync(pointer));
    } finally {
      chmodSync(pointer, 0o700);
      rmSync(pointer, { recursive: variant === 'directory' });
    }
  },
);

test.each([0, 31])(
  'recorded completion with exit %s retains the session while a background descendant is live',
  async (code) => {
    const release = gate();
    let pid;
    let first;
    try {
      first = await run({ prompt: `BACKGROUND:${code}:${release}` });
      assert.equal(first.status, code === 0 ? 'completed' : 'failed');
      assert.equal(first.exitCode, code);
      pid = Number(readFileSync(`${release}.ready`, 'utf8'));
      process.kill(pid, 0);
      const state = JSON.parse(readFileSync(join(runs, first.runId, 'status.json'), 'utf8'));
      process.kill(-state.pid, 0);
      await run();
      assert.equal(readFileSync(lockPath(first.sessionId), 'utf8'), first.runId);
      const rejected = await execute({ action: 'run', prompt: 'TASK', sessionId: first.sessionId });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /already running/);
      process.kill(pid, 0);
    } finally {
      writeFileSync(release, 'release');
      if (pid) {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0);
          } catch (error) {
            if (error.code === 'ESRCH') break;
            throw error;
          }
          await pause();
        }
      }
    }
    const resumed = await run({ sessionId: first.sessionId });
    assert.equal(resumed.status, 'completed');
    assert.equal(readFileSync(lockPath(first.sessionId), 'utf8'), resumed.runId);
  },
);

test('parent exit keeps ownership until a cooperatively terminating process group is gone', async () => {
  const release = gate();
  const ready = `${release}.ready`;
  const send = await worker(ready);
  const first = decode(
    await send({ action: 'run', prompt: `TERM_GATE:${release}`, mode: 'async' }),
  );
  const pid = Number(readFileSync(ready, 'utf8'));
  const until = async (predicate) => {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) await pause();
    assert.ok(predicate());
  };
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  };
  try {
    await until(() => existsSync(`${release}.term`));
    assert.ok(alive());
    const pointer = lockPath(first.sessionId);
    const status = join(runs, first.runId, 'status.json');
    const state = JSON.parse(readFileSync(status, 'utf8'));
    assert.equal(state.exitCode, undefined);
    assert.ok(!existsSync(join(runs, first.runId, 'exit')));
    writeFileSync(
      status,
      JSON.stringify({ ...state, status: 'failed', finishedAt: new Date().toISOString() }),
    );
    await run();
    assert.equal(readFileSync(pointer, 'utf8'), first.runId);
    const contender = await worker();
    const rejected = await contender({ action: 'run', prompt: 'TASK', sessionId: first.sessionId });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /already running/);
    assert.equal(readFileSync(pointer, 'utf8'), first.runId);
    writeFileSync(release, 'release');
    await until(() => !alive());
    await until(
      () =>
        !execFileSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' })
          .trim()
          .split('\n')
          .some((row) => {
            const [pgid, stat] = row.trim().split(/\s+/);
            return Number(pgid) === state.pid && !/^[ZX]/.test(stat);
          }),
    );
    assert.equal(readFileSync(join(runs, first.runId, 'exit'), 'utf8'), '0');
    const resumed = await run({ sessionId: first.sessionId });
    assert.equal(resumed.status, 'completed');
    assert.equal(readFileSync(pointer, 'utf8'), resumed.runId);
  } finally {
    writeFileSync(release, 'release');
  }
});

test('parent-exit TERM bounds wrapper lifetime while an ignoring child retains session ownership', async () => {
  const release = gate();
  const send = await worker(`${release}.ready`);
  const first = decode(
    await send({ action: 'run', prompt: `TERM_GATE:${release}`, mode: 'async' }),
  );
  const pid = Number(readFileSync(`${release}.ready`, 'utf8'));
  const state = JSON.parse(readFileSync(join(runs, first.runId, 'status.json'), 'utf8'));
  const group = () =>
    execFileSync('/bin/ps', ['-axo', 'pid=,pgid=,stat='], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((row) => row.trim().split(/\s+/))
      .filter(([, pgid, stat]) => Number(pgid) === state.pid && !/^[ZX]/.test(stat))
      .map(([pid]) => Number(pid));
  const until = async (predicate, message, timeout = 3000) => {
    const deadline = Date.now() + timeout;
    while (!predicate() && Date.now() < deadline) await pause();
    assert.ok(predicate(), message);
  };
  try {
    await until(() => existsSync(`${release}.term`), 'parent exit sent TERM');
    assert.ok(group().includes(state.pid), 'leader remains available for bounded escalation');
    const started = Date.now();
    await until(
      () => !group().includes(state.pid),
      'wrapper exits without an explicit stop',
      12000,
    );
    assert.ok(Date.now() - started >= 2000, 'leader hold exceeds the explicit-stop sequence');
    assert.ok(group().includes(pid), 'parent-exit cleanup does not escalate to KILL');
    assert.equal(readFileSync(join(runs, first.runId, 'exit'), 'utf8'), '143');
    const done = await call({ action: 'wait', runIds: [first.runId], timeoutMs: 0 });
    assert.equal(done.runs[0].status, 'failed');
    assert.equal(done.runs[0].exitCode, 143);
    const pointer = lockPath(first.sessionId);
    await run(); // Admission must retain the terminal run's live group, not just its leader.
    assert.equal(readFileSync(pointer, 'utf8'), first.runId);
    const contender = await worker();
    const rejected = await contender({ action: 'run', prompt: 'TASK', sessionId: first.sessionId });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /already running/);
    assert.equal(readFileSync(pointer, 'utf8'), first.runId);
    assert.ok(group().includes(pid), 'rejected resume leaves the ordinary child untouched');
    writeFileSync(release, 'release');
    await until(() => !group().length, 'released child leaves no live group work');
    const resumed = await run({ sessionId: first.sessionId });
    assert.equal(resumed.status, 'completed');
    assert.equal(readFileSync(pointer, 'utf8'), resumed.runId);
  } finally {
    writeFileSync(release, 'release');
    if (group().length) {
      try {
        process.kill(-state.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    await until(() => !group().length, 'regression fixture leaves no live work');
  }
}, 20000);

test('an absent run directory is a stale pointer, not an unreadable run', async () => {
  const sessionId = randomUUID();
  writeFileSync(lockPath(sessionId), randomUUID());
  const resumed = await run({ sessionId });
  assert.equal(resumed.status, 'completed');
  assert.equal(readFileSync(lockPath(sessionId), 'utf8'), resumed.runId);
});

test('concurrent processes enforce the global 64-run admission limit', async () => {
  const stale = lockPath(randomUUID());
  writeFileSync(stale, randomUUID());
  const live = Array.from({ length: 64 }, () => syntheticRun());
  for (const state of live) writeFileSync(lockPath(state.sessionId), state.runId);
  const release = gate();
  try {
    const rejected = await execute({ action: 'run', prompt: 'TASK' });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /limit reached/);
    assert.ok(!existsSync(stale), 'safe cleanup survives a later admission error');
    for (const state of live)
      assert.equal(readFileSync(lockPath(state.sessionId), 'utf8'), state.runId);
    const slot = live.pop();
    rmSync(lockPath(slot.sessionId));
    rmSync(slot.dir, { recursive: true });
    writeFileSync(stale, randomUUID());
    const workers = await Promise.all(Array.from({ length: 4 }, () => worker()));
    const responses = await Promise.all(
      workers.map((send) => send({ action: 'run', prompt: `GATE:${release}`, mode: 'detached' })),
    );
    const accepted = responses.filter((response) => !response.isError);
    assert.equal(accepted.length, 1);
    for (const response of responses.filter((response) => response.isError))
      assert.match(response.content[0].text, /limit reached/);
    const active = decode(accepted[0]);
    assert.ok(
      !existsSync(stale),
      'stale pointers stay removed even when later contenders hit capacity',
    );
    writeFileSync(release, 'release');
    const done = await call({ action: 'wait', runIds: [active.runId], timeoutMs: 3000 });
    assert.equal(
      done.runs[0].status,
      'completed',
      JSON.stringify({
        run: done.runs[0],
        exit: existsSync(join(runs, active.runId, 'exit'))
          ? readFileSync(join(runs, active.runId, 'exit'), 'utf8')
          : null,
      }),
    );
  } finally {
    for (const state of live) {
      rmSync(lockPath(state.sessionId), { force: true });
      rmSync(state.dir, { recursive: true });
    }
  }
}, 20000);

test('completion recorded during a liveness probe is not persisted as a failed run', async () => {
  const release = gate();
  const first = await run({ mode: 'detached', prompt: `GATE:${release}` });
  const state = JSON.parse(readFileSync(join(runs, first.runId, 'status.json'), 'utf8'));
  const exit = join(runs, first.runId, 'exit');
  const kill = process.kill.bind(process);
  let released = false;
  const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    const result = kill(pid, signal);
    if (pid === state.pid && signal === 0 && !released) {
      // Pause this probe after kill(0), letting the real wrapper finish before ps.
      released = true;
      writeFileSync(release, 'release');
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const live = execFileSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' })
          .trim()
          .split('\n')
          .some((row) => {
            const [pgid, stat] = row.trim().split(/\s+/);
            return Number(pgid) === state.pid && !/^[ZX]/.test(stat);
          });
        if (!live) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      assert.equal(readFileSync(exit, 'utf8'), '0', 'real wrapper recorded successful completion');
    }
    return result;
  });
  try {
    const done = await call({ action: 'wait', runIds: [first.runId], timeoutMs: 0 });
    assert.ok(released, 'completion raced the process-table probe');
    assert.equal(done.runs[0].status, 'completed');
    assert.equal(done.runs[0].exitCode, 0);
    const saved = JSON.parse(readFileSync(join(runs, first.runId, 'status.json'), 'utf8'));
    assert.equal(saved.status, 'completed');
    assert.equal(saved.error, undefined);
  } finally {
    probe.mockRestore();
    writeFileSync(release, 'release');
    await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
  }
});

test('independent waiters can persist the same completion without temporary-file collisions', async () => {
  const states = Array.from({ length: 32 }, () => syntheticRun({ exit: true }));
  const workers = await Promise.all(Array.from({ length: 4 }, () => worker()));
  const responses = await Promise.all(
    workers.map((send) => send({ action: 'wait', runIds: states.map((state) => state.runId) })),
  );
  for (const response of responses) {
    const done = decode(response);
    assert.equal(done.timedOut, false);
    assert.equal(done.runs.length, states.length);
    assert.ok(done.runs.every((state) => state.status === 'completed'));
  }
  for (const state of states) {
    assert.equal(
      JSON.parse(readFileSync(join(state.dir, 'status.json'), 'utf8')).status,
      'completed',
    );
    assert.ok(readdirSync(state.dir).every((file) => !file.endsWith('.tmp')));
    assert.equal(statSync(join(state.dir, 'status.json')).mode & 0o777, 0o600);
    rmSync(state.dir, { recursive: true });
  }
}, 20000);
