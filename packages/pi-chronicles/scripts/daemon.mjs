#!/usr/bin/env node
// Standalone Node runtime: imports compiled daemon JS, never a Pi TS loader.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
  if (error?.code === 'DAEMON_OWNER_BUSY') process.exit(0);
  const failure = `pi-chronicles writer daemon startup failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
  // Never write an error log into a directory the daemon refused to use.
  if (error?.code !== 'DAEMON_INDEX_REFUSED') {
    try {
      const { normalizeIndexDir } = await import('../dist/extensions/chronicles/daemon-client.js');
      await writeFile(
        join(normalizeIndexDir(indexDir), 'daemon-error.log'),
        `${new Date().toISOString()} ${failure}\n`,
        { mode: 0o600 },
      );
    } catch {
      // The index path or the compiled service may be unavailable.
    }
  }
  console.error(failure);
  process.exitCode = 1;
}
