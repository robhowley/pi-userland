#!/usr/bin/env node
// Standalone Node runtime: imports compiled daemon JS, never a Pi TS loader.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
const args = process.argv.slice(2);
const n = args.indexOf('--index-dir');
if (n < 0 || !args[n + 1]) {
  console.error('Usage: pi-chronicles daemon --index-dir PATH');
  process.exit(2);
}
const indexDir = args[n + 1];
try {
  const { runDaemon } = await import('../dist/extensions/chronicles/service/server.js');
  await runDaemon(indexDir);
} catch (error) {
  // A concurrent Pi session lost the startup election; the existing owner
  // serves all clients, so this is normal, not an operational failure.
  if (error instanceof Error && error.message.includes('already owns this index')) process.exit(0);
  const failure = `pi-chronicles writer daemon startup failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
  const root =
    indexDir === '~'
      ? homedir()
      : indexDir.startsWith('~/')
        ? join(homedir(), indexDir.slice(2))
        : indexDir;
  await writeFile(join(root, 'daemon-error.log'), `${new Date().toISOString()} ${failure}\n`, {
    mode: 0o600,
  }).catch(() => undefined);
  console.error(failure);
  process.exitCode = 1;
}
