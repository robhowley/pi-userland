/* global process, console, setTimeout, clearTimeout, AbortController */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { acquireBoardLock } from './board-lock.mjs';
import { boardStoreId, resolveBoardDir } from './board-location.mjs';
import { watchRecordFile, watchStopFailure } from './watch-control.mjs';

const port = Number(process.env.PI_TROUTLINE_PORT || 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PI_TROUTLINE_PORT must be an integer from 1 to 65535');
}
const source = path.dirname(fileURLToPath(import.meta.url));
const boardArgs = [path.join(source, 'board.mjs'), '--hot-reload-child'];
if (process.argv.slice(2).includes('--portless')) boardArgs.push('--portless');
const sources = [
  'board.mjs',
  'board-location.mjs',
  'board-lock.mjs',
  'control-protocol.mjs',
  'cwd-suggestions.mjs',
  'session-selection.mjs',
  'room-members.mjs',
  'screenshots.mjs',
  'worker-controls.mjs',
  'worker-ui.mjs',
];

// Poll identities rather than holding watches on inodes that an atomic save replaces.
function fingerprint() {
  const files = sources.map((name) => {
    try {
      const stat = fs.lstatSync(path.join(source, name), { bigint: true });
      if (stat.isFile())
        return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    } catch {
      // A missing file or a symlink isn't a loadable generation.
    }
    return null;
  });
  return { key: JSON.stringify(files), complete: files.every(Boolean) };
}

const requestedDir = resolveBoardDir();
fs.mkdirSync(requestedDir, { recursive: true, mode: 0o700 });
const dir = fs.realpathSync(requestedDir);
const storeId = boardStoreId(dir);
const lock = acquireBoardLock(dir, 'hot-reload.lock');
const children = new Set();
const poll = new AbortController();
let stopping;
let unconfirmedDrain = false;

// Pi only reads launch stderr until HTTP readiness. Foreground launches keep receiving it.
process.stderr.on('error', () => {});

function preload(key) {
  const proc = spawn(process.execPath, boardArgs, {
    env: { ...process.env, PI_TROUTLINE_DIR: dir },
    stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
  });
  proc.stderr.on('data', (chunk) => process.stderr.write(chunk));
  proc.on('error', (err) => console.error(`troutline hot reload: ${err.message}`));
  let pending;
  let lastId = 0;
  let started = false;
  let drained = false;
  let waitingForReceipt = false;
  let hostDrained;
  const awaitingReceipt = new Promise((resolve) => {
    hostDrained = resolve;
  });
  proc.on('message', (reply) => {
    if (reply === 'stop-owner') {
      void stopOwner();
    } else if (reply === 'host-stop-drained') {
      drained = true;
      waitingForReceipt = true;
      hostDrained();
    } else if (reply === 'drained') {
      drained = true;
    } else if (pending && reply?.id === pending.id) {
      pending.finish(reply.result);
    }
  });
  const closed = new Promise((resolve) =>
    proc.once('close', () => {
      if (started && !drained) unconfirmedDrain = true;
      pending?.finish();
      children.delete(child);
      resolve();
    }),
  );
  function ask(message) {
    return new Promise((resolve) => {
      if (!proc.connected) return resolve();
      const id = message ? ++lastId : 0; // The preload reports ready before it has a request ID.
      const op = { id, finish };
      function finish(result) {
        if (pending !== op) return;
        pending = undefined;
        clearTimeout(timer);
        resolve(result);
      }
      const timer = setTimeout(finish, message?.action === 'reload' ? 9000 : 5000);
      pending = op;
      if (message) {
        if (message.action === 'start') started = true;
        proc.send({ ...message, id }, (err) => {
          if (err) finish();
        });
      }
    });
  }
  let stopped;
  async function requestStop() {
    if (proc.connected) proc.send({ action: 'stop' }, () => {});
    const timeout = setTimeout(() => proc.kill('SIGKILL'), 5000);
    // With a host HTTP stop, the board is idle and unbound but still holds the receipt open.
    await Promise.race([closed, awaitingReceipt]);
    clearTimeout(timeout);
  }
  const child = {
    key,
    ask,
    stop: () => (stopped ??= requestStop()),
    closed,
    acknowledgeStop(ok) {
      if (waitingForReceipt && proc.connected) proc.send({ action: 'owner-stopped', ok }, () => {});
    },
    get connected() {
      return proc.connected;
    },
  };
  children.add(child);
  return child;
}

function stopOwner() {
  return (stopping ??= finishStopping());
}

for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, stopOwner);

// A short, owner-only Unix socket path works even for stores with long absolute paths.
const socketDir = fs.mkdtempSync('/tmp/pi-troutline-');
const socketPath = path.join(socketDir, 'control.sock');
const nonce = randomUUID();
const record = path.join(dir, watchRecordFile);
const staged = `${record}.${nonce}`;
const control = http.createServer(async (req, res) => {
  const isStop = req.method === 'POST' && req.url === '/stop';
  if (
    (!isStop && !(req.method === 'GET' && req.url === '/status')) ||
    req.headers['x-troutline-watch'] !== nonce ||
    req.headers['x-troutline-port'] !== String(port) ||
    req.headers['x-troutline-store'] !== storeId
  ) {
    res.writeHead(403).end();
    return;
  }
  const ok = !isStop || (await stopOwner());
  res.writeHead(ok ? 204 : 503, { 'X-Troutline-Watch': nonce, Connection: 'close' }).end();
});

try {
  control.listen(socketPath);
  await once(control, 'listening');
  if (!stopping) {
    fs.writeFileSync(staged, JSON.stringify({ socketPath, nonce, port, storeId }), {
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(staged, record);
  }

  let observed;
  let changedAt;
  let attempted;
  let active;
  let candidate;
  while (!stopping) {
    const current = fingerprint();
    if (current.key !== observed) {
      observed = current.key;
      changedAt = Date.now();
    }
    if (candidate && (!candidate.connected || candidate.key !== observed)) {
      await candidate.stop();
      candidate = undefined;
    }
    if (stopping) break;
    if (Date.now() - changedAt >= 200 && (candidate || attempted !== observed)) {
      if (!candidate) {
        attempted = observed;
        if (current.complete) {
          candidate = preload(observed);
          if ((await candidate.ask()) !== 'loaded') {
            await candidate.stop();
            candidate = undefined;
          }
        }
        if (!candidate && !stopping)
          console.error('troutline hot reload: source did not load; waiting for another edit.');
      }
      if (candidate?.connected && !stopping && fingerprint().key === candidate.key) {
        if (
          active &&
          (!active.connected || (await active.ask({ action: 'reload' })) === 'draining')
        ) {
          await active.closed;
          active = undefined;
        }
        if (!stopping && !active && fingerprint().key === candidate.key) {
          active = candidate;
          candidate = undefined;
          if ((await active.ask({ action: 'start', storeId })) !== 'ready') {
            await active.stop();
            active = undefined;
            if (!stopping)
              console.error('troutline hot reload: board did not start; waiting for another edit.');
          }
        }
      }
    }
    await delay(200, undefined, { signal: poll.signal }).catch((err) => {
      if (err.name !== 'AbortError') throw err;
    });
  }
} finally {
  await stopOwner();
}

async function finishStopping() {
  poll.abort();
  await Promise.all([...children].map((child) => child.stop()));
  let confirmed = !unconfirmedDrain;
  control.close();
  try {
    fs.rmSync(socketDir, { recursive: true, force: true });
    if (boardStoreId(dir) === storeId) {
      fs.rmSync(record, { force: true });
      fs.rmSync(staged, { force: true });
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      confirmed = false;
      console.error(`troutline hot reload cleanup: ${err.message}`);
    }
  } finally {
    fs.closeSync(lock);
  }
  for (const child of children) child.acknowledgeStop(confirmed);
  if (!confirmed) {
    console.error(watchStopFailure);
    process.exitCode = 1;
  }
  return confirmed;
}
