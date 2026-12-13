#!/usr/bin/env node
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { finished } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DaemonClient } from '../dist/extensions/chronicles/daemon-client.js';

let client;
try {
  const { values, positionals } = parseArgs({
    options: {
      'index-dir': { type: 'string', multiple: true },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });
  const firstIndexDir = values['index-dir']?.[0];
  if (firstIndexDir === '') throw new Error('--index-dir requires PATH');
  const [mode, command, extra] = positionals;
  const help = values.help || command === 'help';
  if (
    mode !== undefined &&
    (mode !== 'daemon' ||
      extra !== undefined ||
      !(command === undefined ? help : ['start', 'status', 'stop', 'help'].includes(command)))
  )
    throw new Error('Expected daemon start, status, or stop; see --help.');
  if (help) {
    console.log(`pi-chronicles: shared writer daemon and JSONL request proxy

  pi-chronicles daemon start    Start or connect to the shared writer
  pi-chronicles daemon status   Check daemon without starting it
  pi-chronicles daemon stop     Gracefully stop shared writer
  pi-chronicles --index-dir PATH  Proxy JSONL requests from stdin

The index defaults to ~/.pi/chronicles (or PI_CHRONICLES_DIR).
The daemon owns both the historical writer and the persistent OKF index writers.
See docs/protocol.md for history operations and README.md for curated-memory tools.`);
    process.exit(0);
  }
  const indexDir =
    firstIndexDir ?? (process.env.PI_CHRONICLES_DIR || join(homedir(), '.pi', 'chronicles'));
  client = new DaemonClient({
    indexDir,
    daemonScript: fileURLToPath(new URL('./daemon.mjs', import.meta.url)),
    autoStart: command !== 'status' && command !== 'stop',
    timeoutMs: command === 'status' ? 1000 : undefined,
  });
  if (command) {
    console.log(JSON.stringify(await daemonCommand(command, client, indexDir)));
  } else {
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const stdout = process.stdout;
    const outputClosed = new AbortController();
    // Accepted writes can still fail after the input loop ends.
    finished(stdout, { readable: false }, (error) => {
      outputClosed.abort();
      input.close();
      console.error(`pi-chronicles: ${error?.message ?? 'stdout closed.'}`);
      process.exitCode = 1;
    });
    for await (const line of input) {
      if (outputClosed.signal.aborted) break;
      if (!line.trim()) continue;
      let id = null;
      let response;
      try {
        // The reviver visits nested IDs too. Keep their values untouched and
        // use the source token only for the parsed request's own numeric ID.
        const numericIds = new WeakMap();
        const request = JSON.parse(line, function (key, value, context) {
          if (key === 'id' && typeof value === 'number') numericIds.set(this, context.source);
          return value;
        });
        id = request?.id ?? null;
        if (typeof id === 'number') id = JSON.rawJSON(numericIds.get(request));
        else if (typeof id !== 'string')
          throw Object.assign(new Error('id must be a string or number'), {
            code: 'INVALID_ARGUMENT',
          });
        const { op } = request;
        if (typeof op !== 'string') throw new Error('Request must have op.');
        const requestArgs = Object.fromEntries(
          Object.entries(request).filter(([key]) => !['id', 'op'].includes(key)),
        );
        let pathField;
        if (op === 'sync') pathField = 'paths';
        else if (op === 'scan' || op === 'scan_history') pathField = 'roots';
        if (pathField && Array.isArray(requestArgs[pathField])) {
          const cwd = process.cwd();
          // Keep symlink/.. traversal for the filesystem, not path.join or path.resolve.
          requestArgs[pathField] = requestArgs[pathField].map((path) =>
            typeof path === 'string' && path !== '' && !isAbsolute(path) ? `${cwd}/${path}` : path,
          );
        }
        response = {
          id,
          ok: true,
          result: await client.request(op, requestArgs, outputClosed.signal),
        };
      } catch (error) {
        response = {
          id,
          ok: false,
          error: { code: error.code ?? 'REQUEST_ERROR', message: error.message ?? String(error) },
        };
      }
      if (outputClosed.signal.aborted) break;
      if (!stdout.write(`${JSON.stringify(response)}\n`)) {
        await once(stdout, 'drain', { signal: outputClosed.signal }).catch((error) => {
          if (!outputClosed.signal.aborted) throw error;
        });
      }
    }
  }
} catch (error) {
  console.error(`pi-chronicles: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await client?.close();
}

async function daemonCommand(command, client, indexDir) {
  if (command === 'start') return client.request('ping');
  const stop = command === 'stop';
  let response;
  try {
    response = await client.request(stop ? 'shutdown' : 'ping');
  } catch (error) {
    if (!stop && error?.code === 'DAEMON_UNRESPONSIVE') return { state: 'unresponsive' };
    if (!['ENOENT', 'ECONNREFUSED'].includes(error?.code)) throw error;
    const { daemonHasOwner } = await import('../dist/extensions/chronicles/service/server.js');
    if (!daemonHasOwner(indexDir)) return { running: false };
    if (!stop) return { running: true, state: 'not-listening' };
    throw new Error('Daemon owns the index but is not accepting requests. Retry daemon stop.');
  }
  if (stop && response?.stopped !== true)
    throw new Error('Daemon acknowledged shutdown without confirming ownership was released.');
  if (!stop && response?.writer !== 'active') return { state: 'unresponsive' };
  return response;
}
