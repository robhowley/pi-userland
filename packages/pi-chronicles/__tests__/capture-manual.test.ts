import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChroniclesRuntime, runtimeOptions } from '../extensions/chronicles/capture.js';
import { DaemonClient } from '../extensions/chronicles/daemon-client.js';
import chronicles from '../extensions/chronicles/index.js';
import { NativeClient, nativeBinary } from '../extensions/chronicles/native.js';

const binary = process.env['PI_CHRONICLES_TEST_BIN'] ?? nativeBinary();
const header = (id: string, cwd: string) => ({
  type: 'session',
  version: 3,
  id,
  cwd,
  timestamp: '2026-12-04T00:00:00.000Z',
});
const message = (id: string, content: string) => ({
  type: 'message',
  id,
  parentId: null,
  message: { role: 'user', content },
});
const jsonl = (...rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe.runIf(existsSync(binary))('manual history capture with the real native writer', () => {
  let directory: string;
  let agent: string;
  let project: string;
  let sessions: string;
  let current: string;
  let native: NativeClient;
  let stop: (() => unknown) | undefined;

  function settings(path: string, enabled: boolean) {
    return writeFile(
      join(path, 'settings.json'),
      JSON.stringify({ 'pi-chronicles': { history: { enabled }, memory: { enabled: false } } }),
    );
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'm-'));
    agent = join(directory, 'a');
    project = join(directory, 'p');
    sessions = join(agent, 'sessions');
    current = join(sessions, 'current.jsonl');
    const indexDir = join(directory, 'i');
    await Promise.all([
      mkdir(sessions, { recursive: true }),
      mkdir(join(project, '.pi'), { recursive: true }),
    ]);
    await Promise.all([settings(agent, true), settings(join(project, '.pi'), true)]);
    vi.stubEnv('PI_CODING_AGENT_DIR', agent);
    vi.stubEnv('PI_CHRONICLES_DIR', indexDir);
    vi.stubEnv('PI_CHRONICLES_SESSION_ROOTS', '');
    native = new NativeClient({ indexDir, binary });
    vi.useFakeTimers();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await stop?.();
    stop = undefined;
    await native.close(500);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  function extension() {
    const hooks = new Map<string, (event: object, ctx: ExtensionCommandContext) => unknown>();
    const registerCommand = vi.fn<ExtensionAPI['registerCommand']>();
    const notify = vi.fn();
    const ctx = {
      cwd: project,
      isProjectTrusted: () => true,
      sessionManager: { getSessionFile: () => current },
      ui: { notify },
    } as unknown as ExtensionCommandContext;
    const request = vi
      .spyOn(DaemonClient.prototype, 'request')
      .mockImplementation(native.request.bind(native));
    chronicles({
      on: (event: string, callback: (event: object, ctx: ExtensionCommandContext) => unknown) =>
        hooks.set(event, callback),
      registerCommand,
      registerTool() {},
    } as unknown as ExtensionAPI);
    stop = () => hooks.get('session_shutdown')!({}, ctx);
    return {
      async start() {
        await hooks.get('session_start')!({}, ctx);
        await request.mock.results[0]?.value; // Let the initial guarded backfill finish before adding fixtures.
        request.mockClear();
      },
      command: (action = 'sync') => registerCommand.mock.calls[0]![1].handler(action, ctx),
      hint: () => hooks.get('agent_settled')!({}, ctx),
      request,
      notify,
    };
  }

  async function hits(query: string) {
    return (
      (await native.request('search', { query, filters: { type: 'message' } })) as { total: number }
    ).total;
  }

  it('manually syncs opted-in live history despite invalid curated-only settings', async () => {
    await settings(agent, false);
    const configureProject = (enabled: boolean) =>
      writeFile(
        join(project, '.pi', 'settings.json'),
        JSON.stringify({
          'pi-chronicles': { history: { enabled }, memory: { enabled: true, readOnly: 'typo' } },
        }),
      );
    await configureProject(true);
    await writeFile(current, jsonl(header('manual', project), message('1', 'manualmarker')));
    await writeFile(
      join(sessions, 'other.jsonl'),
      jsonl(header('other', project), message('1', 'excludedmarker')),
    );
    const { start, request, command, notify } = extension();
    await start();
    await command();
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringContaining('Historical sync complete'),
      'info',
    );
    expect(request.mock.calls.map(([op, args]) => [op, args?.['force']])).toEqual([
      ['sync', true],
      ['scan_history', true],
    ]);
    expect(await hits('manualmarker')).toBe(1);
    expect(await hits('excludedmarker')).toBe(0);

    await configureProject(false);
    await appendFile(current, jsonl(message('2', 'disabledmarker')));
    request.mockClear();
    await command();
    expect(notify).toHaveBeenLastCalledWith('pi-chronicles: History indexing disabled.', 'warning');
    expect(request).not.toHaveBeenCalled();
    expect(await hits('disabledmarker')).toBe(0);
  });

  it('forces the live-only file after a held ordinary RPC without weakening stable-rewrite or bulk policy', async () => {
    await settings(agent, false);
    const initial = jsonl(
      header('rewrite', project),
      message('1', 'x'.repeat(5000)),
      message('2', 'originalmarker'),
      message('3', 'y'.repeat(5000)),
    );
    await writeFile(current, initial);
    const historyPolicy = { agentDir: agent, cwd: project, projectTrusted: true };
    await native.request('sync', { paths: [current], historyPolicy });
    const other = join(sessions, 'other.jsonl');
    await writeFile(other, jsonl(header('other', project), message('1', 'unrelatedmarker')));
    const { start, request, command, notify } = extension();
    await start();
    await writeFile(
      current,
      initial.replace('originalmarker', 'replacedmarker') + jsonl(message('4', 'appendedmarker')),
    );

    const held = gate();
    request.mockImplementationOnce(async (op, args, signal) => {
      await held.promise;
      return native.request(op, args, signal);
    });
    await vi.advanceTimersByTimeAsync(350);
    const manual = command();
    try {
      expect(request.mock.calls.map(([op, args]) => [op, args?.['force']])).toEqual([
        ['sync', undefined],
      ]);
    } finally {
      held.resolve();
    }
    await manual;
    expect(
      request.mock.calls.map(([op, args]) => [op, args?.['force'], args?.['historyPolicy']]),
    ).toEqual([
      ['sync', undefined, historyPolicy],
      ['sync', true, historyPolicy],
      ['scan_history', true, historyPolicy],
    ]);
    expect(await request.mock.results[0]?.value).toMatchObject({ added: 1 });
    const first = (await request.mock.results[1]?.value) as {
      sources: [{ status: string; retryAfterMs: number }];
    };
    expect(first.sources[0].status).toBe('rewrite_pending');
    expect(notify.mock.calls).toEqual([
      [
        expect.stringMatching(
          /0 entries added, bulk files checked: 2 \(2 excluded by policy\).*\n.*waiting for a second stable complete snapshot/,
        ),
        'warning',
      ],
    ]);
    expect(await hits('originalmarker')).toBe(1);
    expect(await hits('replacedmarker')).toBe(0);
    expect(await hits('appendedmarker')).toBe(1);
    expect(await hits('unrelatedmarker')).toBe(0);

    await delay(first.sources[0].retryAfterMs);
    await command();
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringContaining('5 entries added, bulk files checked: 2'),
      'info',
    );
    expect(await hits('originalmarker')).toBe(0);
    expect(await hits('replacedmarker')).toBe(1);
    expect(await hits('appendedmarker')).toBe(1);
    await command();
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringContaining('0 entries added, bulk files checked: 2'),
      'info',
    );
  });

  it('reports a current source error once when both passes see it and the older file is repaired', async () => {
    const { start, request, command, notify } = extension();
    const older = join(sessions, 'older.jsonl');
    await writeFile(older, jsonl(header('older', project), message('1', 'olderseed')));
    await start();
    await writeFile(current, jsonl(header('current', 'not-absolute')));
    await appendFile(older, jsonl(message('2', 'olderrepaired')));

    await command();
    const error = 'missing or relative source project cwd';
    const sourcePath = await realpath(current);
    expect(await request.mock.results[0]?.value).toMatchObject({
      sources: [{ status: 'error', error }],
    });
    expect(await request.mock.results[1]?.value).toMatchObject({
      added: 1,
      errors: 1,
      sources: expect.arrayContaining([{ sourcePath, status: 'error', error }]),
    });
    expect(notify.mock.calls).toEqual([
      [
        `Historical sync incomplete: 1 entries added, bulk files checked: 2.\nChronicles scan encountered 1 source errors; first: ${sourcePath} (${error}). Run /chronicles sync after fixing source access.`,
        'warning',
      ],
    ]);
    expect(await hits('olderrepaired')).toBe(1);
  });

  it('gives a concrete next step when only the live pass has an access error', async () => {
    const { start, request, command, notify } = extension();
    await start();
    request.mockResolvedValueOnce({
      added: 0,
      sources: [{ sourcePath: current, status: 'error', error: 'synthetic read failure' }],
    });
    await command();
    expect(notify.mock.calls).toEqual([
      [
        expect.stringContaining(
          'synthetic read failure\nCheck source access and run /chronicles sync again.',
        ),
        'warning',
      ],
    ]);
  });

  it('continues guarded backfill after a live source error and reports confirmed partial counts once', async () => {
    const { start, request, command, notify } = extension();
    await start();
    const optedOut = join(directory, 'opted-out');
    await mkdir(join(optedOut, '.pi'), { recursive: true });
    await settings(join(optedOut, '.pi'), false);
    await Promise.all([
      writeFile(
        join(sessions, 'eligible.jsonl'),
        jsonl(header('eligible', project), message('1', 'eligiblemarker')),
      ),
      writeFile(
        join(sessions, 'excluded.jsonl'),
        jsonl(header('excluded', optedOut), message('1', 'excludedmarker')),
      ),
      writeFile(join(sessions, 'bad.jsonl'), jsonl(header('bad', 'not-absolute'))),
    ]);
    request.mockImplementationOnce(async () => ({
      added: 0,
      sources: [{ sourcePath: current, status: 'error', error: 'synthetic read failure' }],
    }));
    await command();
    expect(notify.mock.calls).toEqual([
      [
        expect.stringMatching(
          /2 entries added, bulk files checked: 3 \(1 excluded by policy\).*\n.*synthetic read failure\n.*1 source errors.*fixing source access/,
        ),
        'warning',
      ],
    ]);
    expect(await hits('eligiblemarker')).toBe(1);
    expect(await hits('excludedmarker')).toBe(0);
  });

  it('rechecks policy after joining an ordinary live pass and does not bypass opt-out', async () => {
    const { start, request, command, notify } = extension();
    await start();
    const held = gate();
    request.mockImplementationOnce(async () => {
      await held.promise;
      return { added: 0, sources: [{ status: 'unchanged' }] };
    });
    await vi.advanceTimersByTimeAsync(350);
    const manual = command();
    try {
      await settings(join(project, '.pi'), false);
    } finally {
      held.resolve();
    }
    await manual;
    expect(request.mock.calls.map(([op]) => op)).toEqual(['sync']);
    expect(notify.mock.calls).toEqual([['pi-chronicles: History indexing disabled.', 'warning']]);
  });

  it('keeps the live count but does not claim what an unconfirmed bulk request committed', async () => {
    const { start, request, command, notify } = extension();
    await start();
    await writeFile(current, jsonl(header('live', project), message('1', 'confirmedmarker')));
    request
      .mockImplementationOnce(native.request.bind(native))
      .mockRejectedValueOnce(new Error('socket closed'));
    await command();
    expect(notify.mock.calls).toEqual([
      [
        expect.stringMatching(
          /2 entries added, bulk files checked: unknown.*\n.*changes may have committed: socket closed/,
        ),
        'warning',
      ],
    ]);
    expect(await hits('confirmedmarker')).toBe(1);
  });

  const maintenanceWarning = 'Write committed; refreshing the reader: synthetic reload failure';

  // Inject the reporting fault at the acknowledgement, not by replacing the archive write.
  function withMaintenanceWarning(reply: unknown, warning = maintenanceWarning) {
    const { sources } = reply as { sources: { status: string; warning?: string }[] };
    const committed = sources.find((source) => source.status === 'indexed');
    expect(committed).toBeDefined();
    committed!.warning = warning;
    return reply;
  }

  it.each(['live', 'bulk', 'both'] as const)(
    'reports a committed %s maintenance warning once without losing additions',
    async (phase) => {
      const { start, request, command, notify } = extension();
      await start();
      await Promise.all([
        writeFile(current, jsonl(header('live', project), message('1', 'livemarker'))),
        writeFile(
          join(sessions, 'older.jsonl'),
          jsonl(header('older', project), message('1', 'bulkmarker')),
        ),
      ]);
      const warnAfterCommit: DaemonClient['request'] = async (op, args, signal) => {
        const reply = await native.request(op, args, signal);
        return phase === 'both' || (op === 'sync' ? phase === 'live' : phase === 'bulk')
          ? withMaintenanceWarning(reply)
          : reply;
      };
      request.mockImplementationOnce(warnAfterCommit).mockImplementationOnce(warnAfterCommit);

      await command();
      expect(await request.mock.results[0]?.value).toMatchObject({
        added: 2,
        sources: [{ status: 'indexed' }],
      });
      expect(await request.mock.results[1]?.value).toMatchObject({ added: 2, scanned: 2 });
      expect(notify.mock.calls).toEqual([
        [
          `Historical sync complete with warnings: 4 entries added, bulk files checked: 2.\n${maintenanceWarning}`,
          'warning',
        ],
      ]);
      expect(await hits('livemarker')).toBe(1);
      expect(await hits('bulkmarker')).toBe(1);
    },
  );

  it('includes a maintenance warning from the ordinary pass joined by the command', async () => {
    const { start, request, command, notify } = extension();
    await start();
    await writeFile(current, jsonl(header('live', project), message('1', 'livemarker')));
    const held = gate();
    request.mockImplementationOnce(async (op, args, signal) => {
      const reply = await native.request(op, args, signal);
      await held.promise;
      return withMaintenanceWarning(reply);
    });
    await vi.advanceTimersByTimeAsync(350);
    const manual = command();
    held.resolve();
    await manual;
    expect(notify.mock.calls).toEqual([
      [
        `Historical sync complete with warnings: 0 entries added, bulk files checked: 1.\n${maintenanceWarning}`,
        'warning',
      ],
    ]);
    expect(await hits('livemarker')).toBe(1);
  });

  it('includes a repeated live warning from the joined pass when both forced passes are clean', async () => {
    const { start, request, command, notify, hint } = extension();
    await start();
    const held = gate();
    request
      .mockImplementationOnce(async (op, args, signal) =>
        withMaintenanceWarning(await native.request(op, args, signal)),
      )
      .mockImplementationOnce(async (op, args, signal) => {
        const reply = await native.request(op, args, signal);
        await held.promise;
        return withMaintenanceWarning(reply);
      });
    await writeFile(current, jsonl(header('live', project), message('1', 'firstmarker')));
    await vi.advanceTimersByTimeAsync(350);
    await request.mock.results[0]?.value;
    expect(notify.mock.calls).toEqual([[`pi-chronicles: ${maintenanceWarning}`, 'warning']]);
    notify.mockClear();

    await appendFile(current, jsonl(message('2', 'secondmarker')));
    hint();
    await vi.advanceTimersByTimeAsync(350);
    const manual = command();
    held.resolve();
    await manual;
    expect(request.mock.calls.map(([op, args]) => [op, args?.['force']])).toEqual([
      ['sync', undefined],
      ['sync', undefined],
      ['sync', true],
      ['scan_history', true],
    ]);
    expect(await request.mock.results[1]?.value).toMatchObject({ added: 1 });
    expect(await request.mock.results[2]?.value).toMatchObject({
      added: 0,
      sources: [{ status: 'unchanged' }],
    });
    expect(await request.mock.results[3]?.value).toMatchObject({ added: 0, scanned: 1 });
    expect(await hits('secondmarker')).toBe(1);
    expect(notify.mock.calls).toEqual([
      [
        `Historical sync complete with warnings: 0 entries added, bulk files checked: 1.\n${maintenanceWarning}`,
        'warning',
      ],
    ]);
  });

  it('reports the joined live commit warning once when forced live sync fails', async () => {
    const { start, request, command, notify } = extension();
    await start();
    await writeFile(current, jsonl(header('live', project), message('1', 'livemarker')));
    const held = gate();
    const failure = new Error('synthetic forced RPC disconnect');
    request
      .mockImplementationOnce(async (op, args, signal) => {
        const reply = await native.request(op, args, signal);
        await held.promise;
        return withMaintenanceWarning(reply);
      })
      .mockRejectedValueOnce(failure);
    await vi.advanceTimersByTimeAsync(350);
    const manual = command();
    held.resolve();
    await manual;
    expect(request.mock.calls.map(([op, args]) => [op, args?.['force']])).toEqual([
      ['sync', undefined],
      ['sync', true],
    ]);
    expect(await request.mock.results[0]?.value).toMatchObject({ added: 2 });
    expect(await hits('livemarker')).toBe(1);
    const forcedFailure =
      'pi-chronicles: Current session sync unconfirmed; changes may have committed: synthetic forced RPC disconnect';
    expect(notify.mock.calls).toContainEqual([forcedFailure, 'warning']);
    expect(notify.mock.calls).toEqual([
      [`pi-chronicles: ${maintenanceWarning}`, 'warning'],
      [forcedFailure, 'warning'],
    ]);
  });

  it.each([false, true])(
    'includes a repeated warning from a joined bulk pass (also has source error: %s)',
    async (sourceError) => {
      await writeFile(current, jsonl(header('live', project), message('1', 'firstmarker')));
      const notify = vi.fn();
      const capture = new ChroniclesRuntime({
        ...runtimeOptions(),
        onError: notify,
        historyPolicy: () => ({ agentDir: agent, cwd: project, projectTrusted: true }),
      });
      stop = () => capture.stop();
      const held = gate();
      const request = vi
        .spyOn(DaemonClient.prototype, 'request')
        .mockImplementation(native.request.bind(native))
        .mockImplementationOnce(async (op, args, signal) =>
          withMaintenanceWarning(await native.request(op, args, signal)),
        )
        .mockImplementationOnce(async (op, args, signal) => {
          const reply = await native.request(op, args, signal);
          await held.promise;
          return withMaintenanceWarning(reply);
        });
      await capture.scan();
      expect(notify.mock.calls).toEqual([[maintenanceWarning]]);
      notify.mockClear();

      await appendFile(current, jsonl(message('2', 'secondmarker')));
      if (sourceError) await writeFile(join(sessions, 'bad.jsonl'), jsonl(header('bad', '.')));
      const automatic = capture.scan();
      const automaticResult = sourceError
        ? expect(automatic).rejects.toThrow('1 source errors')
        : expect(automatic).resolves.toMatchObject({ added: 1 });
      const manual = capture.syncHistory();
      held.resolve();
      await automaticResult;
      const outcome = await manual;
      expect(request.mock.calls.map(([op, args]) => [op, args?.['force']])).toEqual([
        ['scan_history', false],
        ['scan_history', false],
        ['scan_history', true],
      ]);
      expect(outcome.issues).toHaveLength(sourceError ? 1 : 0);
      expect(outcome.added).toBe(0);
      expect(await hits('secondmarker')).toBe(1);
      expect(notify).not.toHaveBeenCalled();
      expect(outcome.warnings).toEqual([maintenanceWarning]);
    },
  );

  it('reports changed automatic live maintenance warnings without repeating an identical warning', async () => {
    const { start, request, notify, hint } = extension();
    await start();
    const warnAfterCommit: DaemonClient['request'] = async (op, args, signal) =>
      withMaintenanceWarning(await native.request(op, args, signal));
    request.mockImplementationOnce(warnAfterCommit).mockImplementationOnce(warnAfterCommit);
    await writeFile(current, jsonl(header('live', project), message('1', 'firstmarker')));
    await vi.advanceTimersByTimeAsync(350);
    await request.mock.results[0]?.value;
    await appendFile(current, jsonl(message('2', 'secondmarker')));
    hint();
    await vi.advanceTimersByTimeAsync(350);
    await request.mock.results[1]?.value;
    expect(notify.mock.calls).toEqual([[`pi-chronicles: ${maintenanceWarning}`, 'warning']]);
    expect(await hits('secondmarker')).toBe(1);
  });

  it.each([false, true])(
    'reports one bounded automatic bulk warning (also has source error: %s)',
    async (sourceError) => {
      const { start, request, notify } = extension();
      const warning = maintenanceWarning + 'x'.repeat(1024);
      await writeFile(current, jsonl(header('live', project), message('1', 'livemarker')));
      if (sourceError) await writeFile(join(sessions, 'bad.jsonl'), jsonl(header('bad', '.')));
      request.mockImplementationOnce(async (op, args, signal) =>
        withMaintenanceWarning(await native.request(op, args, signal), warning),
      );
      await start();
      expect(notify.mock.calls).toEqual([
        [
          sourceError
            ? expect.stringMatching(
                /History scan failed: Chronicles scan encountered 1 source errors[^\n]+\nWrite committed;/,
              )
            : `pi-chronicles: ${warning.slice(0, 512)}`,
          'warning',
        ],
      ]);
      expect(notify.mock.lastCall?.[0]).toContain(warning.slice(0, 512));
      expect(notify.mock.lastCall?.[0]).not.toContain(warning.slice(0, 513));
      expect(await hits('livemarker')).toBe(1);
    },
  );

  it('counts live and bulk additions exactly once, then reports zero on replay', async () => {
    const { start, command, notify } = extension();
    await start();
    await Promise.all([
      writeFile(current, jsonl(header('live', project), message('1', 'livemarker'))),
      writeFile(
        join(sessions, 'older.jsonl'),
        jsonl(header('older', project), message('1', 'bulkmarker')),
      ),
    ]);
    await command();
    await command();
    expect(notify.mock.calls).toEqual([
      ['Historical sync complete: 4 entries added, bulk files checked: 2.', 'info'],
      ['Historical sync complete: 0 entries added, bulk files checked: 2.', 'info'],
    ]);
    expect(await hits('livemarker')).toBe(1);
    expect(await hits('bulkmarker')).toBe(1);
  });

  it.each([false, true])(
    'uses a reported canonical bulk repair without overwriting newer live status (newer=%s)',
    async (newer) => {
      const alias = join(directory, 'alias');
      await symlink(agent, alias);
      current = join(alias, 'sessions', 'current.jsonl');
      const { start, request, command, notify, hint } = extension();
      await start();
      const scanning = gate();
      const appeared = gate();
      request
        .mockImplementationOnce(native.request.bind(native))
        .mockImplementationOnce(async (op, args, signal) => {
          expect(op).toBe('scan_history');
          scanning.resolve();
          await appeared.promise;
          const result = await native.request(op, args, signal);
          if (newer) {
            await appendFile(current, '{');
            hint();
            await vi.advanceTimersByTimeAsync(350);
            await request.mock.results[2]?.value;
          }
          return result;
        });
      const manual = command();
      await scanning.promise;
      try {
        expect(await request.mock.results[0]?.value).toMatchObject({
          sources: [{ status: 'missing' }],
        });
        await writeFile(current, jsonl(header('late', project), message('1', 'latemarker')));
      } finally {
        appeared.resolve();
      }
      await manual;
      expect(await request.mock.results[1]?.value).toMatchObject({
        sources: [{ status: 'indexed', sourcePath: await realpath(current) }],
      });
      expect(notify.mock.calls).toEqual([
        ['Historical sync complete: 2 entries added, bulk files checked: 1.', 'info'],
      ]);
      await command('status');
      expect(notify.mock.lastCall?.[0]).not.toMatch(/missing/);
      if (newer) expect(notify.mock.lastCall?.[0]).toMatch(/incomplete trailing record/);
      else expect(notify.mock.lastCall?.[0]).not.toMatch(/incomplete/);
    },
  );
});
