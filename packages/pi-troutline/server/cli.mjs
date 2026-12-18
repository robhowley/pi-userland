#!/usr/bin/env node
/* global process, console, fetch, AbortSignal */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { boardStoreId, resolveBoardDir } from './board-location.mjs';
import { requestWatch } from './watch-control.mjs';

// Standalone boards read the agent settings file, not the extension's launch snapshot.
delete process.env.PI_TROUTLINE_CWD_SUGGESTIONS;

const args = process.argv.slice(2);
const portless = args.includes('--portless');
const foreground =
  args.every((arg) => arg === '--hot-reload' || arg === '--portless') &&
  new Set(args).size === args.length;
const usage = `Usage: troutline [--hot-reload] [--portless]
       troutline open [name]
       troutline --help|-h
Start the board in the foreground, or create a fresh channel in the current directory.
Omit the name to use the directory name with a numeric suffix if needed.
--hot-reload watches server source and replaces the board after edits.
--portless adds http://troutline.local for this run only, with Caddy set up
separately (see server/Caddyfile and README). No automatic sudo or port changes.
Caddy cannot reach a board started without --portless.`;
const STARTUP_TIMEOUT_MS = 5000;

async function probeBoard(baseUrl, timeout) {
  try {
    const res = await fetch(`${baseUrl}/api/health`, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
    if (res.status !== 200 && res.status !== 503) {
      await res.body?.cancel();
      throw new Error(`unexpected health response (HTTP ${res.status})`);
    }
    const health = await res.json();
    if (res.status === 200 && health?.ok === true && typeof health.troutlineStoreId === 'string')
      return health;
    if (res.status === 503 && health?.ok === false && typeof health.lanUrl === 'string')
      return 'not-ready';
    throw new Error('the listener did not identify its troutline board');
  } catch (err) {
    if (err.code === 'ECONNREFUSED' || err.cause?.code === 'ECONNREFUSED') return 'absent';
    throw new Error(
      `Could not verify the listener at ${baseUrl}: ${err.cause?.message ?? err.message}.`,
    );
  }
}

async function findOrStartBoard(baseUrl, dir, port, cwd) {
  let storeId;
  try {
    storeId = boardStoreId(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const deadline = performance.now() + STARTUP_TIMEOUT_MS;
  let child;
  let waitingForWatch = false;
  let sawBoardStarting = false;
  let failure;
  let stderr = '';
  try {
    while (performance.now() < deadline) {
      const timeout = Math.min(1000, Math.ceil(deadline - performance.now()));
      if (timeout <= 0) break;
      const health = await probeBoard(baseUrl, timeout);
      if (health === 'not-ready') {
        sawBoardStarting = true;
      } else if (health !== 'absent') {
        storeId ??= boardStoreId(dir);
        if (health.troutlineStoreId !== storeId)
          throw new Error(`The board at ${baseUrl} is using a different troutline store.`);
        return health;
      } else if (!child && !waitingForWatch && !sawBoardStarting) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        storeId ??= boardStoreId(dir);
        waitingForWatch = await requestWatch(dir, port, storeId);
        if (!waitingForWatch) {
          const script = fileURLToPath(new URL('./board.mjs', import.meta.url));
          child = spawn(process.execPath, [script], {
            cwd,
            detached: true,
            stdio: ['ignore', 'ignore', 'pipe'],
          });
          child.stderr.setEncoding('utf8').on('data', (chunk) => {
            stderr = (stderr + chunk).slice(-2000);
          });
          child.on('error', (err) => {
            failure = err.message;
          });
          child.on('close', (code, signal) => {
            failure ??= signal || `exit ${code}`;
          });
        }
      }
      // A concurrent launch may hold the store lock but not have bound the port yet.
      await delay(75);
    }
    if (waitingForWatch)
      throw new Error(
        'The hot reload owner is running, but the board is offline. Check the watcher or stop it before restarting.',
      );
    const detail = stderr.trim() || failure;
    throw new Error(
      `No ready troutline board at ${baseUrl} after ${STARTUP_TIMEOUT_MS / 1000} seconds.${detail ? ` Startup: ${detail}` : ''}`,
    );
  } finally {
    // This candidate may be (or be about to become) the board another caller discovered.
    child?.stderr.destroy();
    child?.unref();
  }
}

async function openProject(name) {
  const cwd = process.cwd();
  const port = Number(process.env.PI_TROUTLINE_PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('PI_TROUTLINE_PORT must be an integer from 1 to 65535');
  const baseUrl = `http://127.0.0.1:${port}`;
  const { troutlineStoreId, bonjourUrl } = await findOrStartBoard(
    baseUrl,
    resolveBoardDir(),
    port,
    cwd,
  );
  const boardUrl = typeof bonjourUrl === 'string' ? bonjourUrl : baseUrl;

  const uncertain = `Could not confirm channel creation. Check the board at ${baseUrl} before retrying.`;
  // Older boards ignore unknown fields on /api/host/open and would create an unnamed channel.
  const route = name === undefined ? 'open' : 'open-named';
  let res, receipt;
  try {
    res = await fetch(`${baseUrl}/api/host/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(2500),
      body: JSON.stringify({ cwd, troutlineStoreId, name }),
    });
    if (res.status === 404) await res.body?.cancel();
    else receipt = await res.json();
  } catch {
    throw new Error(uncertain);
  }
  if (res.status === 404)
    throw new Error(
      `This board does not support \`troutline open${name === undefined ? '' : ' <name>'}\`. Upgrade and stop the existing board manually before restarting.`,
    );
  if ([400, 403, 409, 413, 415, 503].includes(res.status) && typeof receipt?.error === 'string')
    throw new Error(receipt.error);
  if (
    res.status !== 201 ||
    typeof receipt?.channel !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(receipt.channel) ||
    typeof receipt.workerStartRequested !== 'boolean'
  )
    throw new Error(uncertain);
  if (!receipt.workerStartRequested)
    throw new Error(
      `Created #${receipt.channel} at ${baseUrl}, but could not start its Pi worker. In the browser, retry with /open ${receipt.channel}.`,
    );
  console.log(`Created #${receipt.channel} at ${boardUrl}. Pi worker start requested.`);
}

if (foreground) {
  if (portless && process.env.PI_TROUTLINE_LAN_BIND) {
    console.error('troutline: --portless cannot be used with PI_TROUTLINE_LAN_BIND.');
    process.exitCode = 2;
  } else {
    await import(args.includes('--hot-reload') ? './board-watch.mjs' : './board.mjs');
  }
} else if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
  console.log(usage);
} else if (args[0] === 'open' && args.length <= 2 && !args[1]?.startsWith('-')) {
  try {
    await openProject(args[1]);
  } catch (err) {
    console.error(`troutline: ${err.message}`);
    process.exitCode = 1;
  }
} else {
  console.error(`troutline: unexpected arguments\n${usage}`);
  process.exitCode = 2;
}
