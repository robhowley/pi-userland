import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
import {
  createMergeReadyJunctionUpdate,
  createMergeReadyJunctionWithdrawal,
  emitMergeReadyJunctionUpdate,
} from '../../pi-merge-ready/extensions/merge-ready/junction.js';
import { updateStatusIndicator } from '../../pi-session-hygiene/extensions/session-hygiene/helpers.js';

const producerKey = /^pi-junction-producer-v1-[a-f0-9]{64}$/;

it.each([false, true])(
  'real Merge Ready and Hygiene events publish and clear through Junction (disableStatus=%s)',
  async (disableStatus) => {
    const coordinator = resolveNativeCoordinator();
    if (!coordinator.ok) throw new Error(coordinator.message);
    const directory = await mkdtemp('/tmp/junction-events-');
    const cmux = join(directory, 'cmux');
    const log = join(directory, 'commands.jsonl');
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
      CMUX_SOCKET_PATH: join(directory, 'fake.sock'),
      CMUX_WORKSPACE_ID: 'workspace-events',
      CMUX_SURFACE_ID: 'surface-events',
    };
    const isolated = { createPaths: () => paths, spawn: launch };
    const presentations: PresentationClient[] = [];
    const register = lifecycle.registerJunctionLifecycle;
    // Use the existing dependency seams only to isolate paths, target resolution and config.
    // The index listener, store, both clients and the native process remain real.
    let runtime = 0;
    const wiring = vi
      .spyOn(lifecycle, 'registerJunctionLifecycle')
      .mockImplementation((pi, dependencies) =>
        register(pi, {
          ...dependencies,
          env,
          coordinatorPath: coordinator.path,
          runtimeId: () => `runtime-events-${++runtime}`,
          observeProcessStart: async () => Date.now() - process.uptime() * 1000,
          resolveTarget: async (_cwd, target) => ({ ok: true, ...target }),
          loadConfig: () => ({ disableStatus }),
          createClient: (options) => new LifecycleClient({ ...options, ...isolated }),
          attachPresentation: (store, options) => {
            const client = attachPresentationClient(store, { ...options, ...isolated });
            presentations.push(client);
            return client;
          },
        }),
      );
    type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
    const sessions: Array<{
      bus: EventEmitter;
      handlers: Map<string, Handler>;
      ctx: ExtensionContext;
    }> = [];
    async function startSession(id: string) {
      const bus = new EventEmitter();
      const handlers = new Map<string, Handler>();
      const ctx = {
        cwd: directory,
        mode: 'tui',
        hasUI: true,
        isProjectTrusted: () => true,
        sessionManager: { getSessionId: () => id },
        isIdle: () => true,
        ui: { notify: vi.fn(), setStatus: vi.fn() },
      } as unknown as ExtensionContext;
      const pi = {
        events: {
          on: (event: string, handler: (value: unknown) => void) => {
            bus.on(event, handler);
            return () => bus.off(event, handler);
          },
        },
        on: (event: string, handler: Handler) => handlers.set(event, handler),
        registerCommand: vi.fn(),
      } as unknown as ExtensionAPI;
      cmuxJunction(pi);
      const session = { bus, handlers, ctx };
      sessions.push(session);
      await handlers.get('session_start')?.({}, ctx);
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
    const mergeUpdate = (status: string) =>
      createMergeReadyJunctionUpdate(
        {
          target: { mode: 'current_branch', branch: 'feature' },
          pr: null,
          openItems: [],
        },
        status,
      );
    try {
      const first = await startSession('session-first');
      emitMergeReadyJunctionUpdate(first.bus, mergeUpdate('Ready'));
      // Hygiene still declares the older Pi UI type; it uses the same setStatus method.
      const hygieneContext = first.ctx as unknown as Parameters<typeof updateStatusIndicator>[1];
      updateStatusIndicator(
        'yellow',
        hygieneContext,
        { inputTokens: 25, cacheReadTokens: 75 },
        first.bus,
      );
      await vi.waitFor(
        async () => {
          expect(
            sets(await commands())
              .map((args) => args[4])
              .sort(),
          ).toEqual(
            [
              'Merge Ready: feature: Ready',
              'Session Hygiene: Cache rate 75%',
              'Session Hygiene: 🟡 ctx watch',
            ].sort(),
          );
        },
        { timeout: 5000 },
      );
      const initial = sets(await commands());
      expect(new Set(initial.map((args) => args[3])).size).toBe(3);
      // No inferred icons/color, row summaries or descriptions at the CLI boundary.
      for (const args of initial)
        expect(args.slice(5)).toEqual(['--workspace', 'workspace-events']);
      const mergeKey = initial.find((args) => args[4] === 'Merge Ready: feature: Ready')![3]!;
      const cacheKey = initial.find((args) => args[4] === 'Session Hygiene: Cache rate 75%')![3]!;
      const healthKey = initial.find((args) => args[4] === 'Session Hygiene: 🟡 ctx watch')![3]!;

      // A second source with identical producer/item keys must not replace the first.
      const second = await startSession('session-second');
      emitMergeReadyJunctionUpdate(second.bus, mergeUpdate('Blocked'));
      await vi.waitFor(
        async () =>
          expect(
            sets(await commands()).some(
              (args) => args[4] === 'Merge Ready: feature: Blocked' && args[3] !== mergeKey,
            ),
          ).toBe(true),
        { timeout: 5000 },
      );
      const secondKey = sets(await commands()).find(
        (args) => args[4] === 'Merge Ready: feature: Blocked',
      )![3]!;
      // Concurrent client startup may launch a lock contender; only one coordinator survives.
      await vi.waitFor(() =>
        expect(children.filter((child) => child.exitCode === null)).toHaveLength(1),
      );

      emitMergeReadyJunctionUpdate(first.bus, mergeUpdate('Checking'));
      // Invalid explicit title cannot replace previously accepted Merge Ready state.
      first.bus.emit('pi-cmux-junction:update', {
        producer: { key: 'pi-merge-ready', label: 'Merge Ready' },
        items: [{ key: 'current-branch', title: '', status: 'Invalid' }],
      });
      updateStatusIndicator(
        'green',
        hygieneContext,
        { inputTokens: 0, cacheReadTokens: 0 },
        first.bus,
      );
      await vi.waitFor(
        async () => {
          const all = await commands();
          expect(
            all.some(
              (args) =>
                args[2] === 'set-status' &&
                args[3] === mergeKey &&
                args[4] === 'Merge Ready: feature: Checking',
            ),
          ).toBe(true);
          expect(all.some((args) => args[2] === 'clear-status' && args[3] === cacheKey)).toBe(true);
          expect(
            all.some(
              (args) =>
                args[2] === 'set-status' &&
                args[3] === healthKey &&
                args[4] === 'Session Hygiene: 🟢 ctx ok',
            ),
          ).toBe(true);
        },
        { timeout: 5000 },
      );
      emitMergeReadyJunctionUpdate(first.bus, createMergeReadyJunctionWithdrawal());
      await vi.waitFor(
        async () =>
          expect(
            (await commands()).some((args) => args[2] === 'clear-status' && args[3] === mergeKey),
          ).toBe(true),
        { timeout: 5000 },
      );
      expect(
        (await commands()).some((args) => args[2] === 'clear-status' && args[3] === secondKey),
      ).toBe(false);
      expect((await commands()).some((args) => args[3] === 'pi-junction')).toBe(!disableStatus);
      expect((await commands()).flat().some((arg) => arg.includes('Invalid'))).toBe(false);
      expect(presentations.map((client) => client.diagnostics().generation)).toEqual([1, 2]);

      for (const session of sessions)
        await session.handlers.get('session_shutdown')?.({}, session.ctx);
      await Promise.race([
        Promise.all(exits),
        delay(12000).then(() => {
          throw new Error('native cleanup timeout');
        }),
      ]);
      expect(children.every((child) => child.exitCode === 0)).toBe(true);
      const all = await commands();
      for (const key of [mergeKey, cacheKey, healthKey, secondKey]) {
        expect(all.filter((args) => args[3] === key).at(-1)?.[2]).toBe('clear-status');
      }
      expect(
        all.every(
          (args) =>
            ['set-status', 'clear-status'].includes(args[2]!) &&
            (args[3] === 'pi-junction' || producerKey.test(args[3]!)),
        ),
      ).toBe(true);
    } finally {
      for (const session of sessions)
        await session.handlers.get('session_shutdown')?.({}, session.ctx);
      wiring.mockRestore();
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.all(exits);
      await rm(directory, { recursive: true, force: true });
    }
  },
  30000,
);
