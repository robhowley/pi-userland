import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createHost, webSocketLink } from '@earendil-works/chord';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import WebSocket from 'ws';
import { RoomBoard, Transcript } from '../server/contracts.mjs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { guardBoardFetch } from './board-fetch.cjs';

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

export async function setup(script = boardScript, tmpdir = os.tmpdir()) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir, 'pi-troutline-test-')));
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
    TEST_BOARD_SCRIPT: await fs.realpath(script),
    TEST_BOARD_PID: pidFile,
    TEST_BOARD_TOKEN: randomUUID(),
    TEST_BOARD_BINDS: path.join(root, 'binds'),
    TEST_BONJOUR_LOG: path.join(root, 'bonjour.jsonl'),
  };

  const fetchBoard = guardBoardFetch(url, env.TEST_BOARD_TOKEN);

  async function advanceClock(ms) {
    const res = await fetchBoard(url + '/__test/tick/' + ms, {
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Board clock: HTTP ${res.status}`);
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
    let output = '';
    board.child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
    await waitFor(
      async () => {
        if (board.child.exitCode !== null) throw new Error(`Board exited: ${board.stderr()}`);
        return output.includes('Troutline: ' + url + '/_chord/invite#');
      },
      'owned Chord board listening',
      5000,
    );
    return board;
  }

  async function configureLocalProvider() {
    const extensions = path.join(agent, 'extensions');
    await fs.mkdir(extensions, { recursive: true });
    await fs.copyFile(
      new URL('./smoke-shared-provider.mjs', import.meta.url),
      path.join(extensions, 'provider.ts'),
    );
    await fs.writeFile(
      path.join(agent, 'settings.json'),
      JSON.stringify({
        defaultProvider: 'board-proof',
        defaultModel: 'markers',
        compaction: { enabled: false, keepRecentTokens: 16 },
      }),
    );
  }
  async function chord() {
    const h = createHost({}),
      socket = new WebSocket(url.replace('http:', 'ws:') + '/chord', {
        headers: {
          authorization:
            'Bearer ' +
            (await fs.readFile(path.join(env.PI_TROUTLINE_DIR, 'owner-token'), 'utf8')).trim(),
        },
        handshakeTimeout: 2500,
      });
    socket.on('error', () => {});
    try {
      await h.load([], ctx);
      h.connect(webSocketLink(socket), { principal: { kind: 'server' } }, ctx);
      const board = await h.get(RoomBoard, {}, ctx);
      return {
        board,
        host: h,
        ctx,
        socket,
        send: (body) => board.send(body, ctx),
        transcript: (channel) => h.get(Transcript, { channel }, ctx),
        close: () => h.close(ctx),
      };
    } catch (error) {
      socket.terminate();
      await h.close(ctx);
      throw error;
    }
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
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 });
  }

  return {
    root,
    cwd,
    env,
    port,
    url,
    fetchBoard,
    advanceClock,
    launch,
    startBoard,
    chord,
    configureLocalProvider,
    releasePort,
    cleanup,
  };
}
