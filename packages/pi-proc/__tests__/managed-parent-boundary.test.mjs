import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';

const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const stateOf = (run) =>
  JSON.parse(readFileSync(join(dirname(run.logPath), 'status.json'), 'utf8'));

test.each([
  'relative store',
  'changed store',
  'changed profile',
  'non-exec wrapper',
  'no process identity',
])('managed child ancestry with %s', { timeout: 15000 }, (scenario) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-proc-binding-')));
  const other = join(root, 'other cwd');
  const binary = join(root, 'child-shim');
  const fixture = join(root, 'fixture.mjs');
  const store = join(root, 'state');
  const otherStore = join(root, 'other-state');
  const homeSetting = scenario === 'relative store' ? 'state' : store;
  try {
    mkdirSync(other);
    writeFileSync(
      fixture,
      `import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { stripVTControlCharacters } from 'node:util';
if (${scenario === 'no process identity'}) {
  // Disable only the private-wrapper identity probes, not spawning or waiting.
  const { execFileSync } = childProcess;
  childProcess.execFileSync = (file, args, ...options) => {
    if (file === '/bin/ps' && args[0] === '-ww') throw new Error('ps evidence unavailable');
    return execFileSync(file, args, ...options);
  };
  const { readFileSync } = fs;
  fs.readFileSync = (file, ...options) => {
    if (typeof file === 'string' && file.startsWith('/proc/')) throw new Error('proc unavailable');
    return readFileSync(file, ...options);
  };
  syncBuiltinESMExports();
}
const { default: piProc } = await import(${JSON.stringify(new URL('../extensions/proc/index.ts', import.meta.url).href)});
const prompt = fs.readFileSync(0, 'utf8');
assert.equal(JSON.parse(process.env.PI_PROC_MANAGED_RUN ?? '{}').launcherSessionId, undefined);
let tool, runs, start;
piProc({
  registerCommand(name, value) { if (name === 'proc') runs = value; },
  registerMessageRenderer() {},
  on(event, handler) { if (event === 'session_start') start = handler; },
  registerTool(value) { tool = value; },
});
let conversation = 'session-at-start';
const ctx = { cwd: process.cwd(), hasUI: false, sessionManager: { getSessionId: () => conversation } };
await start({}, ctx);
conversation = prompt;
if (prompt !== 'leaf') {
  const launched = tool.execute('test', {
    action: 'run', prompt: prompt === 'outer' ? 'child' : 'leaf',
    cwd: ${JSON.stringify(other)},
    ...(prompt === 'outer' ? { sessionId: './director.jsonl' } : {}),
  }, undefined, undefined, ctx);
  // Resume admission yields. The recorded launcher must still be the original tool context.
  conversation = 'session-after-launch';
  const response = await launched;
  if (response.isError) throw new Error(response.content[0].text);
  const run = response.structuredContent;
  let panel;
  if (prompt === 'outer') {
    await runs.handler('ls', {
      mode: 'tui', sessionManager: { getSessionId: () => prompt },
      ui: { custom: (factory) => new Promise((done) => {
        const tui = { terminal: { rows: 10 }, requestRender() {
          panel = stripVTControlCharacters(view.render(76).join('\\n'));
          view.handleInput('\\x1b');
        } };
        const tint = (_, text) => text;
        const view = factory(tui, { fg: tint, bg: tint }, undefined, done);
      }) },
    });
  }
  console.log(JSON.stringify({ run, panel, setting: process.env.PI_PROC_HOME }));
}
`,
    );
    const command = `${quote(process.execPath)} --experimental-strip-types ${quote(fixture)} "$@"`;
    const prelude =
      scenario === 'changed store'
        ? `export PI_PROC_HOME=${quote(otherStore)}\n`
        : scenario === 'changed profile'
          ? `export PI_CODING_AGENT_DIR=${quote(join(root, 'other-profile'))}\n`
          : '';
    const invoke = scenario === 'non-exec wrapper' ? `${command}\nexit $?` : `exec ${command}`;
    writeFileSync(binary, `#!/bin/sh\n${prelude}${invoke}\n`, { mode: 0o700 });
    const { run, panel } = JSON.parse(
      execFileSync(process.execPath, ['--experimental-strip-types', fixture], {
        cwd: root,
        input: 'outer',
        encoding: 'utf8',
        timeout: 12000,
        env: {
          PATH: '/usr/bin:/bin',
          HOME: root,
          PI_CODING_AGENT_DIR: join(root, 'profile'),
          PI_PROC_HOME: homeSetting,
          PI_PROC_BIN: binary,
        },
      }),
    );
    assert.equal(run.status, 'completed', JSON.stringify(run));
    const directorState = stateOf(run);
    assert.equal(directorState.parentRunId, null);
    assert.equal(directorState.sessionId, './director.jsonl');
    assert.equal(directorState.launcherSessionId, 'outer');
    const { run: leaf, setting } = JSON.parse(run.result);
    const childStore = scenario === 'changed store' ? otherStore : store;
    assert.equal(leaf.logPath, join(childStore, 'runs', leaf.runId, 'stdout.log'));
    assert.equal(setting, scenario === 'changed store' ? otherStore : homeSetting);
    const linked = scenario === 'relative store' || scenario === 'no process identity';
    if (scenario === 'no process identity') assert.equal(directorState.processIdentity, undefined);
    const leafState = stateOf(leaf);
    assert.equal(leafState.parentRunId, linked ? run.runId : null);
    assert.equal(leafState.launcherSessionId, 'child');
    assert.notEqual(leafState.sessionId, leafState.launcherSessionId);
    assert.match(panel, /Runs for this conversation/);
    assert.match(panel, new RegExp(`Run ${run.runId.slice(0, 8)} · Finished`));
    assert.doesNotMatch(panel, /No tracked launches for this conversation/);
    if (linked) {
      assert.match(panel, new RegExp(`${leaf.runId.slice(0, 8)} · Finished`));
      assert.doesNotMatch(panel, /Partial results/);
    } else {
      assert.match(panel, /Partial results/);
      assert.doesNotMatch(panel, new RegExp(leaf.runId.slice(0, 8)));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
