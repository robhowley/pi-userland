/* global process, console, URL, AbortController */
import { fork } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { resolveBoardDir } from './board-location.mjs';
import { foreground, stopSignals } from './board.mjs';
import { browserHttpsOptions } from './browser-https.mjs';

const sources = ['.', '../web'].map((path) => fileURLToPath(new URL(path, import.meta.url)));
const interval = 200;

// Poll identities so an atomic editor save also counts. Never visit dependencies, editor
// scratch directories, or the board's data (including Chord's generated build cache).
function fingerprint(dataDir) {
  const files = [];
  function collect(dir) {
    if (dir === dataDir) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) collect(path);
      else if (entry.isFile() && /\.(?:[cm]?[jt]sx?|css|html|json|png|svg)$/.test(entry.name)) {
        const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (stat?.isFile())
          files.push(
            `${path}:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`,
          );
      }
    }
  }
  for (const dir of sources) collect(resolve(dir));
  return files.sort().join('\n');
}

export async function watchBoard() {
  let dataDir = resolve(resolveBoardDir());
  let port = process.env.PI_TROUTLINE_PORT;
  let active, replaced;
  let attempted = fingerprint(dataDir),
    observed = attempted,
    changedAt = 0;
  const poll = new AbortController();
  const stop = () => poll.abort();
  for (const signal of stopSignals) process.on(signal, stop);

  function start() {
    const child = fork(fileURLToPath(import.meta.url), {
      env: { ...process.env, PI_TROUTLINE_DIR: dataDir, PI_TROUTLINE_PORT: port },
      execArgv: [],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    const run = { child, ready: false, result: undefined, closed: undefined };
    child.on('message', (message) => {
      port = String(message.port);
      dataDir = message.dataDir;
      run.ready = true;
    });
    child.on('error', (error) => console.error('troutline hot reload:', error.message));
    run.closed = new Promise((finish) =>
      child.once('close', (code) => finish((run.result = code ?? 1))),
    );
    return run;
  }
  async function close(run) {
    if (!run) return 0;
    if (run.result === undefined) run.child.kill('SIGTERM');
    return run.closed;
  }

  try {
    active = start();
    while (!poll.signal.aborted) {
      if (active?.result !== undefined) {
        if (active.ready || !replaced) {
          process.exitCode = active.result;
          break;
        }
        active = undefined;
        console.error('troutline hot reload: board did not start; waiting for another edit.');
      }
      const current = fingerprint(dataDir);
      if (current !== observed) {
        observed = current;
        changedAt = Date.now();
      }
      if (
        current !== attempted &&
        Date.now() - changedAt >= interval &&
        (!active || active.ready)
      ) {
        const result = await close(active);
        if (result !== 0) throw Error('Hot reload could not stop the previous board.');
        if (poll.signal.aborted) break;
        attempted = observed = fingerprint(dataDir);
        replaced = true;
        active = start();
      }
      await delay(interval, undefined, { signal: poll.signal }).catch((error) => {
        if (error.name !== 'AbortError') throw error;
      });
    }
  } finally {
    try {
      const result = await close(active);
      if (poll.signal.aborted && active?.ready) process.exitCode = result;
    } finally {
      for (const signal of stopSignals) process.removeListener(signal, stop);
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const board = await foreground({ managed: true, browserHttps: browserHttpsOptions() });
  if (board && process.connected) {
    const { port } = await board.app.http.listening(ctx);
    process.send({ port, dataDir: board.app.dataDir }, () => {});
  }
}
