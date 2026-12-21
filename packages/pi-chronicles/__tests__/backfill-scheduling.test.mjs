// Build the standalone service and verify the host native artifact before running.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import children from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { daemonSocket } from '../dist/extensions/chronicles/daemon-client.js';
import { nativeBinary } from '../dist/extensions/chronicles/native.js';
import { runDaemon } from '../dist/extensions/chronicles/service/server.js';

const binary = process.env.PI_CHRONICLES_TEST_BIN ?? nativeBinary();
const options = { skip: !existsSync(binary) || process.platform === 'win32', timeout: 15_000 };
const guardedTurnLimit = 64;
const isStep = ({ op }) => op === '_scan_next';
const isLive = ({ op }) => op === 'sync' || op === '_scan_sync';

async function withDaemon(t, body) {
  const temp = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'f19-')));
  const index = path.join(temp, 'i');
  const socketPath = path.join(temp, 's');
  const defaultSocket = daemonSocket(index);
  const sockets = new Map();
  const frames = new Map();
  const dispatches = [];
  const helpers = [];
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
  let stopping;

  // As in capture-transport.test.mjs: the server handles the same data event
  // before the admission waiter resumes. Observe the close on the server too.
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
  t.mock.method(path, 'join', (...parts) => {
    const result = join(...parts);
    return result === defaultSocket ? socketPath : result;
  });
  t.mock.method(children, 'spawn', (file, args, opts) => {
    assert.equal(file, binary);
    assert.deepEqual(args, ['--index-dir', index]);
    const child = spawn(file, args, opts);
    const helper = { closed: false, kill: () => child.kill('SIGKILL') };
    helpers.push(helper);
    child.once('close', () => (helper.closed = true));
    const calls = new Map();
    createInterface({ input: child.stdout }).on('line', (line) => {
      const response = JSON.parse(line);
      calls.get(response.id).response = response;
      calls.delete(response.id);
    });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (packet, ...rest) => {
      const { id, op, paths } = JSON.parse(packet);
      const call = { op, paths, pid: child.pid };
      calls.set(id, call);
      dispatches.push(call);
      if (!held?.match(call)) return write(packet, ...rest);
      const { reached, release } = held;
      held = undefined;
      reached.resolve(call);
      void release.promise.then(() => {
        if (!child.stdin.destroyed) write(packet, ...rest);
      });
      return true;
    };
    return child;
  });
  syncBuiltinESMExports();

  const abort = () => {
    for (const [socket, op] of sockets) if (op !== 'shutdown') socket.destroy();
  };
  const request = (op, args = {}) => {
    if (op !== 'shutdown') t.signal.throwIfAborted();
    const id = String(++nextId);
    const frame = { admitted: Promise.withResolvers(), closed: Promise.withResolvers() };
    frames.set(id, frame);
    const socket = net.createConnection(socketPath);
    sockets.set(socket, op);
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
      get admitted() {
        return Promise.race([
          frame.admitted.promise,
          reply.promise.then((envelope) =>
            assert.fail(`${op} not admitted: ${JSON.stringify(envelope)}`),
          ),
        ]);
      },
      reply: reply.promise,
      async disconnect() {
        await this.admitted;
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
  const hold = (match = isStep) => {
    assert.equal(held, undefined);
    held = { match, reached: Promise.withResolvers(), release: Promise.withResolvers() };
    releases.push(held.release.resolve);
    return { reached: held.reached.promise, release: held.release.resolve };
  };
  const paused = async (gate, scan) => {
    await Promise.race([
      gate.reached,
      scan.reply.then((reply) =>
        assert.fail(`scan ended before the next gate: ${JSON.stringify(reply)}`),
      ),
    ]);
  };
  const start = async () => {
    await runDaemon(index);
    started = true;
    stopping = undefined;
  };
  const stop = () => {
    if (stopping) return stopping;
    const call = request('shutdown');
    const done = result(call).then((response) => {
      started = false;
      return response;
    });
    return (stopping = {
      get admitted() {
        return call.admitted;
      },
      done,
    });
  };
  const search = (query) => result(request('search', { query, filters: { type: 'message' } }));
  const count = async (query) => (await search(query)).total;
  const historyPolicy = { agentDir: temp, cwd: temp, projectTrusted: true };
  const scanHistory = (roots) => request('scan_history', { roots, historyPolicy });
  const sync = (file, cwd = temp) =>
    request('sync', { paths: [file], historyPolicy: { ...historyPolicy, cwd } });
  const forget = (sourceId) => request('forget', { sourceId });

  t.signal.addEventListener('abort', abort, { once: true });
  try {
    await start();
    await body({
      temp,
      index,
      request,
      start,
      stop,
      scanHistory,
      sync,
      forget,
      result,
      hold,
      paused,
      search,
      count,
      dispatches,
      helpers,
    });
  } finally {
    t.signal.removeEventListener('abort', abort);
    for (const release of releases) release();
    try {
      if (started) await stop().done;
    } finally {
      for (const socket of sockets.keys()) socket.destroy();
      t.mock.restoreAll();
      syncBuiltinESMExports();
      if (previousBinary === undefined) delete process.env.PI_CHRONICLES_BIN;
      else process.env.PI_CHRONICLES_BIN = previousBinary;
      process.umask(previousUmask);
      await fs.rm(temp, { recursive: true, force: true });
    }
  }
}

const line = (value) => `${JSON.stringify(value)}\n`;

test('private framing does not narrow the public scan input limit', options, async (t) => {
  await withDaemon(t, async ({ temp, request, result, dispatches }) => {
    const bytes = 1024 * 1024 - 12;
    const prefix = path.join(temp, 'missing-');
    const empty = line({ id: '1', op: 'scan', args: { roots: [prefix] } });
    const root = prefix + 'x'.repeat(bytes - Buffer.byteLength(empty));
    const report = await result(request('scan', { roots: [root] }));
    assert.deepEqual(report.missingRoots, [root]);
    assert.equal(report.scanned, 0);
    assert.deepEqual(
      dispatches.map(({ op }) => op),
      ['scan'],
    );
  });
});
const message = (id, parentId, content) => ({
  type: 'message',
  id,
  parentId,
  message: { role: 'user', content },
});

async function session(root, id, cwd, content) {
  const file = path.join(root, `${id}.jsonl`);
  await fs.writeFile(
    file,
    line({ type: 'session', version: 3, id, cwd, timestamp: '2026-12-05T00:00:00Z' }) +
      line(message('m1', null, content)),
  );
  return file;
}

async function group(root, count, cwd, token) {
  for (let i = 0; i < count; i++) await session(root, `${path.basename(root)}-${i}`, cwd, token);
}

test(
  'guarded in-root append bypasses only after natural visit and yields between live writes',
  options,
  async (t) => {
    await withDaemon(
      t,
      async ({
        temp,
        scanHistory,
        sync,
        forget,
        result,
        hold,
        paused,
        search,
        count,
        dispatches,
      }) => {
        const [first, target, middle, older, tail] = [
          'first',
          'target',
          'middle',
          'older',
          'tail',
        ].map((name) => path.join(temp, name));
        await Promise.all([first, target, middle, older, tail].map((root) => fs.mkdir(root)));
        const tailCount = 3 * guardedTurnLimit;
        // Keep the target's scan record inside the 100-detail report limit.
        const firstCount = 32;
        await group(first, firstCount, temp, 'firstseed');
        const file = await session(target, 'target', temp, 'targetseed');
        const seedSize = (await fs.stat(file)).size;
        const alias = path.join(temp, 'live-alias.jsonl');
        await fs.symlink(file, alias);
        // Even if the target's visit shares its slice with the start of middle,
        // there is another whole slice before the oldest queued source can be visited.
        await group(middle, 2 * guardedTurnLimit, temp, 'middleseed');
        const olderFile = await session(older, 'older', temp, 'olderseed');
        await group(tail, tailCount, temp, 'tailseed');
        const project = path.join(temp, 'later-project');
        const settings = path.join(project, '.pi', 'settings.json');
        await fs.mkdir(path.dirname(settings), { recursive: true });
        await session(tail, 'excluded', project, 'excludedseed');

        let gate = hold();
        const scan = scanHistory([first, target, middle, older, tail]);
        await paused(gate, scan);
        assert.deepEqual(dispatches[0].response?.result, { done: false });
        assert.equal(dispatches[0].op, '_scan_start');
        assert.equal(await count(''), 0, 'start acquires the cursor without indexing');
        // This live client has its own trusted project. Its policy changes while
        // the job waits; the scan's policy for olderFile remains enabled.
        const oldest = sync(olderFile, project);
        await oldest.admitted;
        const advance = async () => {
          const next = hold();
          gate.release();
          gate = next;
          await paused(gate, scan);
        };
        await advance();
        assert.equal(await count('firstseed'), 1, 'first publication returns to the scheduler');
        let visits = 1;
        while ((await count('targetseed')) === 0) {
          await advance();
          const now = await count('');
          assert.ok(
            now - visits <= guardedTurnLimit,
            `one scan step made ${now - visits} sources visible`,
          );
          visits = now;
        }
        assert.equal(await count('firstseed'), firstCount);
        assert.equal(await count('olderseed'), 0);
        assert.ok(dispatches.filter(isLive).every(({ paths }) => paths[0] === olderFile));

        await fs.writeFile(settings, line({ 'pi-chronicles': { history: { enabled: false } } }));
        await fs.appendFile(file, line(message('m2', 'm1', 'liveappend')));
        const live = sync(alias);
        await live.admitted;
        const replay = sync(alias);
        await replay.admitted;
        await advance();
        assert.equal(await count('olderseed'), 0, 'no synthetic visit of the oldest queued source');
        assert.equal(
          await count('liveappend'),
          0,
          'visited alias cannot pass the older unvisited job',
        );
        assert.ok(dispatches.filter(isLive).every(({ paths }) => paths[0] === olderFile));

        // Stop at the next scan step after the real native live commit, not on a timer.
        const afterLive = hold(
          (call) =>
            isStep(call) &&
            dispatches.some(
              ({ op, response }) =>
                op === '_scan_sync' &&
                response?.result?.ready === true &&
                response.result.result.added === 1,
            ),
        );
        gate.release();
        await paused(afterLive, scan);
        const [kept] = (await result(oldest)).sources;
        assert.equal(kept.status, 'excluded');
        assert.equal(kept.added, 0);
        const [written] = (await result(live)).sources;
        assert.equal(written.status, 'indexed');
        assert.equal(written.added, 1);
        assert.equal(written.sourcePath, file);
        assert.equal(written.offset, (await fs.stat(file)).size);
        assert.equal(written.pendingBytes, 0);
        const appended = await search('liveappend');
        assert.equal(appended.total, 1);
        assert.equal(appended.hits[0].sourceId, written.sourceId);
        assert.equal(appended.hits[0].entryId, 'm2');
        assert.ok((await count('tailseed')) < tailCount, 'real tail remains after live commit');
        const [olderHit] = (await search('olderseed')).hits;
        const removal = forget(olderHit.sourceId);
        await removal.admitted;
        afterLive.release();

        const [again] = (await result(replay)).sources;
        assert.equal(again.status, 'unchanged');
        assert.equal(again.sourceId, written.sourceId);
        assert.equal(again.offset, written.offset);
        assert.equal(again.added, 0);
        const backfill = await result(scan);
        assert.equal(backfill.busy, false);
        assert.equal(backfill.errors, 0);
        const indexed = firstCount + 2 * guardedTurnLimit + 2 + tailCount;
        assert.equal(backfill.scanned, indexed + 1);
        assert.equal(backfill.indexed, indexed);
        assert.equal(
          backfill.excluded,
          1,
          'tail source honors the opt-out written after scan start',
        );
        assert.equal(backfill.added, 2 * indexed);
        assert.equal(
          backfill.sources.find(({ sourcePath }) => sourcePath === file)?.offset,
          seedSize,
        );
        assert.equal((await result(removal)).forgotten, true);
        const lastStep = dispatches.findIndex(
          (call) => isStep(call) && call.response?.result?.done === true,
        );
        const forgot = dispatches.findIndex(({ op }) => op === 'forget');
        assert.ok(lastStep >= 0 && forgot > lastStep, 'forget stays behind the scan');
        assert.equal(await count('olderseed'), 0);
        assert.equal(await count('tailseed'), tailCount);
        assert.equal(await count('excludedseed'), 0);
        assert.equal(await count('liveappend'), 1);

        const bypasses = dispatches.filter(
          ({ op, response }) => op === '_scan_sync' && response?.result?.ready === true,
        );
        assert.deepEqual(
          bypasses.map(({ response }) => {
            const { sourcePath, status } = response.result.result.sources[0];
            return [sourcePath, status];
          }),
          [
            [olderFile, 'excluded'],
            [file, 'indexed'],
            [file, 'unchanged'],
          ],
        );
        for (let i = 1; i < bypasses.length; i++) {
          const between = dispatches.slice(
            dispatches.indexOf(bypasses[i - 1]) + 1,
            dispatches.indexOf(bypasses[i]),
          );
          assert.ok(between.some((call) => isStep(call) && call.response?.result?.done === false));
        }
        const writer = dispatches[0].pid;
        assert.ok(
          dispatches.filter(({ op }) => op.startsWith('_scan_')).every(({ pid }) => pid === writer),
        );
      },
    );
  },
);

test(
  'shutdown drains a suspended scan and an accepted disconnected guarded sync',
  options,
  async (t) => {
    await withDaemon(
      t,
      async ({
        temp,
        index,
        start,
        stop,
        scanHistory,
        sync,
        result,
        hold,
        paused,
        count,
        dispatches,
        helpers,
      }) => {
        const target = path.join(temp, 'target');
        const tail = path.join(temp, 'tail');
        await Promise.all([target, tail].map((root) => fs.mkdir(root)));
        const file = await session(target, 'target', temp, 'shutdownseed');
        await group(tail, guardedTurnLimit, temp, 'shutdowntail');
        const roots = [target, tail];

        let gate = hold();
        const scan = scanHistory(roots);
        await paused(gate, scan);
        while ((await count('shutdownseed')) === 0) {
          const next = hold();
          gate.release();
          gate = next;
          await paused(gate, scan);
        }
        assert.equal(await count('shutdowntail'), 0);

        // The cursor is suspended before stdin, so this observes the lease between steps.
        const outside = await session(temp, 'outside', temp, 'externalwrite');
        const external = children.spawnSync(binary, ['--index-dir', index], {
          input: line({ id: 1, op: 'scan', roots }) + line({ id: 2, op: 'sync', paths: [outside] }),
          encoding: 'utf8',
          timeout: 3000,
          killSignal: 'SIGKILL',
        });
        assert.ifError(external.error);
        assert.equal(external.status, 0, external.stderr);
        const [busy, synced] = external.stdout
          .trim()
          .split('\n')
          .map((row) => JSON.parse(row));
        assert.equal(synced.result.added, 2, 'the scan released both writer locks between steps');
        assert.equal(busy.ok, true, external.stdout);
        assert.equal(busy.result.busy, true);
        assert.equal(busy.result.scanned, 0);

        await fs.appendFile(file, line(message('m2', 'm1', 'shutdownappend')));
        await sync(file).disconnect();
        assert.equal(dispatches.some(isLive), false, 'accepted sync is queued, not yet sent');
        const stopping = stop();
        await stopping.admitted;
        gate.release();
        assert.equal((await stopping.done).stopped, true);
        assert.ok(helpers.length >= 2 && helpers.every(({ closed }) => closed));
        const committed = dispatches.find(
          ({ op, response }) =>
            (op === 'sync' && response?.result?.added === 1) ||
            (op === '_scan_sync' &&
              response?.result?.ready === true &&
              response.result.result.added === 1),
        );
        assert.equal(
          committed?.pid,
          dispatches[0].pid,
          'disconnected append completed on the original writer',
        );

        await start();
        assert.equal(await count('shutdownseed'), 1);
        assert.equal(await count('shutdownappend'), 1);
        assert.equal(await count('shutdowntail'), guardedTurnLimit);
        assert.equal((await result(sync(file))).sources[0].status, 'unchanged');
        await fs.appendFile(file, line(message('m3', 'm2', 'reopenedappend')));
        const reopened = await result(scanHistory(roots));
        assert.equal(reopened.busy, false);
        assert.equal(reopened.errors, 0);
        assert.equal(reopened.added, 1);
        assert.equal(await count('reopenedappend'), 1);
      },
    );
  },
);

test(
  'lost live frame retires the partial scan without replaying either mutation',
  options,
  async (t) => {
    await withDaemon(
      t,
      async ({
        temp,
        scanHistory,
        sync,
        forget,
        result,
        hold,
        paused,
        helpers,
        dispatches,
        count,
      }) => {
        const target = await session(temp, 'target', temp, 'prefixseed');
        const tail = path.join(temp, 'tail');
        await fs.mkdir(tail);
        await group(tail, guardedTurnLimit, temp, 'tailseed');
        const step = hold();
        const scan = scanHistory([target, tail]);
        await paused(step, scan);
        const lost = hold(({ op }) => op === '_scan_sync');
        const live = sync(target);
        await live.admitted;
        step.release();
        await paused(lost, scan);
        assert.equal(await count('prefixseed'), 1);
        // Suspended scan + in-flight live + 30 queued are 32 logical writes.
        const queued = Array.from({ length: 30 }, () => forget('absent'));
        await Promise.all(queued.map((call) => call.admitted));
        assert.equal((await forget('overflow').reply).error.code, 'BUSY');
        helpers[0].kill();
        for (const call of [live, scan])
          assert.equal((await call.reply).error.code, 'OUTCOME_UNKNOWN');
        for (const call of queued) assert.equal((await result(call)).forgotten, false);
        assert.deepEqual(
          dispatches.filter(({ op }) => op !== 'search' && op !== 'forget').map(({ op }) => op),
          ['_scan_start', '_scan_next', '_scan_sync'],
        );
        assert.equal(await count('prefixseed'), 1);
        assert.equal(await count('tailseed'), 0);
      },
    );
  },
);
