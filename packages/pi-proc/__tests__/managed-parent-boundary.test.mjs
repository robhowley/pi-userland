import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'vitest';

const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const stateOf = (run) =>
  JSON.parse(readFileSync(join(dirname(run.logPath), 'status.json'), 'utf8'));

test.each(['relative store', 'changed store', 'changed profile', 'non-exec wrapper'])(
  'managed child ancestry with %s',
  { timeout: 15000 },
  (scenario) => {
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
        `import { readFileSync } from 'node:fs';
import piProc from ${JSON.stringify(new URL('../extensions/proc/index.ts', import.meta.url).href)};
const prompt = readFileSync(0, 'utf8');
if (prompt !== 'leaf') {
  let tool;
  piProc({ registerCommand() {}, registerMessageRenderer() {}, on() {}, registerTool(value) { tool = value; } });
  const response = await tool.execute('test', {
    action: 'run', prompt: prompt === 'outer' ? 'child' : 'leaf',
    cwd: ${JSON.stringify(other)},
  }, undefined, undefined, { cwd: process.cwd(), hasUI: false });
  if (response.isError) throw new Error(response.content[0].text);
  console.log(JSON.stringify({ run: response.structuredContent, setting: process.env.PI_PROC_HOME }));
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
      const { run } = JSON.parse(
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
      assert.equal(stateOf(run).parentRunId, null);
      const { run: leaf, setting } = JSON.parse(run.result);
      const childStore = scenario === 'changed store' ? otherStore : store;
      assert.equal(leaf.logPath, join(childStore, 'runs', leaf.runId, 'stdout.log'));
      assert.equal(setting, scenario === 'changed store' ? otherStore : homeSetting);
      assert.equal(stateOf(leaf).parentRunId, scenario === 'relative store' ? run.runId : null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
