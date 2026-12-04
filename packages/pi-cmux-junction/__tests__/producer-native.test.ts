import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import cmuxJunction from '../extensions/cmux-junction/index.js';
import * as lifecycle from '../extensions/cmux-junction/lifecycle.js';
import {
  LifecycleClient,
  type LifecycleClientOptions,
} from '../extensions/cmux-junction/lifecycle-client.js';
import {
  attachPresentationClient,
  type PresentationClient,
} from '../extensions/cmux-junction/presentation-client.js';
import { resolveNativeCoordinator } from '../extensions/cmux-junction/native-coordinator.js';

const producerKey = /^pi-junction-producer-v1-[a-f0-9]{64}$/;

function options(args: string[]) {
  const pairs = args.slice(5);
  expect(pairs.length % 2, 'status options must be paired').toBe(0);
  return Object.fromEntries(
    Array.from({ length: pairs.length / 2 }, (_, index) => [
      pairs[index * 2],
      pairs[index * 2 + 1],
    ]),
  );
}

it.each([false, true])(
  'raw public producers publish exact text, isolate sources and route FIFO notifications (disableStatus=%s)',
  async (disableStatus) => {
    const coordinator = resolveNativeCoordinator();
    if (!coordinator.ok) throw new Error(coordinator.message);
    const directory = await mkdtemp('/tmp/junction-events-');
    const cmux = join(directory, 'cmux');
    const log = join(directory, 'commands.jsonl');
    // Status argv assertions deliberately do not claim native parser round-trip fidelity.
    // A lossless status transport change must adapt this fake, not weaken exact text checks.
    await writeFile(
      cmux,
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (!['set-status', 'clear-status'].includes(args[2]) ||
    !(args[3] === 'pi-junction' || /^pi-junction-producer-v1-[a-f0-9]{64}$/.test(args[3]))) {
  throw new Error('Unexpected command: ' + JSON.stringify(args));
}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
process.stdout.write('OK\\n');
`,
      { mode: 0o700 },
    );
    const socketPath = join(directory, 'fake.sock');
    const nativeRequests: any[] = [];
    const unexpected: string[] = [];
    const sockets = new Set<Socket>();
    const pendingReplies: Array<() => void> = [];
    let holdNotifications = true;
    // Notifications must use a one-shot v2 write, not cmux rpc's hidden retry loop.
    const peer = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      let buffer = '';
      let authenticated = false;
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          try {
            if (!authenticated) {
              if (line !== 'auth junction-fixture-password')
                throw new Error('expected fixture auth');
              authenticated = true;
              socket.write('OK\n');
              continue;
            }
            const request = JSON.parse(line);
            if (request.method !== 'notification.create') throw new Error('unexpected method');
            if (typeof request.id !== 'string' || request.id.length === 0)
              throw new Error('expected nonempty string request ID');
            nativeRequests.push(request);
            if (request.params.title === 'No retry') {
              socket.write(
                JSON.stringify({
                  id: request.id,
                  ok: false,
                  error: {
                    code: 'overloaded',
                    message: 'fake admission rejection',
                    data: { retry_after_ms: 1 },
                  },
                }) + '\n',
              );
              continue;
            }
            const reply = () =>
              socket.write(
                JSON.stringify({
                  id: request.id,
                  ok: true,
                  result: {
                    workspace_id: request.params.workspace_id,
                    surface_id: request.params.surface_id,
                    id: null,
                  },
                }) + '\n',
              );
            if (holdNotifications) pendingReplies.push(reply);
            else reply();
          } catch {
            unexpected.push(line);
            socket.end('ERROR unexpected request\n');
          }
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      peer.once('error', reject);
      peer.listen(socketPath, resolve);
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
    const env = {
      ...process.env,
      CMUX_BUNDLED_CLI_PATH: cmux,
      CMUX_SOCKET_PATH: socketPath,
      CMUX_WORKSPACE_ID: 'workspace-events',
      CMUX_SOCKET_PASSWORD: 'junction-fixture-password',
      CMUX_SOCKET_CAPABILITY: '',
      CMUX_AUTOMATION_RULE_ID: '',
      CMUX_AUTOMATION_CHAIN: '',
    };
    const isolated = { createPaths: () => paths, spawn: launch };
    const presentations: PresentationClient[] = [];
    const register = lifecycle.registerJunctionLifecycle;
    let runtime = 0;
    const wiring = vi
      .spyOn(lifecycle, 'registerJunctionLifecycle')
      .mockImplementation((pi, dependencies) => {
        const id = ++runtime;
        return register(pi, {
          ...dependencies,
          env: { ...env, CMUX_SURFACE_ID: `surface-events-${id}` },
          coordinatorPath: coordinator.path,
          runtimeId: () => `runtime-events-${id}`,
          observeProcessStart: async () => Date.now() - process.uptime() * 1000,
          resolveTarget: async (_cwd, target) => ({ ok: true, ...target }),
          loadConfig: () => ({ disableStatus }),
          createClient: (options) => new LifecycleClient({ ...options, ...isolated }),
          attachPresentation: (store, options) => {
            const client = attachPresentationClient(store, { ...options, ...isolated });
            presentations.push(client);
            return client;
          },
        });
      });
    type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
    const sessions: Array<{
      bus: EventEmitter;
      handlers: Map<string, Handler[]>;
      ctx: ExtensionContext;
    }> = [];
    async function startSession(id: string) {
      const bus = new EventEmitter();
      const handlers = new Map<string, Handler[]>();
      const ctx = {
        cwd: directory,
        mode: 'tui',
        hasUI: true,
        isProjectTrusted: () => true,
        sessionManager: { getSessionId: () => id },
        isIdle: () => true,
        ui: {
          notify: vi.fn(),
          setStatus: vi.fn(),
          theme: { fg: (_color: string, value: string) => value },
        },
      } as unknown as ExtensionContext;
      const pi = {
        events: {
          on: (event: string, handler: (value: unknown) => void) => {
            bus.on(event, handler);
            return () => bus.off(event, handler);
          },
        },
        on: (event: string, handler: Handler) => {
          const registered = handlers.get(event) ?? [];
          registered.push(handler);
          handlers.set(event, registered);
        },
        registerCommand: vi.fn(),
      } as unknown as ExtensionAPI;
      cmuxJunction(pi);
      const session = { bus, handlers, ctx };
      sessions.push(session);
      expect(bus.listenerCount('pi-cmux-junction:update')).toBe(0);
      for (const handler of handlers.get('session_start') ?? []) await handler({}, ctx);
      return session;
    }
    async function commands(): Promise<string[][]> {
      try {
        return (await readFile(log, 'utf8'))
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    }
    const sets = (all: string[][]) =>
      all.filter((args) => args[2] === 'set-status' && producerKey.test(args[3]!));
    const publish = (bus: EventEmitter, value: string, style = false) =>
      bus.emit('pi-cmux-junction:status', {
        producer: 'checks',
        statuses: [
          {
            key: 'tests',
            value,
            ...(style
              ? {
                  icon: 'sf:checkmark.circle',
                  color: '#12abEF',
                  priority: -7,
                  format: 'markdown',
                  url: 'http://example.com/tests',
                }
              : {}),
          },
        ],
      });
    try {
      const first = await startSession('session-first');
      first.bus.emit('pi-cmux-junction:update', {
        producer: { key: 'old', label: 'Old' },
        items: [{ key: 'old', title: 'OLD API MUST STAY INERT' }],
      });
      publish(first.bus, '✅ [Passed](https://example.com/tests)', true);
      await vi.waitFor(
        async () =>
          expect(
            sets(await commands()).some(
              (args) => args[4] === '✅ [Passed](https://example.com/tests)',
            ),
          ).toBe(true),
        { timeout: 5000 },
      );
      const rich = sets(await commands()).find(
        (args) => args[4] === '✅ [Passed](https://example.com/tests)',
      )!;
      const firstKey = rich[3]!;
      expect(options(rich)).toEqual({
        '--workspace': 'workspace-events',
        '--icon': 'sf:checkmark.circle',
        '--color': '#12abEF',
        '--priority': '-7',
        '--format': 'markdown',
        '--url': 'http://example.com/tests',
      });
      expect(nativeRequests).toEqual([]); // Status changes never infer notifications.

      const second = await startSession('session-second');
      publish(second.bus, 'Blocked');
      await vi.waitFor(
        async () =>
          expect(
            sets(await commands()).some((args) => args[4] === 'Blocked' && args[3] !== firstKey),
          ).toBe(true),
        { timeout: 5000 },
      );
      const secondKey = sets(await commands()).find((args) => args[4] === 'Blocked')![3]!;
      await vi.waitFor(() =>
        expect(children.filter((child) => child.exitCode === null)).toHaveLength(1),
      );
      publish(first.bus, 'Checking', true);
      await vi.waitFor(
        async () =>
          expect(
            sets(await commands()).some(
              (args) => args[3] === firstKey && args[4] === 'Checking' && args.includes('markdown'),
            ),
          ).toBe(true),
        { timeout: 5000 },
      );
      publish(first.bus, 'Checking');
      first.bus.emit('pi-cmux-junction:status', {
        producer: 'checks',
        statuses: [{ key: 'tests', value: '', icon: null }],
      });
      await vi.waitFor(
        async () =>
          expect(
            sets(await commands()).some(
              (args) => args[3] === firstKey && args[4] === 'Checking' && args.includes('plain'),
            ),
          ).toBe(true),
        { timeout: 5000 },
      );
      const plain = sets(await commands()).find(
        (args) => args[3] === firstKey && args[4] === 'Checking' && args.includes('plain'),
      )!;
      expect(options(plain)).toEqual({
        '--workspace': 'workspace-events',
        '--priority': '0',
        '--format': 'plain',
      });
      expect(first.ctx.ui.notify).toHaveBeenCalled();

      // Hold the native completion while later requests are admitted, then prove FIFO.
      first.bus.emit('pi-cmux-junction:notify', {
        producer: 'checks',
        title: 'First',
        body: 'One\tTwo\nThree\r\nFour',
        effects: {
          desktop: false,
          sound: true,
          record: false,
          markUnread: true,
          reorderWorkspace: false,
          paneFlash: true,
          command: false,
        },
      });
      await vi.waitFor(() => expect(nativeRequests).toHaveLength(1));
      const firstNotificationRevision = presentations[0]!.diagnostics().revision;
      first.bus.emit('pi-cmux-junction:notify', { producer: 'checks', title: 'Second' });
      first.bus.emit('pi-cmux-junction:notify', { producer: 'checks', title: 'Third' });
      await vi.waitFor(() =>
        expect(presentations[0]!.diagnostics().revision).toBeGreaterThanOrEqual(
          firstNotificationRevision + 2,
        ),
      );
      expect(nativeRequests).toHaveLength(1);
      holdNotifications = false;
      for (const reply of pendingReplies.splice(0)) reply();
      await vi.waitFor(() => expect(nativeRequests).toHaveLength(3));
      expect(nativeRequests.map((request) => request.params.title)).toEqual([
        'First',
        'Second',
        'Third',
      ]);
      second.bus.emit('pi-cmux-junction:notify', { producer: 'checks', title: 'Other source' });
      await vi.waitFor(() => expect(nativeRequests).toHaveLength(4));
      expect(nativeRequests.map((request) => request.params.surface_id)).toEqual([
        'surface-events-1',
        'surface-events-1',
        'surface-events-1',
        'surface-events-2',
      ]);
      expect(
        nativeRequests.every((request) => request.params.workspace_id === 'workspace-events'),
      ).toBe(true);
      expect(nativeRequests[0].params.effects).toEqual({
        desktop: false,
        sound: true,
        record: false,
        markUnread: true,
        reorderWorkspace: false,
        paneFlash: true,
        command: false,
      });
      expect(nativeRequests[0].params.body).toBe('One\tTwo\nThree\r\nFour');
      expect(nativeRequests[1].params).not.toHaveProperty('effects');
      expect(nativeRequests[1].params).not.toHaveProperty('producer');
      first.bus.emit('pi-cmux-junction:notify', { producer: 'checks', title: 'No retry' });
      first.bus.emit('pi-cmux-junction:notify', { producer: 'checks', title: 'After rejection' });
      await vi.waitFor(() => expect(nativeRequests).toHaveLength(6));
      expect(nativeRequests.slice(4).map((request) => request.params.title)).toEqual([
        'No retry',
        'After rejection',
      ]);
      expect(unexpected).toEqual([]);

      const maximumText = 'é'.repeat(512);
      publish(second.bus, maximumText);
      await vi.waitFor(
        async () =>
          expect(
            sets(await commands()).some((args) => args[3] === secondKey && args[4] === maximumText),
          ).toBe(true),
        { timeout: 5000 },
      );
      expect(Buffer.byteLength(maximumText)).toBe(1024);
      first.bus.emit('pi-cmux-junction:status', { producer: 'checks', statuses: [] });
      await vi.waitFor(
        async () =>
          expect(
            (await commands()).some((args) => args[2] === 'clear-status' && args[3] === firstKey),
          ).toBe(true),
        { timeout: 5000 },
      );
      expect(
        (await commands()).some((args) => args[2] === 'clear-status' && args[3] === secondKey),
      ).toBe(false);
      expect((await commands()).some((args) => args[3] === 'pi-junction')).toBe(!disableStatus);
      expect((await commands()).flat().some((arg) => arg.includes('OLD API'))).toBe(false);
      expect(presentations.map((client) => client.diagnostics().generation)).toEqual([1, 2]);
      for (const session of sessions)
        for (const handler of session.handlers.get('session_shutdown') ?? [])
          await handler({}, session.ctx);
      await Promise.race([
        Promise.all(exits),
        delay(12000).then(() => {
          throw new Error('native cleanup timeout');
        }),
      ]);
      expect(children.every((child) => child.exitCode === 0)).toBe(true);
      const all = await commands();
      for (const key of [firstKey, secondKey])
        expect(all.filter((args) => args[3] === key).at(-1)?.[2]).toBe('clear-status');
      expect(
        all.every(
          (args) =>
            ['set-status', 'clear-status'].includes(args[2]!) &&
            (args[3] === 'pi-junction' || producerKey.test(args[3]!)),
        ),
      ).toBe(true);
      expect(nativeRequests).toHaveLength(6);
      expect(nativeRequests.filter((request) => request.params.title === 'No retry')).toHaveLength(
        1,
      );
    } finally {
      for (const reply of pendingReplies.splice(0)) reply();
      for (const session of sessions)
        for (const handler of session.handlers.get('session_shutdown') ?? [])
          await handler({}, session.ctx);
      wiring.mockRestore();
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.all(exits);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => peer.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
  30000,
);
