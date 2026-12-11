import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';

let root, cwd, defaultProfile, activeProfile;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-proc-profile-'));
  cwd = join(root, 'project');
  defaultProfile = join(root, 'home', '.pi', 'agent');
  activeProfile = join(root, 'active-profile');
  mkdirSync(cwd);
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
  vi.stubEnv('PI_PROC_HOME', undefined);
  const binary = join(root, 'fake-pi.cjs');
  writeFileSync(
    binary,
    `#!/usr/bin/env node
console.log(JSON.stringify({argv:process.argv.slice(2),profile:process.env.PI_CODING_AGENT_DIR}));
`,
    { mode: 0o755 },
  );
  vi.stubEnv('PI_PROC_BIN', binary);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function loadTool() {
  vi.resetModules();
  const { default: piProc } = await import('../extensions/proc/index.ts');
  let tool;
  piProc({
    registerCommand() {},
    registerMessageRenderer() {},
    on() {},
    registerTool(value) {
      tool = value;
    },
  });
  return async (params) => {
    const result = await tool.execute('test', params, undefined, undefined, {
      cwd,
      hasUI: false,
      sessionManager: { getSessionId: () => 'profile-tests' },
    });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
}
function writeAgent(directory, model) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'worker.md'), `---\nmodel: ${model}\n---\nInstructions`);
}
function model(result) {
  const { argv } = JSON.parse(result.result);
  return argv[argv.indexOf('--model') + 1];
}

test.each(['default', 'active', 'override'])(
  '%s profile resolves storage and user agents independently',
  async (mode) => {
    const profile = mode === 'default' ? defaultProfile : activeProfile;
    if (mode !== 'default') vi.stubEnv('PI_CODING_AGENT_DIR', profile);
    const storage = mode === 'override' ? join(root, 'storage') : join(profile, 'pi-proc');
    if (mode === 'override') {
      vi.stubEnv('PI_PROC_HOME', storage);
      mkdirSync(storage, { mode: 0o700 });
      writeAgent(join(storage, 'agents'), 'wrong/storage');
    }
    writeAgent(join(profile, 'agents'), 'selected/profile');
    const call = await loadTool();
    const result = await call({ action: 'run', prompt: 'TASK', agent: 'worker' });
    assert.equal(result.status, 'completed');
    assert.equal(model(result), 'selected/profile');
    assert.equal(result.logPath, join(storage, 'runs', result.runId, 'stdout.log'));
    assert.equal(readFileSync(join(storage, 'runs', result.runId, 'prompt.txt'), 'utf8'), 'TASK');
    assert.ok(existsSync(join(storage, 'ledger.sqlite')));
    assert.equal(existsSync(join(storage, 'locks')), false);
    assert.equal(existsSync(join(storage, 'admission.sqlite')), false);
    assert.equal(existsSync(join(storage, 'runs', result.runId, 'status.json')), false);
    assert.equal(JSON.parse(result.result).profile, mode === 'default' ? undefined : profile);
    if (mode !== 'default') assert.equal(existsSync(join(defaultProfile, 'pi-proc')), false);
    if (mode === 'override') assert.equal(existsSync(join(profile, 'pi-proc')), false);
  },
);

test('project agents still win over active-profile agents', async () => {
  vi.stubEnv('PI_CODING_AGENT_DIR', activeProfile);
  writeAgent(join(activeProfile, 'agents'), 'user/profile');
  writeAgent(join(cwd, '.pi', 'agents'), 'project/model');
  const call = await loadTool();
  assert.equal(
    model(await call({ action: 'run', prompt: 'TASK', agent: 'worker' })),
    'project/model',
  );
});

test('alternate profiles neither search nor migrate default-profile agents or runs', async () => {
  writeAgent(join(defaultProfile, 'agents'), 'old/profile');
  const oldCall = await loadTool();
  const oldRun = await oldCall({ action: 'run', prompt: 'OLD', agent: 'worker' });
  const oldLog = readFileSync(oldRun.logPath, 'utf8');
  vi.stubEnv('PI_CODING_AGENT_DIR', activeProfile);
  const call = await loadTool();
  await assert.rejects(call({ action: 'run', prompt: 'TASK', agent: 'worker' }), /not found/);
  await assert.rejects(
    call({ action: 'wait', runIds: [oldRun.runId], timeoutMs: 0 }),
    /unknown run/i,
  );
  const newRun = await call({ action: 'run', prompt: 'NEW' });
  assert.equal(newRun.logPath, join(activeProfile, 'pi-proc', 'runs', newRun.runId, 'stdout.log'));
  assert.equal(existsSync(join(activeProfile, 'pi-proc', 'runs', oldRun.runId)), false);
  assert.equal(readFileSync(oldRun.logPath, 'utf8'), oldLog);
  assert.ok(existsSync(join(defaultProfile, 'agents', 'worker.md')));
});
