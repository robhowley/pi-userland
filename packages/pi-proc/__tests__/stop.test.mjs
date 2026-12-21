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
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import timers from 'node:timers/promises';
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
const { default: piProc, readRunTree } = await import('../extensions/proc/index.ts');
const { RunLedger } = await import('../extensions/proc/ledger.ts');
const hooks = new Map();
const notifications = [];
let tool;
let proc;
piProc({
  registerCommand: (_name, command) => (proc = command),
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

function trackFixture(run, path, detached) {
  // Track the real group before any test deliberately corrupts its persisted PID.
  const fixture = { ...run, path, group: state(run.runId).pid, detached };
  launched.push(fixture);
  return fixture;
}

async function readyFixture(fixture) {
  const file = fixture.path + '.ready';
  await until(() => existsSync(file), 'fixture installed its TERM handlers');
  Object.assign(fixture, JSON.parse(readFileSync(file, 'utf8')));
  return fixture;
}

async function launch(options = {}, send = call) {
  const path = join(root, randomUUID());
  const run = await send({
    action: 'run',
    mode: 'detached',
    prompt: JSON.stringify({ path, behavior: 'graceful', ...options }),
  });
  return readyFixture(trackFixture(run, path, options.detached));
}

async function launchSyncDeadline({ workerOptions, ...params }, signal, onRunning) {
  const path = join(root, randomUUID());
  const preview = Promise.withResolvers();
  const response = tool.execute(
    'sync-deadline',
    {
      action: 'run',
      prompt: JSON.stringify({ path, behavior: 'graceful', ...workerOptions }),
      ...params,
    },
    signal,
    ({ details }) => {
      const fixture = trackFixture(details.runningPreview, path);
      preview.resolve(fixture);
      onRunning?.(fixture);
    },
    ctx,
  );
  const fixture = await Promise.race([
    preview.promise,
    response.then((result) => assert.fail(result.content[0].text)),
  ]);
  await readyFixture(fixture);
  return { fixture, response };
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
  assert.equal(state(run.runId).stoppedAt, undefined);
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
  const noteStopped = RunLedger.prototype.noteStopped;
  let terminal;
  const evidence = vi
    .spyOn(RunLedger.prototype, 'noteStopped')
    .mockImplementationOnce(async function (initial) {
      // Publish the terminal observation after the group is gone but before the stopper writes.
      await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 0 });
      terminal = state(fixture.runId);
      assert.ok(['completed', 'failed'].includes(terminal.status));
      assert.equal(terminal.stoppedAt, undefined);
      await noteStopped.call(this, initial);
    });
  try {
    const stopped = await stop(fixture.runId, fixture.runId);
    assertStopped(stopped, fixture);
    assert.ok(existsSync(fixture.path + '.term'));
    assert.equal(stopped.runs[0].logPath, join(ledgerDir, 'runs', fixture.runId, 'stdout.log'));
    assert.equal(readFileSync(join(ledgerDir, 'runs', fixture.runId, 'exit'), 'utf8'), '0');
    const tree = await readRunTree(ctx.sessionManager.getSessionId());
    assert.equal(tree.rows.find((row) => row.runId === fixture.runId).status, 'stopped');
    const { stoppedAt, ...saved } = state(fixture.runId);
    assert.ok(stoppedAt);
    assert.deepEqual(saved, terminal);
    assert.equal(saved.ownsSession, true);
    assertStopped(await stop(fixture.runId), fixture, 'already_exited');
    assert.deepEqual(state(fixture.runId), { ...terminal, stoppedAt });
  } finally {
    evidence.mockRestore();
  }
});

test.each([
  'running',
  'exit marker',
  'corrupt marker',
  'deadline with corrupt marker',
  'deadline with valid marker',
  'non-regular marker',
  'finished during read',
  'unverifiable',
])(
  'k handles %s from the ledger overlay',
  async (stateAtKeypress) => {
    const fixture = await launch();
    const other = await launch();
    const { runId } = fixture;
    const exitPath = join(ledgerDir, 'runs', runId, 'exit');
    const ready = Promise.withResolvers();
    const theme = { fg: (_color, text) => text, style: (text) => text };
    const showHistory = stateAtKeypress === 'running';
    const stoppedBefore = showHistory
      ? (await readRunTree(ctx.sessionManager.getSessionId())).rows.filter(
          (row) => row.status === 'stopped',
        ).length
      : 0;
    const open = proc.handler(showHistory ? 'ls' : 'ps', {
      ...ctx,
      mode: 'tui',
      ui: {
        custom: (factory) =>
          new Promise((done) => {
            ready.resolve(
              factory(
                { terminal: { rows: 24, columns: 80 }, requestRender() {} },
                theme,
                undefined,
                done,
              ),
            );
          }),
      },
    });
    const panel = await ready.promise;
    const view = () => stripVTControlCharacters(panel.render(78).join('\n'));
    try {
      const id = runId.slice(0, 8);
      const selected = new RegExp(`▸ .*${id}`);
      await vi.waitFor(
        () => {
          const rendered = view();
          assert.match(rendered, new RegExp(`◷ .*${id}`));
          assert.match(rendered, new RegExp(`◷ .*${other.runId.slice(0, 8)}`));
        },
        { timeout: 4000 },
      );
      // This shared command instance may still require navigation after a prior stop.
      panel.handleInput(selected.test(view()) ? '\x1b[A' : '\x1b[B');
      assert.match(view(), selected);
      const corrupt =
        stateAtKeypress === 'corrupt marker' || stateAtKeypress === 'deadline with corrupt marker';
      if (
        stateAtKeypress === 'deadline with corrupt marker' ||
        stateAtKeypress === 'deadline with valid marker'
      ) {
        withRunDb(ledgerDir, (db) =>
          db
            .prepare('UPDATE runs SET error = ?, revision = revision + 1 WHERE run_id = ?')
            .run(timeoutError, runId),
        );
      }
      if (stateAtKeypress === 'exit marker' || stateAtKeypress === 'deadline with valid marker')
        writeFileSync(exitPath, '0');
      if (corrupt) writeFileSync(exitPath, '1234');
      if (stateAtKeypress === 'non-regular marker') mkdirSync(exitPath);
      if (stateAtKeypress === 'unverifiable') replaceIdentity(runId, null, state(runId).pid);
      panel.handleInput('k');
      if (stateAtKeypress === 'finished during read') {
        // Another observer finishes the ledger row while the panel checks the marker.
        withRunDb(ledgerDir, (db) =>
          db
            .prepare(
              `UPDATE runs SET status = 'completed', exit_code = 0, finished_at = ?,
             revision = revision + 1 WHERE run_id = ?`,
            )
            .run(new Date().toISOString(), runId),
        );
      }
      const label = {
        running: 'Stopped',
        'exit marker': 'Already exited',
        'corrupt marker': 'Stop refused',
        'deadline with corrupt marker': 'Stop refused',
        'deadline with valid marker': 'Stopped',
        'non-regular marker': 'Stop refused',
        'finished during read': 'Already exited',
        unverifiable: 'Stop refused',
      }[stateAtKeypress];
      await vi.waitFor(() => assert.match(view(), new RegExp(`${label}: ${id}`)), {
        timeout: 4000,
      });
      if (stateAtKeypress === 'running') {
        assert.ok(state(runId).stoppedAt);
        await vi.waitFor(() => {
          assert.match(view(), new RegExp(`■ .*${id}`));
          assert.match(view(), new RegExp(`\\b${stoppedBefore + 1} stopped\\b`));
        });
      } else {
        assert.equal(state(runId).stoppedAt, undefined);
      }
      if (corrupt) assert.match(view(), /Cannot read exit marker: Invalid exit marker/);
      if (stateAtKeypress === 'non-regular marker')
        assert.match(view(), /Cannot read exit marker: Exit marker is not/);
      if (label === 'Stopped') {
        assert.ok(existsSync(fixture.path + '.term'));
        assert.equal(liveGroup(fixture.group).length, 0);
      } else {
        assert.ok(!existsSync(fixture.path + '.term'));
        assert.ok(livePid(fixture.pid));
      }
      assert.ok(!existsSync(other.path + '.term'));
      assert.ok(livePid(other.pid));
    } finally {
      panel.handleInput('\x1b');
      await open;
      if (stateAtKeypress === 'non-regular marker')
        rmSync(exitPath, { recursive: true, force: true });
    }
  },
  10000,
);

test.each(['snapshot', 'evidence'])(
  'stop reports confirmed group death even if %s fails',
  async (failure) => {
    const fixture = await launch();
    if (failure === 'snapshot') {
      const log = join(ledgerDir, 'runs', fixture.runId, 'stdout.log');
      rmSync(log);
      mkdirSync(log);
    } else {
      withRunDb(ledgerDir, (db) =>
        db.exec(`
      CREATE TRIGGER reject_stopped_write BEFORE UPDATE OF stopped_at ON runs
      WHEN NEW.run_id = '${fixture.runId}'
      BEGIN SELECT RAISE(ABORT, 'injected stop write failure'); END;
    `),
      );
    }
    try {
      const { runs } = await stop(fixture.runId);
      assert.equal(liveGroup(fixture.group).length, 0);
      assert.ok(existsSync(fixture.path + '.term'));
      const [run] = runs;
      assert.equal(run.outcome, 'failed', 'the current schema still requires a failed outcome');
      if (failure === 'snapshot') {
        assert.ok(state(fixture.runId).stoppedAt);
        assert.equal(run.status, 'running', 'the fallback is the pre-stop snapshot');
        assert.match(
          run.error,
          /Process group stopped; using pre-stop status because the updated run snapshot could not be read: .*EISDIR/,
        );
      } else {
        assert.equal(state(fixture.runId).stoppedAt, undefined);
        assert.ok(
          ['completed', 'failed'].includes(run.status),
          'the final lifecycle snapshot was still read',
        );
        assert.match(
          run.error,
          /Process group stopped; could not record explicit stop: .*injected stop write failure/,
        );
      }
    } finally {
      if (failure === 'evidence')
        withRunDb(ledgerDir, (db) => db.exec('DROP TRIGGER reject_stopped_write'));
    }
  },
);

test('ignored TERM escalates after the fixed grace and confirms group death within a bound', async () => {
  const fixture = await launch({ behavior: 'ignore' });
  const started = Date.now();
  assertStopped(await stop(fixture.runId), fixture);
  const elapsed = Date.now() - started;
  assert.ok(!existsSync(join(ledgerDir, 'runs', fixture.runId, 'exit')));
  const saved = state(fixture.runId);
  assert.ok(saved.stoppedAt, 'another ledger connection sees the explicit stop');
  assert.equal(saved.status, 'failed');
  assert.equal(saved.error, 'Pi process exited without reporting completion');
  const tree = await readRunTree(ctx.sessionManager.getSessionId());
  assert.equal(tree.rows.find((row) => row.runId === fixture.runId).status, 'stopped');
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

test('a natural nonzero exit is failed, not stopped, and stopping it does not change its result', async () => {
  const fixture = await launch({ exitCode: 17 });
  writeFileSync(fixture.path + '.release', 'release');
  const waited = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 3000 });
  await until(() => !liveGroup(fixture.group).length, 'normal group exit');
  const stopped = await stop(fixture.runId);
  assertStopped(stopped, fixture, 'already_exited');
  const { outcome, ...snapshot } = stopped.runs[0];
  assert.equal(outcome, 'already_exited');
  assert.deepEqual(snapshot, waited.runs[0]);
  assert.equal(snapshot.exitCode, 17);
  assert.equal(state(fixture.runId).stoppedAt, undefined);
  const tree = await readRunTree(ctx.sessionManager.getSessionId());
  const row = tree.rows.find((row) => row.runId === fixture.runId);
  assert.equal(row.status, 'failed');
  assert.equal(row.exitCode, 17);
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
  const reader = new RunLedger(ledgerDir);
  try {
    assert.ok(reader.read(fixture.runId).stoppedAt, 'a fresh reader sees the other Pi’s stop');
  } finally {
    reader.close();
  }
  assertStopped(await stop(fixture.runId), fixture, 'already_exited');
}, 20000);

test.each([
  ['identity', 'exits', null],
  ['identity', 'survives', null],
  ['signal', 'exits', null],
  ['signal', 'survives', null],
  ['signal', 'exits', 'ledger'],
  ['signal', 'exits', 0],
  ['signal', 'exits', 17],
])(
  'Linux stop with escalation %s error while group work %s (earlier completion: %s)',
  async (fault, ending, earlierCompletion) => {
    const runId = randomUUID();
    const launcherSessionId = ctx.sessionManager.getSessionId();
    const pid = 1073741824;
    const dir = join(ledgerDir, 'runs', runId);
    mkdirSync(dir, { recursive: true });
    seedRun(ledgerDir, {
      runId,
      launcherSessionId,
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
    let statsAtVerification, statsAtTerm;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vi.useFakeTimers();
    const stats = vi.spyOn(fs, 'lstatSync');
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
        if (identities === 1) {
          if (typeof earlierCompletion === 'number') {
            // The live wrapper publishes a normal exit during verification, before TERM.
            writeFileSync(join(dir, 'exit'), String(earlierCompletion));
          }
          statsAtVerification = stats.mock.calls.length;
        }
        return terminating ? '' : `/bin/sh\0-c\0script\0pi-proc:${runId}\0`;
      }
      return read(path, ...args);
    });
    const processes = vi
      .spyOn(childProcess, 'execFileSync')
      .mockImplementation((file, args, ...rest) => {
        if (file === '/bin/ps' && args.join(' ') === '-axo pid=,pgid=,stat=') {
          if (identities === 0 && earlierCompletion === 'ledger') {
            // The initial lookup is stale before the first identity verification.
            withRunDb(ledgerDir, (db) =>
              db
                .prepare(
                  "UPDATE runs SET status = 'completed', exit_code = 0, revision = revision + 1 WHERE run_id = ?",
                )
                .run(runId),
            );
          }
          // A killed child can still appear live while the leader is already gone.
          if (terminating && ++probes > 1 && ending === 'exits') gone = true;
          return gone ? '1 1 S\n' : `${terminating ? pid + 1 : pid} ${pid} S\n`;
        }
        return exec(file, args, ...rest);
      });
    const signaling = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (Math.abs(target) !== pid) return kill(target, signal);
      if (signal !== 0) signals.push(signal);
      if (signal === 'SIGTERM') statsAtTerm = stats.mock.calls.length;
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
      assert.equal(statsAtTerm, statsAtVerification, 'no ledger or marker stat after verification');
      assert.equal(identities, 2, 'escalation rechecks identity');
      assert.equal(
        response.runs[0].outcome,
        ending === 'exits' ? 'stopped' : 'failed',
        JSON.stringify(response),
      );
      if (typeof earlierCompletion === 'number') {
        const tree = await readRunTree(launcherSessionId);
        const row = tree.rows.find((row) => row.runId === runId);
        assert.equal(row.status, earlierCompletion === 0 ? 'finished' : 'failed');
        assert.equal(row.exitCode, earlierCompletion);
      }
      assert.equal(
        Boolean(state(runId).stoppedAt),
        ending === 'exits' && earlierCompletion === null,
      );
      if (ending === 'survives') {
        assert.equal(response.runs[0].status, 'running');
        assert.match(
          response.runs[0].error,
          fault === 'identity' ? /Cannot verify process group leader/ : /kill EPERM/,
        );
      }
    } finally {
      stats.mockRestore();
      reads.mockRestore();
      processes.mockRestore();
      signaling.mockRestore();
      syncBuiltinESMExports();
      Object.defineProperty(process, 'platform', platform);
      vi.useRealTimers();
      withRunDb(ledgerDir, (db) => db.prepare('DELETE FROM runs WHERE run_id = ?').run(runId));
      rmSync(dir, { recursive: true, force: true });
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

test('run deadline rejects invalid values and detached mode before admission or launch', async () => {
  const rows = () => withRunDb(ledgerDir, (db) => db.prepare('SELECT * FROM runs').all());
  const runsDir = join(ledgerDir, 'runs');
  const before = { rows: rows(), artifacts: readdirSync(runsDir).sort() };
  const spawn = vi.spyOn(childProcess, 'spawn');
  syncBuiltinESMExports();
  try {
    const base = { action: 'run', prompt: 'unused' };
    for (const timeoutMs of [0, -1, 1.5, 2_147_483_648, Infinity, NaN, '42', null]) {
      const params = { ...base, timeoutMs };
      assert.equal(Value.Check(tool.parameters, params), false);
      const response = await execute(params);
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /timeoutMs must be an integer/);
    }
    const detached = { ...base, mode: 'detached' };
    assert.ok(Value.Check(tool.parameters, detached));
    assert.equal(Value.Check(tool.parameters, { ...detached, timeoutMs: 1 }), false);
    const rejected = await execute({ ...detached, timeoutMs: 1 });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /Detached runs do not support timeoutMs/);
    assert.ok(Value.Check(tool.parameters, { ...base, timeoutMs: 1 }));
    assert.ok(Value.Check(tool.parameters, { action: 'wait', timeoutMs: 0 }));
    assert.ok(Value.Check(tool.parameters, { action: 'wait', timeoutMs: 1.5 }));
    assert.equal(spawn.mock.calls.length, 0);
    assert.deepEqual({ rows: rows(), artifacts: readdirSync(runsDir).sort() }, before);
  } finally {
    spawn.mockRestore();
    syncBuiltinESMExports();
  }
});

test('normal completion clears an unrefed deadline armed after wrapper release', async () => {
  const timeoutMs = 2_147_483_647;
  const runsDir = join(ledgerDir, 'runs');
  const before = new Set(readdirSync(runsDir));
  const nativeSetTimeout = setTimeout;
  let armed;
  const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) => {
    const handle = nativeSetTimeout(callback, ms, ...args);
    if (ms === timeoutMs) {
      const id = readdirSync(runsDir).find((id) => !before.has(id));
      armed = {
        handle,
        status: state(id)?.status,
        released: existsSync(join(runsDir, id, 'start')),
      };
    }
    return handle;
  });
  const clear = vi.spyOn(globalThis, 'clearTimeout');
  try {
    const { fixture, response } = await launchSyncDeadline({ timeoutMs });
    writeFileSync(fixture.path + '.release', 'release');
    const finished = decode(await response);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.exitCode, 0);
    assert.equal(finished.error, undefined);
    assert.ok(!existsSync(fixture.path + '.term'));
    assert.equal(armed.status, 'running');
    assert.equal(armed.released, true);
    assert.equal(armed.handle.hasRef(), false);
    await until(
      () => clear.mock.calls.some(([handle]) => handle === armed.handle),
      'deadline cleared',
    );
  } finally {
    timers.mockRestore();
    clear.mockRestore();
  }
});

test.each([
  ['before', 'ignore', 'failed', null],
  ['after', 'ignore', 'failed', null],
  ['before', 'graceful', 'finished', 0],
  ['after', 'graceful', 'finished', 0],
])(
  'parent exit recorded %s explicit stop evidence preserves %s worker lifecycle',
  async (order, behavior, display, exitCode) => {
    const fixture = await launch({ behavior });
    const { runId } = fixture;
    if (order === 'before') ledger.noteParentExit(runId);
    const noteStopped = RunLedger.prototype.noteStopped;
    const evidence = vi
      .spyOn(RunLedger.prototype, 'noteStopped')
      .mockImplementationOnce(async function (initial) {
        await noteStopped.call(this, initial);
        if (order === 'after') ledger.noteParentExit(runId);
      });
    try {
      const response = await stop(runId);
      assertStopped(response, fixture);
      const saved = state(runId);
      assert.equal(saved.error, 'Parent Pi process exited');
      assert.ok(saved.stoppedAt, 'cleanup was recorded independently');
      const tree = await readRunTree(ctx.sessionManager.getSessionId());
      const row = tree.rows.find((row) => row.runId === runId);
      assert.equal(row.status, display);
      assert.equal(row.exitCode, exitCode);
    } finally {
      evidence.mockRestore();
    }
  },
);

const runDeadlineMs = 1000;
const timeoutError = `Pi run timed out after ${runDeadlineMs} ms`;

test.each(['before', 'after'])(
  'a deadline recorded %s explicit stop evidence wins before and after final observation',
  async (order) => {
    const fixture = await launch({ behavior: 'ignore' });
    const { runId } = fixture;
    const noteStopped = RunLedger.prototype.noteStopped;
    const evidence = vi
      .spyOn(RunLedger.prototype, 'noteStopped')
      .mockImplementationOnce(async function (initial) {
        // Both orders use the revision captured before the stop evidence write.
        const claim = () => ledger.noteDeadline(initial, timeoutError, () => true);
        if (order === 'before') assert.ok(await claim());
        await noteStopped.call(this, initial);
        if (order === 'after') assert.ok(await claim());
        const saved = state(runId);
        assert.ok(saved.stoppedAt);
        assert.equal(saved.status, 'running');
        assert.equal(saved.error, timeoutError);
        const tree = await readRunTree(ctx.sessionManager.getSessionId());
        assert.equal(tree.rows.find((row) => row.runId === runId).status, 'failed');
      });
    try {
      const stopped = await stop(runId);
      assertStopped(stopped, fixture);
      assert.ok(state(runId).stoppedAt, 'the deadline did not discard explicit evidence');
      assert.equal(stopped.runs[0].status, 'failed');
      assert.equal(stopped.runs[0].error, timeoutError);
      const tree = await readRunTree(ctx.sessionManager.getSessionId());
      assert.equal(tree.rows.find((row) => row.runId === runId).status, 'failed');
    } finally {
      evidence.mockRestore();
    }
  },
  10000,
);

test('a normal exit observed while the deadline attempts to signal wins reconciliation', async () => {
  const noteDeadline = RunLedger.prototype.noteDeadline;
  let fixture;
  const claim = vi
    .spyOn(RunLedger.prototype, 'noteDeadline')
    .mockImplementationOnce(async function (...args) {
      writeFileSync(fixture.path + '.release', 'release');
      const exit = join(ledgerDir, 'runs', fixture.runId, 'exit');
      await until(() => existsSync(exit), 'normal exit during deadline setup');
      return noteDeadline.apply(this, args);
    });
  try {
    const pending = await launchSyncDeadline({ timeoutMs: runDeadlineMs });
    fixture = pending.fixture;
    const finished = decode(await pending.response);
    assert.equal(claim.mock.calls.length, 1, 'deadline attempted cleanup before the normal exit');
    assert.equal(finished.status, 'completed');
    assert.equal(finished.exitCode, 0);
    assert.equal(finished.error, undefined);
    assert.ok(!existsSync(fixture.path + '.term'));
  } finally {
    claim.mockRestore();
  }
});

test.each([{}, { mode: 'sync' }])('sync run %j reports actual exit on deadline', async (mode) => {
  const { fixture, response } = await launchSyncDeadline({ ...mode, timeoutMs: runDeadlineMs });
  const { action, ...finished } = decode(await response);
  assert.equal(action, 'run');
  assert.equal(finished.status, 'failed');
  assert.equal(finished.error, timeoutError);
  assert.equal(finished.exitCode, 0, 'cooperative TERM exit is not replaced with a synthetic code');
  assert.equal(finished.result, 'worker ready');
  assert.ok(existsSync(fixture.path + '.term'));
  assert.equal(liveGroup(fixture.group).length, 0);
  const waited = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 0 });
  assert.deepEqual(waited, { runs: [finished], timedOut: false });
});

test('async deadline persists failure for another Pi waiter and notifies exactly once', async () => {
  const before = notifications.length;
  const waitFromAnotherPi = await worker();
  const fixture = await launch({}, (params) =>
    call({ ...params, mode: 'async', timeoutMs: runDeadlineMs }),
  );
  const runIds = [fixture.runId];
  const poll = await call({ action: 'wait', runIds, timeoutMs: 0 });
  assert.equal(poll.timedOut, true);
  assert.equal(poll.runs[0].status, 'running');
  assert.ok(!existsSync(fixture.path + '.term'), 'poll did not signal a live worker');
  const waited = await waitFromAnotherPi({ action: 'wait', runIds, timeoutMs: 3000 });
  const [finished] = waited.runs;
  assert.equal(finished.status, 'failed');
  assert.equal(finished.error, timeoutError);
  assert.equal(finished.exitCode, 0);
  assert.equal(finished.result, 'worker ready');
  assert.equal(state(fixture.runId).stoppedAt, undefined);
  const tree = await readRunTree(ctx.sessionManager.getSessionId());
  assert.equal(tree.rows.find((row) => row.runId === fixture.runId).status, 'failed');
  await until(() => notifications.length > before, 'timeout completion notification');
  const [notice] = notifications[before].details.runs;
  assert.equal(notice.runId, fixture.runId);
  assert.equal(notice.summary, timeoutError);
  assert.equal(notice.status, 'failed');
  assert.equal(notice.exitCode, 0);
  assert.deepEqual(await call({ action: 'wait', runIds, timeoutMs: 0 }), waited);
  assert.equal(notifications.length, before + 1);
});

test('stop racing a deadline shares escalation and releases the session only after group exit', async () => {
  const before = notifications.length;
  const nativeKill = process.kill;
  const signals = [];
  let fixture;
  let atTerm;
  const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (signal === 'SIGTERM' || signal === 'SIGKILL') signals.push([pid, signal]);
    if (pid === -fixture?.group && signal === 'SIGTERM') atTerm = state(fixture.runId);
    return nativeKill(pid, signal);
  });
  try {
    fixture = await launch({ descendant: 'ignore' }, (params) =>
      call({ ...params, mode: 'async', timeoutMs: runDeadlineMs }),
    );
    await until(() => existsSync(fixture.path + '.descendant.term'), 'deadline sent group TERM');
    assert.equal(
      atTerm?.error,
      timeoutError,
      'a separate SQLite connection sees the committed reason before TERM',
    );
    const pending = stop(fixture.runId);
    const waited = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 0 });
    assert.equal(waited.runs[0].status, 'running', 'descendant still lives during TERM grace');
    assert.equal(ownsSession(fixture.runId), 1);
    const response = await pending;
    assertStopped(response, fixture);
    assert.equal(response.runs[0].status, 'failed');
    assert.equal(response.runs[0].error, timeoutError);
    assert.equal(
      state(fixture.runId).stoppedAt,
      undefined,
      'deadline sent TERM, not explicit stop',
    );
    assert.equal(
      response.runs[0].exitCode,
      null,
      'SIGKILL prevents the wrapper reporting an exit code',
    );
    assert.deepEqual(signals, [
      [-fixture.group, 'SIGTERM'],
      [-fixture.group, 'SIGKILL'],
    ]);
    const resumed = await launch({}, (params) => call({ ...params, sessionId: fixture.sessionId }));
    assert.equal(ownsSession(fixture.runId), 0);
    await stop(resumed.runId);
    assert.equal(notifications.length, before, 'explicit stop consumed the deadline completion');
  } finally {
    kill.mockRestore();
  }
}, 10000);

test('an unverifiable deadline does not claim the group stopped or release its session', async () => {
  const { fixture, response } = await launchSyncDeadline(
    { timeoutMs: runDeadlineMs },
    undefined,
    ({ runId, group }) => replaceIdentity(runId, null, group),
  );
  const refused = decode(await response);
  assert.equal(refused.status, 'running');
  assert.match(refused.error, /timed out .*cleanup refused: No process identity/);
  assert.ok(livePid(fixture.pid));
  assert.ok(!existsSync(fixture.path + '.term'));
  const waited = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 0 });
  assert.equal(waited.timedOut, true);
  assert.equal(waited.runs[0].error, refused.error);
  const resume = await execute({ action: 'run', sessionId: fixture.sessionId, prompt: 'unused' });
  assert.equal(resume.isError, true);
  assert.match(resume.content[0].text, /already running/);
  writeFileSync(fixture.path + '.release', 'release');
  const finished = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 3000 });
  assert.equal(finished.runs[0].status, 'failed');
  assert.equal(finished.runs[0].exitCode, 0);
  assert.equal(finished.runs[0].error, refused.error);
});

test('a lost leader prevents escalation and a recorded exit cannot hide a live descendant', async () => {
  const { fixture, response } = await launchSyncDeadline({
    timeoutMs: runDeadlineMs,
    workerOptions: { descendant: 'ignore' },
  });
  await until(() => existsSync(fixture.path + '.descendant.term'), 'group received deadline TERM');
  process.kill(fixture.group, 'SIGKILL'); // Kill just the leader, not the group.
  await until(() => !livePid(fixture.group), 'leader exited before escalation');
  writeFileSync(join(ledgerDir, 'runs', fixture.runId, 'exit'), '0');
  const poll = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 0 });
  assert.equal(poll.timedOut, true, 'exit artifact is not proof of deadline cleanup');
  assert.equal(poll.runs[0].status, 'running');
  const unresolved = decode(await response);
  assert.equal(unresolved.status, 'running');
  assert.match(unresolved.error, /timed out .*cleanup failed: Cannot verify process group leader/);
  assert.ok(livePid(fixture.child), 'no KILL without the original leader identity');
  assert.equal(ownsSession(fixture.runId), 1);
  writeFileSync(fixture.path + '.release', 'release');
  await until(() => !liveGroup(fixture.group).length, 'fixture released surviving group work');
  const waited = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 0 });
  assert.equal(waited.runs[0].status, 'failed');
  assert.equal(waited.runs[0].exitCode, 0);
  assert.equal(waited.runs[0].error, unresolved.error);
}, 10000);

test('async deadline observes a surviving group after close and notifies once it really exits', async () => {
  const before = notifications.length;
  const fixture = await launch({ descendant: 'ignore' }, (params) =>
    call({ ...params, mode: 'async', timeoutMs: runDeadlineMs }),
  );
  await until(() => existsSync(fixture.path + '.descendant.term'), 'group received deadline TERM');
  process.kill(fixture.group, 'SIGKILL'); // Kill just the leader, not the group.
  await until(
    () => state(fixture.runId).error?.includes('cleanup failed'),
    'escalation refused without leader',
    5000,
  );
  assert.equal(state(fixture.runId).status, 'running');
  assert.ok(livePid(fixture.child));
  assert.equal(notifications.length, before);

  // No pi_process wait/stop or admission call to reconcile the now empty group.
  writeFileSync(fixture.path + '.release', 'release');
  await until(
    () => notifications.length > before,
    'completion after the surviving descendant exits',
    7000,
  );
  const saved = state(fixture.runId);
  assert.equal(saved.status, 'failed');
  assert.equal(liveGroup(fixture.group).length, 0);
  const [notice] = notifications[before].details.runs;
  assert.equal(notice.runId, fixture.runId);
  assert.equal(notice.status, 'failed');
  assert.equal(notice.exitCode, null);
  assert.match(notice.summary, /timed out .*cleanup failed: Cannot verify process group leader/);
  assert.equal(notifications.length, before + 1);
}, 15000);

test.each(['initial close', 'surviving descendant'])(
  'session shutdown cancels unrefed SQLite finish retries after deadline (%s)',
  async (phase) => {
    const before = notifications.length;
    const blocked = new DatabaseSync(join(ledgerDir, 'ledger.sqlite'));
    let fixture;
    let finishingFixture = false;
    const attempts = [];
    const nativeFinish = RunLedger.prototype.finish;
    const finish = vi.spyOn(RunLedger.prototype, 'finish').mockImplementation(function (...args) {
      if (args[0].runId !== fixture?.runId) return nativeFinish.apply(this, args);
      finishingFixture = true;
      try {
        const pending = nativeFinish.apply(this, args);
        attempts.push(pending);
        return pending;
      } finally {
        finishingFixture = false;
      }
    });
    const diagnostic = vi.spyOn(console, 'error');
    const nativeDelay = timers.setTimeout;
    const timeoutCount = () =>
      process.getActiveResourcesInfo().filter((type) => type === 'Timeout').length;
    const retryReferences = [];
    const delays = vi.spyOn(timers, 'setTimeout').mockImplementation((...args) => {
      if (!finishingFixture) return nativeDelay(...args);
      const before = timeoutCount();
      const pending = nativeDelay(...args);
      retryReferences.push(timeoutCount() - before);
      return pending;
    });
    syncBuiltinESMExports();
    const nativeKill = process.kill;
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (phase === 'initial close' && pid === -fixture?.group && signal === 'SIGTERM') {
        blocked.exec('BEGIN IMMEDIATE'); // The deadline is committed, but close cannot finish.
      }
      return nativeKill(pid, signal);
    });
    try {
      const descendant = phase === 'surviving descendant' ? 'ignore' : undefined;
      fixture = await launch({ descendant }, (params) =>
        call({ ...params, mode: 'async', timeoutMs: runDeadlineMs }),
      );
      if (descendant) {
        await until(
          () => existsSync(fixture.path + '.descendant.term'),
          'deadline sent group TERM',
        );
        process.kill(fixture.group, 'SIGKILL'); // Only the leader exits.
        await until(
          () => state(fixture.runId).error?.includes('cleanup failed'),
          'pending group after escalation',
          5000,
        );
        assert.ok(livePid(fixture.child));
        blocked.exec('BEGIN IMMEDIATE');
        writeFileSync(fixture.path + '.release', 'release');
        await until(() => !liveGroup(fixture.group).length, 'surviving descendant exited');
        // Wake the existing wait observer without waiting on its fallback interval.
        writeFileSync(join(ledgerDir, 'runs', fixture.runId, 'exit'), '0');
      }
      await until(() => retryReferences.length > 0, 'real SQLite finish attempt is blocked', 7000);
      const saved = state(fixture.runId);
      assert.equal(saved.status, 'running');
      assert.deepEqual(retryReferences, [0], 'the SQLite retry adds no referenced timer');
      await hooks.get('session_shutdown')({}, ctx);
      blocked.exec('ROLLBACK');
      await assert.rejects(attempts[0], { name: 'AbortError' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(state(fixture.runId), saved, 'the ended session did not persist a finish');
      assert.equal(attempts.length, 1, 'no final background inspect after shutdown');
      assert.equal(notifications.length, before);
      assert.equal(diagnostic.mock.calls.length, 0, 'expected observer abort is not logged');
    } finally {
      kill.mockRestore();
      blocked.close();
      delays.mockRestore();
      syncBuiltinESMExports();
      finish.mockRestore();
      diagnostic.mockRestore();
      await hooks.get('session_start')({}, ctx);
    }
  },
  16000,
);

test('a rejected deadline write sends no signal and reports an async diagnostic, not completion', async () => {
  const before = notifications.length;
  const fixture = await launch({}, (params) =>
    call({ ...params, mode: 'async', timeoutMs: runDeadlineMs }),
  );
  withRunDb(ledgerDir, (db) =>
    db.exec(`
    CREATE TRIGGER reject_deadline_write BEFORE UPDATE ON runs
    WHEN NEW.run_id = '${fixture.runId}' AND NEW.error LIKE 'Pi run timed out after %'
    BEGIN SELECT RAISE(ABORT, 'injected deadline write failure'); END;
  `),
  );
  try {
    await until(
      () => notifications.length > before,
      'deadline write failure is visible to the caller',
    );
    const diagnostic = notifications[before];
    assert.equal(diagnostic.customType, 'pi-proc-deadline-error');
    assert.match(
      diagnostic.content,
      /Could not enforce run timeout: .*injected deadline write failure/,
    );
    assert.ok(diagnostic.content.includes(fixture.runId));
    assert.equal(state(fixture.runId).status, 'running');
    assert.equal(state(fixture.runId).error, undefined);
    assert.ok(livePid(fixture.pid));
    assert.ok(!existsSync(fixture.path + '.term'));
  } finally {
    withRunDb(ledgerDir, (db) => db.exec('DROP TRIGGER reject_deadline_write'));
  }
  writeFileSync(fixture.path + '.release', 'release');
  await until(() => notifications.length > before + 1, 'normal completion after release');
  const [notice] = notifications[before + 1].details.runs;
  assert.equal(notice.runId, fixture.runId);
  assert.equal(notice.status, 'completed');
  assert.equal(notice.exitCode, 0);
});

test('abort of a released sync caller stops only its wait and leaves the deadline in force', async () => {
  const controller = new AbortController();
  const { fixture, response } = await launchSyncDeadline(
    { timeoutMs: runDeadlineMs },
    controller.signal,
    () => controller.abort(),
  );
  assert.equal(decode(await response).status, 'running');
  assert.ok(!existsSync(fixture.path + '.term'));
  await until(
    () => state(fixture.runId).status === 'failed',
    'deadline reconciled after caller abort',
  );
  const waited = await call({ action: 'wait', runIds: [fixture.runId], timeoutMs: 0 });
  assert.equal(waited.runs[0].error, timeoutError);
  assert.equal(waited.runs[0].status, 'failed');
  assert.ok(existsSync(fixture.path + '.term'));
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
