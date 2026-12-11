import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, test, vi } from 'vitest';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-observation-'));
const home = join(root, 'state');
mkdirSync(join(home, 'locks'), { recursive: true });
process.env.PI_PROC_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(root, 'profile');
const binary = join(root, 'fake-pi');
writeFileSync(binary, '#!/bin/sh\ncat >/dev/null\necho done\n', { mode: 0o755 });
process.env.PI_PROC_BIN = binary;
const { default: piProc } = await import('../extensions/proc/index.ts');
const hooks = new Map();
let tool;
piProc({
  registerCommand() {},
  registerMessageRenderer() {},
  registerTool: (value) => (tool = value),
  on: (event, callback) => hooks.set(event, callback),
  sendMessage() {},
});
const ctx = {
  cwd: root,
  hasUI: false,
  sessionManager: { getSessionId: () => 'observation-tests' },
};
await hooks.get('session_start')({}, ctx);
const execute = (params) => tool.execute('test', params, undefined, () => {}, ctx);
async function call(params) {
  const response = await execute(params);
  assert.notEqual(response.isError, true, response.content[0].text);
  return JSON.parse(response.content[0].text);
}
const pid = 9000000;
const originalKill = process.kill.bind(process);
const originalExec = childProcess.execFileSync;
const originalRead = fs.readFileSync;
const seeded = [];
function seed() {
  const runId = randomUUID();
  const sessionId = randomUUID();
  const dir = join(home, 'runs', runId);
  mkdirSync(dir, { recursive: true });
  const lock = join(
    home,
    'locks',
    createHash('sha256').update(`${root}\0${sessionId}`).digest('hex') + '.lock',
  );
  writeFileSync(
    join(dir, 'status.json'),
    JSON.stringify({
      runId,
      sessionId,
      cwd: root,
      mode: 'detached',
      status: 'running',
      startedAt: new Date(0).toISOString(),
      pid,
    }),
  );
  writeFileSync(lock, runId);
  seeded.push({ dir, lock });
  return { runId, sessionId, dir, lock };
}
function probes({ leader = true, group = true, stat = 'S', rows, error, onGone } = {}) {
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (Math.abs(target) !== pid) return originalKill(target, signal);
    assert.equal(signal, 0, 'observation never signals work');
    if (target > 0 ? leader : group) return true;
    onGone?.(target);
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  const ps = vi.spyOn(childProcess, 'execFileSync').mockImplementation((bin, args, options) => {
    if (bin !== '/bin/ps' || (args[0] !== '-axo' && args[1] !== String(pid)))
      return originalExec(bin, args, options);
    if (error) throw error;
    return args[0] === '-axo' ? (rows ?? `${pid} ${pid} ${stat}\n`) : `${stat}\n`;
  });
  syncBuiltinESMExports();
  return ps;
}
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const { dir, lock } of seeded.splice(0)) {
    rmSync(lock, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
afterAll(async () => {
  await hooks.get('session_shutdown')({}, ctx);
  rmSync(root, { recursive: true, force: true });
});

for (const leader of [true, false]) {
  for (const failure of ['missing', 'timeout', 'incompatible']) {
    test(`wait and unrelated admission survive ${failure} ps with ${leader ? 'live' : 'gone'} leader`, async () => {
      const saved = seed();
      const error = Object.assign(new Error(failure), {
        code: failure === 'missing' ? 'ENOENT' : failure === 'timeout' ? 'ETIMEDOUT' : undefined,
        status: failure === 'incompatible' ? 1 : undefined,
      });
      probes({ leader, error });
      const waited = await call({ action: 'wait', runIds: [saved.runId], timeoutMs: 0 });
      assert.equal(waited.timedOut, true);
      assert.equal(waited.runs[0].status, 'running');
      const unrelated = await call({ action: 'run', prompt: 'TASK', mode: 'detached' });
      assert.notEqual(unrelated.sessionId, saved.sessionId);
      const completed = await call({ action: 'wait', runIds: [unrelated.runId], timeoutMs: 3000 });
      assert.equal(completed.runs[0].status, 'completed');
      const conflict = await execute({
        action: 'resume',
        sessionId: saved.sessionId,
        prompt: 'TASK',
      });
      assert.equal(conflict.isError, true);
      assert.match(conflict.content[0].text, /already running/);
      assert.equal(readFileSync(saved.lock, 'utf8'), saved.runId);
    });
  }
}

test('healthy leader avoids full-table scanning', async () => {
  const saved = seed();
  const ps = probes();
  const waited = await call({ action: 'wait', runIds: [saved.runId], timeoutMs: 0 });
  assert.equal(waited.runs[0].status, 'running');
  assert.ok(ps.mock.calls.some(([, args]) => args[0] === '-p'));
  assert.ok(ps.mock.calls.every(([, args]) => args[0] !== '-axo'));
});

for (const leader of [true, false]) {
  test(`${leader ? 'zombie' : 'gone'} leader retains surviving group work`, async () => {
    const saved = seed();
    const ps = probes({ leader, stat: 'Z', rows: `${pid} ${pid} Z\n9000001 ${pid} S\n` });
    const waited = await call({ action: 'wait', runIds: [saved.runId], timeoutMs: 0 });
    assert.equal(waited.runs[0].status, 'running');
    assert.ok(ps.mock.calls.some(([, args]) => args[0] === '-axo'));
  });
}

test('zombie-only group without an exit marker becomes failed', async () => {
  const saved = seed();
  probes({ stat: 'Z' });
  const waited = await call({ action: 'wait', runIds: [saved.runId], timeoutMs: 0 });
  assert.equal(waited.timedOut, false);
  assert.equal(waited.runs[0].status, 'failed');
  assert.match(waited.runs[0].error, /without reporting completion/);
});

test('gone leader and group reread completion published during probes', async () => {
  const saved = seed();
  probes({
    leader: false,
    group: false,
    onGone: () => writeFileSync(join(saved.dir, 'exit'), '0'),
  });
  const waited = await call({ action: 'wait', runIds: [saved.runId], timeoutMs: 0 });
  assert.equal(waited.runs[0].status, 'completed');
  assert.equal(waited.runs[0].exitCode, 0);
});

test('existing completion marker needs no liveness evidence', async () => {
  const saved = seed();
  writeFileSync(join(saved.dir, 'exit'), '7');
  const ps = probes({ error: new Error('unavailable') });
  const waited = await call({ action: 'wait', runIds: [saved.runId], timeoutMs: 0 });
  assert.equal(waited.runs[0].status, 'failed');
  assert.equal(waited.runs[0].exitCode, 7);
  assert.equal(ps.mock.calls.length, 0);
});

test('state corruption is not hidden by conservative observation', async () => {
  const saved = seed();
  probes({ error: new Error('unavailable') });
  writeFileSync(join(saved.dir, 'status.json'), '{');
  const response = await execute({ action: 'wait', runIds: [saved.runId], timeoutMs: 0 });
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /JSON|property name/);
});

test('exit file read errors are not hidden by conservative observation', async () => {
  const saved = seed();
  probes({ error: new Error('unavailable') });
  vi.spyOn(fs, 'readFileSync').mockImplementation((path, ...args) => {
    if (path === join(saved.dir, 'exit'))
      throw Object.assign(new Error('exit denied'), { code: 'EACCES' });
    return originalRead(path, ...args);
  });
  syncBuiltinESMExports();
  const response = await execute({ action: 'wait', runIds: [saved.runId], timeoutMs: 0 });
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /exit denied/);
});
