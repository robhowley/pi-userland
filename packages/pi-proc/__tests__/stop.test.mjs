import assert from 'node:assert/strict';
import childProcess, { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, test, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { openTestLedger, seedRun, withRunDb } from './ledger-fixture.mjs';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-stop-'));
const home = join(root, 'state');
const ledgerDir = join(home, 'ledger');
process.env.PI_PROC_HOME = home;
const ledger = await openTestLedger(ledgerDir);
process.env.PI_CODING_AGENT_DIR = join(root, 'profile');
const binary = join(root, 'fake-pi.cjs');
copyFileSync(new URL('./stop-fixture.cjs', import.meta.url), binary);
chmodSync(binary, 0o755);
process.env.PI_PROC_BIN = binary;
const { default: piProc } = await import('../extensions/proc/index.ts');
const hooks = new Map();
const notifications = [];
let tool;
piProc({
  registerCommand() {},
  registerMessageRenderer() {},
  on: (event, callback) => hooks.set(event, callback),
  sendMessage: (message) => notifications.push(message),
  registerTool: (value) => (tool = value),
});
const ctx = {
  cwd: root,
  hasUI: false,
  sessionManager: { getSessionId: () => 'stop-tests' },
};
await hooks.get('session_start')({}, ctx);
const execute = (params, signal = new AbortController().signal) =>
  tool.execute('stop-test', params, signal, () => {}, ctx);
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
const call = async (params, signal) => decode(await execute(params, signal));
const stop = (...runIds) => call({ action: 'stop', runIds });
const state = (id) => ledger.read(id);
const replaceIdentity = (id, identity, pid) =>
  withRunDb(ledgerDir, (db) =>
    db
      .prepare(
        'UPDATE runs SET process_identity = ?, pid = ?, revision = revision + 1 WHERE run_id = ?',
      )
      .run(identity, pid, id),
  );
const ownsSession = (id) =>
  withRunDb(
    ledgerDir,
    (db) => db.prepare('SELECT owns_session FROM runs WHERE run_id = ?').get(id).owns_session,
  );
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
async function until(predicate, message, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!predicate() && Date.now() < deadline) await pause();
  assert.ok(predicate(), message);
}

// kill(pid, 0) also reports zombies as alive. Stop must remove live work, not zombies.
function processTable() {
  return execFileSync('ps', ['-axo', 'pid=,pgid=,stat=,args='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => {
      const [, pid, pgid, status, args] = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/);
      return { pid: Number(pid), pgid: Number(pgid), status, args };
    })
    .filter((row) => !row.status.startsWith('Z'));
}
const liveGroup = (pid) => processTable().filter((row) => row.pgid === pid);
const livePid = (pid) => processTable().some((row) => row.pid === pid);
const launched = [];
const workers = new Set();

async function launch(options = {}, send = call) {
  const path = join(root, randomUUID());
  const run = await send({
    action: 'run',
    mode: 'detached',
    prompt: JSON.stringify({ path, behavior: 'graceful', ...options }),
  });
  // Track the real group before any test deliberately corrupts its persisted PID.
  const saved = state(run.runId);
  const fixture = { ...run, path, group: saved.pid, detached: options.detached };
  launched.push(fixture);
  await until(() => existsSync(path + '.ready'), 'fixture installed its TERM handlers');
  Object.assign(fixture, JSON.parse(readFileSync(path + '.ready', 'utf8')));
  return fixture;
}

async function worker() {
  const child = fork(join(import.meta.dirname, 'process-child.mjs'), [], {
    cwd: root,
    env: { ...process.env, PI_PROC_TEST_CWD: root },
    execArgv: ['--experimental-strip-types'],
    silent: true,
  });
  workers.add(child);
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
    const pending = message();
    child.send(params);
    const response = await pending;
    assert.equal(await exited, 0, stderr);
    workers.delete(child);
    return decode(response);
  };
}

function assertStopped(response, fixture, outcome = 'stopped') {
  assert.equal(response.action, 'stop');
  assert.equal(response.runs.length, 1);
  const [run] = response.runs;
  assert.equal(run.runId, fixture.runId);
  assert.equal(run.sessionId, fixture.sessionId);
  assert.equal(run.outcome, outcome);
  assert.ok(['completed', 'failed'].includes(run.status), 'existing terminal status, not stopped');
  assert.equal(liveGroup(fixture.group).length, 0, 'no original group work survives success');
  assert.ok(!['stopped', 'cancelled', 'canceled'].includes(state(run.runId).status));
}

function assertRefused(response, fixture) {
  assert.equal(response.action, 'stop');
  const run = response.runs.find((run) => run.runId === fixture.runId);
  assert.equal(run.outcome, 'refused');
  assert.equal(typeof run.error, 'string');
  assert.ok(run.error.trim(), 'refusal explains why signaling is unsafe');
  assert.ok(livePid(fixture.pid), 'refused live work remains untouched');
  assert.ok(!existsSync(fixture.path + '.term'), 'refused work received no TERM');
}

afterEach(async () => {
  for (const child of workers) child.kill();
  workers.clear();
  for (const fixture of launched) writeFileSync(fixture.path + '.release', 'release');
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const fixture of launched) {
    if (!fixture.child && existsSync(fixture.path + '.descendant.ready'))
      fixture.child = Number(readFileSync(fixture.path + '.descendant.ready', 'utf8'));
    // Only use captured real groups, never a deliberately replaced ledger PID.
    for (const pid of [fixture.group, fixture.detached ? fixture.child : undefined]) {
      if (!pid || !liveGroup(pid).length) continue;
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH' && !(error.code === 'EPERM' && !liveGroup(pid).length))
          throw error;
      }
    }
  }
  await until(
    () => launched.every((fixture) => !liveGroup(fixture.group).length && !livePid(fixture.child)),
    'test process groups cleaned up',
  );
  launched.length = 0;
});
afterAll(async () => {
  await hooks.get('session_shutdown')({}, ctx);
  ledger.close();
  rmSync(root, { recursive: true, force: true });
});

test('stop is exposed on the existing pi_process schema without caller signal/grace controls', () => {
  assert.equal(tool.name, 'pi_process');
  assert.ok(tool.parameters.properties.action.anyOf.some((action) => action.const === 'stop'));
  assert.equal(tool.parameters.properties.runIds.items.type, 'string');
  for (const name of ['signal', 'graceMs', 'killAfterMs'])
    assert.equal(tool.parameters.properties[name], undefined);
});

test('launch persists a start identity for the private, run-marked group leader', async () => {
  const fixture = await launch();
  const saved = state(fixture.runId);
  assert.equal(typeof saved.processIdentity, 'string');
  assert.ok(saved.processIdentity.length);
  const leader = processTable().find((row) => row.pid === saved.pid);
  assert.ok(leader);
  assert.equal(leader.pgid, saved.pid);
  assert.ok(leader.args.includes(fixture.runId), 'live shell argv carries the run marker');
});

test('graceful stop signals TERM, returns a terminal snapshot, and is idempotent', async () => {
  const fixture = await launch();
  const stopped = await stop(fixture.runId, fixture.runId);
  assertStopped(stopped, fixture);
  assert.ok(existsSync(fixture.path + '.term'));
  assert.equal(stopped.runs[0].logPath, join(ledgerDir, 'runs', fixture.runId, 'stdout.log'));
  assertStopped(await stop(fixture.runId), fixture, 'already_exited');
});

test('stop reports confirmed group death separately from a broken run snapshot', async () => {
  const fixture = await launch();
  const log = join(ledgerDir, 'runs', fixture.runId, 'stdout.log');
  rmSync(log);
  mkdirSync(log);

  const { runs } = await stop(fixture.runId);
  assert.equal(liveGroup(fixture.group).length, 0);
  assert.ok(existsSync(fixture.path + '.term'));
  assert.equal(runs[0].outcome, 'failed', 'the current schema still requires a failed outcome');
  assert.equal(runs[0].status, 'running', 'the fallback is the pre-stop snapshot');
  assert.match(
    runs[0].error,
    /Process group stopped; using pre-stop status because the updated run snapshot could not be read: .*EISDIR/,
  );
});

test('ignored TERM escalates after the fixed grace and confirms group death within a bound', async () => {
  const fixture = await launch({ behavior: 'ignore' });
  const started = Date.now();
  assertStopped(await stop(fixture.runId), fixture);
  const elapsed = Date.now() - started;
  assert.ok(existsSync(fixture.path + '.term'));
  assert.ok(elapsed >= 900, `TERM grace was not skipped (${elapsed} ms)`);
  assert.ok(elapsed < 4500, `stop remained bounded (${elapsed} ms)`);
}, 10000);

test.each(['graceful', 'ignore'])(
  'stop removes an ordinary %s descendant even when the direct Pi child exits on TERM',
  async (descendant) => {
    const fixture = await launch({ descendant });
    const started = Date.now();
    assertStopped(await stop(fixture.runId), fixture);
    assert.ok(existsSync(fixture.path + '.term'), 'direct child received TERM');
    assert.ok(existsSync(fixture.path + '.descendant.term'), 'descendant received group TERM');
    assert.equal(livePid(fixture.pid), false);
    assert.equal(livePid(fixture.child), false);
    if (descendant === 'ignore') assert.ok(Date.now() - started >= 900);
  },
  10000,
);

test('a process that has already exited returns already_exited without changing its result', async () => {
  const fixture = await launch();
  writeFileSync(fixture.path + '.release', 'release');
  const waited = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 3000 });
  await until(() => !liveGroup(fixture.group).length, 'normal group exit');
  const stopped = await stop(fixture.runId);
  assertStopped(stopped, fixture, 'already_exited');
  const { outcome, ...snapshot } = stopped.runs[0];
  assert.equal(outcome, 'already_exited');
  assert.deepEqual(snapshot, waited.runs[0]);
});

test('concurrent cross-process stops are idempotent and detached work survives its launcher', async () => {
  const launcher = await worker();
  const fixture = await launch({ behavior: 'ignore' }, launcher);
  assert.ok(livePid(fixture.pid), 'detached child survives launcher exit');
  const stoppers = await Promise.all([worker(), worker()]);
  const responses = await Promise.all(
    stoppers.map((send) => send({ action: 'stop', runIds: [fixture.runId] })),
  );
  for (const response of responses) {
    assert.ok(
      ['stopped', 'already_exited'].includes(response.runs[0].outcome),
      JSON.stringify(response),
    );
    assertStopped(response, fixture, response.runs[0].outcome);
  }
  assert.ok(responses.some((response) => response.runs[0].outcome === 'stopped'));
  assertStopped(await stop(fixture.runId), fixture, 'already_exited');
}, 20000);

test.each([
  ['identity', 'exits'],
  ['identity', 'survives'],
  ['signal', 'exits'],
  ['signal', 'survives'],
])(
  'a concurrent Linux kill causes an escalation %s error while group work %s',
  async (fault, ending) => {
    const runId = randomUUID();
    const pid = 1073741824;
    mkdirSync(join(ledgerDir, 'runs', runId), { recursive: true });
    seedRun(ledgerDir, {
      runId,
      sessionId: randomUUID(),
      cwd: root,
      mode: 'detached',
      status: 'running',
      startedAt: new Date().toISOString(),
      pid,
      processIdentity: 'linux:123',
    });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    const read = fs.readFileSync;
    const exec = childProcess.execFileSync;
    const kill = process.kill;
    const signals = [];
    let identities = 0;
    let terminating = false;
    let probes = 0;
    let gone = false;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vi.useFakeTimers();
    const reads = vi.spyOn(fs, 'readFileSync').mockImplementation((path, ...args) => {
      if (path === `/proc/${pid}/stat`) {
        const fields = Array(20).fill('0');
        fields[0] = 'S';
        fields[2] = String(pid);
        fields[19] = '123';
        return `${pid} (sh) ${fields.join(' ')}`;
      }
      if (path === `/proc/${pid}/cmdline`) {
        // The other stopper kills the group between our stat and argv reads.
        if (++identities === 2 && fault === 'identity') terminating = true;
        return terminating ? '' : `/bin/sh\0-c\0script\0pi-proc:${runId}\0`;
      }
      return read(path, ...args);
    });
    const processes = vi
      .spyOn(childProcess, 'execFileSync')
      .mockImplementation((file, args, ...rest) => {
        if (file === '/bin/ps' && args.join(' ') === '-axo pid=,pgid=,stat=') {
          // A killed child can still appear live while the leader is already gone.
          if (terminating && ++probes > 1 && ending === 'exits') gone = true;
          return gone ? '1 1 S\n' : `${terminating ? pid + 1 : pid} ${pid} S\n`;
        }
        return exec(file, args, ...rest);
      });
    const signaling = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (Math.abs(target) !== pid) return kill(target, signal);
      if (signal !== 0) signals.push(signal);
      if (signal === 'SIGKILL') {
        terminating = true;
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      }
      if (gone) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      return true;
    });
    syncBuiltinESMExports();
    try {
      const started = Date.now();
      const pending = stop(runId);
      await vi.runAllTimersAsync();
      const response = await pending;
      assert.ok(Date.now() - started <= 2000, 'original grace and confirmation bound');
      assert.deepEqual(
        signals,
        fault === 'identity' ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL'],
        'no unverified or retried signals',
      );
      assert.equal(identities, 2, 'escalation rechecks identity');
      assert.equal(
        response.runs[0].outcome,
        ending === 'exits' ? 'stopped' : 'failed',
        JSON.stringify(response),
      );
      if (ending === 'survives') {
        assert.equal(response.runs[0].status, 'running');
        assert.match(
          response.runs[0].error,
          fault === 'identity' ? /Cannot verify process group leader/ : /kill EPERM/,
        );
      }
    } finally {
      reads.mockRestore();
      processes.mockRestore();
      signaling.mockRestore();
      syncBuiltinESMExports();
      Object.defineProperty(process, 'platform', platform);
      vi.useRealTimers();
      withRunDb(ledgerDir, (db) => db.prepare('DELETE FROM runs WHERE run_id = ?').run(runId));
      rmSync(join(ledgerDir, 'runs', runId), { recursive: true, force: true });
    }
  },
);

test('stop validates every ID and record before signaling any group', async () => {
  const fixture = await launch();
  for (const [runIds, error] of [
    [undefined, /runIds/],
    [[], /runIds/],
    [[fixture.runId, ''], /Invalid run ID/],
    [[fixture.runId, '../bad'], /Invalid run ID/],
    [[fixture.runId, randomUUID()], /Unknown run/],
  ]) {
    const response = await execute({ action: 'stop', runIds });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, error);
    assert.ok(!existsSync(fixture.path + '.term'));
    assert.ok(livePid(fixture.pid));
  }
});

test('pre-aborted stop sends no signal', async () => {
  const fixture = await launch();
  await execute({ action: 'stop', runIds: [fixture.runId] }, AbortSignal.abort());
  assert.ok(livePid(fixture.pid));
  assert.ok(!existsSync(fixture.path + '.term'));
});

test('abort after TERM does not abandon bounded escalation', async () => {
  const fixture = await launch({ behavior: 'ignore' });
  const controller = new AbortController();
  const pending = execute({ action: 'stop', runIds: [fixture.runId] }, controller.signal);
  await until(() => existsSync(fixture.path + '.term'), 'stop sent TERM');
  controller.abort();
  assertStopped(decode(await pending), fixture);
}, 10000);

test.each(['missing', 'mismatched'])(
  '%s process start identity refuses signaling without making the run unreadable',
  async (identity) => {
    const fixture = await launch();
    const saved = state(fixture.runId);
    replaceIdentity(
      fixture.runId,
      identity === 'missing' ? null : 'not-the-live-process-start-identity',
      saved.pid,
    );
    const waited = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 0 });
    assert.equal(waited.runs[0].status, 'running');
    assertRefused(await stop(fixture.runId), fixture);
    assert.equal(ownsSession(fixture.runId), 1);
  },
);

test('a different live group with a valid start identity but wrong run marker is untouched', async () => {
  const target = await launch();
  const unrelated = await launch();
  const other = state(unrelated.runId);
  replaceIdentity(target.runId, other.processIdentity, other.pid);
  assertRefused(await stop(target.runId), target);
  assert.ok(livePid(unrelated.pid));
  assert.ok(!existsSync(unrelated.path + '.term'));
  assert.notEqual(state(target.runId).status, 'completed');
});

test('one refusal does not prevent a later valid run from being stopped', async () => {
  const refused = await launch();
  const valid = await launch();
  replaceIdentity(refused.runId, null, state(refused.runId).pid);
  const response = await stop(refused.runId, valid.runId);
  assert.equal(response.runs.length, 2);
  assertRefused(response, refused);
  assertStopped(
    { action: response.action, runs: [response.runs.find((run) => run.runId === valid.runId)] },
    valid,
  );
});

test('escalation rechecks the live leader identity after TERM', async () => {
  const fixture = await launch({ behavior: 'ignore' });
  const pending = execute({ action: 'stop', runIds: [fixture.runId] });
  await until(() => existsSync(fixture.path + '.term'), 'TERM sent before leader loss');
  process.kill(fixture.group, 'SIGKILL');
  await until(() => !livePid(fixture.group), 'leader exited during grace');
  const response = decode(await pending);
  assert.ok(['refused', 'failed'].includes(response.runs[0].outcome));
  assert.ok(response.runs[0].error);
  assert.ok(livePid(fixture.pid), 'no escalation without the original live leader');
}, 10000);

test('a gone leader with surviving group work is refused and keeps the session locked', async () => {
  const fixture = await launch({ behavior: 'ignore', descendant: 'ignore' });
  process.kill(fixture.group, 'SIGKILL');
  await until(() => !livePid(fixture.group), 'leader exited');
  assert.ok(livePid(fixture.pid));
  // Even an old completion marker is not proof that the process group is empty.
  writeFileSync(join(ledgerDir, 'runs', fixture.runId, 'exit'), '0');
  const waited = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 0 });
  assert.equal(waited.runs[0].status, 'completed');
  assertRefused(await stop(fixture.runId), fixture);
  const rejected = await execute({ action: 'run', prompt: 'unused', sessionId: fixture.sessionId });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /already running/);
  assert.equal(ownsSession(fixture.runId), 1);
});

test('stop does not claim separately detached descendants were terminated', async () => {
  const fixture = await launch({ descendant: 'ignore', detached: true });
  assertStopped(await stop(fixture.runId), fixture);
  assert.ok(livePid(fixture.child), 'separate group remains outside the stop boundary');
  assert.ok(!existsSync(fixture.path + '.descendant.term'));
});

test('async stop consumes its terminal completion without duplicate notifications and releases ownership', async () => {
  const before = notifications.length;
  const fixture = await launch({}, (params) => call({ ...params, mode: 'async' }));
  assertStopped(await stop(fixture.runId), fixture);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(notifications.length, before);
  assertStopped(await stop(fixture.runId), fixture, 'already_exited');
  const resumed = await launch({}, (params) => call({ ...params, sessionId: fixture.sessionId }));
  assert.equal(resumed.sessionId, fixture.sessionId);
  assert.equal(ownsSession(resumed.runId), 1);
  assert.equal(ownsSession(fixture.runId), 0);
});

test('wait timeout and abort only stop waiting; a later explicit stop still terminates the group', async () => {
  const fixture = await launch();
  const timed = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 10 });
  assert.equal(timed.timedOut, true);
  const controller = new AbortController();
  const pending = call({ action: 'wait', runIds: [fixture.runId] }, controller.signal);
  controller.abort();
  assert.equal((await pending).runs[0].status, 'running');
  assert.ok(livePid(fixture.pid));
  assert.ok(!existsSync(fixture.path + '.term'));
  assertStopped(await stop(fixture.runId), fixture);
});
