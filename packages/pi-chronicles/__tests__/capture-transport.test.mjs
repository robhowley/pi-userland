// Build the standalone service and verify the host native artifact before running.
import assert from 'node:assert/strict';
import children from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { openPersistentReader } from 'okf-search-native';
import { daemonSocket } from '../dist/extensions/chronicles/daemon-client.js';
import { nativeBinary } from '../dist/extensions/chronicles/native.js';
import { runDaemon } from '../dist/extensions/chronicles/service/server.js';

const binary = process.env.PI_CHRONICLES_TEST_BIN ?? nativeBinary();
const options = { skip: !existsSync(binary) || process.platform === 'win32', timeout: 10_000 };

async function withDaemon(t, body) {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'd-')));
  const index = path.join(temp, 'i');
  const socketPath = path.join(temp, 's');
  const defaultSocket = daemonSocket(index);
  const sockets = new Set();
  const frames = new Map();
  const dispatches = [];
  const releases = [];
  const createServer = net.createServer;
  const spawn = children.spawn;
  const join = path.join;
  const previousUmask = process.umask();
  const previousBinary = process.env.PI_CHRONICLES_BIN;
  process.env.PI_CHRONICLES_BIN = binary;
  let nextId = 0;
  let held;
  let started = false;

  // Observe server-side frame admission and close, not just a client-side write or destroy.
  t.mock.method(net, 'createServer', (listener) =>
    createServer((socket) => {
      let frame;
      let data = '';
      const parsed = (chunk) => {
        data += chunk.toString();
        const end = data.indexOf('\n');
        if (end < 0) return;
        socket.off('data', parsed);
        frame = frames.get(JSON.parse(data.slice(0, end)).id);
        frame.admitted.resolve();
      };
      socket.on('data', parsed);
      socket.on('close', () => frame?.closed.resolve());
      listener(socket);
    }),
  );
  // Keep even the real socket inside the fixture. The daemon's index and ownership are real.
  t.mock.method(path, 'join', (...parts) => {
    const result = join(...parts);
    return result === defaultSocket ? socketPath : result;
  });
  t.mock.method(children, 'spawn', (file, args, opts) => {
    assert.equal(file, binary);
    assert.deepEqual(args, ['--index-dir', index]);
    const child = spawn(file, args, opts);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (packet, ...rest) => {
      const { op, query, paths } = JSON.parse(packet);
      const dispatch = { op, query, paths, pid: child.pid };
      dispatches.push(dispatch);
      if (!held?.match(dispatch)) return write(packet, ...rest);
      const { reached, release } = held;
      held = undefined;
      reached.resolve(dispatch);
      void release.promise.then(() => {
        if (!child.stdin.destroyed) write(packet, ...rest);
      });
      return true;
    };
    return child;
  });
  syncBuiltinESMExports();

  const request = (op, args = {}) => {
    const id = String(++nextId);
    const frame = { admitted: Promise.withResolvers(), closed: Promise.withResolvers() };
    frames.set(id, frame);
    const socket = net.createConnection(socketPath);
    sockets.add(socket);
    const reply = Promise.withResolvers();
    let data = '';
    socket.on('connect', () => socket.write(`${JSON.stringify({ id, op, args })}\n`));
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      data += chunk;
      const end = data.indexOf('\n');
      if (end >= 0) reply.resolve(JSON.parse(data.slice(0, end)));
    });
    socket.on('error', (error) => reply.resolve({ ok: false, error: { message: error.message } }));
    socket.on('close', () => {
      sockets.delete(socket);
      reply.resolve(undefined);
    });
    return {
      admitted: frame.admitted.promise,
      reply: reply.promise,
      async disconnect() {
        await frame.admitted.promise;
        socket.destroy();
        await frame.closed.promise;
      },
    };
  };
  const result = async ({ reply }) => {
    const envelope = await reply;
    assert.equal(envelope?.ok, true, JSON.stringify(envelope));
    return envelope.result;
  };
  const hold = (match) => {
    assert.equal(held, undefined);
    held = { match, reached: Promise.withResolvers(), release: Promise.withResolvers() };
    releases.push(held.release.resolve);
    return { reached: held.reached.promise, release: held.release.resolve };
  };

  try {
    await runDaemon(index);
    started = true;
    await body({ temp, index, request, result, hold, dispatches, releases });
  } finally {
    for (const release of releases) release();
    for (const socket of sockets) socket.destroy();
    try {
      if (started) await result(request('shutdown'));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (previousBinary === undefined) delete process.env.PI_CHRONICLES_BIN;
      else process.env.PI_CHRONICLES_BIN = previousBinary;
      process.umask(previousUmask);
      await fs.rm(temp, { recursive: true, force: true });
    }
  }
}

test(
  'closing queued history reads frees native capacity without aborting a dispatched read',
  options,
  async (t) => {
    await withDaemon(t, async ({ request, result, hold, dispatches }) => {
      const blocked = hold(({ query }) => query === 'heldreader');
      const active = request('search', { query: 'heldreader' });
      const { pid } = await blocked.reached;
      const abandoned = Array.from({ length: 31 }, (_, i) => {
        switch (i % 3) {
          case 0:
            return request('search', { query: `abandoned-${i}` });
          case 1:
            return request('read', { sourceId: 'abandoned', entryId: 'unknown' });
          default:
            return request('status');
        }
      });
      await Promise.all(abandoned.map(({ admitted }) => admitted));
      assert.equal((await request('status').reply)?.error?.code, 'BUSY');
      await Promise.all(abandoned.map((entry) => entry.disconnect()));
      await active.disconnect();
      const survivor = request('status');
      await survivor.admitted;
      blocked.release();
      assert.equal((await result(survivor)).pid, pid, 'reader was not replaced after disconnect');
      assert.deepEqual(
        dispatches.map(({ op }) => op),
        ['search', 'status'],
      );
    });
  },
);

test('a queued history write accepted before disconnect still commits', options, async (t) => {
  await withDaemon(t, async ({ temp, request, result, hold, dispatches }) => {
    const root = path.join(temp, 'empty');
    const file = path.join(temp, 'session.jsonl');
    const historyPolicy = { agentDir: temp, cwd: temp, projectTrusted: true };
    await fs.mkdir(root);
    await fs.writeFile(
      file,
      [
        {
          type: 'session',
          version: 3,
          id: 'session',
          cwd: temp,
          timestamp: '2026-12-05T00:00:00Z',
        },
        {
          type: 'message',
          id: 'm1',
          parentId: null,
          message: { role: 'user', content: 'durablewrite' },
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n',
    );
    const blocked = hold(({ op }) => op === '_scan_start');
    const scan = request('scan_history', { roots: [root], historyPolicy });
    const { pid } = await blocked.reached;
    const args = { paths: [file], historyPolicy };
    await request('sync', args).disconnect();
    const witness = request('sync', args);
    await witness.admitted;
    assert.deepEqual(
      dispatches.map(({ op }) => op),
      ['_scan_start'],
    );
    blocked.release();
    await result(scan);
    assert.equal((await result(witness)).sources[0].status, 'unchanged');
    assert.deepEqual(
      dispatches.map((call) => [call.op, call.pid]),
      [
        ['_scan_start', pid],
        ['_scan_next', pid],
        ['sync', pid],
        ['sync', pid],
      ],
    );
    assert.equal(
      (await result(request('search', { query: 'durablewrite', filters: { type: 'message' } })))
        .total,
      1,
    );
  });
});

test(
  'queued detached knowledge search skips reconciliation but running search and accepted refresh commit',
  options,
  async (t) => {
    await withDaemon(t, async ({ temp, index, request, result, releases }) => {
      const bundles = {};
      for (const name of ['active', 'abandoned', 'refresh', 'survivor']) {
        const folder = path.join(temp, name);
        await fs.mkdir(folder);
        await fs.writeFile(
          path.join(folder, 'note.md'),
          `---\ntype: decision\n---\n# fixture${name}\n\nfixture${name}\n`,
        );
        bundles[name] = [{ name, path: folder }];
      }
      const reached = Promise.withResolvers();
      const release = Promise.withResolvers();
      releases.push(release.resolve);
      const reads = [];
      const readdir = fs.readdir;
      t.mock.method(fs, 'readdir', async (folder, ...args) => {
        reads.push(folder);
        if (folder === bundles.active[0].path) {
          reached.resolve();
          await release.promise;
        }
        return readdir(folder, ...args);
      });
      syncBuiltinESMExports();
      const search = (name) =>
        request('knowledge_search', { query: `fixture${name}`, bundles: bundles[name] });
      const first = search('active');
      await reached.promise;
      await first.disconnect();
      await search('abandoned').disconnect();
      await request('knowledge_refresh', { bundles: bundles.refresh }).disconnect();
      const alive = search('survivor');
      await alive.admitted;
      assert.deepEqual(reads, [bundles.active[0].path]);
      release.resolve();
      assert.equal((await result(alive)).hits.length, 1);
      assert.deepEqual(
        reads,
        ['active', 'refresh', 'survivor'].map((name) => bundles[name][0].path),
      );
      for (const name of ['active', 'refresh']) {
        const [[bundleName, bundlePath]] = bundles[name].map((bundle) => [
          bundle.name,
          bundle.path,
        ]);
        const key = createHash('sha256')
          .update(JSON.stringify([[bundleName, bundlePath]]))
          .digest('hex');
        const reader = await openPersistentReader(path.join(index, 'okf', 'okf-live', key));
        try {
          assert.equal(reader.listInventory({ limit: 10 }).entries.length, 1, `${name} committed`);
        } finally {
          await reader.close();
        }
      }
    });
  },
);
