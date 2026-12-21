import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { guardBoardFetch } from './board-fetch.cjs';

// Link this immutable script into each private store instead of creating a new executable.
export const rpcLauncher = fileURLToPath(new URL('./rpc-launcher.sh', import.meta.url));
export const boardScript = fileURLToPath(new URL('../server/board.mjs', import.meta.url));

/** @param {AbortSignal} [wake] Interrupt one polling delay when progress is reported. */
export async function waitFor(get, description, ms = 5000, wake) {
  const deadline = Date.now() + ms;
  let interval = 2;
  do {
    const value = await get();
    if (value) return value;
    try {
      await delay(interval, undefined, { signal: wake });
    } catch (err) {
      if (!wake?.aborted || err.name !== 'AbortError') throw err;
      wake = undefined;
    }
    interval = Math.min(25, interval * 2);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

export async function setup(script = boardScript) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pi-troutline-test-')));
  const pidFile = path.join(root, 'board.pid');
  const cwd = path.join(root, 'project');
  const home = path.join(root, 'home');
  const agent = path.join(root, 'agent');
  const children = [];
  await Promise.all([cwd, home, agent].map((dir) => fs.mkdir(dir)));
  const reservation = net.createServer((socket) => socket.destroy()).listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  const url = `http://127.0.0.1:${port}`;
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: home,
    XDG_STATE_HOME: path.join(root, 'state'),
    TMPDIR: root,
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: '1',
    PATH: '/usr/bin:/bin',
    PI_TROUTLINE_PORT: String(port),
    PI_TROUTLINE_DIR: path.join(root, 'board'),
    NODE_OPTIONS: `--require ${JSON.stringify(fileURLToPath(new URL('./loopback.cjs', import.meta.url)))}`,
    TEST_RPC_NODE: process.execPath,
    TEST_RPC_FIXTURE: fileURLToPath(new URL('./rpc-fixture.mjs', import.meta.url)),
    TEST_BOARD_SCRIPT: await fs.realpath(script),
    TEST_BOARD_PID: pidFile,
    TEST_BOARD_TOKEN: randomUUID(),
    TEST_BOARD_BINDS: path.join(root, 'binds'),
    TEST_BONJOUR_LOG: path.join(root, 'bonjour.jsonl'),
    TEST_PI_WIRE: path.join(root, 'pi-wire.jsonl'),
  };

  const fetchBoard = guardBoardFetch(url, env.TEST_BOARD_TOKEN);

  /** @param {string} route @param {unknown} [body] */
  async function request(route, body) {
    if (route === '/api/attach') {
      const { troutlineStoreId } = await request('/api/health');
      body = { troutlineStoreId, ...body };
    }
    const res = await fetchBoard(url + route, {
      ...(body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`${route}: HTTP ${res.status}`);
    }
    return res.json();
  }

  function launch(command, args, changes = {}, workingDir = cwd) {
    const child = spawn(command, args, {
      cwd: workingDir,
      env: { ...env, ...changes },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      stderr += String(err);
    });
    const closed = new Promise((resolve) => child.once('close', resolve));
    children.push({ child, closed });
    return { child, closed, stderr: () => stderr };
  }

  async function releasePort() {
    if (reservation.listening) await new Promise((resolve) => reservation.close(resolve));
  }

  async function startBoard(changes = {}) {
    await releasePort();
    const board = launch(process.execPath, [script], changes);
    // Startup output wakes the probe; only an authenticated, healthy HTTP response is ready.
    const output = new AbortController();
    board.child.stdout.once('data', () => output.abort());
    board.child.stdout.resume();
    await waitFor(
      async () => {
        if (board.child.exitCode !== null) throw new Error(`Board exited: ${board.stderr()}`);
        return (await request('/api/health').catch(() => undefined))?.ok;
      },
      'board HTTP health',
      5000,
      output.signal,
    );
    return board;
  }

  async function cleanup() {
    await releasePort();
    for (const { child, closed } of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
    const pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => ''));
    if (pid) {
      try {
        process.kill(pid, 'SIGTERM');
        await waitFor(
          () => {
            try {
              process.kill(pid, 0);
              return false;
            } catch (err) {
              if (err.code === 'ESRCH') return true;
              throw err;
            }
          },
          'detached test board exit',
          2000,
        );
      } catch (err) {
        if (err.code !== 'ESRCH') throw err;
      }
    }
    // A fixture draining its last pipe frame can finish a write after the board exits.
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 });
  }

  return {
    root,
    cwd,
    env,
    port,
    url,
    fetchBoard,
    request,
    launch,
    startBoard,
    releasePort,
    cleanup,
  };
}
