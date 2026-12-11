import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, afterEach, beforeEach, test, vi } from 'vitest';
import { AgentSession, ExtensionRunner, SessionManager } from '@earendil-works/pi-coding-agent';
import { RunLedger } from '../extensions/proc/ledger.ts';
import { openTestLedger, withRunDb } from './ledger-fixture.mjs';

vi.mock('node:child_process', async (original) => ({
  ...(await original()),
  spawn: vi.fn(),
}));

const root = mkdtempSync(join(tmpdir(), 'pi-proc-notifications-'));
const ledgerDir = join(root, 'ledger');
process.env.PI_PROC_HOME = root;
const { default: piProc } = await import('../extensions/proc/index.ts');
const children = [];
const sessions = [];
const directory = (runId) => join(ledgerDir, 'runs', runId);
const ledger = await openTestLedger(ledgerDir);
const state = (runId) => ledger.read(runId);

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
afterAll(() => {
  ledger.close();
  rmSync(root, { recursive: true, force: true });
});

function complete(
  child,
  { code = 0, stdout = 'Finished work', stderr = '', reportExit = true } = {},
) {
  writeFileSync(join(child.dir, 'stdout.log'), stdout);
  writeFileSync(join(child.dir, 'stderr.log'), stderr);
  if (reportExit) writeFileSync(join(child.dir, 'exit'), String(code));
  else {
    withRunDb(ledgerDir, (db) =>
      db
        .prepare('UPDATE runs SET pid = ?, revision = revision + 1 WHERE run_id = ?')
        .run(9000000, basename(child.dir)),
    );
  }
  child.exitCode = reportExit ? code : null;
  child.signalCode = reportExit ? null : 'SIGTERM';
  child.emit('close', child.exitCode, child.signalCode);
}

function parent(id = 'origin') {
  const handlers = new Map();
  let tool;
  let sessionId = id;
  let idle = true;
  let liveHost;
  const manager = SessionManager.inMemory(root);
  manager.getSessionId = () => sessionId;
  const ctx = {
    cwd: root,
    hasUI: false,
    isIdle: () => liveHost?.isIdle ?? idle,
    sessionManager: manager,
  };
  const send = vi.fn((message) => {
    // Assert at the delivery boundary, not just after the timer has run.
    for (const run of message.details.runs) {
      assert.equal(state(run.runId).status, run.status);
      assert.ok(existsSync(run.logPath));
    }
  });
  piProc({
    registerCommand() {},
    registerMessageRenderer() {},
    on: (name, callback) => handlers.set(name, callback),
    registerTool: (value) => (tool = value),
    sendMessage: send,
  });
  const instance = {
    send,
    ctx,
    setSessionId: (id) => (sessionId = id),
    setIdle: (value) => (idle = value),
    event(name, event = {}) {
      if (name === 'before_agent_start') idle = false;
      if (name === 'agent_settled') idle = true;
      return handlers.get(name)?.(event, ctx);
    },
    async start() {
      await this.event('before_agent_start');
      await this.event('agent_start');
    },
    async failPreparation() {
      const events = [];
      const errors = [];
      const host = Object.assign(Object.create(AgentSession.prototype), {
        agent: { state: { messages: [], tools: [] }, prompt: vi.fn() },
        _baseSystemPromptOptions: { cwd: root, selectedTools: [], sections: {} },
        _pendingNextTurnMessages: [],
        _pendingBashMessages: [],
        _pendingCustomMessages: [],
        _hiddenDeclarations: new Set(),
        _applyToolLoadout: () => [],
      });
      host._extensionRunner = Object.assign(Object.create(ExtensionRunner.prototype), {
        extensions: [
          {
            path: 'notifications-test',
            handlers: new Map(
              ['before_agent_start', 'agent_start', 'agent_settled'].map((name) => [
                name,
                [
                  (event, context) => {
                    events.push(name);
                    handlers.get(name)?.(event, context);
                    if (name === 'before_agent_start') {
                      // Accepted handler mutation, rejected later by prompt preparation.
                      event.systemPromptOptions.sections.preamble = 'reserved';
                    }
                  },
                ],
              ]),
            ),
          },
        ],
        createContext: () => ctx,
        emitError: (error) => errors.push(error),
      });
      liveHost = host;
      await assert.rejects(
        host._startRun({ messageType: 'user', prompt: 'Prepare a run' }),
        /Invalid system prompt section name: preamble/,
      );
      assert.equal(host.agent.prompt.mock.calls.length, 0);
      assert.deepEqual(events, ['before_agent_start']);
      assert.deepEqual(errors, [], 'the handler succeeded; the host rejected its prompt later');
      assert.equal(host.isStreaming, false);
      assert.equal(host.isIdle, true);
      return host;
    },
    async boundary({ outcome = 'completed', before, later } = {}) {
      // Exercise the real proposal chaining, validation, commitment, and abort decision.
      const errors = [];
      const host = Object.assign(Object.create(AgentSession.prototype), {
        sessionManager: manager,
        agent: {
          state: { messages: [] },
          peekQueuedMessages: () => [],
          hasQueuedMessages: () => false,
          abort() {},
        },
        _isAgentRunActive: true,
        _lastActivityOutcome: outcome,
        _pendingCustomMessages: [],
        _entryIdsByMessage: new WeakMap(),
        _eventListeners: [],
        waitForIdle: async () => {},
      });
      const runner = Object.assign(Object.create(ExtensionRunner.prototype), {
        extensions: [
          {
            path: 'notifications-test',
            handlers: new Map([
              [
                'agent_before_settle',
                [before, handlers.get('agent_before_settle'), later].filter(Boolean),
              ],
            ]),
          },
        ],
        createContext: () => ({ ...ctx, abort: () => host.abort() }),
        emitError: (error) => errors.push(error),
      });
      host._extensionRunner = runner;
      return { continued: await host._runBeforeSettleBoundary(), errors };
    },
    async call(params, signal, onUpdate = () => {}) {
      const response = await tool.execute('test', params, signal, onUpdate, ctx);
      assert.notEqual(response.isError, true, response.content[0].text);
      return JSON.parse(response.content[0].text);
    },
    async run(mode = 'async') {
      const index = children.length;
      const { promise: running, resolve } = Promise.withResolvers();
      const pending = this.call({ action: 'run', prompt: 'TASK', mode }, undefined, resolve);
      // The real wrapper cannot complete before the start handshake. In sync mode
      // use the running update because the tool result requires completion first.
      await (mode === 'sync' ? Promise.race([running, pending]) : pending);
      const child = children[index];
      assert.ok(existsSync(join(child.dir, 'start')));
      return { pending, child };
    },
  };
  instance.event('session_start');
  sessions.push(instance);
  return instance;
}
const flush = () => vi.advanceTimersByTimeAsync(25);
const notices = (p) =>
  p.ctx.sessionManager
    .getBranch()
    .filter(
      (entry) => entry.type === 'custom_message' && entry.customType === 'pi-proc-completion',
    );
async function launch(p, count = 1) {
  const runs = [];
  for (let i = 0; i < count; i++) {
    const { pending, child } = await p.run();
    runs.push({ ...(await pending), child });
  }
  return runs;
}

for (const busy of [false, true]) {
  test(`${busy ? 'pre-start busy' : 'idle'} parent retains followUp/triggerTurn host delivery`, async () => {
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

test.each(['notify', 'wait', 'shutdown', 'exhausted'])(
  'async close reconciles after a busy write exhausts its retry budget (%s)',
  async (end) => {
    const p = parent();
    p.ctx.hasUI = true;
    p.ctx.ui = { setStatus: vi.fn() };
    const [run] = await launch(p);
    const db = new DatabaseSync(join(ledgerDir, 'ledger.sqlite'));
    const finish = vi.spyOn(RunLedger.prototype, 'finish');
    const close = vi.spyOn(RunLedger.prototype, 'close');
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
    const clock = vi.spyOn(performance, 'now');
    try {
      db.exec('BEGIN IMMEDIATE');
      // Exhaust the real SQLite writer retry without delaying the test by two seconds.
      clock.mockReturnValueOnce(0).mockReturnValueOnce(2000);
      complete(run.child);
      await assert.rejects(finish.mock.results[0].value, /ledger is busy/);
      assert.equal(state(run.runId).status, 'running');
      assert.deepEqual(p.ctx.ui.setStatus.mock.lastCall, ['pi-proc', undefined]);
      assert.equal(diagnostic.mock.calls.length, 0, 'do not report the first busy failure');

      if (end === 'shutdown') {
        await p.event('session_shutdown');
        assert.equal(close.mock.calls.length, 0, 'the close retry still needs the ledger');
      }
      if (end === 'exhausted') clock.mockReturnValueOnce(0).mockReturnValueOnce(2000);
      else db.exec('ROLLBACK');
      const wait = () => p.call({ action: 'wait', runIds: [run.runId], timeoutMs: 0 });
      if (end === 'wait') assert.equal((await wait()).runs[0].status, 'completed');
      await vi.runAllTimersAsync();

      if (end === 'exhausted') {
        assert.equal(finish.mock.calls.length, 2, 'the retry is bounded');
        assert.equal(diagnostic.mock.calls.length, 1);
        const [message, error] = diagnostic.mock.calls[0];
        assert.ok(message.includes(run.runId));
        assert.match(error.message, /ledger is busy/);
        assert.equal(
          state(run.runId).status,
          'running',
          'storage contention is not worker failure',
        );
        db.exec('ROLLBACK');
        assert.equal((await wait()).runs[0].status, 'completed');
      } else {
        assert.equal(state(run.runId).status, 'completed');
        assert.equal(diagnostic.mock.calls.length, 0);
      }
      if (end === 'shutdown') assert.equal(close.mock.calls.length, 1);
      if (end === 'notify') {
        assert.equal(p.send.mock.calls.length, 1);
        assert.equal(p.send.mock.calls[0][0].details.runs[0].runId, run.runId);
        assert.equal(p.send.mock.calls[0][0].details.runs[0].status, 'completed');
        run.child.emit('close', 0, null);
        await flush();
      }
      assert.equal(p.send.mock.calls.length, end === 'notify' ? 1 : 0);
    } finally {
      clock.mockRestore();
      diagnostic.mockRestore();
      close.mockRestore();
      finish.mockRestore();
      db.close();
    }
  },
);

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
    const { promise: waitingStarted, resolve } = Promise.withResolvers();
    const waiting = p.call(
      {
        action: 'wait',
        runIds: [runId],
        ...(['poll', 'timeout'].includes(end) ? { timeoutMs: end === 'poll' ? 0 : 10 } : {}),
      },
      controller.signal,
      resolve,
    );
    if (end === 'cancel' || end === 'timeout') await waitingStarted;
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
    const { promise: waitingStarted, resolve } = Promise.withResolvers();
    const waiting = p.call(
      { action: 'wait', runIds: [runId], ...(end === 'timeout' ? { timeoutMs: 10 } : {}) },
      controller.signal,
      resolve,
    );
    await waitingStarted;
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

test('busy mixed batch preserves other drafts and reports only the unconsumed failed run', async () => {
  const p = parent();
  await p.start();
  const [a, b] = await launch(p, 2);
  complete(a.child);
  complete(b.child, { code: 31, stderr: 'Broken worker' });
  await flush();
  assert.equal(p.send.mock.calls.length, 0);
  assert.equal(vi.getTimerCount(), 0, 'busy completion does not poll');
  await p.call({ action: 'wait', runIds: [a.runId] });
  const other = {
    type: 'custom_message',
    customType: 'other',
    content: 'Other work',
    display: false,
  };
  assert.deepEqual(await p.boundary({ before: () => ({ entries: [other] }) }), {
    continued: true,
    errors: [],
  });
  assert.equal(p.ctx.sessionManager.getBranch()[0].customType, 'other');
  assert.deepEqual(
    notices(p)[0].details.runs.map((run) => run.runId),
    [b.runId],
  );
  assert.equal(notices(p)[0].details.runs[0].status, 'failed');
  assert.equal(notices(p)[0].details.runs[0].summary, 'Broken worker');
  await p.event('turn_start');
  assert.deepEqual(await p.boundary(), { continued: false, errors: [] });
  await p.event('agent_settled');
  b.child.emit('close', 31, null);
  await flush();
  assert.equal(p.send.mock.calls.length, 0, 'committed batch is not also sent from idle');
});

for (const outcome of ['error', 'aborted']) {
  test(`${outcome} before settlement preserves ordinary later notifications`, async () => {
    const p = parent();
    await p.start();
    const [run] = await launch(p);
    complete(run.child);
    await flush();
    // A parent abort skips the boundary entirely; an error reaches it without a proposal.
    if (outcome === 'error') {
      assert.deepEqual(await p.boundary({ outcome }), { continued: false, errors: [] });
    }
    assert.deepEqual(notices(p), []);
    await p.event('agent_settled', { aborted: outcome === 'aborted' });
    await flush();
    assert.equal(p.send.mock.calls.length, 1);
    assert.equal(p.send.mock.calls[0][0].details.runs[0].runId, run.runId);
  });
}

for (const end of ['abort', 'override continuation']) {
  test(`${end} after draft commitment never resends it, but a late arrival still wakes`, async () => {
    const p = parent();
    await p.start();
    const [a, b] = await launch(p, 2);
    complete(a.child);
    await vi.advanceTimersByTimeAsync(0); // Let the close observer reconcile before the boundary.
    const boundary = await p.boundary({
      later: async (_event, ctx) => {
        complete(b.child);
        if (end === 'abort') await ctx.abort();
        return { continue: false };
      },
    });
    assert.deepEqual(boundary, { continued: false, errors: [] });
    assert.deepEqual(
      notices(p)[0].details.runs.map((run) => run.runId),
      [a.runId],
    );
    await p.event('agent_settled', { aborted: end === 'abort' });
    await flush();
    assert.equal(p.send.mock.calls.length, 1);
    assert.deepEqual(
      p.send.mock.calls[0][0].details.runs.map((run) => run.runId),
      [b.runId],
    );
    a.child.emit('close', 0, null);
    b.child.emit('close', 0, null);
    await flush();
    assert.equal(p.send.mock.calls.length, 1);
    assert.equal(vi.getTimerCount(), 0);
  });
}

for (const replacement of ['replaced', 'invalid']) {
  test(`${replacement} boundary draft stays recoverable without reoffer or idle retry spin`, async () => {
    const p = parent();
    await p.start();
    const [run] = await launch(p);
    complete(run.child);
    await vi.advanceTimersByTimeAsync(0);
    const boundary = await p.boundary({
      later: () => ({
        entries:
          replacement === 'invalid'
            ? [{ type: 'context_edit', targetId: 'missing', replacement: null }]
            : [
                {
                  type: 'custom_message',
                  customType: 'other',
                  content: 'Other work',
                  display: false,
                },
              ],
      }),
    });
    assert.equal(boundary.continued, replacement === 'replaced');
    assert.equal(boundary.errors.length > 0, replacement === 'invalid');
    assert.deepEqual(notices(p), []);
    if (boundary.continued) {
      await p.event('agent_start');
      await p.event('turn_start');
      assert.deepEqual(await p.boundary(), { continued: false, errors: [] });
    }
    await p.event('agent_settled');
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(p.send.mock.calls.length, 0);
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(state(run.runId).status, 'completed');
    await p.start();
    assert.deepEqual(await p.boundary(), { continued: true, errors: [] });
    assert.equal(
      notices(p).length,
      1,
      'a later admitted activity can report the uncommitted result',
    );
    await p.event('turn_start');
    await p.event('agent_settled');
    await flush();
    assert.equal(p.send.mock.calls.length, 0);
    assert.equal(
      (await p.call({ action: 'wait', runIds: [run.runId] })).runs[0].result,
      'Finished work',
    );
  });
}

for (const when of ['before settled', 'after our settled handler']) {
  test(`completion ${when} receives one ordinary idle notice`, async () => {
    const p = parent();
    await p.start();
    const [run] = await launch(p);
    assert.deepEqual(await p.boundary(), { continued: false, errors: [] });
    if (when === 'before settled') {
      complete(run.child);
      await flush();
      assert.equal(p.send.mock.calls.length, 0);
    }
    await p.event('agent_settled');
    if (when !== 'before settled') complete(run.child);
    await flush();
    assert.equal(p.send.mock.calls.length, 1);
  });
}

for (const maintenance of ['manual compaction', 'tree summary']) {
  test(`failed preparation followed by ${maintenance} does not strand a completion`, async () => {
    const p = parent();
    const [run] = await launch(p);
    const host = await p.failPreparation();
    // These are the actual busy-state fields set by compact/navigateTree, not an agent run.
    host[
      maintenance === 'manual compaction'
        ? '_compactionAbortController'
        : '_branchSummaryAbortController'
    ] = new AbortController();
    assert.equal(p.ctx.isIdle(), false);
    assert.equal(host.isStreaming, false);
    const record = p.send.getMockImplementation();
    host._startRun = vi.fn();
    p.send.mockImplementation((message, options) => {
      record(message);
      return host.sendCustomMessage(message, options);
    });
    complete(run.child);
    await flush();
    assert.equal(p.send.mock.calls.length, 1);
    assert.equal(
      host._startRun.mock.calls.length,
      1,
      'host retains its ordinary custom-run branch',
    );
    assert.equal(vi.getTimerCount(), 0);
  });
}

test('overlapping multi-run waits retain their holds and a terminal cancellation consumes them', async () => {
  const p = parent();
  const [a, b, c] = await launch(p, 3);
  const first = new AbortController();
  const second = new AbortController();
  const ab = p.call({ action: 'wait', runIds: [a.runId, b.runId] }, first.signal);
  const bc = p.call({ action: 'wait', runIds: [b.runId, c.runId] }, second.signal);
  complete(a.child);
  await flush();
  assert.equal(p.send.mock.calls.length, 0);
  first.abort();
  assert.equal((await ab).timedOut, true);
  complete(b.child);
  await flush();
  assert.equal(p.send.mock.calls.length, 0, 'B remains held by the overlapping wait');
  second.abort();
  complete(c.child);
  assert.equal((await bc).timedOut, false);
  await flush();
  assert.equal(p.send.mock.calls.length, 0);
});

test('same-ID replacement clears a staged proposal and activity hold without acquiring late exits', async () => {
  const p = parent();
  await p.start();
  const [a, b] = await launch(p, 2);
  complete(a.child);
  await p.boundary();
  await p.event('session_shutdown');
  await p.event('session_start');
  complete(b.child);
  await flush();
  assert.equal(p.send.mock.calls.length, 0);
  const [fresh] = await launch(p);
  complete(fresh.child);
  await flush();
  assert.equal(p.send.mock.calls.length, 1);
  assert.deepEqual(
    p.send.mock.calls[0][0].details.runs.map((run) => run.runId),
    [fresh.runId],
  );
});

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
