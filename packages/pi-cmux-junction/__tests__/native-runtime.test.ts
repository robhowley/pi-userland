import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import {
  LifecycleClient,
  type LifecycleClientOptions,
} from '../extensions/cmux-junction/lifecycle-client.js';
import { attachPresentationClient } from '../extensions/cmux-junction/presentation-client.js';
import { createStatusStore } from '../extensions/cmux-junction/producer-view.js';
import { resolveNativeCoordinator } from '../extensions/cmux-junction/native-coordinator.js';

it('both Pi clients share the native socket and presentation retains its lifetime after status leaves', async () => {
  const coordinator = resolveNativeCoordinator();
  if (!coordinator.ok) throw new Error(coordinator.message);
  const directory = await mkdtemp('/tmp/junction-clients-');
  const cmux = join(directory, 'cmux');
  const log = join(directory, 'commands.log');
  await writeFile(cmux, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\nprintf 'OK\\n'\n`, {
    mode: 0o700,
  });
  const paths = {
    directory: join(directory, 'private'),
    lockPath: join(directory, 'private/coordinator.lock'),
    socketPath: join(directory, 'private/coordinator.sock'),
    ledgerPath: join(directory, 'private/ledger.json'),
  };
  const children: ChildProcess[] = [];
  const exits: Promise<unknown>[] = [];
  const launch: NonNullable<LifecycleClientOptions['spawn']> = (file, args, options) => {
    const child = spawn(file, [...args], options);
    children.push(child);
    exits.push(once(child, 'exit'));
    return child;
  };
  const shared = {
    target: {
      socketPath: join(directory, 'fake-cmux.sock'),
      workspaceId: 'workspace-clients',
      surfaceId: 'surface-clients',
    },
    coordinatorPath: coordinator.path,
    env: {
      ...process.env,
      CMUX_BUNDLED_CLI_PATH: cmux,
      CMUX_SOCKET_PASSWORD: 'junction-fixture-password',
      CMUX_SOCKET_CAPABILITY: '',
      CMUX_AUTOMATION_RULE_ID: '',
      CMUX_AUTOMATION_CHAIN: '',
    },
    createPaths: () => paths,
    spawn: launch,
  };
  const owner = {
    sessionId: 'session-clients',
    runtimeId: 'runtime-clients',
    pid: process.pid,
    processStartedAt: Date.now() - process.uptime() * 1000,
  };
  const lifecycle = new LifecycleClient({ ...shared, owner });
  const now = Date.now();
  const snapshot = {
    state: 'thinking' as const,
    toolName: null,
    transitionAt: now,
    lastEventAt: now,
    compaction: null,
  };
  let presentation: ReturnType<typeof attachPresentationClient> | undefined;
  try {
    expect(await lifecycle.start(snapshot)).toBe(true);
    const store = createStatusStore();
    store.accept({
      producer: 'native-test',
      statuses: [{ key: 'item', value: 'Shared transport' }],
    });
    presentation = attachPresentationClient(store, { ...shared, source: owner });
    await vi.waitFor(() => expect(presentation!.diagnostics().generation).toBe(1));
    await vi.waitFor(async () => expect(await readFile(log, 'utf8')).toContain('Shared transport'));
    expect(children).toHaveLength(1);
    expect(JSON.parse(await readFile(paths.ledgerPath, 'utf8')).owners).toHaveLength(1);
    expect(await lifecycle.goodbye()).toBe(true);
    // Wait beyond lifecycle's final-clear grace. Presentation still owns a source.
    await delay(5500);
    expect(children[0]!.exitCode).toBeNull();
    expect(presentation.diagnostics().connected).toBe(true);
    expect(await presentation.goodbye()).toBe(true);
    await Promise.race([
      Promise.all(exits),
      delay(4000).then(() => {
        throw new Error('native shutdown timeout');
      }),
    ]);
    expect(children[0]!.exitCode).toBe(0);
    await expect(readFile(paths.socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const commands = await readFile(log, 'utf8');
    expect(commands).toContain('set-status');
    expect(commands).toContain('Thinking');
    expect(commands).toContain('clear-status');
    expect(commands).toMatch(/pi-junction-producer-v1-[a-f0-9]{64}/);
    expect(commands).toContain('Shared transport');
    expect(commands).not.toContain('description');
  } finally {
    await lifecycle.goodbye();
    await presentation?.goodbye();
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.all(exits);
    await rm(directory, { recursive: true, force: true });
  }
}, 20000);
