/* global process, URL, console */
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connectBoard } from '../server/host-client.mjs';
import { HostControl, RoomBoard } from '../server/contracts.mjs';
import { waitFor } from './harness.mjs';

export async function cliProof(base) {
  const cli = fileURLToPath(new URL('../server/cli.mjs', import.meta.url)),
    cwd = join(base, 'standalone'),
    dir = join(base, 'cli-data');
  await mkdir(cwd);
  Object.assign(process.env, { PI_TROUTLINE_DIR: dir, PI_OFFLINE: '1' });
  let child, exit, client, workerPid;
  const gone = (pid) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      return e.code === 'ESRCH';
    }
  };
  async function start() {
    child = spawn(process.execPath, [cli], {
      cwd,
      env: { ...process.env, PI_TROUTLINE_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    exit = once(child, 'exit');
    let stdout = '',
      stderr = '';
    child.stdout.setEncoding('utf8').on('data', (s) => (stdout += s));
    child.stderr.setEncoding('utf8').on('data', (s) => (stderr += s));
    const port = await waitFor(() => {
      if (child.exitCode !== null) throw Error('CLI exited: ' + stderr);
      return /^Troutline: http:\/\/127\.0\.0\.1:(\d+)\//m.exec(stdout)?.[1];
    }, 'standalone CLI listening');
    process.env.PI_TROUTLINE_PORT = port;
    client = await connectBoard(cwd, { start: false });
    return client.host.get(RoomBoard, {}, client.context());
  }
  try {
    let board = await start();
    const output = await promisify(execFile)(process.execPath, [cli, 'open', 'standalone'], {
      cwd,
      env: process.env,
    });
    assert.match(output.stdout, /^Opened #standalone: http:\/\/127\.0\.0\.1:\d+\/_chord\/invite#/);
    const room = () => board.channels.value.find((r) => r.name === 'standalone'),
      fence = () => ({
        channel: 'standalone',
        generation: room().generation,
        view: room().controlView,
      });
    await waitFor(() => room()?.online, 'CLI open native worker');
    assert.equal(room().cwd, cwd);
    const first = room().generation;
    const pid = async () =>
      JSON.parse((await readFile(join(base, 'agents.jsonl'), 'utf8')).trim().split('\n').at(-1))
        .pid;
    workerPid = await pid();
    assert((await board.send({ ...fence(), text: 'SMOKE-P' }, client.context())).ok);
    await waitFor(async () => {
      if (room().busy) return false;
      const saved = await board.send({ ...fence(), text: '/export --jsonl' }, client.context());
      return saved.ok && saved.content.includes('Primary initial reply');
    }, 'physical Pi turn finished');
    child.kill('SIGKILL');
    await exit;
    await waitFor(() => gone(workerPid), 'owned process left after parent disconnect', 15000);
    workerPid = undefined;
    await client.close();
    client = undefined;
    board = await start();
    assert.equal(room().online, false);
    assert.equal(room().generation, first);
    assert((await board.send({ channel: 'lobby', text: '/open standalone' }, client.context())).ok);
    await waitFor(() => room().online, 'real CLI resumed');
    workerPid = await pid();
    const saved = await board.send({ ...fence(), text: '/export --jsonl' }, client.context());
    assert(saved.ok && saved.content.includes('Primary initial reply'));
    const host = await client.host.get(HostControl, {}, client.context());
    await host.stop(client.context());
    assert(gone(workerPid));
    workerPid = undefined;
    await exit;
    assert.equal(child.exitCode, 0);
    console.log(
      'PASS: standalone worktree CLI, troutline open from another cwd, owned process exits on parent SIGKILL, native resume and graceful host stop.',
    );
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exit;
    }
    await client?.close();
    if (workerPid) await waitFor(() => gone(workerPid), 'owned subprocess cleanup', 15000);
  }
}
