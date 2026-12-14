// From repo root: node packages/pi-mirc/__tests__/smoke-pi.mjs /absolute/path/to/pi [cmux-shim-dir]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { identityHeader } from './board-fetch.cjs';
import { setup, waitFor } from './harness.mjs';

const [pi, shimDir] = process.argv.slice(2);
assert(pi && path.isAbsolute(pi), 'Pass the exact absolute Pi executable path');
if (shimDir) assert(path.isAbsolute(shimDir), 'Pass an absolute cmux shim directory');

function launchRpc(harness, args, env = {}) {
  const proc = harness.launch(pi, ['--mode', 'rpc', ...args], {
    PATH: [shimDir, '/usr/bin:/bin'].filter(Boolean).join(':'),
    CMUX_PI_HOOKS_DISABLED: '1',
    ...env,
  });
  const records = [];
  let buf = '';
  proc.child.stdin.on('error', () => {}); // A failed launch is reported with its exit and stderr below.
  proc.child.stdout.setEncoding('utf8').on('data', (text) => {
    buf += text;
    let newline;
    while ((newline = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, newline);
      buf = buf.slice(newline + 1);
      if (line.trim()) records.push(JSON.parse(line));
    }
  });
  return {
    records,
    async send(command) {
      proc.child.stdin.write(`${JSON.stringify(command)}\n`);
      return waitFor(() => {
        if (proc.child.exitCode !== null)
          throw new Error(`Pi exited (${proc.child.exitCode}): ${proc.stderr()}`);
        return records.find((r) => r.type === 'response' && r.id === command.id);
      }, command.id);
    },
    async shutdown() {
      proc.child.stdin.end();
      assert.equal(await proc.closed, 0, proc.stderr());
    },
  };
}

async function command(piRpc, id, text, notification) {
  const start = piRpc.records.length;
  const result = await piRpc.send({ id, type: 'prompt', message: text });
  assert.equal(result.data?.disposition, 'handled', JSON.stringify(piRpc.records));
  assert(
    piRpc.records
      .slice(start)
      .some((r) => r.method === 'notify' && r.message.includes(notification)),
    JSON.stringify(piRpc.records),
  );
}

async function control(harness, channel, action, args = {}) {
  const current = (await harness.request('/api/channels')).find((c) => c.name === channel);
  assert(current?.online && current.controls && current.controlView);
  return harness.request('/api/control', { channel, view: current.controlView, action, ...args });
}

async function checkWorker(harness, name) {
  await harness.request('/api/send', { channel: 'lobby', text: `/new ${name}` });
  const channel = await waitFor(
    async () => {
      const channels = await harness.request('/api/channels');
      const state = channels.find((c) => c.name === name);
      if (state?.status === 'startup failed') {
        throw new Error(JSON.stringify(await harness.request(`/api/messages?channel=${name}`)));
      }
      return state?.online && state;
    },
    `${name} RPC ready`,
    12_000,
  );
  const messages = await harness.request(`/api/messages?channel=${name}`);
  assert.equal(channel.status, 'idle');
  assert(messages.some((m) => m.text.includes('RPC ready')));
  const wire = (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const response = wire.find(({ record }) =>
    record.data?.sessionFile?.endsWith(`/${name}.pi.jsonl`),
  );
  assert(response, JSON.stringify(wire));
  assert.equal(response.record.id, 'mirc-ready');
  assert.equal(response.record.success, true);
  assert.equal(response.record.data.messageCount, 0);
  const status = await control(harness, name, 'status');
  assert.deepEqual(status, {
    ok: true,
    busy: false,
    compacting: false,
    level: 'off',
    pending: 0,
    messages: 0,
    toolCalls: 0,
    tokens: 0,
    levels: ['off'],
  });
  assert.deepEqual(await control(harness, name, 'clearQueue'), {
    ok: true,
    steering: 0,
    followUp: 0,
  });
  assert.deepEqual(await control(harness, name, 'rename', { name: 'Isolated worker' }), {
    ok: true,
  });
  assert.deepEqual(await control(harness, name, 'thinking', { level: 'high' }), {
    ok: true,
    level: 'off',
  });
  assert.deepEqual(
    await control(harness, name, 'model', { provider: 'missing', modelId: 'unknown' }),
    { ok: false, error: 'failed' },
  );
  assert.deepEqual(await control(harness, name, 'compact'), { ok: false, error: 'failed' });
  console.log(
    `${name}: ${response.entry} returned ${response.record.id} and verified bounded controls on an empty session`,
  );
  return response.pid;
}

const vacuum = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-mirc-pack-'));
try {
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const [pack] = JSON.parse(
    execFileSync(
      'npm',
      [
        'pack',
        '--json',
        '--offline',
        '--ignore-scripts',
        '--userconfig',
        '/dev/null',
        '--cache',
        path.join(vacuum, 'cache'),
        '--pack-destination',
        vacuum,
      ],
      { cwd, encoding: 'utf8' },
    ),
  );
  execFileSync('tar', ['-xzf', path.join(vacuum, pack.filename), '-C', vacuum]);
  const packed = path.join(vacuum, 'package');
  const board = path.join(packed, 'server', 'board.mjs');

  const standalone = await setup(board);
  try {
    const sessionFile = path.join(standalone.root, 'direct.pi.jsonl');
    const direct = launchRpc(standalone, ['--session', sessionFile, '--no-extensions']);
    const state = await direct.send({ id: 'direct-cli-handshake', type: 'get_state' });
    assert.equal(state.success, true);
    assert.equal(state.command, 'get_state');
    assert.equal(state.data.sessionFile, sessionFile);
    assert.equal(state.data.messageCount, 0);
    await direct.shutdown();
    console.log(`Direct CLI: ${pi} returned get_state for a new isolated --session path`);
    const boardProcess = await standalone.startBoard({ PI_MIRC_PI: pi });
    const workerPid = await checkWorker(standalone, 'standalone');
    const unattached = launchRpc(standalone, ['--no-session', '--no-extensions', '-e', packed]);
    await command(unattached, 'stop-standalone', '/mirc stop', 'Stopped the mPiRC board');
    assert.equal(await boardProcess.closed, 0, boardProcess.stderr());
    assert.throws(() => process.kill(workerPid, 0), { code: 'ESRCH' });
    await command(unattached, 'stop-down', '/mirc stop', 'No mPiRC board is running');
    await unattached.shutdown();
    console.log(
      'Packed extension: unattached /mirc stop reaped a standalone board and its real Pi worker',
    );
  } finally {
    await standalone.cleanup();
  }

  const viaExtension = await setup(board);
  try {
    const lanIp = '192.0.2.25';
    const obsolete = path.join(viaExtension.root, 'obsolete');
    await fs.writeFile(
      path.join(viaExtension.env.PI_CODING_AGENT_DIR, 'settings.json'),
      '{"mirc":{"enableLocalHostname":true}}',
    );
    await viaExtension.releasePort();
    const parent = launchRpc(viaExtension, ['--no-session', '--no-extensions', '-e', packed], {
      TEST_LAN_IP: lanIp,
      TEST_BONJOUR: 'missing',
      // Legacy overrides must not affect the server, state directory or worker.
      PI_BOARD_PORT: 'obsolete',
      PI_BOARD_DIR: obsolete,
      PI_BOARD_SCRIPT: obsolete,
      PI_BOARD_PI: obsolete,
      PI_BOARD_HOST_CLI: obsolete,
    });
    const commands = await parent.send({ id: 'commands', type: 'get_commands' });
    assert.equal(commands.success, true);
    assert.deepEqual(
      commands.data.commands.map((c) => c.name),
      ['mirc'],
    );
    const mirc = (id, text, notification) => command(parent, id, text, notification);
    await mirc('help', '/mirc help', '/mirc detach');
    // Exercise the guard inside the installed Pi, not just in the test runner.
    const foreignRequests = [];
    let legacy = false;
    const foreign = http.createServer((req, res) => {
      foreignRequests.push(`${req.method} ${req.url}`);
      if (legacy) res.setHeader(identityHeader, viaExtension.env.TEST_BOARD_TOKEN);
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: true, lanUrl: viaExtension.url }));
    });
    foreign.listen(viaExtension.port, '127.0.0.1');
    await once(foreign, 'listening');
    try {
      await mirc('foreign', '/mirc Desk', 'EADDRINUSE');
      await mirc('foreign-stop', '/mirc stop', 'Could not confirm mPiRC stopped');
      legacy = true;
      await mirc('legacy-stop', '/mirc stop', 'does not support /mirc stop');
      assert(
        foreignRequests.length > 0 && foreignRequests.every((req) => req === 'GET /api/health'),
        JSON.stringify(foreignRequests),
      );
      console.log('Packed extension: foreign and legacy listeners received health probes only');
    } finally {
      await new Promise((resolve) => foreign.close(resolve));
    }
    await mirc('attach', '/mirc Desk', `Attached to #desk → http://${lanIp}:${viaExtension.port}`);
    await assert.rejects(fs.stat(obsolete), { code: 'ENOENT' });
    const registration = JSON.parse(await fs.readFile(viaExtension.env.TEST_BONJOUR_LOG, 'utf8'));
    assert.deepEqual(registration.args.slice(-3), [
      String(viaExtension.port),
      'mirc.local.',
      lanIp,
    ]);
    assert.deepEqual(await control(viaExtension, 'desk', 'status'), {
      ok: true,
      busy: false,
      level: 'off',
    });
    assert.deepEqual(await control(viaExtension, 'desk', 'rename', { name: 'Isolated terminal' }), {
      ok: true,
    });
    const renamed = await parent.send({ id: 'renamed-attached', type: 'get_state' });
    assert.equal(renamed.data.sessionName, 'Isolated terminal');
    assert.deepEqual(await control(viaExtension, 'desk', 'thinking', { level: 'high' }), {
      ok: true,
      level: 'off',
    });
    assert.deepEqual(
      await control(viaExtension, 'desk', 'model', { provider: 'missing', modelId: 'unknown' }),
      { ok: false, error: 'failed' },
    );
    assert.deepEqual(await control(viaExtension, 'desk', 'compact'), {
      ok: false,
      error: 'failed',
    });
    assert(
      await fs.readFile(viaExtension.env.TEST_BOARD_PID, 'utf8'),
      'Track the detached server for cleanup',
    );
    await checkWorker(viaExtension, 'extension-started');
    await viaExtension.request('/api/send', { channel: 'extension-started', text: '/kill' });
    console.log('Packed extension: legacy env keys ignored; Bonjour stub used the custom port');
    await mirc('detach', '/mirc detach', 'Detached from #desk');
    await mirc('default-channel', '/mirc', 'Attached to #project');
    await mirc('off', '/mirc off', 'Detached from #project');
    await mirc('lobby-conflict', '/mirc lobby', '#lobby is reserved. Choose a different channel');
    await mirc('reattach', '/mirc reattach', 'Attached to #reattach');
    await viaExtension.request('/api/send', { channel: 'lobby', text: '/kill reattach' });
    await waitFor(
      () =>
        parent.records.some((r) => r.method === 'notify' && r.message.includes('Closed #reattach')),
      'Pi sees attachment closure',
    );
    assert.equal(
      parent.records.filter((r) => r.method === 'setStatus' && r.statusKey === 'mirc').at(-1)
        ?.statusText,
      undefined,
    );
    await mirc('already-closed', '/mirc detach', 'No mPiRC channel attached.');
    await mirc('reuse-name', '/mirc reattach', 'Attached to #reattach');
    await parent.shutdown();
    const channels = await viaExtension.request('/api/channels');
    assert(channels.find((c) => c.name === 'reattach' && c.status === 'detached' && !c.online));
    console.log(
      `Packed extension: only /mirc registered; conflict, close, help, attach, detach, off and shutdown worked with ${shimDir ? 'cmux shim-only Pi PATH' : 'no Pi executable on PATH'}`,
    );

    const attached = launchRpc(viaExtension, ['--no-session', '--no-extensions', '-e', packed]);
    await command(attached, 'reuse-board', '/mirc reattach', 'Attached to #reattach');
    await command(attached, 'stop-reused', '/mirc stop', 'Stopped the mPiRC board');
    assert.equal(
      attached.records.filter((r) => r.method === 'setStatus' && r.statusKey === 'mirc').at(-1)
        ?.statusText,
      undefined,
    );
    await command(attached, 'restart', '/mirc reattach', 'Attached to #reattach');
    await command(attached, 'stop-restart', '/mirc stop', 'Stopped the mPiRC board');
    await attached.shutdown();
    console.log('Packed extension: attached /mirc stop worked on a reused board and after restart');
  } finally {
    await viaExtension.cleanup();
  }
} finally {
  await fs.rm(vacuum, { recursive: true, force: true });
}
