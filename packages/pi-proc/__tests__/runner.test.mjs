import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'vitest';

test('an interrupted TERM cleanup probe keeps the leader alive for verified escalation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-proc-runner-probe-'));
  let runner;
  let exited;
  const until = async (predicate, message) => {
    const deadline = Date.now() + 2000;
    while (!predicate() && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(predicate(), message);
  };
  try {
    const probe = join(root, 'ps');
    // GNU ps can be interrupted by a concurrent TERM despite inheriting SIG_IGN.
    writeFileSync(
      probe,
      '#!/bin/sh\nif [ ! -f "$dir/probe.failed" ]; then\n  touch "$dir/probe.failed"\n  exit 143\nfi\ntouch "$dir/probe.recovered"\nexec /bin/ps "$@"\n',
      { mode: 0o755 },
    );
    writeFileSync(join(root, 'start'), '');
    writeFileSync(
      join(root, 'prompt.txt'),
      JSON.stringify({ path: join(root, 'child'), behavior: 'ignore' }),
    );
    const script = readFileSync(new URL('../extensions/proc/runner.sh', import.meta.url), 'utf8');
    runner = spawn(
      '/bin/sh',
      [
        '-c',
        script.replace('/bin/ps', '"$dir/ps"'),
        'runner-test',
        root,
        process.execPath,
        new URL('./stop-fixture.cjs', import.meta.url).pathname,
      ],
      {
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ignore'],
        env: { ...process.env, dir: root },
      },
    );
    exited = once(runner, 'exit');
    await until(() => existsSync(join(root, 'child.ready')), 'child installed its TERM handler');
    process.kill(-runner.pid, 'SIGTERM');
    await until(
      () => existsSync(join(root, 'probe.failed')),
      'first cleanup probe was interrupted',
    );
    await until(
      () => existsSync(join(root, 'probe.recovered')),
      'cleanup retried the interrupted probe',
    );
    assert.equal(runner.exitCode, null, 'leader remains available for identity verification');
    assert.equal(existsSync(join(root, 'exit')), false, 'live child is not reported as exited');
  } finally {
    if (runner?.pid) {
      try {
        process.kill(-runner.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
      await exited;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('loads the runner relative to the extension from paths with spaces and an unrelated cwd', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-proc runner '));
  try {
    const extension = join(root, 'package with spaces', 'extensions', 'proc');
    cpSync(new URL('../extensions/proc/', import.meta.url), extension, { recursive: true });
    symlinkSync(new URL('../node_modules', import.meta.url), join(root, 'node_modules'), 'dir');
    const cwd = join(root, 'unrelated cwd');
    mkdirSync(cwd);
    const binary = join(root, 'fake pi.cjs');
    writeFileSync(
      binary,
      `#!${process.execPath}
const fs = require('node:fs');
console.log(JSON.stringify({ stdin: fs.readFileSync(0, 'utf8'), cwd: process.cwd() }));
`,
      { mode: 0o755 },
    );
    const output = execFileSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import piProc from ${JSON.stringify(pathToFileURL(join(extension, 'index.ts')).href)};
let tool;
piProc({ registerCommand() {}, registerMessageRenderer() {}, on() {}, registerTool(value) { tool = value; } });
const response = await tool.execute('runner', { action: 'run', prompt: 'path spaces' },
  new AbortController().signal, () => {}, {
    cwd: process.cwd(),
    hasUI: false,
    sessionManager: { getSessionId: () => 'runner-tests' },
  });
assert.notEqual(response.isError, true, response.content[0].text);
const result = JSON.parse(response.content[0].text);
assert.equal(result.status, 'completed');
console.log(readFileSync(result.logPath, 'utf8'));
`,
      ],
      {
        cwd,
        env: {
          ...process.env,
          PI_PROC_HOME: join(root, 'state with spaces'),
          PI_CODING_AGENT_DIR: join(root, 'profile'),
          PI_PROC_BIN: binary,
        },
        encoding: 'utf8',
        timeout: 15000,
      },
    );
    assert.deepEqual(JSON.parse(output), { stdin: 'path spaces', cwd: realpathSync(cwd) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
