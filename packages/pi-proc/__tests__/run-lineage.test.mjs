import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

const exec = promisify(execFile);
const pi = pathToFileURL(findPackageJSON('@earendil-works/pi-coding-agent', import.meta.url));

test('real Pi launches persist their immediate execution parent across cwd, mode and resume', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-proc-lineage-')));
  const profile = join(root, 'profile');
  const runs = join(profile, 'pi-proc', 'runs');
  const cwd = join(root, 'checkout');
  const binary = join(root, 'pi');
  const release = join(root, 'release-detached');
  const quote = (arg) => `'${arg.replaceAll("'", "'\\''")}'`;
  const cli = [
    process.execPath,
    fileURLToPath(new URL('./dist/cli.js', pi)),
    '-ne',
    '-e',
    fileURLToPath(new URL('../extensions/proc/index.ts', import.meta.url)),
    '-e',
    fileURLToPath(new URL('./run-lineage-fixture.mjs', import.meta.url)),
    '--provider',
    'run-lineage',
    '--model',
    'fixture',
    '--offline',
    '--no-mcp',
    '--no-context-files',
    '--no-skills',
    '--no-prompt-templates',
  ];
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: root,
    PI_CODING_AGENT_DIR: profile,
    PI_PROC_BIN: binary,
    PI_TELEMETRY: '0',
    RUN_LINEAGE_ROOT: root,
  };
  const invoke = (step) => {
    const command = exec(binary, ['-p', `lineage ${step}`], { cwd, env, timeout: 20000 });
    command.child.stdin.end();
    return command;
  };
  const file = (run, name) => join(runs, run.runId, name);
  function records() {
    const entries = [];
    if (!existsSync(runs)) return {};
    for (const runId of readdirSync(runs)) {
      const prompt = file({ runId }, 'prompt.txt');
      if (!existsSync(prompt)) continue;
      const step = readFileSync(prompt, 'utf8').slice('lineage '.length);
      const state = JSON.parse(readFileSync(file({ runId }, 'status.json'), 'utf8'));
      entries.push([step, state]);
    }
    assert.equal(new Set(entries.map(([step]) => step)).size, entries.length, 'unique launches');
    return Object.fromEntries(entries);
  }

  try {
    mkdirSync(cwd);
    mkdirSync(join(root, 'worker'));
    mkdirSync(join(root, 'grandchild'));
    writeFileSync(binary, `#!/bin/sh\nexec ${cli.map(quote).join(' ')} "$@"\n`, { mode: 0o700 });
    await invoke('launch');
    const original = records();
    const a = original['director A'];
    const b = original['director B'];
    assert.notEqual(a.runId, b.runId);
    assert.notEqual(a.sessionId, b.sessionId);
    for (const director of [a, b]) {
      assert.equal(director.cwd, cwd);
      assert.equal(director.mode, 'async');
      assert.equal(readFileSync(file(director, 'exit'), 'utf8'), '0');
      assert.equal(readFileSync(file(director, 'stdout.log'), 'utf8').trim(), director.sessionId);
    }

    const detached = original.detached;
    assert.ok(existsSync(join(root, 'detached-ready')));
    assert.equal(detached.mode, 'detached');
    assert.equal(detached.status, 'running');
    assert.equal(existsSync(file(detached, 'exit')), false);
    process.kill(detached.pid, 0);

    await invoke(`resume ${a.sessionId}`);
    const resumed = records()['resumed director'];
    assert.notEqual(resumed.runId, a.runId);
    // Compare the real Pi session IDs, not just pi-proc's original resume selector.
    assert.equal(readFileSync(file(resumed, 'stdout.log'), 'utf8').trim(), a.sessionId);

    writeFileSync(release, '');
    await invoke(`settle ${detached.runId}`); // A fresh Pi in the same profile.
    const final = records();
    assert.equal(final.detached.runId, detached.runId);
    for (const run of Object.values(final)) {
      assert.equal(run.status, 'completed');
      assert.equal(readFileSync(file(run, 'exit'), 'utf8'), '0');
      assert.ok(
        existsSync(file(run, 'tracking-ready')),
        `No startup acknowledgement for ${run.runId}`,
      );
    }
    assert.equal(final['worker A'].cwd, join(root, 'worker'));
    assert.equal(final['worker A'].mode, 'async');
    assert.equal(final.grandchild.cwd, join(root, 'grandchild'));
    assert.equal(final.grandchild.mode, 'sync');

    expect({
      ...Object.fromEntries(Object.entries(final).map(([step, run]) => [step, run.parentRunId])),
      'detached before release': detached.parentRunId,
    }).toStrictEqual({
      'director A': null,
      'director B': null,
      'resumed director': null,
      'worker A': a.runId,
      'worker B': b.runId,
      'resumed worker': resumed.runId,
      grandchild: final['worker A'].runId,
      unrelated: null,
      detached: a.runId,
      'detached before release': a.runId,
    });
  } finally {
    try {
      writeFileSync(release, '');
      const detached = records().detached;
      const deadline = Date.now() + 5000;
      while (detached?.pid && !existsSync(file(detached, 'exit')) && Date.now() < deadline) {
        await setTimeout(20);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 45000);
