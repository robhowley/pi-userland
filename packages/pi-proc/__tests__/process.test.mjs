import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, test, vi } from 'vitest';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-process-'));
const home = join(root, 'state');
const runs = join(home, 'runs');
const locks = join(home, 'locks');
mkdirSync(runs, { recursive: true });
mkdirSync(locks);
process.env.PI_PROC_HOME = home;
const binary = join(root, 'fake-pi.cjs');
writeFileSync(
  binary,
  `#!/usr/bin/env node
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
if (stdin.startsWith('GATE:')) {
  const path = stdin.slice(5);
  while (!fs.existsSync(path)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
if (stdin === 'LARGE_FAIL') {
  fs.writeFileSync(1, 'x'.repeat(32768) + 'OUT_END');
  fs.writeFileSync(2, 'y'.repeat(8192) + 'ERR_END');
  process.exit(31);
}
console.log(JSON.stringify({ stdin, argv: process.argv.slice(2) }));
`,
  { mode: 0o755 },
);
process.env.PI_PROC_BIN = binary;
const { default: piProc } = await import('../extensions/proc/index.ts');
let tool;
const hooks = new Map();
const notifications = [];
piProc({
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
  return JSON.parse(response.content[0].text);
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

async function worker() {
  const child = fork(join(import.meta.dirname, 'process-child.mjs'), [], {
    cwd: root,
    env: { ...process.env, PI_PROC_TEST_CWD: root },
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

test('real async exits persist and notify without wait, including failure diagnostics', async () => {
  for (const prompt of ['TASK', 'LARGE_FAIL']) {
    const before = notifications.length;
    const launched = await run({ mode: 'async', prompt });
    assert.equal(launched.status, 'running');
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
  assert.match(response.content[0].text, /aborted before launch/);
  for (const sessionId of ['', ' \n\t']) {
    const invalid = await execute({ action: 'run', prompt: 'TASK', sessionId });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /sessionId cannot be empty/);
  }
  assert.deepEqual(readdirSync(runs), before);
});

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

test('concurrent processes enforce the global 64-run admission limit', async () => {
  const live = Array.from({ length: 63 }, () => syntheticRun());
  for (const state of live) writeFileSync(lockPath(state.sessionId), state.runId);
  const release = gate();
  try {
    const workers = await Promise.all(Array.from({ length: 4 }, () => worker()));
    const responses = await Promise.all(
      workers.map((send) => send({ action: 'run', prompt: `GATE:${release}`, mode: 'detached' })),
    );
    const accepted = responses.filter((response) => !response.isError);
    assert.equal(accepted.length, 1);
    for (const response of responses.filter((response) => response.isError))
      assert.match(response.content[0].text, /limit reached/);
    const active = decode(accepted[0]);
    writeFileSync(release, 'release');
    const done = await call({ action: 'wait', runIds: [active.runId], timeoutMs: 3000 });
    assert.equal(done.runs[0].status, 'completed');
  } finally {
    for (const state of live) {
      rmSync(lockPath(state.sessionId), { force: true });
      rmSync(state.dir, { recursive: true });
    }
  }
}, 20000);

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
