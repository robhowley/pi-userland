// Only the originating Node Pi installation supplies jiti and the public SDK.
// No local dependency search, extension discovery, or fallback loader.
import process from 'node:process';
import { createRequire } from 'node:module';
import { appendFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [piEntry, database, inbox] = process.argv.slice(2);
let owner;
let stage = 'pi-entry';
try {
  const entry = realpathSync(piEntry);
  stage = 'host-dependencies';
  const host = createRequire(entry);
  const { createJiti } = host('jiti');
  const jiti = createJiti(import.meta.url, {
    interopDefault: true,
    alias: {
      '@earendil-works/pi-coding-agent': join(dirname(entry), 'index.js'),
      '@earendil-works/pi-ai': fileURLToPath(createJiti(entry).esmResolve('@earendil-works/pi-ai')),
      '@sinclair/typebox': host.resolve('typebox'),
    },
  });
  stage = 'ownership-import';
  const { CaptureWorkerOwnership } = await jiti.import('./capture-jobs.ts');
  stage = 'ownership-claim';
  try {
    owner = CaptureWorkerOwnership.claim(database);
  } catch (error) {
    if (error.errcode === 5 || error.message.startsWith('A capture worker already owns'))
      process.exit(0);
    throw error;
  }
  // Singleton is acquired before loading the SDK or importing handoffs.
  stage = 'worker-import';
  const { runCaptureWorker } = await jiti.import('./capture-worker.ts');
  stage = 'worker-run';
  await runCaptureWorker({ database, inbox, owner });
  owner = undefined;
  process.exit(0);
} catch (error) {
  owner?.release();
  // Only fixed stages, the parent PID, and allowlisted codes, never paths or provider responses.
  try {
    appendFileSync(
      database + '.capture.log',
      `${new Date().toISOString()} Worker bootstrap failed${
        ['EACCES', 'EPERM', 'ENOSPC', 'EIO', 'ENOENT', 'ENOTDIR', 'EROFS'].includes(error?.code)
          ? ` (${error.code})`
          : ''
      } [stage=${stage}, parent=${process.ppid}]\n`,
      { mode: 0o600 },
    );
  } catch {
    /* evidence remains for recovery */
  }
  process.exit(1);
}
