// Build the standalone service and verify the host native artifact before running.
import assert from 'node:assert/strict';
import children from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsSync, { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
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
  'an admitted knowledge refresh survives disconnect and queries do not wait for indexing',
  options,
  async (t) => {
    await withDaemon(t, async ({ temp, index, request, result, releases }) => {
      const seed = async (name, term) => {
        const folder = path.join(temp, name);
        await fs.mkdir(folder, { recursive: true });
        await fs.writeFile(
          path.join(folder, 'note.md'),
          `---\ntype: decision\n---\n# ${term}\n\n${term}\n`,
        );
        return { name, path: folder };
      };
      const updated = await seed('updated', 'oldneedle');
      const sibling = await seed('sibling', 'oldneedle');
      const cold = await seed('cold', 'coldneedle');
      const registeredBundles = [sibling, updated];
      const refresh = () => request('knowledge_refresh', { registeredBundles });
      const search = (query, selected, registered = registeredBundles) =>
        result(
          request('knowledge_search', {
            query,
            bundles: [selected],
            registeredBundles: registered,
          }),
        );
      const locators = ({ hits }) => hits.map(({ bundle, path }) => [bundle, path]);

      // Only the explicit refresh can publish the edit to the already committed corpus.
      t.mock.method(fsSync, 'watch', () => Object.assign(new EventEmitter(), { close() {} }));
      syncBuiltinESMExports();
      assert.deepEqual(await result(refresh()), { partial: false, warnings: [] });
      await seed(updated.name, 'newneedle');

      const walks = new Map(
        [updated, cold].map(({ path }) => {
          const gate = { reached: Promise.withResolvers(), release: Promise.withResolvers() };
          releases.push(gate.release.resolve);
          return [path, gate];
        }),
      );
      const readdir = fs.readdir;
      t.mock.method(fs, 'readdir', async (folder, ...args) => {
        const gate = walks.get(folder);
        if (gate) {
          gate.reached.resolve();
          await gate.release.promise;
        }
        return readdir(folder, ...args);
      });
      syncBuiltinESMExports();

      const admitted = refresh();
      await walks.get(updated.path).reached.promise;
      await admitted.disconnect();
      await result(request('knowledge_register', { registeredBundles: [cold] }));
      await walks.get(cold.path).reached.promise;

      // Both walks are still held. Only the corpus with no publication is unready.
      const pending = await search('coldneedle', cold, [cold]);
      assert.equal(pending.freshness, 'unready');
      assert.equal(pending.partial, true);
      assert.deepEqual(pending.hits, []);
      const previous = await search('oldneedle', updated);
      assert.notEqual(previous.freshness, 'unready');
      assert.deepEqual(locators(previous), [['updated', 'note.md']]);
      assert.deepEqual((await search('newneedle', updated)).hits, []);

      for (const { release } of walks.values()) release.resolve();
      let warmResult;
      let coldResult;
      for (let i = 0; i < 100; i++) {
        warmResult = await search('newneedle', updated);
        coldResult = await search('coldneedle', cold, [cold]);
        if (warmResult.hits.length && coldResult.hits.length) break;
        await delay(20, undefined, { signal: t.signal });
      }
      assert.deepEqual(locators(warmResult), [['updated', 'note.md']]);
      assert.equal(warmResult.partial, false);
      assert.deepEqual(locators(coldResult), [['cold', 'note.md']]);
      assert.equal(coldResult.partial, false);
      assert.deepEqual(locators(await search('oldneedle', updated)), []);
      assert.deepEqual(locators(await search('oldneedle', sibling)), [['sibling', 'note.md']]);

      const key = createHash('sha256')
        .update(JSON.stringify(registeredBundles.map(({ name, path }) => [name, path])))
        .digest('hex');
      const reader = await openPersistentReader(path.join(index, 'okf', 'okf-single-v1', key));
      try {
        assert.equal(reader.search('newneedle')[0]?.documentId, 'bundle-1/note');
        assert.equal(reader.listInventory({ limit: 10 }).entries.length, 2);
      } finally {
        await reader.close();
      }
    });
  },
);
