import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'vitest';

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
piProc({ registerMessageRenderer() {}, on() {}, registerTool(value) { tool = value; } });
const response = await tool.execute('runner', { action: 'run', prompt: 'path spaces' },
  new AbortController().signal, () => {}, { cwd: process.cwd(), hasUI: false });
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
