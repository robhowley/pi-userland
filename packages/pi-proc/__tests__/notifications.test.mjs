import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, test, vi } from 'vitest';
import { AgentSession } from '@earendil-works/pi-coding-agent';

vi.mock('node:child_process', async (original) => ({
  ...(await original()),
  spawn: vi.fn(),
}));

const root = mkdtempSync(join(tmpdir(), 'pi-proc-notifications-'));
process.env.PI_PROC_HOME = root;
const { default: piProc } = await import('../extensions/proc/index.ts');
const children = [];
const sessions = [];
const directory = (runId) => join(root, 'runs', runId);
const state = (runId) => JSON.parse(readFileSync(join(directory(runId), 'status.json'), 'utf8'));

beforeEach(() => {
  vi.useFakeTimers();
  spawn.mockImplementation((_bin, argv) => {
    const child = new EventEmitter();
    child.pid = process.pid;
    child.exitCode = null;
    child.signalCode = null;
    child.unref = vi.fn();
    child.dir = argv[3];
    children.push(child);
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
});
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.event('session_shutdown');
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) complete(child);
  }
  vi.useRealTimers();
  spawn.mockReset();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function complete(
  child,
  { code = 0, stdout = 'Finished work', stderr = '', reportExit = true } = {},
) {
  writeFileSync(join(child.dir, 'stdout.log'), stdout);
  writeFileSync(join(child.dir, 'stderr.log'), stderr);
  if (reportExit) writeFileSync(join(child.dir, 'exit'), String(code));
  else {
    const path = join(child.dir, 'status.json');
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...saved, pid: 9000000 }));
  }
  child.exitCode = reportExit ? code : null;
  child.signalCode = reportExit ? null : 'SIGTERM';
  child.emit('close', child.exitCode, child.signalCode);
}

function parent(id = 'origin') {
  const handlers = new Map();
  let tool;
  let sessionId = id;
  const ctx = {
    cwd: root,
    hasUI: false,
    sessionManager: { getSessionId: () => sessionId },
  };
  const send = vi.fn((message) => {
    // Assert at the delivery boundary, not just after the timer has run.
    for (const run of message.details.runs) {
      assert.equal(state(run.runId).status, run.status);
      assert.ok(existsSync(run.logPath));
    }
  });
  piProc({
    registerMessageRenderer() {},
    on: (name, callback) => handlers.set(name, callback),
    registerTool: (value) => (tool = value),
    sendMessage: send,
  });
  const instance = {
    send,
    ctx,
    setSessionId: (id) => (sessionId = id),
    event: (name) => handlers.get(name)?.({}, ctx),
    async call(params, signal) {
      const response = await tool.execute('test', params, signal, () => {}, ctx);
      assert.notEqual(response.isError, true, response.content[0].text);
      return JSON.parse(response.content[0].text);
    },
    async run(mode = 'async') {
      const pending = this.call({ action: 'run', prompt: 'TASK', mode });
      // Let the mocked spawn event and launch continuation finish.
      await Promise.resolve();
      await Promise.resolve();
      return { pending, child: children.at(-1) };
    },
  };
  instance.event('session_start');
  sessions.push(instance);
  return instance;
}
const flush = () => vi.advanceTimersByTimeAsync(25);

for (const busy of [false, true]) {
  test(`${busy ? 'busy' : 'idle'} parent receives followUp/triggerTurn using the host delivery branch`, async () => {
    const p = parent();
    const started = vi.fn();
    const followUp = vi.fn();
    const steer = vi.fn();
    const host = {
      isStreaming: busy,
      _startRun: started,
      agent: { followUp, steer },
    };
    // Execute the dependency's real sendCustomMessage method against a controlled host.
    const delivered = [];
    const record = p.send.getMockImplementation();
    p.send.mockImplementation((message, options) => {
      record(message);
      delivered.push(AgentSession.prototype.sendCustomMessage.call(host, message, options));
    });
    const { pending, child } = await p.run();
    const launched = await pending;
    assert.equal(launched.status, 'running');
    assert.equal(p.send.mock.calls.length, 0);
    complete(child);
    assert.equal(state(launched.runId).status, 'completed');
    assert.equal(p.send.mock.calls.length, 0);
    await flush();
    await Promise.all(delivered);
    assert.equal(p.send.mock.calls.length, 1);
    const [message, options] = p.send.mock.calls[0];
    assert.deepEqual(options, { deliverAs: 'followUp', triggerTurn: true });
    assert.equal(message.customType, 'pi-proc-completion');
    assert.equal(message.display, true);
    assert.deepEqual(JSON.parse(message.content.split('\n')[1]), message.details);
    assert.equal(message.details.runs[0].runId, launched.runId);
    assert.equal(message.details.runs[0].summary, 'Finished work');
    assert.equal(started.mock.calls.length, busy ? 0 : 1);
    assert.equal(followUp.mock.calls.length, busy ? 1 : 0);
    assert.equal(steer.mock.calls.length, 0);
    if (busy) assert.equal(followUp.mock.calls[0][0].role, 'custom');
    else assert.equal(started.mock.calls[0][0].messageType, 'custom');
    const full = await p.call({ action: 'wait', runIds: [launched.runId] });
    assert.equal(full.runs[0].result, 'Finished work');
    child.emit('close', 0, null);
    await flush();
    assert.equal(p.send.mock.calls.length, 1);
  });
}

test('nearby completions coalesce; success summaries stay short and failures include diagnostics', async () => {
  const p = parent();
  const runs = [];
  for (let i = 0; i < 3; i++) {
    const launched = await p.run();
    runs.push({ ...(await launched.pending), child: launched.child });
  }
  complete(runs[0].child, { stdout: `Work done\n${'x'.repeat(1000)}` });
  await vi.advanceTimersByTimeAsync(10);
  complete(runs[1].child, { code: 31, stdout: 'partial', stderr: 'Failure: broken\n  detail' });
  complete(runs[2].child, { reportExit: false });
  await vi.advanceTimersByTimeAsync(15);
  assert.equal(p.send.mock.calls.length, 1);
  const notices = p.send.mock.calls[0][0].details.runs;
  assert.deepEqual(
    notices.map((run) => run.runId),
    runs.map((run) => run.runId),
  );
  assert.equal(notices[0].status, 'completed');
  assert.equal(notices[0].summary.length, 300);
  assert.equal(notices[1].status, 'failed');
  assert.equal(notices[1].summary, 'Failure: broken detail');
  assert.equal(notices[1].exitCode, 31);
  assert.equal(notices[2].status, 'failed');
  assert.match(notices[2].summary, /exited without reporting completion/);
  const full = await p.call({ action: 'wait', runIds: runs.map((run) => run.runId) });
  assert.equal(full.runs[0].result.length, 1010);
  assert.equal(full.runs[1].error, 'Failure: broken\n  detail');
});

for (const code of [0, 31]) {
  for (const when of ['before close', 'during close', 'after close']) {
    test(`terminal wait ${when} (exit ${code}) suppresses the completion, including the close/continuation race`, async () => {
      const p = parent();
      const { pending, child } = await p.run();
      const { runId } = await pending;
      let waited;
      if (when === 'before close') {
        writeFileSync(join(child.dir, 'exit'), String(code));
        waited = await p.call({ action: 'wait', runIds: [runId], timeoutMs: 0 });
        complete(child, { code });
      } else if (when === 'during close') {
        const waiting = p.call({ action: 'wait', runIds: [runId] });
        complete(child, { code });
        waited = await waiting;
      } else {
        complete(child, { code });
        waited = await p.call({ action: 'wait', runIds: [runId], timeoutMs: 0 });
      }
      assert.equal(waited.runs[0].status, code === 0 ? 'completed' : 'failed');
      await flush();
      assert.equal(p.send.mock.calls.length, 0);
    });
  }
}

for (const end of ['poll', 'timeout', 'cancel', 'pre-cancel']) {
  test(`${end} leaves an unfinished child eligible for eventual notification`, async () => {
    const p = parent();
    const { pending, child } = await p.run();
    const { runId } = await pending;
    const controller = new AbortController();
    if (end === 'pre-cancel') controller.abort();
    const waiting = p.call(
      {
        action: 'wait',
        runIds: [runId],
        ...(['poll', 'timeout'].includes(end) ? { timeoutMs: end === 'poll' ? 0 : 10 } : {}),
      },
      controller.signal,
    );
    if (end === 'cancel') controller.abort();
    if (end === 'timeout') await vi.advanceTimersByTimeAsync(10);
    const waited = await waiting;
    assert.equal(waited.timedOut, true);
    assert.equal(waited.runs[0].status, 'running');
    assert.equal(child.signalCode, null);
    complete(child);
    await flush();
    assert.equal(p.send.mock.calls.length, 1);
  });
}

for (const end of ['timeout', 'cancel']) {
  test(`exit racing ${end} suppresses notification when the final wait refresh returns terminal`, async () => {
    const p = parent();
    const { pending, child } = await p.run();
    const { runId } = await pending;
    const controller = new AbortController();
    const waiting = p.call(
      { action: 'wait', runIds: [runId], ...(end === 'timeout' ? { timeoutMs: 10 } : {}) },
      controller.signal,
    );
    if (end === 'timeout') vi.advanceTimersByTime(10);
    else controller.abort();
    complete(child);
    const full = await waiting;
    assert.equal(full.runs[0].status, 'completed');
    assert.equal(full.timedOut, false);
    await flush();
    assert.equal(p.send.mock.calls.length, 0);
  });
}

test('partial wait suppresses only terminal results and still notifies for unfinished runs', async () => {
  const p = parent();
  const first = await p.run();
  const a = await first.pending;
  const second = await p.run();
  const b = await second.pending;
  complete(first.child);
  const polled = await p.call({ action: 'wait', runIds: [a.runId, b.runId], timeoutMs: 0 });
  assert.equal(polled.timedOut, true);
  complete(second.child);
  await flush();
  assert.deepEqual(
    p.send.mock.calls[0][0].details.runs.map((run) => run.runId),
    [b.runId],
  );
});

test('a long multi-run wait holds its completions without delaying unrelated notifications', async () => {
  const p = parent();
  const runs = [];
  for (let i = 0; i < 3; i++) {
    const launch = await p.run();
    runs.push({ ...(await launch.pending), child: launch.child });
  }
  const waiting = p.call({ action: 'wait', runIds: runs.slice(0, 2).map((run) => run.runId) });
  complete(runs[0].child);
  await flush();
  assert.equal(p.send.mock.calls.length, 0);
  complete(runs[2].child);
  await flush();
  assert.deepEqual(
    p.send.mock.calls[0][0].details.runs.map((run) => run.runId),
    [runs[2].runId],
  );
  complete(runs[1].child);
  assert.equal((await waiting).timedOut, false);
  await flush();
  assert.equal(p.send.mock.calls.length, 1);
});

test('a launch spanning session replacement cannot acquire the replacement session', async () => {
  const p = parent();
  const launching = p.call({ action: 'run', prompt: 'TASK', mode: 'async' });
  await p.event('session_shutdown');
  await p.event('session_start');
  const launched = await launching;
  complete(children.at(-1));
  await flush();
  assert.equal(state(launched.runId).status, 'completed');
  assert.equal(p.send.mock.calls.length, 0);
});

for (const transition of ['shutdown', 'replace', 'same-id reload', 'manager changed']) {
  test(`${transition} cannot route a queued or late completion into another parent`, async () => {
    const p = parent();
    const first = await p.run();
    await first.pending;
    const second = await p.run();
    const late = await second.pending;
    complete(first.child);
    if (transition === 'manager changed') p.setSessionId('different');
    else {
      await p.event('session_shutdown');
      if (transition !== 'shutdown') {
        if (transition === 'replace') p.setSessionId('different');
        await p.event('session_start');
      }
    }
    complete(second.child);
    await flush();
    assert.equal(p.send.mock.calls.length, 0);
    assert.equal(state(late.runId).status, 'completed');
    if (transition === 'shutdown' || transition === 'manager changed') return;
    const fresh = await p.run();
    const launched = await fresh.pending;
    complete(fresh.child);
    await flush();
    assert.deepEqual(
      p.send.mock.calls[0][0].details.runs.map((run) => run.runId),
      [launched.runId],
    );
  });
}

test('extension instances notify only their own parent, and foreign waits do not suppress', async () => {
  const a = parent('a');
  const b = parent('b');
  const first = await a.run();
  const launched = await first.pending;
  complete(first.child);
  await b.call({ action: 'wait', runIds: [launched.runId] });
  await flush();
  assert.equal(a.send.mock.calls.length, 1);
  assert.equal(b.send.mock.calls.length, 0);
});

for (const mode of ['sync', 'detached']) {
  test(`${mode} completion remains an ordinary result with no notification`, async () => {
    const p = parent();
    const { pending, child } = await p.run(mode);
    complete(child);
    const launched = await pending;
    const full =
      mode === 'sync'
        ? launched
        : (await p.call({ action: 'wait', runIds: [launched.runId] })).runs[0];
    assert.equal(full.status, 'completed');
    assert.equal(full.result, 'Finished work');
    await flush();
    assert.equal(p.send.mock.calls.length, 0);
    assert.equal(child.unref.mock.calls.length, mode === 'sync' ? 0 : 1);
  });
}

test('notification failure is reported but never retried or allowed to lose persisted results', async () => {
  const p = parent();
  p.send.mockImplementation(() => {
    throw new Error('stale runtime');
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const { pending, child } = await p.run();
    const { runId } = await pending;
    complete(child);
    await flush();
    child.emit('close', 0, null);
    await flush();
    assert.equal(p.send.mock.calls.length, 1);
    assert.equal(error.mock.calls.length, 1);
    assert.equal(state(runId).status, 'completed');
    assert.equal(
      (await p.call({ action: 'wait', runIds: [runId] })).runs[0].result,
      'Finished work',
    );
  } finally {
    error.mockRestore();
  }
});
