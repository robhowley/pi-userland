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
  const descriptionPath = join(directory, 'description.json');
  const commandLog = join(directory, 'commands.jsonl');
  const cmux = join(directory, 'cmux');
  const workspaceId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const windowId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  writeFileSync(descriptionPath, 'null');
  writeFileSync(
    cmux,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(commandLog)}, JSON.stringify(args)+'\\n');
if (args.includes('list')) console.log(JSON.stringify({window_id:${JSON.stringify(windowId)},workspaces:[{id:${JSON.stringify(workspaceId)},description:JSON.parse(fs.readFileSync(${JSON.stringify(descriptionPath)},'utf8'))}]}));
if (args.includes('set-description')) fs.writeFileSync(${JSON.stringify(descriptionPath)},JSON.stringify(args[args.indexOf('--description')+1]));
if (args.includes('clear-description')) fs.writeFileSync(${JSON.stringify(descriptionPath)},'null');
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
      '--description-reservation',
      JSON.stringify({
        socketPath: join(directory, 'fake-cmux.sock'),
        windowId,
        workspaceId,
      }),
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
    const presentation = channel();
    const presentationAck = await presentation({
      ...common,
      protocol: 'pi-junction.presentation.v1',
      kind: 'snapshot',
      sourceGeneration: null,
      revision: 0,
      views: [
        {
          producer: { key: 'pack', label: 'Packed consumer' },
          items: [{ key: 'item', title: 'Native runtime', rows: [{ value: 'Passed' }] }],
        },
      ],
    });
    assert.equal(presentationAck.acceptedGeneration, 1);
    await waitFor(
      () => JSON.parse(readFileSync(descriptionPath))?.startsWith('J2\u001f'),
      'presentation publication',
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
    // Presentation alone keeps the shared coordinator alive.
    assert.equal(
      (
        await presentation({
          ...common,
          protocol: 'pi-junction.presentation.v1',
          kind: 'snapshot',
          sourceGeneration: 1,
          revision: 1,
          views: [],
        })
      ).acceptedRevision,
      1,
    );
    assert.equal(
      (
        await presentation({
          ...common,
          protocol: 'pi-junction.presentation.v1',
          kind: 'goodbye',
          sourceGeneration: 1,
          revision: 2,
        })
      ).acceptedKind,
      'goodbye',
    );
    const [code, signal] = await Promise.race([
      exited,
      delay(12000).then(() => {
        throw new Error('shutdown timeout');
      }),
    ]);
    assert.equal(code, 0, stderr);
    assert.equal(signal, null);
    assert.equal(existsSync(socketPath), false);
    assert.equal(JSON.parse(readFileSync(descriptionPath)), null);
    const ledger = JSON.parse(readFileSync(ledgerPath));
    assert.equal(ledger.owners.length, 0);
    assert.equal(ledger.applied.state, null);
    assert.ok(readFileSync(commandLog, 'utf8').includes('clear-status'));
    console.log(
      `Native ${await packageVersion()} socket, lifecycle, presentation, persistence and cleanup passed.`,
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
