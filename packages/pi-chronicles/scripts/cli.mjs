#!/usr/bin/env node
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { finished } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../dist/extensions/chronicles/daemon-client.js';

const args = process.argv.slice(2);
const indexArg = args.indexOf('--index-dir');
const indexDir =
  indexArg >= 0
    ? args[indexArg + 1]
    : (process.env.PI_CHRONICLES_DIR ?? join(homedir(), '.pi', 'chronicles'));
if (!indexDir || (indexArg >= 0 && !args[indexArg + 1]))
  throw new Error('--index-dir requires PATH');
const command = args[0] === 'daemon' ? args[1] : undefined;
const help = args.includes('--help') || args.includes('-h') || command === 'help';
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
const script = fileURLToPath(new URL('./daemon.mjs', import.meta.url));
const client = new DaemonClient({
  indexDir,
  daemonScript: script,
  autoStart: command !== 'status' && command !== 'stop',
});
try {
  if (command) {
    if (!['start', 'status', 'stop'].includes(command))
      throw new Error(`Unknown daemon command ${command}.`);
    console.log(JSON.stringify(await (command === 'stop' ? stopDaemon() : client.request('ping'))));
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
        const request = JSON.parse(line);
        id = request.id ?? null;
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
  if (command === 'status' && ['ENOENT', 'ECONNREFUSED'].includes(error?.code)) {
    console.log(JSON.stringify({ running: false }));
  } else {
    console.error(`pi-chronicles: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
} finally {
  await client.close();
}

async function stopDaemon() {
  let response;
  try {
    response = await client.request('shutdown');
  } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(error?.code)) throw error;
    const { daemonHasOwner } = await import('../dist/extensions/chronicles/service/server.js');
    if (daemonHasOwner(indexDir))
      throw new Error('Daemon owns the index but is not accepting requests. Retry daemon stop.');
    return { running: false };
  }
  if (response?.stopped !== true)
    throw new Error('Daemon acknowledged shutdown without confirming ownership was released.');
  return response;
}
