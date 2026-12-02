import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  binaryName,
  nativeTargets,
  hostTarget,
  packageRoot,
  packageVersion,
} from './native-package.mjs';

export async function runtimeSmoke() {
  // Short, disposable paths also fit macOS's Unix socket pathname limit.
  const directory = mkdtempSync('/tmp/junction-native-');
  const socketPath = join(directory, 'runtime.sock');
  const ledgerPath = join(directory, 'ledger.json');
  const commandLog = join(directory, 'commands.jsonl');
  const cmux = join(directory, 'cmux');
  const workspaceId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  writeFileSync(
    cmux,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(commandLog)}, JSON.stringify(args)+'\\n');
const command = args[2];
if (!['set-status', 'clear-status'].includes(command) || args[3] !== 'pi-junction') {
  throw new Error('Only lifecycle status commands are allowed: ' + JSON.stringify(args));
}
`,
    { mode: 0o755 },
  );
  const binary = join(packageRoot, 'native/bin', nativeTargets[hostTarget()].directory, binaryName);
  assert.equal(
    execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim(),
    `pi-junction-coordinator ${await packageVersion()}`,
  );
  const child = spawn(
    binary,
    [
      '--lock',
      join(directory, 'coordinator.lock'),
      '--listen',
      socketPath,
      '--ledger',
      ledgerPath,
      '--cmux-socket',
      join(directory, 'fake-cmux.sock'),
      '--workspace',
      workspaceId,
    ],
    { env: { ...process.env, CMUX_BUNDLED_CLI_PATH: cmux }, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (text) => {
    stderr += text;
  });
  const sockets = [];
  async function waitFor(predicate, label) {
    for (let i = 0; i < 1000; i++) {
      if (predicate()) return;
      assert.equal(child.exitCode, null, `coordinator exited: ${stderr}`);
      await delay(10);
    }
    throw new Error(`Timed out: ${label}, ${stderr}`);
  }
  function channel() {
    const socket = createConnection(socketPath);
    sockets.push(socket);
    const lines = createInterface({ input: socket });
    return async (message) => {
      const reply = once(lines, 'line');
      socket.write(JSON.stringify(message) + '\n');
      return JSON.parse(
        (
          await Promise.race([
            reply,
            delay(3000).then(() => {
              throw new Error('ACK timeout');
            }),
          ])
        )[0],
      );
    };
  }
  try {
    await waitFor(() => existsSync(socketPath), 'socket startup');
    assert.equal(statSync(socketPath).mode & 0o777, 0o600);
    const common = {
      workspaceId,
      surfaceId: 'surface-pack',
      sessionId: 'session-pack',
      runtimeId: 'runtime-pack',
      pid: process.pid,
      processStartedAt: Date.now() - process.uptime() * 1000,
      connectionId: 'connection-pack',
    };
    const lifecycle = channel();
    const now = Date.now();
    const lifecycleMessage = {
      ...common,
      protocol: 'pi-junction.lifecycle.v1',
      kind: 'snapshot',
      ownerGeneration: null,
      revision: 0,
      sentAt: now,
      state: 'thinking',
      toolName: null,
      transitionAt: now,
      lastEventAt: now,
      compactionAt: null,
    };
    const lifecycleAck = await lifecycle(lifecycleMessage);
    assert.equal(lifecycleAck.acceptedGeneration, 1);
    await waitFor(
      () => existsSync(commandLog) && readFileSync(commandLog, 'utf8').includes('set-status'),
      'status publication',
    );
    assert.equal(JSON.parse(readFileSync(ledgerPath)).owners.length, 1);
    assert.equal(statSync(ledgerPath).mode & 0o777, 0o600);
    const lifecycleCommands = readFileSync(commandLog, 'utf8');
    const presentation = channel();
    const producer = { key: 'pack', label: 'Packed consumer' };
    const producerMessage = {
      ...common,
      protocol: 'pi-junction.presentation.v1',
      kind: 'snapshot',
      sourceGeneration: null,
      revision: 0,
      views: [
        {
          producer,
          items: [{ key: 'item', title: 'Native runtime', rows: [{ value: 'Running' }] }],
        },
      ],
    };
    assert.deepEqual(await presentation(producerMessage), {
      ...common,
      protocol: producerMessage.protocol,
      kind: 'ack',
      acceptedGeneration: 1,
      acceptedRevision: 0,
      acceptedKind: 'snapshot',
    });
    const replacement = await presentation({
      ...producerMessage,
      sourceGeneration: 1,
      revision: 1,
      views: [
        { producer, items: [{ key: 'replacement', title: 'Replacement snapshot', rows: [] }] },
      ],
    });
    assert.equal(replacement.acceptedGeneration, 1);
    assert.equal(replacement.acceptedRevision, 1);
    assert.equal(replacement.acceptedKind, 'snapshot');
    await delay(100);
    assert.equal(
      readFileSync(commandLog, 'utf8'),
      lifecycleCommands,
      'Producer updates must not emit cmux commands',
    );
    const goodbye = {
      ...common,
      protocol: 'pi-junction.lifecycle.v1',
      kind: 'goodbye',
      ownerGeneration: 1,
      revision: 1,
      sentAt: Date.now(),
    };
    assert.equal((await lifecycle(goodbye)).acceptedKind, 'goodbye');
    // The producer source keeps the coordinator alive after lifecycle departure.
    const withdrawal = await presentation({
      ...producerMessage,
      sourceGeneration: 1,
      revision: 2,
      views: [],
    });
    assert.equal(withdrawal.acceptedGeneration, 1);
    assert.equal(withdrawal.acceptedRevision, 2);
    assert.equal(withdrawal.acceptedKind, 'snapshot');
    const { views: _views, ...producerGoodbye } = producerMessage;
    const producerGoodbyeAck = await presentation({
      ...producerGoodbye,
      kind: 'goodbye',
      sourceGeneration: 1,
      revision: 3,
    });
    assert.equal(producerGoodbyeAck.acceptedGeneration, 1);
    assert.equal(producerGoodbyeAck.acceptedRevision, 3);
    assert.equal(producerGoodbyeAck.acceptedKind, 'goodbye');
    const [code, signal] = await Promise.race([
      exited,
      delay(12000).then(() => {
        throw new Error('shutdown timeout');
      }),
    ]);
    assert.equal(code, 0, stderr);
    assert.equal(signal, null);
    assert.equal(existsSync(socketPath), false);
    const ledger = JSON.parse(readFileSync(ledgerPath));
    assert.equal(ledger.owners.length, 0);
    assert.equal(ledger.applied.state, null);
    const commands = readFileSync(commandLog, 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(commands.some((args) => args[2] === 'clear-status'));
    assert.ok(
      commands.every(
        (args) => ['set-status', 'clear-status'].includes(args[2]) && args[3] === 'pi-junction',
      ),
      `Unexpected cmux commands: ${JSON.stringify(commands)}`,
    );
    console.log(
      `Native ${await packageVersion()} socket, lifecycle, producer ACKs, persistence and cleanup passed.`,
    );
  } finally {
    sockets.forEach((socket) => socket.destroy());
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  await runtimeSmoke();
