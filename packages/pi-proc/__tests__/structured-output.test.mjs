import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { afterAll, test } from 'vitest';

import { openTestLedger, seedRun } from './ledger-fixture.mjs';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-output-'));
const home = join(root, 'state');
const ledgerDir = join(home, 'ledger');
process.env.PI_PROC_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(root, 'profile');
(await openTestLedger(ledgerDir)).close();
const { default: piProc } = await import('../extensions/proc/index.ts');
const hooks = new Map();
let tool;
piProc({
  registerCommand() {},
  registerMessageRenderer() {},
  on: (event, handler) => hooks.set(event, handler),
  registerTool(value) {
    tool = value;
  },
});
afterAll(async () => {
  await hooks.get('session_shutdown')({}, {});
  rmSync(root, { recursive: true, force: true });
});

function record(status, persistedFields = {}) {
  const runId = randomUUID();
  const dir = join(ledgerDir, 'runs', runId);
  const state = {
    runId,
    sessionId: 'persisted-record',
    status,
    cwd: root,
    mode: 'detached',
    startedAt: new Date().toISOString(),
    ...persistedFields,
  };
  mkdirSync(dir, { recursive: true });
  seedRun(ledgerDir, state);
  return { runId, sessionId: state.sessionId, status, logPath: join(dir, 'stdout.log') };
}

async function execute(params) {
  const response = await tool.execute('schema-test', params, undefined, undefined, {});
  assert.notEqual(response.isError, true, response.content[0].text);
  const output = response.structuredContent;
  assert.deepEqual(output, JSON.parse(response.content[0].text));
  assert.ok(
    Value.Check(tool.outputSchema, output),
    JSON.stringify([...Value.Errors(tool.outputSchema, output)]),
  );
  return output;
}

test('persisted terminal fields match the public wait and stop schema', async () => {
  const completed = record('completed', { exitCode: 0, error: 'ignored' });
  const failed = record('failed', { exitCode: 31, error: 'persisted diagnostic' });
  const runs = [
    { ...completed, exitCode: 0, result: '' },
    { ...failed, exitCode: 31, result: '', error: 'persisted diagnostic' },
    { ...record('failed'), exitCode: null, result: '', error: 'Pi exited unsuccessfully' },
  ];
  const runIds = runs.map(({ runId }) => runId);
  assert.deepEqual(await execute({ action: 'wait', runIds, timeoutMs: 0 }), {
    runs,
    timedOut: false,
  });
  assert.deepEqual(await execute({ action: 'stop', runIds }), {
    action: 'stop',
    runs: runs.map((run) => ({ ...run, outcome: 'already_exited' })),
  });
});

test('stop errors require diagnostics, even when reading the snapshot fails', async () => {
  const { logPath: _, ...starting } = record('starting');
  const broken = record('failed');
  mkdirSync(broken.logPath); // Reading a directory as stdout fails after stop attempts the run.
  const {
    runs: [refused, { error, ...failed }],
  } = await execute({ action: 'stop', runIds: [starting.runId, broken.runId] });
  assert.deepEqual(refused, {
    ...starting,
    outcome: 'refused',
    error: 'Run has not recorded a process group leader yet',
  });
  assert.deepEqual(failed, { ...broken, outcome: 'failed', exitCode: null, result: '' });
  assert.match(error, /^Cannot read run snapshot after stop:/);
});

test('schema rejects fields and combinations that the tool does not return', () => {
  const identity = { runId: 'run-id', sessionId: 'session-id' };
  const running = { ...identity, status: 'running' };
  const completed = {
    ...identity,
    status: 'completed',
    exitCode: 0,
    result: '',
    logPath: '/stdout.log',
  };
  const invalid = [
    { action: 'wait', runs: [running], timedOut: true },
    { runs: [running] },
    { runs: [], timedOut: false },
    { action: 'stop', runs: [] },
    { action: 'run', ...identity, status: 'completed' },
    { action: 'run', ...completed, status: 'failed' },
    { action: 'run', ...running, mode: 'sync' },
    { action: 'run', ...running, status: 'starting', mode: 'async' },
    { action: 'stop', runs: [{ ...completed, outcome: 'already_exited', error: 'unexpected' }] },
    { action: 'stop', runs: [{ ...running, outcome: 'refused' }] },
    { action: 'stop', runs: [{ ...completed, outcome: 'failed' }] },
    {
      action: 'stop',
      runs: [{ ...running, outcome: 'refused', error: { reason: 'not a string' } }],
    },
    { action: 'stop', runs: [{ ...running, outcome: 'cancelled' }] },
  ];
  for (const output of invalid)
    assert.equal(Value.Check(tool.outputSchema, output), false, JSON.stringify(output));
});

test('wrapper errors remain text-only error results, outside the success schema', async () => {
  const response = await tool.execute('invalid', { action: 'stop' }, undefined, undefined, {});
  assert.deepEqual(response, {
    content: [{ type: 'text', text: 'pi_process: stop requires runIds' }],
    details: undefined,
    isError: true,
  });
});

test('real Pi loader and Code Mode discover the return schema and consume native objects', () => {
  const output = execFileSync(
    process.execPath,
    [new URL('./native-codemode.mjs', import.meta.url).pathname],
    {
      encoding: 'utf8',
      timeout: 30000,
    },
  );
  assert.match(output, /nativeObjects/);
}, 35000);
