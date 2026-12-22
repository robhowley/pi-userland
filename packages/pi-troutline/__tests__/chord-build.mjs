import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBoard } from '../server/board.mjs';

// The app kit builds both the web entry and native worker bundle at startup.
const dataDir = await mkdtemp(join(tmpdir(), 'troutline-build-'));
try {
  const board = await startBoard({ dataDir, port: 0 });
  await board.close();
} finally {
  await rm(dataDir, { recursive: true, force: true });
}
