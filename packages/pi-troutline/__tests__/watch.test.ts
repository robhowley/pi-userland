import { once } from 'node:events';
import { closeSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { acquireBoardLock } from '../server/board-lock.mjs';
import { requestWatch } from '../server/watch-control.mjs';
import {
  alive,
  control,
  extension,
  harness,
  messages,
  send,
  setupBoard,
  startControlWorker,
  state,
} from './board-fixture.ts';
import { waitFor } from './harness.mjs';
import {
  expectNewWatchBoard,
  watchDir,
  watchHealth,
  watchOwner,
  watchSourceCopy,
} from './watch-fixture.ts';

async function watchDisconnect() {
  const browser = await harness.fetchBoard(`${harness.url}/api/events`, {
    signal: AbortSignal.timeout(8000),
  });
  return { ended: browser.text() };
}

test('watch reloads atomic source saves once, ignores assets, and keeps serving on a bad import', async () => {
  await setupBoard();
  const source = await watchSourceCopy();
  const watch = await source.start();
  const old = await watchHealth();
  try {
    const recordPath = path.join(watchDir(), 'hot-reload.json');
    const record = await fs.stat(recordPath);
    expect(record.mode & 0o777).toBe(0o600);
    const { socketPath } = JSON.parse(await fs.readFile(recordPath, 'utf8'));
    expect((await fs.stat(path.dirname(socketPath))).mode & 0o777).toBe(0o700);
    const denied = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          path: '/stop',
          method: 'POST',
          headers: {
            'X-Troutline-Watch': 'wrong nonce',
            'X-Troutline-Port': harness.port,
            'X-Troutline-Store': old.troutlineStoreId,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject).end();
    });
    expect(denied).toBe(403);
    expect(await requestWatch(watchDir(), harness.port + 1, old.troutlineStoreId, true)).toBe(
      false,
    );
    expect(await requestWatch(watchDir(), harness.port, 'different store', true)).toBe(false);
    await send('lobby', '/topic preserve this history');
    await source.replace('favicon.png', 'new icon');
    await source.replace('unrelated.mjs', 'this is not JavaScript');
    await delay(650);
    expect(await watchHealth()).toEqual(old);
    const icon = await harness.fetchBoard(`${harness.url}/favicon.png`);
    expect(await icon.text()).toBe('new icon');

    const good = await fs.readFile(path.join(source.dir, 'board-location.mjs'), 'utf8');
    await source.replace('board-location.mjs', `${good}\nexport const = ;`);
    await waitFor(() => watch.stderr().includes('source did not load'), 'failed import');
    await delay(650);
    expect(watch.stderr().match(/source did not load/g)).toHaveLength(1);
    expect(await watchHealth()).toEqual(old);
    await source.replace('board-location.mjs', good);
    await source.title('intermediate');
    await delay(40);
    await source.title('latest');
    await expectNewWatchBoard(old, 'latest');
    expect(await messages('lobby')).toContainEqual(
      expect.objectContaining({
        text: 'rob has changed the topic on channel #lobby to: preserve this history',
      }),
    );
    expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
      `127.0.0.1:${harness.port}\n`.repeat(2),
    );

    expect(await watchOwner(true)).toBe(true);
    expect(await watch.closed).toBe(0);
  } finally {
    await watchOwner(true).catch(() => false);
  }
}, 10000);

test('watch waits for accepted work and verified terminal idle, then keeps an edit made during drain', async () => {
  await setupBoard();
  const source = await watchSourceCopy();
  const pidFile = path.join(harness.root, 'rpc.pid');
  const worker = await startControlWorker('1.9.0', undefined, false, (options) =>
    source.start({ ...options, TEST_STUBBORN_PID: pidFile }),
  );
  const old = await watchHealth();
  const terminal = extension();
  try {
    await fs.unlink(worker.options.TEST_RPC_GATE);
    await worker.configureCommands({ holdPrompt: true, holdControls: true, pending: 1 });
    await send('lobby', '/open work hold run');
    await source.title('queued');
    const stays = async () => {
      await delay(475);
      expect(await watchHealth()).toEqual(old);
    };
    await stays(); // Worker hasn't answered startup get_state.
    await fs.writeFile(worker.options.TEST_RPC_GATE, 'ready');
    await waitFor(
      async () => (await worker.commands()).some((c) => c.type === 'prompt'),
      'queued prompt',
    );
    await stays(); // The prompt still has no reply.
    await worker.releaseReply('prompt');
    await waitFor(async () => (await state('work'))?.status === 'thinking...', 'busy RPC worker');
    await stays();
    await send('work', '/stop');
    await waitFor(async () => (await state('work'))?.status === 'idle', 'settled RPC worker');
    await stays(); // Local idle is not enough while live get_state reports a queue.
    terminal.hasPendingMessages.mockReturnValue(true);
    await terminal.command('desk');
    await worker.configureCommands({ holdControls: true });
    const compact = control('work', 'compact');
    await waitFor(
      async () => (await worker.commands()).some((c) => c.type === 'compact'),
      'pending compact',
    );
    terminal.hasPendingMessages.mockReturnValue(false);
    await stays();
    terminal.hasPendingMessages.mockReturnValue(true);
    await worker.releaseReply('compact');
    expect(await compact).toEqual({ ok: true });
    await stays(); // The attachment's terminal queue is invisible to its cached board status.

    const { ended } = await watchDisconnect();
    terminal.hasPendingMessages.mockReturnValue(false);
    expect(await ended).toContain(': connected');
    await expect(watchHealth()).rejects.toThrow();
    await source.title('edited during drain');
    await expectNewWatchBoard(old, 'edited during drain');
    expect(await state('work')).toMatchObject({ status: 'offline', online: false });
    expect(await state('desk')).toMatchObject({ status: 'detached', online: false });
    expect(await worker.workerStarts()).toHaveLength(1);
    await worker.start('work');
    expect((await worker.commands()).filter((c) => c.type === 'prompt')).toHaveLength(1);
    await terminal.command('desk');
    expect(await state('desk')).toMatchObject({ online: true });
  } finally {
    await watchOwner(true).catch(() => false);
  }
}, 14000);

test('the existing host stop cancels a reload queued behind a busy worker', async () => {
  await setupBoard();
  const source = await watchSourceCopy();
  const worker = await startControlWorker(undefined, undefined, false, source.start);
  try {
    await worker.start('work');
    await send('work', 'hold run');
    await waitFor(async () => (await state('work'))?.status === 'thinking...', 'busy RPC worker');
    const old = await watchHealth();
    await source.title('queued before stop');
    await delay(650);
    expect(await watchHealth()).toEqual(old);
    const stopped = await harness.fetchBoard(`${harness.url}/api/host/stop`, {
      method: 'POST',
      headers: { 'X-Troutline-Host-Stop': old.troutlineHostStop },
    });
    expect(await stopped.json()).toEqual({ stopped: old.troutlineHostStop });
    expect(await worker.board.closed).toBe(0);
    expect(await watchOwner()).toBe(false);
    await expect(watchHealth()).rejects.toThrow();
  } finally {
    await watchOwner(true).catch(() => false);
  }
}, 8000);

test('host stop acknowledges only after a loading standby and watch lock are gone', async () => {
  await setupBoard();
  const source = await watchSourceCopy();
  const owner = await source.start();
  const health = await watchHealth();
  const { socketPath } = JSON.parse(
    await fs.readFile(path.join(watchDir(), 'hot-reload.json'), 'utf8'),
  );
  const importing = path.join(harness.root, 'importing');
  const release = path.join(harness.root, 'release-import');
  try {
    const good = await fs.readFile(path.join(source.dir, 'board-location.mjs'), 'utf8');
    await source.replace(
      'board-location.mjs',
      `${good}
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
writeFileSync(${JSON.stringify(importing)}, '1');
while (!existsSync(${JSON.stringify(release)})) await sleep(15);
`,
    );
    await waitFor(() => fs.stat(importing).catch(() => undefined), 'standby in module import');
    let acknowledged = false;
    const httpStop = harness
      .fetchBoard(`${harness.url}/api/host/stop`, {
        method: 'POST',
        headers: { 'X-Troutline-Host-Stop': health.troutlineHostStop },
        signal: AbortSignal.timeout(8000),
      })
      .then(async (res) => {
        const receipt = await res.json();
        acknowledged = true;
        return receipt;
      });
    void httpStop.catch(() => {});
    await waitFor(
      async () => !(await watchHealth().catch(() => undefined)),
      'old listeners closed',
    );
    const socketStop = watchOwner(true);
    void socketStop.catch(() => {});
    await delay(200);
    expect(acknowledged).toBe(false);

    await fs.writeFile(release, '1');
    expect(await httpStop).toEqual({ stopped: health.troutlineHostStop });
    closeSync(acquireBoardLock(watchDir()));
    closeSync(acquireBoardLock(watchDir(), 'hot-reload.lock'));
    await expect(fs.stat(path.dirname(socketPath))).rejects.toMatchObject({ code: 'ENOENT' });
    const restarted = await source.start();
    expect(await socketStop).toBe(true);
    expect((await watchHealth()).troutlineHostStop).not.toBe(health.troutlineHostStop);
    expect(await owner.closed).toBe(0);
    expect(await watchOwner(true)).toBe(true);
    expect(await restarted.closed).toBe(0);
  } finally {
    await fs.writeFile(release, '1');
    await watchOwner(true).catch(() => false);
  }
}, 12000);

test.each(['SIGTERM', 'stalled board'] as const)(
  'watch stop confirms only a drained board: %s',
  async (mode) => {
    await setupBoard();
    const source = await watchSourceCopy();
    const release = path.join(harness.root, 'release-worker');
    const worker = await startControlWorker(undefined, undefined, false, (options) =>
      source.start({ ...options, TEST_RPC_CRASH_GATE: release }),
    );
    let boardPid: number | undefined;
    let workerPid: number | undefined;
    try {
      await worker.start('work');
      boardPid = Number(await fs.readFile(harness.env.TEST_BOARD_PID, 'utf8'));
      workerPid = (await worker.workerStarts())[0].pid;
      if (mode === 'SIGTERM') {
        worker.board.child.kill('SIGTERM');
        expect(await worker.board.closed).toBe(0);
        expect(alive(workerPid!)).toBe(false);
        closeSync(acquireBoardLock(watchDir()));
      } else {
        process.kill(boardPid, 'SIGSTOP');
        const terminal = extension();
        await terminal.command('stop');
        expect(terminal.ui.notify).toHaveBeenLastCalledWith(
          expect.stringContaining('Hot reload shutdown was not confirmed'),
          'error',
        );
        expect(await worker.board.closed).toBe(1);
        expect(alive(workerPid!)).toBe(true);
        expect(() => closeSync(acquireBoardLock(watchDir()))).toThrow(/store is already in use/);
      }
      expect(alive(boardPid)).toBe(false);
      expect(await watchOwner()).toBe(false);
      closeSync(acquireBoardLock(watchDir(), 'hot-reload.lock'));
      await expect(watchHealth()).rejects.toThrow();
    } finally {
      await fs.writeFile(release, '1');
      if (boardPid && alive(boardPid)) process.kill(boardPid, 'SIGCONT');
      await watchOwner(true).catch(() => false);
      if (workerPid) await waitFor(() => !alive(workerPid!), 'fixture worker exit');
      closeSync(acquireBoardLock(watchDir()));
    }
  },
  12000,
);

test.each(['stop', 'foreign listener', 'replaced store'] as const)(
  'watch handoff with no listener: %s',
  async (action) => {
    await setupBoard();
    const source = await watchSourceCopy();
    const worker = await startControlWorker(undefined, undefined, false, (options) =>
      source.start({ ...options, TEST_STUBBORN_PID: path.join(harness.root, 'rpc.pid') }),
    );
    try {
      const old = await watchHealth();
      await worker.start('work');
      const { ended } = await watchDisconnect();
      await source.title('queued');
      expect(await ended).toContain(': connected');
      await expect(watchHealth()).rejects.toThrow();
      expect(await watchOwner()).toBe(true);
      if (action === 'foreign listener') {
        const mutations: string[] = [];
        const foreign = http.createServer((req, res) => {
          if (req.method !== 'GET') mutations.push(req.url!);
          res.end('foreign');
        });
        foreign.listen(harness.port, '127.0.0.1');
        await once(foreign, 'listening');
        try {
          await waitFor(
            () => worker.board.stderr().includes('EADDRINUSE'),
            'failed replacement bind',
          );
          expect(mutations).toEqual([]);
        } finally {
          await new Promise<void>((resolve) => foreign.close(() => resolve()));
        }
      } else if (action === 'replaced store') {
        const displaced = path.join(harness.root, 'displaced-store');
        await fs.rename(watchDir(), displaced);
        await fs.mkdir(watchDir());
        try {
          await waitFor(
            () => worker.board.stderr().includes('hot reload store changed'),
            'unexpected store',
          );
          expect(await fs.readdir(watchDir())).toEqual([]);
        } finally {
          await fs.rmdir(watchDir());
          await fs.rename(displaced, watchDir());
        }
      }
      if (action !== 'stop') {
        await delay(600);
        await expect(watchHealth()).rejects.toThrow();
        expect(await watchOwner()).toBe(true);
        await source.title('recovered');
        await expectNewWatchBoard(old, 'recovered');
        // Fail a later candidate during startup rather than import and stop with no HTTP board.
        const original = await fs.readFile(path.join(source.dir, 'board.mjs'), 'utf8');
        const failing = original.replace(
          '  if (managed) physicalDir = openStore(expectedStoreId);',
          "  if (managed) throw new Error('fixture startup failure');\n$&",
        );
        expect(failing !== original, 'managed startup injection did not match').toBe(true);
        await source.replace('board.mjs', failing);
        await waitFor(
          () => worker.board.stderr().includes('fixture startup failure'),
          'failed replacement startup',
        );
        await expect(watchHealth()).rejects.toThrow();
      }
      // This edit must not resurrect either an in-flight or a failed replacement.
      await source.title('must not start');
      const terminal = extension();
      await terminal.command('stop');
      expect(terminal.ui.notify).toHaveBeenLastCalledWith(
        expect.stringContaining('Stopped'),
        'info',
      );
      expect(await worker.board.closed).toBe(0);
      expect(await watchOwner()).toBe(false);
      await expect(watchHealth()).rejects.toThrow();
      closeSync(acquireBoardLock(watchDir()));
    } finally {
      await watchOwner(true).catch(() => false);
    }
  },
  12000,
);
