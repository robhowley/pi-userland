// Run with: npm run test:daemon
// Integration test: real bundled Rust history binary + installed OKF addon.
// No special test-only API is used. Requires macOS/Linux and a built helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { DaemonClient, daemonSocket } from '../dist/extensions/chronicles/daemon-client.js';
import { daemonHasOwner } from '../dist/extensions/chronicles/service/server.js';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
const binary =
  process.env['PI_CHRONICLES_TEST_BIN'] ??
  join(packageDir, 'native', 'bin', `${process.platform}-${process.arch}`, 'pi-chronicles');
const nativeTest = {
  skip:
    !existsSync(binary) || process.platform === 'win32'
      ? 'Platform native helper unavailable'
      : false,
  timeout: 60_000,
};
const daemonScript = join(packageDir, 'scripts', 'daemon.mjs');
const cliScript = join(packageDir, 'scripts', 'cli.mjs');
const runCli = (args, options = {}) =>
  spawnSync(process.execPath, [cliScript, ...args], {
    encoding: 'utf8',
    timeout: 5000,
    ...options,
  });

for (const [name, closeOutput] of [
  ['CLI proxy stdout resumes after drain', false],
  ['CLI proxy stdout exits when closed', true],
]) {
  test(name, { skip: process.platform === 'win32', timeout: 10_000 }, async () => {
    const temp = await mkdtemp(join(tmpdir(), 'f52-'));
    const indexDir = join(temp, 'i');
    const agentDir = join(temp, 'a');
    const fixtureSocket = join(temp, 's');
    const preload = join(temp, 'fixture.mjs');
    const large = 'x'.repeat(1024 * 1024);
    const success = { ok: true, result: { raw: large } };
    const failure = { ok: false, error: { code: 'FIXTURE_ERROR', message: large } };
    const replies = [
      ...(closeOutput ? [success, failure] : [failure, success]),
      { ok: true, result: { raw: 'last\n🦀' } },
    ];
    const requests = [];
    const sockets = new Set();
    const fixture = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      socket.setEncoding('utf8');
      let text = '';
      socket.on('data', function respond(chunk) {
        text += chunk;
        if (!text.includes('\n')) return;
        socket.off('data', respond);
        const { id, args } = JSON.parse(text);
        requests.push(args.entryId);
        socket.end(`${JSON.stringify({ id, ...replies[args.entryId] })}\n`);
      });
    });
    const line = (id) => `${JSON.stringify({ id, op: 'read', entryId: String(id) })}\n`;
    let child;
    let closed;
    try {
      await mkdir(agentDir);
      // Redirect only this index's socket into the private temp dir and forbid daemon startup.
      await writeFile(
        preload,
        `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
const connect = net.createConnection;
net.createConnection = net.connect = (path, ...args) => {
  if (path !== process.env.EXPECTED_SOCKET) throw new Error('Unexpected fixture connect');
  return connect(process.env.FIXTURE_SOCKET, ...args);
};
childProcess.spawn = () => { throw new Error('Unexpected fixture spawn'); };
syncBuiltinESMExports();
process.channel.unref();
const timer = setInterval(() => {
  if (!process.stdout.writableNeedDrain) return;
  clearInterval(timer);
  process.send('backpressured');
}, 10).unref();
`,
      );
      fixture.listen(fixtureSocket);
      await once(fixture, 'listening');
      child = spawn(process.execPath, ['--import', preload, cliScript, '--index-dir', indexDir], {
        cwd: temp,
        env: {
          HOME: temp,
          TMPDIR: temp,
          PI_CODING_AGENT_DIR: agentDir,
          EXPECTED_SOCKET: daemonSocket(indexDir),
          FIXTURE_SOCKET: fixtureSocket,
        },
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        timeout: 5000,
        killSignal: 'SIGKILL',
      });
      closed = once(child, 'close');
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
      child.stdin.on('error', () => {});
      child.stdout.pause();
      child.stdin.write(line(0));
      const [message] = await Promise.race([
        once(child, 'message'),
        closed.then((status) =>
          assert.fail(`CLI exited before backpressure: ${status}\n${stderr}`),
        ),
      ]);
      assert.equal(message, 'backpressured');
      const remaining = line(1) + line(2);
      if (closeOutput) child.stdin.write(remaining);
      else child.stdin.end(remaining);
      await delay(250);
      const paused = [...requests];
      if (closeOutput) {
        child.stdout.destroy();
        assert.deepEqual(await closed, [1, null], stderr);
        assert.match(stderr, /^pi-chronicles: [^\n]+\n$/);
        assert.deepEqual(requests, ['0'], 'no further RPCs after stdout closes');
      } else {
        let stdout = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
        child.stdout.resume();
        assert.deepEqual(await closed, [0, null], stderr);
        assert.equal(stderr, '');
        const expected = replies
          .map((reply, id) => `${JSON.stringify({ id, ...reply })}\n`)
          .join('');
        assert.ok(stdout === expected, 'complete ordered JSONL success and error envelopes');
        assert.deepEqual(requests, ['0', '1', '2']);
      }
      assert.deepEqual(paused, ['0'], 'no next RPC while stdout is backpressured');
    } finally {
      if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed?.catch(() => {});
      for (const socket of sockets) socket.destroy();
      if (fixture.listening) await new Promise((done) => fixture.close(done));
      await rm(temp, { recursive: true, force: true });
    }
  });
}

test('CLI validates IDs before dispatch and echoes numeric source tokens', nativeTest, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'chronicles-cli-id-'));
  const indexDir = join(temp, 'index');
  const cli = (lines) => runCli(['--index-dir', indexDir], { input: `${lines.join('\n')}\n` });
  const cleanup = new DaemonClient({ indexDir, autoStart: false, timeoutMs: 1000 });
  try {
    const invalid = cli(['{"op":"ping"}', '{"op":"ping","id":true}', '{"op":"ping","id":{}}']);
    assert.equal(invalid.status, 0, invalid.stderr || String(invalid.error));
    const errors = invalid.stdout.trim().split('\n').map(JSON.parse);
    assert.deepEqual(
      errors.map((reply) => reply.error?.code),
      Array(3).fill('INVALID_ARGUMENT'),
    );
    assert.equal(existsSync(indexDir), false, 'invalid IDs must not start the daemon');

    const valid = cli([
      '{"id":9007199254740993,"op":"ping","nested":{"id":123}}',
      '{"nested":{"id":123},"id":-0,"op":"ping"}',
      '{"id":1.08e+999,"op":"search"}',
      '{"id":"a\\u0062","op":"ping"}',
    ]);
    assert.equal(valid.status, 0, valid.stderr || String(valid.error));
    const frames = valid.stdout.trim().split('\n');
    for (const [i, literal] of ['9007199254740993', '-0', '1.08e+999'].entries())
      assert.ok(frames[i].startsWith(`{"id":${literal},`), frames[i]);
    assert.deepEqual(
      frames.map((line) => JSON.parse(line).ok),
      [true, true, false, true],
    );
    assert.equal(JSON.parse(frames[3]).id, 'ab');
  } finally {
    await cleanup.request('shutdown').catch(() => undefined);
    await cleanup.close();
    await rm(temp, { recursive: true, force: true });
  }
});

test(
  'CLI accepts index options before or after commands, and rejects malformed invocations',
  {
    skip: process.platform === 'win32',
  },
  async () => {
    const home = await mkdtemp(join(tmpdir(), 'chronicles-cli-options-'));
    try {
      const env = { ...process.env, HOME: home, PI_CHRONICLES_DIR: '' };
      const indexDir = join(home, 'index');
      for (const args of [
        ['--index-dir', indexDir, 'daemon', 'status'],
        ['daemon', 'status', '--index-dir', indexDir],
        ['daemon', 'status'],
      ]) {
        const status = runCli(args, { env });
        assert.equal(status.status, 0, status.stderr || String(status.error));
        assert.deepEqual(JSON.parse(status.stdout), { running: false });
      }
      for (const args of [
        ['daemon'],
        ['daemon', 'status', 'extra'],
        ['--bogus'],
        ['--index-dir', '--help'],
      ]) {
        const malformed = runCli(args, { env });
        assert.equal(malformed.status, 1, String(malformed.error));
        assert.equal(malformed.stdout, '');
        assert.match(malformed.stderr, /^pi-chronicles: /);
      }
      const help = runCli(['--index-dir', indexDir, 'daemon', '-h'], { env });
      assert.equal(help.status, 0, help.stderr || String(help.error));
      assert.match(help.stdout, /daemon status/);
      assert.equal(existsSync(join(home, '.pi')), false);
      assert.equal(existsSync(indexDir), false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);

function fixtureCli(home, indexDir) {
  return (cwd, args, requests = []) => {
    const child = spawnSync(process.execPath, [cliScript, ...args, '--index-dir', indexDir], {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        TMPDIR: home,
        PI_CODING_AGENT_DIR: home,
        PI_CHRONICLES_BIN: binary,
      },
      encoding: 'utf8',
      timeout: 20_000,
      input: requests.map((request, id) => `${JSON.stringify({ id, ...request })}\n`).join(''),
    });
    assert.equal(child.status, 0, child.stderr || String(child.error));
    return child.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  };
}

for (const [op, field] of [
  ['sync', 'paths'],
  ['scan', 'roots'],
  ['scan_history', 'roots'],
]) {
  test(`CLI ${op} archives caller-relative and absolute paths`, nativeTest, async () => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), 'chr-')));
    const starter = join(temp, 'starter');
    const caller = join(temp, 'caller');
    const cli = fixtureCli(temp, join(temp, 'index'));
    const requestPath = (name) => (op === 'sync' ? `${name}.jsonl` : name);
    const source = (cwd, name) =>
      join(cwd, 'physical', op === 'sync' ? requestPath(name) : `${name}/session.jsonl`);
    const writeSession = async (cwd, name, marker) => {
      const file = source(cwd, name);
      await mkdir(dirname(file), { recursive: true });
      const records = [
        { type: 'session', id: marker, cwd, version: 3, timestamp: '2026-12-09T00:00:00Z' },
        {
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-12-09T00:00:01Z',
          message: { role: 'user', content: marker },
        },
      ];
      await writeFile(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
    };
    try {
      for (const cwd of [starter, caller]) {
        const subdir = join(cwd, 'physical', 'sub');
        await mkdir(subdir, { recursive: true });
        await symlink(subdir, join(cwd, 'link'));
      }
      await writeSession(starter, 'relative', 'starterlantern');
      await writeSession(caller, 'relative', 'callerlantern');
      await writeSession(caller, 'absolute', 'absolutelantern');
      const [owner] = cli(starter, ['daemon', 'start']);
      assert.equal(cli(caller, ['daemon', 'status'])[0].pid, owner.pid);
      const ingest = {
        op,
        ...(op === 'scan_history' && {
          historyPolicy: { agentDir: temp, cwd: caller, projectTrusted: true },
        }),
      };
      const inputs = [
        `link/../${requestPath('relative')}`,
        `${caller}/link/../${requestPath('absolute')}`,
      ];
      const searches = ['callerlantern', 'absolutelantern', 'starterlantern'].map((query) => ({
        op: 'search',
        query,
        filters: { role: 'user' },
      }));
      const [indexed, ...hits] = cli(caller, [], [{ ...ingest, [field]: inputs }, ...searches]);
      assert.equal(indexed.ok, true, JSON.stringify(indexed.error));
      assert.equal(indexed.result.added, 4, JSON.stringify(indexed.result));
      assert.deepEqual(
        hits.map(({ result }) => result.hits.map(({ sourcePath }) => sourcePath)),
        [[source(caller, 'relative')], [source(caller, 'absolute')], []],
      );

      const edgeInputs = ['link', [42], ['']].map((input) => ({ ...ingest, [field]: input }));
      const [notArray, notString, empty] = cli(caller, [], edgeInputs);
      for (const response of [notArray, notString]) {
        assert.equal(response.ok, false);
        assert.match(response.error.message, new RegExp(`${field}.*string`));
      }
      assert.equal(empty.ok, true, JSON.stringify(empty.error));
      assert.deepEqual(
        op === 'sync'
          ? empty.result.sources.map(({ sourcePath }) => sourcePath)
          : empty.result.missingRoots,
        [''],
      );
    } finally {
      try {
        cli(temp, ['daemon', 'stop']);
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    }
  });
}

for (const [state, suffix] of [
  ['existing', 'index'],
  ['not yet created', 'new/leaf'],
]) {
  test(`daemon index aliases follow symlink parents (${state})`, nativeTest, async () => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), 'chr-')));
    const home = join(temp, 'home');
    const subdir = join(temp, 'physical', 'sub');
    const physical = join(dirname(subdir), suffix);
    const decoy = join(home, suffix);
    const aliasCli = fixtureCli(home, `~/link/../${suffix}`);
    const relativeCli = fixtureCli(home, `home/link/../${suffix}`);
    const physicalCli = fixtureCli(home, physical);
    try {
      await mkdir(home);
      await mkdir(subdir, { recursive: true });
      await symlink(subdir, join(home, 'link'));
      if (state === 'existing') {
        await mkdir(physical);
        await mkdir(decoy);
      } else {
        assert.equal(existsSync(dirname(physical)), false);
      }

      const [owner] = aliasCli(temp, ['daemon', 'start']);
      assert.equal(relativeCli(temp, ['daemon', 'status'])[0].pid, owner.pid);
      const [status] = relativeCli(temp, [], [{ op: 'status' }]);
      assert.equal(status.ok, true, JSON.stringify(status.error));
      assert.equal(status.result.indexDir, physical);
      assert.equal(existsSync(join(decoy, '.daemon-owner.sqlite')), false);
      assert.equal(physicalCli(temp, ['daemon', 'status'])[0].pid, owner.pid);
      assert.deepEqual(relativeCli(temp, ['daemon', 'stop'])[0], { stopped: true, pid: owner.pid });
      assert.deepEqual(physicalCli(temp, ['daemon', 'status'])[0], { running: false });
    } finally {
      try {
        aliasCli(temp, ['daemon', 'stop']);
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    }
  });
}

test(
  'guarded scans and live sync keep opted-out project records out of shared history',
  nativeTest,
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'chronicles-guarded-scan-'));
    const indexDir = join(temp, 'index');
    const agentDir = join(temp, 'agent');
    const eligible = join(temp, 'eligible');
    const optedOut = join(temp, 'opted-out');
    const root = join(temp, 'sessions');
    const first = new DaemonClient({ indexDir, daemonScript });
    const second = new DaemonClient({ indexDir, daemonScript });
    const pathFor = (name) => join(root, `${name}.jsonl`);
    const fixture = (name, cwd) =>
      [
        { type: 'session', id: name, cwd, version: 3, timestamp: '2026-12-09T00:00:00Z' },
        {
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-12-09T00:00:01Z',
          message: { role: 'user', content: name },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n') + '\n';
    try {
      await Promise.all([
        mkdir(agentDir),
        mkdir(join(eligible, '.pi'), { recursive: true }),
        mkdir(join(optedOut, '.pi'), { recursive: true }),
        mkdir(root),
      ]);
      await writeFile(
        join(agentDir, 'settings.json'),
        JSON.stringify({ 'pi-chronicles': { history: { enabled: true } } }),
      );
      await writeFile(
        join(optedOut, '.pi', 'settings.json'),
        JSON.stringify({ 'pi-chronicles': { history: { enabled: false } } }),
      );
      await Promise.all([
        writeFile(pathFor('visibleterm'), fixture('visibleterm', eligible)),
        writeFile(pathFor('excludedterm'), fixture('excludedterm', optedOut)),
      ]);
      const historyPolicy = { agentDir, cwd: temp, projectTrusted: true };
      const args = { roots: [root], historyPolicy };
      await first.request('ping');
      await assert.rejects(first.request('scan_history', { roots: [root] }), /historyPolicy/);
      const scans = await Promise.all([
        first.request('scan_history', args),
        second.request('scan_history', args),
      ]);
      assert.deepEqual(scans.map((report) => report.added).sort(), [0, 2]);
      assert.deepEqual(
        scans.map((report) => report.excluded),
        [1, 1],
      );
      const sync = await first.request('sync', { paths: [pathFor('excludedterm')], historyPolicy });
      assert.equal(sync.sources[0].status, 'excluded');
      const countMessages = async (query) =>
        (await first.request('search', { query, filters: { type: 'message' } })).total;
      assert.equal(await countMessages('visibleterm'), 1);
      assert.equal(await countMessages('excludedterm'), 0);
      const before = await first.request('status');
      assert.equal(before.sourceCount, 1);

      // Only settings change. Neither an idle scan nor an on-demand live sync
      // may report the now-excluded source as current.
      await writeFile(
        join(eligible, '.pi', 'settings.json'),
        JSON.stringify({ 'pi-chronicles': { history: { enabled: false } } }),
      );
      const visible = pathFor('visibleterm');
      for (const force of [false, true]) {
        const { added, excluded, unchanged } = await first.request('scan_history', {
          ...args,
          force,
        });
        assert.deepEqual({ added, excluded, unchanged }, { added: 0, excluded: 2, unchanged: 0 });
        for (const cwd of [temp, eligible]) {
          const result = await first.request('sync', {
            paths: [visible],
            historyPolicy: { ...historyPolicy, cwd },
            force,
          });
          assert.equal(result.sources[0].status, 'excluded');
          assert.equal(result.added, 0);
        }
      }
      const manual = await first.request('sync', { paths: [visible] });
      assert.equal(manual.sources[0].status, 'unchanged');
      assert.equal(manual.added, 0);
      const raw = await first.request('scan', { roots: [visible] });
      assert.equal(raw.unchanged, 1);
      assert.equal(raw.excluded, 0);
      assert.equal(raw.added, 0);
      const after = await first.request('status');
      assert.equal(after.opstamp, before.opstamp);
      assert.equal(after.sourceCount, before.sourceCount);
      assert.equal(after.entryCount, before.entryCount);
      assert.equal(await countMessages('visibleterm'), 1);
      assert.equal(await countMessages('excludedterm'), 0);
    } finally {
      await new DaemonClient({ indexDir, autoStart: false })
        .request('shutdown')
        .catch(() => undefined);
      first.close();
      second.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test('cold clients for the same resolved index share a launch attempt', nativeTest, async () => {
  const temp = await mkdtemp(join(tmpdir(), 'chronicles-launch-'));
  const indexDir = join(temp, 'index');
  const attempts = join(temp, 'attempts');
  const starter = join(temp, 'start.mjs');
  await writeFile(
    starter,
    `import { appendFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
appendFileSync(${JSON.stringify(attempts)}, 'launch\\n');
await setTimeout(450);
await import(${JSON.stringify(new URL('../scripts/daemon.mjs', import.meta.url).href)});
`,
  );
  const first = new DaemonClient({ indexDir, daemonScript: starter });
  const second = new DaemonClient({ indexDir: `${indexDir}/.`, daemonScript: starter });
  const cleanup = new DaemonClient({ indexDir, autoStart: false, timeoutMs: 1000 });
  try {
    const [a, b] = await Promise.all([first.request('ping'), second.request('ping')]);
    assert.equal(a.pid, b.pid);
    assert.equal(await readFile(attempts, 'utf8'), 'launch\n');
  } finally {
    await cleanup.request('shutdown').catch(() => undefined);
    await Promise.all([first.close(), second.close(), cleanup.close()]);
    await rm(temp, { recursive: true, force: true });
  }
});

test('raw scans reject present nonboolean force before sharing scan work', nativeTest, async () => {
  const indexDir = await mkdtemp(join(tmpdir(), 'chronicles-scan-force-'));
  const client = new DaemonClient({ indexDir, daemonScript, binary });
  try {
    await client.request('ping');
    const roots = [];
    const [report] = await Promise.all([
      client.request('scan', { roots }),
      assert.rejects(client.request('scan', { roots, force: null }), {
        code: 'INVALID_ARGUMENT',
      }),
    ]);
    assert.equal(report.scanned, 0);
  } finally {
    await new DaemonClient({ indexDir, autoStart: false, timeoutMs: 1000 })
      .request('shutdown')
      .catch(() => undefined);
    await client.close();
    await rm(indexDir, { recursive: true, force: true });
  }
});

test(
  'one owner across Pi clients, recovery, live curated writer, original evidence',
  nativeTest,
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'chronicles-daemon-e2e-'));
    const indexDir = join(temp, 'index');
    const alias = join(temp, 'alias');
    await symlink(temp, alias);
    const legacyLease = join(indexDir, '.daemon-owner');
    await mkdir(legacyLease, { recursive: true });
    // Model a legacy stale lease whose PID is now an unrelated, live process.
    const marker = JSON.stringify({ pid: process.pid, token: 'stale-legacy-marker' });
    await writeFile(join(legacyLease, 'owner.json'), marker);
    // Deliberately omit PI_CHRONICLES_BIN: the compiled standalone daemon
    // must find the native binary in the installed package without overrides.
    const options = { indexDir, daemonScript };
    const first = new DaemonClient({ ...options, indexDir: join(alias, 'index') });
    const second = new DaemonClient(options);
    const contenders = Array.from({ length: 5 }, () => new DaemonClient(options));
    const incomplete = [];
    const env = { ...process.env, HOME: temp, PI_CHRONICLES_DIR: '~/alias/index' };
    try {
      const [owner1, owner2] = await Promise.all([first.request('ping'), second.request('ping')]);
      assert.equal(owner1.pid, owner2.pid, 'two clients must attach to the same service');
      assert.equal(daemonHasOwner(indexDir), true);
      const sessions = join(temp, 'sessions');
      await mkdir(sessions);
      const source = join(sessions, 'actual-pi-session.jsonl');
      assert.equal((await first.request('scan', { roots: [sessions] })).scanned, 0);
      const entries = [
        {
          type: 'session',
          id: 'e2e-session',
          timestamp: '2026-12-09T00:00:00Z',
          cwd: temp,
          version: 3,
        },
        {
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-12-09T00:00:01Z',
          message: { role: 'user', content: 'velvetmango 🦀 shared memory test' },
        },
      ];
      await writeFile(source, entries.map((v) => JSON.stringify(v)).join('\n') + '\n');
      await first.request('sync', { paths: [source] });
      assert.equal((await second.request('scan', { roots: [sessions] })).scanned, 1);
      const before = await second.request('search', { query: 'velvetmango', limit: 5 });
      assert.equal(before.total, 1, 'second client must see writer commits');
      const historical = before.hits[0];
      const original = await second.request('read', {
        sourceId: historical.sourceId,
        entryId: historical.entryId,
      });
      assert.match(original.raw, /velvetmango/);
      const cli = spawnSync(process.execPath, [cliScript, 'daemon', 'status'], {
        encoding: 'utf8',
        timeout: 5000,
        env,
      });
      assert.equal(cli.status, 0, cli.stderr);
      assert.equal(JSON.parse(cli.stdout).pid, owner1.pid);

      process.kill(owner1.pid, 'SIGKILL');
      const recoveredClients = await Promise.all(
        contenders.map((client) => client.request('ping')),
      );
      const [recovered] = recoveredClients;
      assert.notEqual(recovered.pid, owner1.pid, 'new owner must take over after crash');
      assert.deepEqual(new Set(recoveredClients.map(({ pid }) => pid)), new Set([recovered.pid]));
      assert.equal((await first.request('ping')).pid, recovered.pid);
      assert.equal(await readFile(join(legacyLease, 'owner.json'), 'utf8'), marker);
      const after = await first.request('search', { query: 'velvetmango', limit: 5 });
      assert.equal(after.total, 1, 'committed history survives a killed daemon');
      const knowledgeDir = join(temp, 'okf');
      await mkdir(knowledgeDir);
      const bundled = [
        { name: 'personal', description: 'Personal memory', path: knowledgeDir, readOnly: false },
      ];
      const resource = `pi-chronicles://entry/${historical.sourceId}/${historical.entryId}`;
      await writeFile(
        join(knowledgeDir, 'lesson.md'),
        `---\ntype: lesson\nsources:\n  - resource: "${resource}"\n---\n# Velvetmango 🦀\nThe prior investigation found a velvetmango issue.\n`,
      );
      const lookup = () =>
        first.request('knowledge_search', {
          query: 'velvetmango',
          bundles: bundled,
          registeredBundles: bundled,
          options: { limit: 5 },
        });
      let indexed = await lookup();
      // The initial watch may fence a scan that overlaps source notifications.
      for (let i = 0; indexed.freshness === 'unready' && i < 100; i++) {
        await delay(30);
        indexed = await lookup();
      }
      assert.equal(indexed.hits.length, 1, JSON.stringify(indexed.warnings));
      assert.equal(indexed.hits[0].historyCitations[0].sourceId, historical.sourceId);
      const key = createHash('sha256')
        .update(JSON.stringify(bundled.map((b) => [b.name, resolve(b.path)])))
        .digest('hex');
      const path = join(indexDir, 'okf', 'okf-single-v1', key);
      const addon = await import('okf-search-native');
      await assert.rejects(
        addon.openPersistentWriter(path),
        (error) => error.code === 'ERR_OKF_CACHE_BUSY',
        'daemon must retain the single OKF writer',
      );
      const read = await contenders[0].request('knowledge_search', {
        query: 'velvetmango',
        bundles: bundled,
        registeredBundles: bundled,
        options: { limit: 5 },
      });
      assert.equal(read.hits.length, 1, 'a new client shares the curated view');
      for (const partial of ['', '{"id":"incomplete"']) {
        const socket = createConnection(daemonSocket(indexDir));
        incomplete.push(socket);
        await once(socket, 'connect');
        if (partial) socket.write(partial);
      }
      const closed = Promise.all(incomplete.map((socket) => once(socket, 'close')));
      // Stop must finish even with idle clients and report success only after
      // all writers (including the daemon owner lock) can be acquired again.
      const stop = spawnSync(process.execPath, [cliScript, 'daemon', 'stop'], {
        encoding: 'utf8',
        timeout: 5000,
        env,
      });
      assert.equal(stop.status, 0, stop.stderr || String(stop.error));
      assert.deepEqual(JSON.parse(stop.stdout), { stopped: true, pid: recovered.pid });
      assert.equal(daemonHasOwner(indexDir), false);
      const reopened = await addon.openPersistentWriter(path);
      await reopened.close();
      await closed;
      const stopped = spawnSync(process.execPath, [cliScript, 'daemon', 'stop'], {
        encoding: 'utf8',
        timeout: 5000,
        env,
      });
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.deepEqual(JSON.parse(stopped.stdout), { running: false });
    } finally {
      incomplete.forEach((socket) => socket.destroy());
      const cleanup = new DaemonClient({ ...options, autoStart: false, timeoutMs: 5000 });
      await cleanup.request('shutdown').catch(() => undefined);
      await Promise.all([
        cleanup.close(),
        first.close(),
        second.close(),
        ...contenders.map((client) => client.close()),
      ]);
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test(
  'startup leaves an existing live socket listener in place',
  { skip: process.platform === 'win32', timeout: 10_000 },
  async () => {
    const indexDir = await mkdtemp(join(tmpdir(), 'chronicles-daemon-listener-'));
    const socketPath = daemonSocket(indexDir);
    await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
    const listener = createServer((socket) => {
      socket.once('data', () => socket.end('existing listener'));
    });
    listener.listen(socketPath);
    await once(listener, 'listening');
    try {
      const contender = spawnSync(process.execPath, [daemonScript, '--index-dir', indexDir], {
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.equal(contender.status, 0, contender.stderr || String(contender.error));
      const probe = createConnection(socketPath);
      probe.write('ping\n');
      let response = '';
      for await (const data of probe) response += data;
      assert.equal(response, 'existing listener');
    } finally {
      await new Promise((resolveClose) => listener.close(resolveClose));
      await rm(indexDir, { recursive: true, force: true });
    }
  },
);

test(
  'CLI status and stop distinguish owned but not listening from absent',
  {
    skip: process.platform === 'win32',
  },
  async () => {
    const indexDir = await mkdtemp(join(tmpdir(), 'chronicles-daemon-starting-'));
    const lock = new DatabaseSync(join(indexDir, '.daemon-owner.sqlite'));
    try {
      lock.exec('BEGIN IMMEDIATE');
      const args = ['--index-dir', indexDir];
      const status = runCli(['daemon', 'status', ...args, '--index-dir', join(indexDir, 'other')]);
      assert.equal(status.status, 0, status.stderr || String(status.error));
      assert.deepEqual(JSON.parse(status.stdout), { running: true, state: 'not-listening' });
      const stop = runCli(['daemon', 'stop', ...args]);
      assert.equal(stop.status, 1, String(stop.error));
      assert.equal(stop.stdout, '');
      assert.match(stop.stderr, /Daemon owns the index but is not accepting requests/);
      lock.close();
      const absent = runCli(['daemon', 'status', ...args]);
      assert.equal(absent.status, 0, absent.stderr || String(absent.error));
      assert.deepEqual(JSON.parse(absent.stdout), { running: false });
      const invalidIndex = join(indexDir, '.daemon-owner.sqlite', 'not-a-directory');
      const invalid = runCli(['daemon', 'status', '--index-dir', invalidIndex]);
      assert.equal(invalid.status, 1, String(invalid.error));
      assert.equal(invalid.stdout, '');
      assert.match(invalid.stderr, /ENOTDIR/);
    } finally {
      if (lock.isOpen) lock.close();
      await rm(indexDir, { recursive: true, force: true });
    }
  },
);

for (const [behavior, onRequest] of [
  ['stays silent', (socket) => socket.resume()],
  ['sends malformed JSON', (socket) => socket.once('data', () => socket.end('not JSON\n'))],
]) {
  test(
    `CLI status reports unresponsive when a listener ${behavior}`,
    {
      skip: process.platform === 'win32',
      timeout: 10_000,
    },
    async () => {
      const indexDir = await mkdtemp(join(tmpdir(), 'chronicles-daemon-unresponsive-'));
      const socketPath = daemonSocket(indexDir);
      const listener = createServer(onRequest);
      try {
        await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
        listener.listen(socketPath);
        await once(listener, 'listening');
        const child = spawn(
          process.execPath,
          [cliScript, 'daemon', 'status', '--index-dir', indexDir],
          {
            timeout: 4000,
            killSignal: 'SIGKILL',
          },
        );
        child.stdin.end();
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
        child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
        assert.deepEqual(await once(child, 'close'), [0, null], stderr);
        assert.deepEqual(JSON.parse(stdout), { state: 'unresponsive' });
        assert.equal(existsSync(join(indexDir, '.daemon-owner.sqlite')), false);
      } finally {
        if (listener.listening) await new Promise((resolveClose) => listener.close(resolveClose));
        await rm(indexDir, { recursive: true, force: true });
      }
    },
  );
}

test(
  'knowledge does not open corrupt history; history requests return the native failure',
  nativeTest,
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'chronicles-daemon-corrupt-history-'));
    const indexDir = join(temp, 'index');
    const notes = join(temp, 'notes');
    const manifest = join(indexDir, 'chronicles.json');
    const corrupt = 'not JSON\n';
    const client = new DaemonClient({ indexDir, daemonScript, binary });
    const bundles = [{ name: 'personal', path: notes }];
    const query = { query: 'quincetrail', bundles, options: { limit: 3 } };
    const cleanup = new DaemonClient({ indexDir, autoStart: false, timeoutMs: 5000 });
    try {
      await mkdir(indexDir);
      await mkdir(notes);
      await writeFile(manifest, corrupt);
      await writeFile(
        join(notes, 'lesson.md'),
        '---\ntype: lesson\n---\n# Quincetrail\nA synthetic knowledge note.\n',
      );
      await client.request('knowledge_refresh', { bundles });
      let visible = await client.request('knowledge_search', query);
      for (let i = 0; visible.freshness === 'unready' && i < 100; i++) {
        await delay(30);
        visible = await client.request('knowledge_search', query);
      }
      assert.equal(visible.hits.length, 1, JSON.stringify(visible.warnings));
      assert.equal(
        existsSync(join(indexDir, 'writer.lock')),
        false,
        'no history helper opened the archive',
      );
      for (const [op, args] of [
        ['status', {}],
        ['scan', { roots: [notes] }],
        // A frame larger than the stdin pipe buffer is still being written when startup fails.
        ['status', { padding: 'x'.repeat(1024 * 1024 - 1024) }],
      ]) {
        await assert.rejects(client.request(op, args), {
          message: /incompatible or corrupt chronicles\.json/,
        });
      }
      assert.equal((await client.request('knowledge_search', query)).hits.length, 1);
      assert.equal(await readFile(manifest, 'utf8'), corrupt);
      assert.equal(
        existsSync(join(indexDir, 'meta.json')),
        false,
        'no attempt to rebuild corrupt history',
      );
    } finally {
      await cleanup.request('shutdown').catch(() => undefined);
      await Promise.all([cleanup.close(), client.close()]);
      await rm(temp, { recursive: true, force: true });
    }
  },
);

test(
  'nonstarting ping and CLI status preserve a valid daemon rejection',
  { skip: process.platform === 'win32', timeout: 10_000 },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'f57-'));
    const indexDir = join(temp, 'index');
    const fixtureSocket = join(temp, 's');
    const preload = join(temp, 'fixture.mjs');
    const error = { code: 'FIXTURE_PING_REJECTED', message: 'Fixture refused ping while closing.' };
    const requests = [];
    const sockets = new Set();
    const listener = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      socket.setEncoding('utf8');
      let text = '';
      socket.on('data', function respond(chunk) {
        text += chunk;
        const newline = text.indexOf('\n');
        if (newline < 0) return;
        socket.off('data', respond);
        const { id, op } = JSON.parse(text.slice(0, newline));
        requests.push(op);
        if (op === 'ping' && typeof id === 'string')
          socket.end(`${JSON.stringify({ id, ok: false, error })}\n`);
        else socket.destroy();
      });
    });
    const runProbe = async (args) => {
      const child = spawn(process.execPath, ['--import', preload, ...args], {
        cwd: temp,
        env: {
          ...process.env,
          HOME: temp,
          TMPDIR: temp,
          PI_CODING_AGENT_DIR: temp,
          EXPECTED_SOCKET: daemonSocket(indexDir),
          FIXTURE_SOCKET: fixtureSocket,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 4000,
        killSignal: 'SIGKILL',
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
      const exit = await once(child, 'close');
      return { exit, stdout, stderr };
    };
    try {
      await writeFile(
        preload,
        `import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
const connect = net.createConnection;
net.createConnection = (path, ...args) => {
  if (path !== process.env.EXPECTED_SOCKET) throw new Error('Unexpected fixture connect');
  return connect(process.env.FIXTURE_SOCKET, ...args);
};
childProcess.spawn = () => { throw new Error('Unexpected fixture spawn'); };
syncBuiltinESMExports();
`,
      );
      listener.listen(fixtureSocket);
      await once(listener, 'listening');
      const clientModule = new URL(
        '../dist/extensions/chronicles/daemon-client.js',
        import.meta.url,
      );
      const client = await runProbe([
        '--input-type=module',
        '--eval',
        `import { DaemonClient } from ${JSON.stringify(clientModule.href)};
const client = new DaemonClient({ indexDir: process.argv[1], autoStart: false, timeoutMs: 1000 });
try {
  await client.request('ping');
} catch ({ code, message }) {
  console.log(JSON.stringify({ code, message }));
} finally {
  await client.close();
}
`,
        indexDir,
      ]);
      const status = await runProbe([cliScript, 'daemon', 'status', '--index-dir', indexDir]);
      assert.deepEqual(requests, ['ping', 'ping']);
      assert.deepEqual(
        { client, status },
        {
          client: { exit: [0, null], stdout: `${JSON.stringify(error)}\n`, stderr: '' },
          status: { exit: [1, null], stdout: '', stderr: `pi-chronicles: ${error.message}\n` },
        },
      );
    } finally {
      for (const socket of sockets) socket.destroy();
      if (listener.listening) await new Promise((done) => listener.close(done));
      await rm(temp, { recursive: true, force: true });
    }
  },
);
