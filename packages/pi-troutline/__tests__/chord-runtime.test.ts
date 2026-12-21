import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

test('real Chord workers route messages, retain native conversations, survive reconnects and isolate member failure', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('./chord-runtime.mjs', import.meta.url)),
  ]);
  expect(stdout).toContain('server restart and native resume');
}, 90_000);
