import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { startBoard } from '../server/board.mjs';
import { RoomBoard } from '../server/contracts.mjs';

test('Chord starts a fresh room directory without importing or rewriting old board metadata', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'troutline-store-'));
  const metadata = JSON.stringify({ channels: { before: { type: 'rpc', name: 'before' } } });
  try {
    await writeFile(path.join(dataDir, 'meta.json'), metadata);
    const server = await startBoard({ dataDir, port: 0 });
    try {
      const board = await server.app.host.get(RoomBoard, {}, ctx);
      expect(board.channels.value.map((room) => room.name)).toEqual(['lobby']);
      expect(await readFile(path.join(dataDir, 'meta.json'), 'utf8')).toBe(metadata);
    } finally {
      await server.close();
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
