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
import { createConnection, createServer } from 'node:net';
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
  // Short disposable paths fit macOS's Unix socket pathname limit. Never use live cmux.
  const directory = mkdtempSync('/tmp/junction-native-');
  const socketPath = join(directory, 'runtime.sock');
  const nativeSocketPath = join(directory, 'fake-cmux.sock');
  const ledgerPath = join(directory, 'ledger.json');
  const commandLog = join(directory, 'commands.jsonl');
  const cmux = join(directory, 'cmux');
  const workspaceId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const ownedKey = /^pi-junction-producer-v1-[a-f0-9]{64}$/;
  const notifications = [];
  const unexpected = [];
  const peerSockets = new Set();
  // Observe one-shot native requests, not cmux rpc invocations (which can retry).
  // This fake proves payload routing/effects, not native authorization or rendering.
  const peer = createServer((socket) => {
    peerSockets.add(socket);
    socket.on('close', () => peerSockets.delete(socket));
    let buffer = '';
    let authenticated = false;
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          if (!authenticated) {
            assert.equal(line, 'auth junction-fixture-password');
            authenticated = true;
            socket.write('OK\n');
            continue;
          }
          const request = JSON.parse(line);
          assert.equal(request.method, 'notification.create');
          assert.equal(typeof request.id, 'string');
          assert.ok(request.id.length > 0);
          notifications.push(request);
          socket.write(
            JSON.stringify(
              request.params.title === 'No retry'
                ? {
                    id: request.id,
                    ok: false,
                    error: {
                      code: 'overloaded',
                      message: 'fixture rejection',
                      data: { retry_after_ms: 1 },
                    },
                  }
                : {
                    id: request.id,
                    ok: true,
                    result: {
                      workspace_id: request.params.workspace_id,
                      surface_id: request.params.surface_id,
                      id: null,
                    },
                  },
            ) + '\n',
          );
        } catch {
          unexpected.push(line);
          socket.end('ERROR unexpected request\n');
        }
      }
    });
  });
  writeFileSync(
    cmux,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== '--socket' || args[1] !== ${JSON.stringify(nativeSocketPath)} ||
    !['set-status', 'clear-status'].includes(args[2]) ||
    !(args[3] === 'pi-junction' || /^pi-junction-producer-v1-[a-f0-9]{64}$/.test(args[3]))) {
  throw new Error('Only isolated, owned status commands are allowed: ' + JSON.stringify(args));
}
fs.appendFileSync(${JSON.stringify(commandLog)}, JSON.stringify(args)+'\\n');
process.stdout.write('OK\\n');
`,
    { mode: 0o755 },
  );
  const binary = join(packageRoot, 'native/bin', nativeTargets[hostTarget()].directory, binaryName);
  let child;
  let exited;
  let stderr = '';
  const sockets = [];
  async function waitFor(predicate, label) {
    for (let i = 0; i < 1000; i++) {
      if (predicate()) return;
      assert.equal(child.exitCode, null, `coordinator exited: ${stderr}`);
      await delay(10);
    }
    throw new Error(`Timed out: ${label}, ${stderr}`);
  }
  function commands() {
    return existsSync(commandLog)
      ? readFileSync(commandLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
      : [];
  }
  function producerSets() {
    return commands().filter((args) => args[2] === 'set-status' && ownedKey.test(args[3]));
  }
  function wasCleared(key) {
    return commands().some((args) => args[2] === 'clear-status' && args[3] === key);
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
  function options(args) {
    assert.equal((args.length - 5) % 2, 0);
    return Object.fromEntries(
      Array.from({ length: (args.length - 5) / 2 }, (_, i) => [args[5 + i * 2], args[6 + i * 2]]),
    );
  }
  try {
    await new Promise((resolve, reject) => {
      peer.once('error', reject);
      peer.listen(nativeSocketPath, resolve);
    });
    assert.equal(
      execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim(),
      `pi-junction-coordinator ${await packageVersion()}`,
    );
    child = spawn(
      binary,
      [
        '--lock',
        join(directory, 'coordinator.lock'),
        '--listen',
        socketPath,
        '--ledger',
        ledgerPath,
        '--cmux-socket',
        nativeSocketPath,
        '--workspace',
        workspaceId,
      ],
      {
        env: {
          ...process.env,
          CMUX_BUNDLED_CLI_PATH: cmux,
          CMUX_SOCKET_PATH: nativeSocketPath,
          CMUX_WORKSPACE_ID: workspaceId,
          CMUX_SOCKET_PASSWORD: 'junction-fixture-password',
          CMUX_SOCKET_CAPABILITY: '',
          CMUX_AUTOMATION_RULE_ID: '',
          CMUX_AUTOMATION_CHAIN: '',
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    exited = once(child, 'exit');
    child.stderr.setEncoding('utf8').on('data', (text) => {
      stderr += text;
    });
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
    assert.equal((await lifecycle(lifecycleMessage)).acceptedGeneration, 1);
    await waitFor(
      () => commands().some((args) => args[2] === 'set-status'),
      'lifecycle publication',
    );
    assert.equal(JSON.parse(readFileSync(ledgerPath)).owners.length, 1);
    assert.equal(statSync(ledgerPath).mode & 0o777, 0o600);
    const presentation = channel();
    const maximumText = '😀'.repeat(256);
    assert.equal(Buffer.byteLength(maximumText, 'utf8'), 1024);
    const richText = '✅ [Native runtime](https://example.com/tests)';
    const richStyle = {
      icon: 'sf:checkmark.circle',
      color: '#12abEF',
      priority: -7,
      format: 'markdown',
      url: 'http://example.com/whole',
    };
    const producerMessage = {
      ...common,
      protocol: 'pi-junction.presentation.v2',
      kind: 'snapshot',
      sourceGeneration: null,
      revision: 0,
      snapshots: [
        { producer: 'maximum', statuses: [{ key: 'maximum', value: maximumText }] },
        { producer: 'pack', statuses: [{ key: 'item', value: richText, ...richStyle }] },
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
    await waitFor(() => producerSets().length === 2, 'all status entries');
    const initialSets = producerSets();
    assert.deepEqual(initialSets.map((args) => args[4]).sort(), [richText, maximumText].sort());
    assert.equal(new Set(initialSets.map((args) => args[3])).size, 2);
    const richKey = initialSets.find((args) => args[4] === richText)[3];
    assert.deepEqual(options(initialSets.find((args) => args[4] === richText)), {
      '--workspace': workspaceId,
      '--icon': richStyle.icon,
      '--color': richStyle.color,
      '--priority': '-7',
      '--format': 'markdown',
      '--url': richStyle.url,
    });
    assert.deepEqual(options(initialSets.find((args) => args[4] === maximumText)), {
      '--workspace': workspaceId,
      '--priority': '0',
      '--format': 'plain',
    });
    assert.equal(notifications.length, 0); // Status changes never infer notifications.
    // Same key and text, style-only change must reset the old presentation.
    assert.equal(
      (
        await presentation({
          ...producerMessage,
          sourceGeneration: 1,
          revision: 1,
          snapshots: [{ producer: 'pack', statuses: [{ key: 'item', value: richText }] }],
        })
      ).acceptedRevision,
      1,
    );
    await waitFor(
      () =>
        producerSets().some(
          (args) => args[3] === richKey && options(args)['--format'] === 'plain',
        ) && initialSets.filter((args) => args[3] !== richKey).every((args) => wasCleared(args[3])),
      'style reset and removed-key clearing',
    );
    assert.deepEqual(
      options(
        producerSets().find((args) => args[3] === richKey && options(args)['--format'] === 'plain'),
      ),
      {
        '--workspace': workspaceId,
        '--priority': '0',
        '--format': 'plain',
      },
    );
    const { snapshots: _snapshots, ...source } = producerMessage;
    const effects = {
      desktop: false,
      sound: true,
      record: false,
      markUnread: true,
      reorderWorkspace: false,
      paneFlash: true,
      command: false,
    };
    assert.equal(
      (
        await presentation({
          ...source,
          kind: 'notify',
          sourceGeneration: 1,
          revision: 2,
          notification: {
            producer: 'pack',
            title: 'Packed notification',
            subtitle: 'Native runtime',
            body: 'Unit\tPassed\r\nIntegration\tPassed',
            effects,
          },
        })
      ).acceptedKind,
      'notify',
    );
    await waitFor(() => notifications.length === 1, 'notification with effects');
    assert.deepEqual(notifications[0].params, {
      workspace_id: workspaceId,
      surface_id: common.surfaceId,
      title: 'Packed notification',
      subtitle: 'Native runtime',
      body: 'Unit\tPassed\r\nIntegration\tPassed',
      effects,
    });
    const otherPresentation = channel();
    const otherSource = {
      ...source,
      surfaceId: 'surface-other',
      sessionId: 'session-other',
      runtimeId: 'runtime-other',
      connectionId: 'connection-other',
    };
    const otherAck = await otherPresentation({ ...otherSource, snapshots: [] });
    assert.equal(otherAck.acceptedKind, 'snapshot');
    assert.equal(
      (
        await otherPresentation({
          ...otherSource,
          kind: 'notify',
          sourceGeneration: otherAck.acceptedGeneration,
          revision: 1,
          notification: { producer: 'pack', title: 'Title only' },
        })
      ).acceptedKind,
      'notify',
    );
    await waitFor(() => notifications.length === 2, 'notification-only source');
    assert.deepEqual(notifications[1].params, {
      workspace_id: workspaceId,
      surface_id: otherSource.surfaceId,
      title: 'Title only',
    });
    assert.equal(
      (
        await presentation({
          ...source,
          kind: 'notify',
          sourceGeneration: 1,
          revision: 3,
          notification: { producer: 'pack', title: 'No retry' },
        })
      ).acceptedKind,
      'notify',
    );
    await waitFor(() => notifications.length === 3, 'native overload rejection');
    await delay(200);
    assert.equal(notifications.filter((request) => request.params.title === 'No retry').length, 1);
    const replacementText = 'Replacement snapshot';
    assert.equal(
      (
        await presentation({
          ...producerMessage,
          sourceGeneration: 1,
          revision: 4,
          snapshots: [
            { producer: 'pack', statuses: [{ key: 'replacement', value: replacementText }] },
          ],
        })
      ).acceptedRevision,
      4,
    );
    await waitFor(
      () => wasCleared(richKey) && producerSets().some((args) => args[4] === replacementText),
      'replacement after rejected notification',
    );
    const replacementKey = producerSets().find((args) => args[4] === replacementText)[3];
    assert.equal(
      (
        await lifecycle({
          ...common,
          protocol: 'pi-junction.lifecycle.v1',
          kind: 'goodbye',
          ownerGeneration: 1,
          revision: 1,
          sentAt: Date.now(),
        })
      ).acceptedKind,
      'goodbye',
    );
    // Presentation keeps the coordinator alive after lifecycle departure.
    assert.equal(
      (await presentation({ ...producerMessage, sourceGeneration: 1, revision: 5, snapshots: [] }))
        .acceptedKind,
      'snapshot',
    );
    await waitFor(() => wasCleared(replacementKey), 'producer withdrawal');
    assert.equal(
      (
        await otherPresentation({
          ...otherSource,
          kind: 'goodbye',
          sourceGeneration: otherAck.acceptedGeneration,
          revision: 2,
        })
      ).acceptedKind,
      'goodbye',
    );
    const producerGoodbyeAck = await presentation({
      ...source,
      kind: 'goodbye',
      sourceGeneration: 1,
      revision: 6,
    });
    assert.equal(producerGoodbyeAck.acceptedGeneration, 1);
    assert.equal(producerGoodbyeAck.acceptedRevision, 6);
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
    const allCommands = commands();
    assert.ok(allCommands.some((args) => args[2] === 'clear-status' && args[3] === 'pi-junction'));
    assert.ok(
      allCommands.every(
        (args) =>
          args[0] === '--socket' &&
          args[1] === nativeSocketPath &&
          ['set-status', 'clear-status'].includes(args[2]) &&
          (args[3] === 'pi-junction' || ownedKey.test(args[3])),
      ),
      `Unexpected cmux commands: ${JSON.stringify(allCommands)}`,
    );
    assert.equal(notifications.length, 3);
    assert.deepEqual(unexpected, []);
    console.log(
      `Native ${await packageVersion()} packed v2 snapshots, status replacement/reset, notification routing/effects/omission/single-attempt rejection, persistence and cleanup passed against fake boundaries.`,
    );
  } finally {
    sockets.forEach((socket) => socket.destroy());
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
    peerSockets.forEach((socket) => socket.destroy());
    if (peer.listening) await new Promise((resolve) => peer.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  await runtimeSmoke();
