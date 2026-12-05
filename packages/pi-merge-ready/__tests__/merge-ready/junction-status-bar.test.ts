import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerMergeReadyCommand } from '../../extensions/merge-ready/commands.js';
import { registerMergeReadyStatusTool } from '../../extensions/merge-ready/tool.js';
import {
  refreshMergeReadyStatusBar,
  registerMergeReadyStatusBar,
  resetMergeReadyStatusBarCache,
  type MergeReadyStatusBarAPI,
  type MergeReadyStatusBarContext,
} from '../../extensions/merge-ready/status-bar.js';
import { createMergeReadyStatus } from '../../extensions/merge-ready/status.js';
import type { MergeReadyStatus } from '../../extensions/merge-ready/types.js';

const STATUS_EVENT = 'pi-cmux-junction:status';
const NOTIFY_EVENT = 'pi-cmux-junction:notify';
type StatusEvent = {
  producer: 'pi-merge-ready';
  statuses: Array<{ key: 'current-branch'; value: string; format?: 'markdown' }>;
};

function createReadyStatus(number = 42): MergeReadyStatus {
  return createMergeReadyStatus({
    generatedAt: '2026-08-28T00:00:00.000Z',
    target: { mode: 'current_branch', owner: 'robhowley', repo: 'pi-userland', branch: 'feature' },
    pr: {
      lifecycle: 'open',
      number,
      title: 'Publish merge-ready status',
      url: `https://github.com/robhowley/pi-userland/pull/${String(number)}`,
      headRefName: 'feature',
      baseRefName: 'main',
    },
    signals: {
      mergeability: 'mergeable',
      checks: 'passing',
      review: 'approved',
      unresolvedConversations: false,
      unresolvedConversationRequirement: 'optional',
    },
  });
}

type Handler = (event: unknown, ctx: MergeReadyStatusBarContext) => void | Promise<void>;
const owners: object[] = [];
function createAPI() {
  const handlers = new Map<string, Handler>();
  const events = { emit: vi.fn() };
  const api: MergeReadyStatusBarAPI & { events: typeof events } = {
    events,
    on: vi.fn((event, handler) => { handlers.set(event, handler); }),
    exec: vi.fn(async () => ({ stdout: '', stderr: '', code: 0, killed: false })),
  };
  owners.push(api);
  return { api, events, getHandler: (event: string) => handlers.get(event) };
}

function createContext() {
  return {
    cwd: '/repo',
    mode: 'tui',
    hasUI: true,
    ui: { setStatus: vi.fn() },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

function updateCalls(events: { emit: ReturnType<typeof vi.fn> }): StatusEvent[] {
  return events.emit.mock.calls
    .filter(([channel]) => channel === STATUS_EVENT)
    .map(([, update]) => update as StatusEvent);
}
const linked = (number = 42) => ({
  producer: 'pi-merge-ready',
  statuses: [{
    key: 'current-branch',
    value: `✅ [PR #${String(number)}](https://github.com/robhowley/pi-userland/pull/${String(number)}) Ready`,
    format: 'markdown',
  }],
});
const withdrawn = { producer: 'pi-merge-ready', statuses: [] };
let settingsDir: string;
beforeEach(() => {
  resetMergeReadyStatusBarCache();
  vi.useFakeTimers();
  settingsDir = mkdtempSync(join(tmpdir(), 'merge-ready-junction-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', settingsDir);
  vi.stubEnv('CMUX_WORKSPACE_ID', 'workspace-test');
  vi.stubEnv('CMUX_SOCKET_PATH', '/tmp/merge-ready-test.sock');
  vi.stubEnv('CI', undefined);
});
afterEach(() => {
  for (const owner of owners) resetMergeReadyStatusBarCache(owner);
  owners.length = 0;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(settingsDir, { recursive: true, force: true });
});

describe('Merge Ready public Junction events through production hooks', () => {
  it('starts without an empty event, withdraws before replacement and on shutdown', async () => {
    const { api, events, getHandler } = createAPI();
    registerMergeReadyStatusBar(api, { getStatus: vi.fn(async () => createReadyStatus()) });
    const ctx = createContext();
    expect(events.emit).not.toHaveBeenCalled();
    await getHandler('session_start')?.({ reason: 'startup' }, ctx);
    expect(updateCalls(events)).toEqual([linked()]);
    await getHandler('session_start')?.({ reason: 'reload' }, ctx);
    await getHandler('session_shutdown')?.({}, ctx);
    expect(updateCalls(events)).toEqual([linked(), withdrawn, linked(), withdrawn]);
    expect(events.emit.mock.calls.every(([channel]) => channel === STATUS_EVENT)).toBe(true);
    expect(api.exec).not.toHaveBeenCalled();
  });

  it('does not let an older refresh re-emit after a newer owner wins', async () => {
    const { api, events, getHandler } = createAPI();
    const first = createDeferred<MergeReadyStatus>();
    const latest = createDeferred<MergeReadyStatus>();
    const getStatus = vi.fn().mockResolvedValueOnce(createReadyStatus())
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise);
    const ctx = createContext();
    registerMergeReadyStatusBar(api, { getStatus });
    await getHandler('session_start')?.({}, ctx);
    events.emit.mockClear();
    const firstRefresh = refreshMergeReadyStatusBar({ owner: api, exec: api.exec, ctx, force: true });
    const latestRefresh = refreshMergeReadyStatusBar({ owner: api, exec: api.exec, ctx, force: true });
    latest.resolve(createReadyStatus(43));
    await latestRefresh;
    first.resolve(createReadyStatus(41));
    await firstRefresh;
    expect(updateCalls(events)).toEqual([linked(43)]);
  });

  it.each(['shutdown', 'reload'] as const)('does not re-emit a refresh after %s', async (change) => {
    const { api, events, getHandler } = createAPI();
    const pending = createDeferred<MergeReadyStatus>();
    const getStatus = vi.fn().mockResolvedValueOnce(createReadyStatus())
      .mockReturnValueOnce(pending.promise).mockResolvedValue(createReadyStatus(43));
    const ctx = createContext();
    registerMergeReadyStatusBar(api, { getStatus });
    await getHandler('session_start')?.({}, ctx);
    const refresh = refreshMergeReadyStatusBar({ owner: api, exec: api.exec, ctx, force: true });
    await vi.waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
    if (change === 'shutdown') await getHandler('session_shutdown')?.({}, ctx);
    else await getHandler('session_start')?.({ reason: 'reload' }, ctx);
    const emitted = events.emit.mock.calls.slice();
    pending.resolve(createReadyStatus(41));
    await refresh;
    expect(events.emit.mock.calls).toEqual(emitted);
    expect(updateCalls(events)).toEqual(change === 'shutdown'
      ? [linked(), withdrawn] : [linked(), withdrawn, linked(43)]);
  });

  it('publishes current-branch command results but excludes URL commands and direct tools', async () => {
    const { api, events, getHandler } = createAPI();
    const currentStatus = createReadyStatus();
    const url = currentStatus.pr!.url;
    const urlStatus = { ...currentStatus, target: {
      mode: 'url' as const, url, owner: 'robhowley', repo: 'pi-userland', prNumber: 42,
    } };
    const urlReader = vi.fn(async () => urlStatus);
    const registerCommand = vi.fn();
    const commandAPI = { ...api, registerCommand, sendUserMessage: vi.fn() };
    owners.push(commandAPI);
    registerMergeReadyStatusBar(commandAPI, {
      getStatus: vi.fn().mockResolvedValueOnce(createReadyStatus(41)).mockResolvedValue(currentStatus),
    });
    registerMergeReadyCommand(commandAPI, {
      getStatus: vi.fn(async () => currentStatus), createUrlStatusReader: () => urlReader,
    });
    // The registered hooks close over commandAPI, not the original object.
    const ctx = {
      ...createContext(),
      isIdle: () => true,
      hasPendingMessages: () => false,
      ui: { notify: vi.fn(), setStatus: vi.fn() },
    };
    await getHandler('session_start')?.({}, ctx);
    events.emit.mockClear();
    const command = registerCommand.mock.calls[0]![1];
    await command.handler('', ctx);
    expect(updateCalls(events)).toEqual([linked()]);
    await command.handler('auto', ctx);
    const autoCaption = ctx.ui.setStatus.mock.calls.at(-1)?.[1];
    expect(autoCaption).toBe('✅ #42 Ready · Auto');
    expect(updateCalls(events).at(-1)).toEqual({
      producer: 'pi-merge-ready',
      statuses: [{
        key: 'current-branch',
        value: `✅ [PR #42](${url}) Ready · Auto`,
        format: 'markdown',
      }],
    });
    expect(events.emit.mock.calls.some(([channel]) => channel === NOTIFY_EVENT)).toBe(false);
    events.emit.mockClear();
    await command.handler(`--url ${url}`, ctx);
    expect(urlReader).toHaveBeenCalledTimes(1);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining(`Target: ${url}`), 'info');
    expect(events.emit).not.toHaveBeenCalled();
    const registerTool = vi.fn();
    registerMergeReadyStatusTool({ exec: api.exec, registerTool }, {
      getStatus: vi.fn(async () => currentStatus),
    });
    await registerTool.mock.calls[0]![0].execute('tool-call', {}, undefined, undefined, { cwd: '/repo' });
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('replaces a linked status with plain Unknown on failure, then withdraws for no PR', async () => {
    const { api, events, getHandler } = createAPI();
    const getStatus = vi.fn().mockResolvedValueOnce(createReadyStatus())
      .mockRejectedValueOnce(new Error('provider unavailable'))
      .mockResolvedValueOnce(createMergeReadyStatus({ generatedAt: new Date(), pr: null }));
    const ctx = createContext();
    registerMergeReadyStatusBar(api, { getStatus });
    await getHandler('session_start')?.({}, ctx);
    await refreshMergeReadyStatusBar({ owner: api, exec: api.exec, ctx, force: true });
    await refreshMergeReadyStatusBar({ owner: api, exec: api.exec, ctx, force: true });
    expect(updateCalls(events)).toEqual([linked(), {
      producer: 'pi-merge-ready', statuses: [{ key: 'current-branch', value: '❔ Unknown' }],
    }, withdrawn]);
  });

  it('replaces a linked status with unlinked Unknown when an ambiguous result retains its PR', async () => {
    const { api, events, getHandler } = createAPI();
    const ready = createReadyStatus();
    const ambiguous = createMergeReadyStatus({
      generatedAt: ready.generatedAt,
      target: ready.target,
      pr: ready.pr,
      signals: ready.signals,
      forceStatusAmbiguous: true,
    });
    const getStatus = vi.fn().mockResolvedValueOnce(ready).mockResolvedValue(ambiguous);
    const ctx = createContext();
    registerMergeReadyStatusBar(api, { getStatus });
    await getHandler('session_start')?.({}, ctx);
    await refreshMergeReadyStatusBar({ owner: api, exec: api.exec, ctx, force: true });
    expect(updateCalls(events)).toEqual([linked(), {
      producer: 'pi-merge-ready',
      statuses: [{ key: 'current-branch', value: '❔ #42 Unknown' }],
    }]);
    expect(events.emit.mock.calls.some(([channel]) => channel === NOTIFY_EVENT)).toBe(false);
  });

  it('emits notification requests through the public bus without requesting effects', async () => {
    const { api, events, getHandler } = createAPI();
    const blocked = { ...createReadyStatus(), state: 'blocked' as const,
      openItems: [{ id: 'ci_failing' as const, summary: 'Checks failing' }] };
    const getStatus = vi.fn().mockResolvedValueOnce(createReadyStatus()).mockResolvedValue(blocked);
    const ctx = createContext();
    registerMergeReadyStatusBar(api, { getStatus });
    await getHandler('session_start')?.({}, ctx);
    await refreshMergeReadyStatusBar({ owner: api, exec: api.exec, ctx, force: true });
    expect(events.emit.mock.calls.filter(([channel]) => channel === NOTIFY_EVENT)).toEqual([
      [NOTIFY_EVENT, {
        producer: 'pi-merge-ready',
        title: 'Merge Ready',
        subtitle: 'robhowley/pi-userland PR #42',
        body: 'robhowley/pi-userland PR #42 · ❌ Required checks are failing',
      }],
    ]);
    expect(events.emit.mock.calls.every(([channel]) =>
      channel === STATUS_EVENT || channel === NOTIFY_EVENT)).toBe(true);
    expect(api.exec).not.toHaveBeenCalled();
  });

  it('resets the attention baseline on reload before observing a changed PR state', async () => {
    const { api, events, getHandler } = createAPI();
    const blocked = { ...createReadyStatus(), state: 'blocked' as const,
      openItems: [{ id: 'ci_failing' as const, summary: 'Checks failing' }] };
    const getStatus = vi.fn().mockResolvedValueOnce(createReadyStatus()).mockResolvedValue(blocked);
    const ctx = createContext();
    registerMergeReadyStatusBar(api, { getStatus });
    await getHandler('session_start')?.({}, ctx);
    await getHandler('session_start')?.({ reason: 'reload' }, ctx);
    expect(events.emit.mock.calls.filter(([channel]) => channel === NOTIFY_EVENT)).toEqual([]);
    expect(updateCalls(events)).toHaveLength(3);
  });
});
