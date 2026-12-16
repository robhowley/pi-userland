// From repo root: node packages/pi-troutline/__tests__/smoke-pi.mjs /absolute/path/to/pi [cmux-shim-dir]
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
  await harness.request('/api/send', { channel: 'lobby', text: `/open ${name}` });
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
  const join = messages.find((m) => m.presentation?.type === 'worker-join');
  const directory = path.basename(harness.cwd);
  assert.equal(join?.kind, 'system');
  const startupMs = join?.presentation.startupMs;
  assert(Number.isFinite(startupMs) && startupMs >= 0);
  assert.equal(
    join?.text,
    `${name} [pi@${directory}] has joined #${name} (${(startupMs / 1000).toFixed(1)} secs)`,
  );
  assert.deepEqual(join?.presentation, {
    type: 'worker-join',
    nick: name,
    directory,
    cwd: harness.cwd,
    startupMs,
  });
  const wire = (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const response = wire.find(({ record }) =>
    record.data?.sessionFile?.endsWith(`/${name}.pi.jsonl`),
  );
  assert(response, JSON.stringify(wire));
  assert.equal(response.record.id, 'troutline-ready');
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

async function proveFreshConversation(harness) {
  const name = 'fresh-proof';
  const marker = 'offline marker from before the native switch';
  const original = path.join(harness.env.PI_TROUTLINE_DIR, 'channels', `${name}.pi.jsonl`);
  const veto = path.join(harness.root, 'veto');
  const extensions = path.join(harness.env.PI_CODING_AGENT_DIR, 'extensions');
  await fs.mkdir(extensions);
  await fs.writeFile(
    path.join(extensions, 'proof.ts'),
    `
    import fs from 'node:fs';
    import { SessionManager } from '@earendil-works/pi-coding-agent';
    export default pi => {
      pi.registerCommand('seed-proof', { handler: async (_, ctx) => {
        SessionManager.open(${JSON.stringify(original)}, undefined, ctx.cwd).appendMessage({
          role: 'user', content: ${JSON.stringify(marker)}, timestamp: Date.now()
        });
      }});
      pi.on('session_before_switch', event => {
        if (event.reason === 'new' && fs.existsSync(${JSON.stringify(veto)})) return {cancel: true};
      });
    }`,
  );
  const seed = launchRpc(harness, ['--no-session']);
  assert.equal(
    (await seed.send({ type: 'prompt', id: 'seed', message: '/seed-proof' })).data?.disposition,
    'handled',
  );
  await seed.shutdown();
  const records = async () =>
    (await fs.readFile(harness.env.TEST_PI_WIRE, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const channel = async () => (await harness.request('/api/channels')).find((c) => c.name === name);
  const open = async () => {
    assert((await harness.request('/api/send', { channel: name, text: `/open ${name}` })).ok);
    return waitFor(
      async () => {
        const c = await channel();
        return c?.online && c.sessionSettings && c;
      },
      'verified Pi',
      12000,
    );
  };
  const sendNew = async (c) =>
    (
      await harness.fetchBoard(`${harness.url}/api/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          channel: name,
          text: '/new',
          view: c.controlView,
          generation: c.generation,
        }),
      })
    ).json();
  const old = await open();
  // Pi can append its effective thinking level when it loads the seeded session.
  const originalBytes = await fs.readFile(original, 'utf8');
  const { pid, record: before } = (await records()).find(
    ({ record }) => record.data?.sessionFile === original,
  );
  const context = async (pid, state) =>
    (
      await waitFor(
        async () =>
          (await records()).find((row) => row.pid === pid && row.record.id === `proof-${state.id}`),
        'actual get_messages reply',
      )
    ).record.data.messages;
  const oldMessages = await context(pid, before);
  assert(JSON.stringify(oldMessages).includes(marker));
  await fs.writeFile(veto, '');
  assert.match((await sendNew(old)).error, /declined/);
  assert.equal((await channel()).controlView, old.controlView);
  const vetoWire = (await records()).filter((row) => row.pid === pid).map((row) => row.record);
  const declined = vetoWire.findIndex((r) => r.command === 'new_session' && r.data?.cancelled);
  assert(declined >= 0);
  const verified = vetoWire.slice(declined + 1).find((r) => r.command === 'get_state');
  assert.equal(verified?.data.sessionFile, original);
  assert.equal(verified.data.sessionId, before.data.sessionId);
  assert.deepEqual(await context(pid, verified), oldMessages);
  await fs.unlink(veto);
  const result = await sendNew(old);
  assert.equal(result.ok, true, JSON.stringify(result));
  const wire = (await records()).filter((row) => row.pid === pid).map((row) => row.record);
  const switches = wire.filter((r) => r.type === 'new_session');
  assert.equal(switches.length, 2);
  switches.forEach((r, i) => {
    assert.deepEqual(Object.keys(r).sort(), ['id', 'type']);
    assert.deepEqual(
      wire.find((reply) => reply.type === 'response' && reply.id === r.id),
      {
        type: 'response',
        command: 'new_session',
        id: r.id,
        success: true,
        data: { cancelled: i === 0 },
      },
    );
  });
  const after = wire.find((r) => r.command === 'get_state' && r.data.sessionFile !== original);
  assert(after && after.data.sessionId !== before.data.sessionId);
  assert.equal(after.data.messageCount, 0);
  const freshMessages = await context(pid, after);
  assert.deepEqual(freshMessages, []);
  assert.equal(await fs.readFile(original, 'utf8'), originalBytes);
  const blank = after.data.sessionFile;
  await assert.rejects(fs.stat(blank), { code: 'ENOENT' });
  console.log(
    JSON.stringify({
      pid,
      exchanges: wire.filter((r) => r.type === 'new_session' || r.command === 'new_session'),
      before: { file: original, id: before.data.sessionId, messages: oldMessages },
      verifiedVeto: { file: verified.data.sessionFile, id: verified.data.sessionId },
      after: { file: blank, id: after.data.sessionId, messages: freshMessages },
    }),
  );
  return async () => {
    const reopened = await open();
    assert.equal(reopened.generation, result.generation);
    const restart = (await records()).find(
      (row) =>
        row.pid !== pid &&
        row.record.id === 'troutline-ready' &&
        row.record.data?.sessionFile === blank,
    );
    assert(restart && restart.record.data.sessionId !== after.data.sessionId);
    assert.deepEqual(await context(restart.pid, restart.record), []);
    assert.equal(await fs.readFile(original, 'utf8'), originalBytes);
    console.log(
      JSON.stringify({
        reopenedPid: restart.pid,
        file: blank,
        id: restart.record.data.sessionId,
        messages: [],
      }),
    );
  };
}

const vacuum = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-troutline-pack-'));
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
    const launch = { PI_TROUTLINE_PI: pi, TEST_SESSION_TRACE: '1' };
    const boardProcess = await standalone.startBoard(launch);
    const workerPid = await checkWorker(standalone, 'standalone');
    const verifyReopen = await proveFreshConversation(standalone);
    const unattached = launchRpc(standalone, ['--no-session', '--no-extensions', '-e', packed]);
    await command(unattached, 'stop-standalone', '/troutline stop', 'Stopped the troutline board');
    assert.equal(await boardProcess.closed, 0, boardProcess.stderr());
    assert.throws(() => process.kill(workerPid, 0), { code: 'ESRCH' });
    await command(unattached, 'stop-down', '/troutline stop', 'No troutline board is running');
    const restarted = await standalone.startBoard(launch);
    await verifyReopen();
    await command(unattached, 'stop-blank', '/troutline stop', 'Stopped the troutline board');
    assert.equal(await restarted.closed, 0, restarted.stderr());
    await unattached.shutdown();
    console.log(
      'Packed extension: unattached /troutline stop reaped a standalone board and its real Pi worker',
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
      '{"pi-troutline":{"enableLocalHostname":true}}',
    );
    await viaExtension.releasePort();
    const parent = launchRpc(viaExtension, ['--no-session', '--no-extensions', '-e', packed], {
      TEST_LAN_IP: lanIp,
      TEST_BONJOUR: 'missing',
      // Legacy overrides must not affect the server, state directory or worker.
      PI_MIRC_PORT: 'obsolete',
      PI_MIRC_DIR: obsolete,
      PI_MIRC_SCRIPT: obsolete,
      PI_MIRC_PI: obsolete,
      PI_MIRC_HOST_CLI: obsolete,
    });
    const commands = await parent.send({ id: 'commands', type: 'get_commands' });
    assert.equal(commands.success, true);
    assert.deepEqual(
      commands.data.commands.map((c) => c.name),
      ['troutline'],
    );
    const troutline = (id, text, notification) => command(parent, id, text, notification);
    await troutline('help', '/troutline help', '/troutline detach');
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
      await troutline('foreign', '/troutline Desk', 'EADDRINUSE');
      await troutline('foreign-stop', '/troutline stop', 'Could not confirm troutline stopped');
      legacy = true;
      await troutline('legacy-stop', '/troutline stop', 'does not support /troutline stop');
      assert(
        foreignRequests.length > 0 && foreignRequests.every((req) => req === 'GET /api/health'),
        JSON.stringify(foreignRequests),
      );
      console.log('Packed extension: foreign and legacy listeners received health probes only');
    } finally {
      await new Promise((resolve) => foreign.close(resolve));
    }
    await troutline(
      'attach',
      '/troutline Desk',
      `Attached to #desk → http://${lanIp}:${viaExtension.port}`,
    );
    await assert.rejects(fs.stat(obsolete), { code: 'ENOENT' });
    const registration = JSON.parse(await fs.readFile(viaExtension.env.TEST_BONJOUR_LOG, 'utf8'));
    assert.deepEqual(registration.args.slice(-3), [
      String(viaExtension.port),
      'troutline.local.',
      lanIp,
    ]);
    assert.deepEqual(registration.args.slice(2, 5), ['-P', 'troutline', '_http._tcp']);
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
    await troutline('detach', '/troutline detach', 'Detached from #desk');
    await troutline('default-channel', '/troutline', 'Attached to #project');
    await troutline('off', '/troutline off', 'Detached from #project');
    await troutline(
      'lobby-conflict',
      '/troutline lobby',
      '#lobby is reserved. Choose a different channel',
    );
    await troutline('reattach', '/troutline reattach', 'Attached to #reattach');
    await viaExtension.request('/api/send', { channel: 'lobby', text: '/kill reattach' });
    await waitFor(
      () =>
        parent.records.some((r) => r.method === 'notify' && r.message.includes('Closed #reattach')),
      'Pi sees attachment closure',
    );
    assert.equal(
      parent.records.filter((r) => r.method === 'setStatus' && r.statusKey === 'troutline').at(-1)
        ?.statusText,
      undefined,
    );
    await troutline('already-closed', '/troutline detach', 'No troutline channel attached.');
    await troutline('reuse-name', '/troutline reattach', 'Attached to #reattach');
    await parent.shutdown();
    const channels = await viaExtension.request('/api/channels');
    assert(channels.find((c) => c.name === 'reattach' && c.status === 'detached' && !c.online));
    console.log(
      `Packed extension: only /troutline registered; conflict, close, help, attach, detach, off and shutdown worked with ${shimDir ? 'cmux shim-only Pi PATH' : 'no Pi executable on PATH'}`,
    );

    const attached = launchRpc(viaExtension, ['--no-session', '--no-extensions', '-e', packed]);
    await command(attached, 'reuse-board', '/troutline reattach', 'Attached to #reattach');
    await command(attached, 'stop-reused', '/troutline stop', 'Stopped the troutline board');
    assert.equal(
      attached.records.filter((r) => r.method === 'setStatus' && r.statusKey === 'troutline').at(-1)
        ?.statusText,
      undefined,
    );
    await command(attached, 'restart', '/troutline reattach', 'Attached to #reattach');
    await command(attached, 'stop-restart', '/troutline stop', 'Stopped the troutline board');
    await attached.shutdown();
    console.log(
      'Packed extension: attached /troutline stop worked on a reused board and after restart',
    );
  } finally {
    await viaExtension.cleanup();
  }
} finally {
  await fs.rm(vacuum, { recursive: true, force: true });
}
