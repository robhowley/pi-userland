import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createMergeReadyStatus,
  registerMergeReadyStatusBar,
  registerMergeReadyCommand,
  refreshMergeReadyStatusBar,
  resetMergeReadyStatusBarCache,
  syncMergeReadyStatusBar,
  DEFAULT_MERGE_READY_CONFIG,
  type MergeReadyStatus,
  type MergeReadyStatusBarContext,
  type MergeReadyStatusBarEventName,
  type MergeReadyCommandRegistration,
} from '../../extensions/merge-ready/index.js';

import {
  EMPTY_POLICY_REQUIRED_RESULTS,
  readEmptyPolicyConflict,
} from './empty-policy-conflict-fixture.js';

const publisher = vi.hoisted(() => ({
  enqueue: vi.fn(),
  observeAttention: vi.fn(),
  observeUnknown: vi.fn(),
  shutdown: vi.fn(async () => {}),
}));
vi.mock('../../extensions/merge-ready/cmux-status.js', async (original) => ({
  ...(await original<typeof import('../../extensions/merge-ready/cmux-status.js')>()),
  createMergeReadyCmuxPublisher: () => publisher,
}));

const target = { mode: 'current_branch' as const, owner: 'team', repo: 'repo', branch: 'feature' };
const pr = {
  lifecycle: 'open' as const,
  number: 64,
  title: 'Feature',
  url: 'https://forge.example/team/repo/pull/64',
  headRefName: 'feature',
  baseRefName: 'main',
};
const ready = () =>
  createMergeReadyStatus({
    generatedAt: new Date(),
    target,
    pr,
    signals: {
      checks: 'passing',
      review: 'approved',
      mergeability: 'mergeable',
      unresolvedConversationRequirement: 'optional',
    },
  });
const blocked = (id: 'ci_failing' | 'merge_conflicts' = 'ci_failing'): MergeReadyStatus => ({
  ...ready(),
  state: 'blocked',
  summary: id,
  openItems: [{ id, summary: id }],
});
const waiting = (): MergeReadyStatus => ({
  ...ready(),
  state: 'pending',
  openItems: [{ id: 'ci_running', summary: 'Running' }],
});
const unknown = (): MergeReadyStatus => ({
  ...ready(),
  state: 'blocked',
  openItems: [{ id: 'future_item' as 'ci_running', summary: 'Unknown item' }],
});
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const drain = async () => {
  for (let n = 0; n < 40; n++) await Promise.resolve();
};

function runtime(urlStatus?: MergeReadyStatus) {
  const handlers = new Map<
    string,
    Array<(event: unknown, ctx: MergeReadyStatusBarContext) => unknown>
  >();
  let command!: MergeReadyCommandRegistration;
  let status = ready();
  let idle = true;
  let pending = false;
  const getStatus = vi.fn(async () => status);
  const exec = vi.fn(async (_command?: string, args?: string[]) => ({
    stdout:
      args?.join(' ') === 'branch --show-current'
        ? 'feature'
        : args?.join(' ') === 'rev-parse --show-toplevel'
          ? '/repo'
          : args?.join(' ') === 'remote -v'
            ? 'origin\tssh://forge.example/team/repo (fetch)'
            : '',
    stderr: '',
    code: 0,
    killed: false,
  }));
  const sendUserMessage = vi.fn((_content: string): void => {});
  const loadConfig = vi.fn(async () => ({
    ...DEFAULT_MERGE_READY_CONFIG,
    autoCompactRepair: false,
  }));
  const emit = vi.fn();
  const ctx = {
    cwd: '/repo',
    model: {
      id: 'test',
      name: 'Test',
      provider: 'test',
      api: 'openai-completions',
      baseUrl: 'https://model.example',
      reasoning: false,
      input: ['text'] as ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000,
      maxTokens: 100,
    },
    modelRegistry: {
      getApiKeyAndHeaders: vi.fn(async () => ({ ok: true as const, apiKey: 'test-key' })),
      hasConfiguredAuth: vi.fn(() => true),
    },
    hasUI: true,
    isIdle: () => idle,
    hasPendingMessages: () => pending,
    isProjectTrusted: () => true,
    ui: {
      setStatus: vi.fn(),
      notify: vi.fn(),
      theme: { fg: (color: string, text: string) => `${color}:${text}` },
    },
    compact: vi.fn((options?: { onComplete?: () => void; onError?: (error: Error) => void }) =>
      options?.onComplete?.(),
    ),
  };
  const api = {
    exec,
    sendUserMessage,
    events: { emit },
    on: (
      event: MergeReadyStatusBarEventName,
      handler: (event: unknown, ctx: MergeReadyStatusBarContext) => unknown,
    ) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerCommand: (_name: string, registration: MergeReadyCommandRegistration) => {
      command = registration;
    },
  };
  runtimeOwners.push(api);
  registerMergeReadyStatusBar(api, { getStatus, loadConfig });
  registerMergeReadyCommand(api, {
    getStatus,
    createUrlStatusReader: () => async () =>
      urlStatus ?? {
        ...ready(),
        target: { mode: 'url', owner: 'team', repo: 'repo', url: pr.url, prNumber: 64 },
      },
  });
  const event = async (name: string, value: unknown = {}) => {
    for (const handler of handlers.get(name) ?? []) await handler(value, ctx);
    await drain();
  };
  const poll = async () => {
    await refreshMergeReadyStatusBar({ owner: api, exec, getStatus, ctx, force: true });
    await drain();
  };
  const toggle = async () => {
    await command.handler('auto', ctx);
    await drain();
  };
  const start = async () => {
    idle = false;
    await event('before_agent_start', {
      messageType: 'user',
      prompt: sendUserMessage.mock.calls.at(-1)?.[0],
    });
    await event('agent_start');
  };
  const settle = async () => {
    idle = true;
    await event('agent_settled');
  };
  return {
    api,
    ctx,
    event,
    poll,
    toggle,
    start,
    settle,
    command: (args: string) => command.handler(args, ctx),
    getStatus,
    exec,
    sendUserMessage,
    loadConfig,
    emit,
    status: (value: MergeReadyStatus) => {
      status = value;
    },
    idle: (value: boolean) => {
      idle = value;
    },
    pending: (value: boolean) => {
      pending = value;
    },
    text: () => ctx.ui.setStatus.mock.calls.at(-1)?.[1],
  };
}

const runtimeOwners: object[] = [];
let dir: string;
let oldAgentDir: string | undefined;
beforeEach(() => {
  resetMergeReadyStatusBarCache();
  vi.clearAllMocks();
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), 'merge-ready-auto-'));
  oldAgentDir = process.env['PI_CODING_AGENT_DIR'];
  process.env['PI_CODING_AGENT_DIR'] = dir;
});
afterEach(() => {
  for (const owner of runtimeOwners) resetMergeReadyStatusBarCache(owner);
  runtimeOwners.length = 0;
  resetMergeReadyStatusBarCache();
  vi.useRealTimers();
  if (oldAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
  else process.env['PI_CODING_AGENT_DIR'] = oldAgentDir;
  rmSync(dir, { recursive: true, force: true });
});

describe('auto repair through the existing poller', () => {
  it.each(EMPTY_POLICY_REQUIRED_RESULTS)(
    'dispatches once for collected empty-policy conflicts without clearing them (required CLI exit $exitCode)',
    async (requiredResult) => {
      const { status } = await readEmptyPolicyConflict(requiredResult);
      const r = runtime();
      await r.event('session_start');
      r.status(status);
      await r.toggle();
      await r.poll();
      await r.poll();
      expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
      expect(r.sendUserMessage.mock.calls[0]?.[0]).toContain('merge_conflicts');
      expect(r.text()).toContain('Repairing · Conflicts');
      expect(status.state).toBe('blocked');
      expect(status.openItems.map((item) => item.id)).toEqual(['merge_conflicts']);
      await r.start();
      await r.settle();
      await r.toggle();
      await r.poll();
      expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
      expect(r.text()).not.toContain('Ready');
      expect(r.text()).not.toContain('Repairing');
    },
  );

  it('does not authorize repair from URL-only collected empty-policy conflicts', async () => {
    const { status } = await readEmptyPolicyConflict(undefined, 'url');
    const r = runtime(status);
    await r.event('session_start');
    await r.toggle();
    const text = r.text();
    const publishes = publisher.enqueue.mock.calls.length;
    await r.command(`--url ${status.pr!.url}`);
    expect(publisher.enqueue).toHaveBeenCalledTimes(publishes);
    expect(r.text()).toBe(text);
    await r.poll();
    expect(r.sendUserMessage).not.toHaveBeenCalled();
    expect(r.text()).toBe(text);
    expect(status.state).toBe('blocked');
    expect(status.openItems.map((item) => item.id)).toEqual(['merge_conflicts']);
  });

  it('defaults off, toggles with dim confirmations, and starts an idle blocked poll without any settlement', async () => {
    const r = runtime();
    await r.event('session_start');
    expect(r.text()).toBe('dim:✅ #64 Ready');
    await r.poll();
    expect(r.sendUserMessage).not.toHaveBeenCalled();
    await r.toggle();
    expect(r.text()).toBe('dim:✅ #64 Ready · Auto');
    expect(r.ctx.ui.notify).toHaveBeenLastCalledWith('dim:Auto-repair enabled', 'info');
    r.status(blocked());
    await r.poll();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(r.sendUserMessage.mock.calls[0]).toHaveLength(1); // No follow-up delivery mode.
    expect(r.text()).toBe('dim:🟠 #64 Repairing · CI');
    await r.toggle();
    expect(r.ctx.ui.notify).toHaveBeenLastCalledWith('dim:Auto-repair disabled', 'info');
    expect(r.text()).toBe('dim:🟠 #64 Repairing · CI');
  });

  it('polls a stack-routed PR without starting repair and reports when that PR is ready', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();

    const prWithStackRoute = { ...pr, mergeRoute: 'stack' as const };
    const { generatedAt, signals } = ready();
    const snapshots = [
      ['running', 'Checks running'],
      ['failing', 'Checks failing'],
      ['passing', 'PR ready · Merge via stack'],
    ] as const;
    const reads = r.getStatus.mock.calls.length;
    r.exec.mockClear();
    for (const [checks, caption] of snapshots) {
      r.status(
        createMergeReadyStatus({
          generatedAt,
          target,
          pr: prWithStackRoute,
          signals: { ...signals, checks },
        }),
      );
      await r.poll();
      expect(r.text()).toContain(caption);
    }
    expect(r.getStatus).toHaveBeenCalledTimes(reads + snapshots.length);
    expect(r.exec).not.toHaveBeenCalled();
    expect(r.sendUserMessage).not.toHaveBeenCalled();
  });

  it.each(['busy', 'pending'] as const)(
    'does not send or queue while %s; settlement freshly rechecks before dispatch',
    async (state) => {
      const r = runtime();
      await r.event('session_start');
      await r.toggle();
      r.status(blocked());
      if (state === 'busy') r.idle(false);
      else r.pending(true);
      await r.poll();
      expect(r.sendUserMessage).not.toHaveBeenCalled();
      r.idle(true);
      r.pending(false);
      const reads = r.getStatus.mock.calls.length;
      await r.settle();
      expect(r.getStatus.mock.calls.length).toBeGreaterThan(reads);
      expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
    },
  );

  it('does not dispatch a deferred blocker that cleared before settlement', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    r.idle(false);
    r.status(blocked());
    await r.poll();
    r.status(ready());
    await r.settle();
    expect(r.sendUserMessage).not.toHaveBeenCalled();
    expect(r.text()).toContain('Ready · Auto');
  });

  it('keeps exactly one periodic status timer through toggles, active repair, and mode-only repaints', async () => {
    const r = runtime();
    await r.event('session_start');
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    const reads = r.getStatus.mock.calls.length;
    await r.toggle();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await r.toggle(); // Repaint off must not move the poll deadline.
    await vi.advanceTimersByTimeAsync(49_999);
    expect(r.getStatus).toHaveBeenCalledTimes(reads + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.getStatus).toHaveBeenCalledTimes(reads + 2);
    await r.toggle();
    r.status(blocked());
    await r.poll();
    await r.start();
    const activeReads = r.getStatus.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(r.getStatus.mock.calls.length).toBeGreaterThan(activeReads);
    expect(vi.getTimerCount()).toBe(1);
    expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('holds one reservation before start, through internal ends/continuations, and through off/on', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    r.status(blocked());
    await r.poll();
    await r.poll();
    await r.toggle();
    await r.toggle();
    await r.poll();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
    await r.event('agent_end');
    await r.event('agent_settled'); // Unassociated end cannot complete it.
    expect(r.text()).toContain('Repairing');
    await r.start();
    await r.event('agent_end');
    await r.event('agent_start');
    await r.poll();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
    r.status(ready());
    await r.settle();
    expect(r.text()).toContain('Ready · Auto');
    r.status(blocked());
    await r.poll();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it('refreshes after settlement even when manually disabled without aborting work', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    r.status(blocked());
    await r.poll();
    await r.start();
    await r.toggle();
    r.status(ready());
    const count = r.getStatus.mock.calls.length;
    await r.settle();
    expect(r.getStatus.mock.calls.length).toBeGreaterThan(count);
    expect(r.text()).toBe('dim:✅ #64 Ready');
    expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it.each(['toggle', 'session', 'shutdown', 'target', 'branch', 'busy', 'pending'] as const)(
    'invalidates preflight dispatch on %s',
    async (change) => {
      const r = runtime();
      await r.event('session_start');
      await r.toggle();
      const gate = deferred<{ stdout: string; stderr: string; code: number; killed: boolean }>();
      r.exec.mockImplementationOnce(() => gate.promise);
      r.status(blocked());
      await r.poll();
      expect(r.sendUserMessage).not.toHaveBeenCalled();
      if (change === 'toggle') {
        await r.toggle();
        await r.toggle();
      }
      if (change === 'session') await r.event('session_start');
      if (change === 'shutdown') await r.event('session_shutdown');
      if (change === 'target')
        r.status({ ...blocked(), pr: { ...pr, number: 65, url: `${pr.url}5` } });
      if (change === 'branch')
        r.status({ ...blocked(), target: { ...target, branch: 'other' }, pr: null });
      if (change === 'busy') r.idle(false);
      if (change === 'pending') r.pending(true);
      gate.resolve({ stdout: '', stderr: '', code: 0, killed: false });
      await drain();
      expect(r.sendUserMessage).not.toHaveBeenCalled();
      if (change === 'target' || change === 'branch')
        expect(r.ctx.ui.notify).toHaveBeenCalledWith(
          expect.stringContaining('target changed'),
          'warning',
        );
    },
  );

  it('reserves config loading, then uses a fresh accepted all-blocker snapshot instead of saved context', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    const gate = deferred<typeof DEFAULT_MERGE_READY_CONFIG>();
    r.loadConfig.mockImplementationOnce(() => gate.promise);
    r.status(blocked());
    await r.poll();
    await r.poll();
    expect(r.sendUserMessage).not.toHaveBeenCalled();
    const newest = {
      ...blocked('merge_conflicts'),
      openItems: [...blocked('merge_conflicts').openItems, ...blocked().openItems],
    };
    r.status(newest);
    gate.resolve({
      ...DEFAULT_MERGE_READY_CONFIG,
      autoCompactRepair: false,
      repairGuidance: { ci_failing: 'Run focused tests' },
    });
    await drain();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(r.sendUserMessage.mock.calls[0]?.[0]).toContain('merge_conflicts, ci_failing');
    expect(r.sendUserMessage.mock.calls[0]?.[0]).toContain('- ci_failing: Run focused tests');
    expect(r.text()).toContain('Repairing · Conflicts, CI');
  });

  it('suppresses stale accepted-read ownership after competing ambient work', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    const gate = deferred<MergeReadyStatus>();
    r.getStatus.mockImplementationOnce(() => gate.promise);
    const old = r.poll();
    await r.poll();
    gate.resolve(blocked());
    await old;
    expect(r.sendUserMessage).not.toHaveBeenCalled();
  });

  it.each(['dirty', 'untracked', 'failed', 'throws'] as const)(
    'disables on %s worktree preflight',
    async (mode) => {
      const r = runtime();
      await r.event('session_start');
      await r.toggle();
      if (mode === 'throws') r.exec.mockRejectedValueOnce(new Error('git unavailable'));
      else
        r.exec.mockResolvedValueOnce({
          stdout: mode === 'dirty' ? ' M file' : mode === 'untracked' ? '?? user-file' : '',
          stderr: '',
          code: mode === 'failed' ? 1 : 0,
          killed: false,
        });
      r.status(blocked());
      await r.poll();
      expect(r.sendUserMessage).not.toHaveBeenCalled();
      expect(r.ctx.ui.notify).toHaveBeenCalledWith(
        mode === 'dirty' || mode === 'untracked'
          ? 'Auto-repair disabled: local Git changes are present. No repair was started. Save your work and run /merge-ready auto again from a clean checkout.'
          : expect.stringContaining('unable to inspect the local git working tree'),
        'warning',
      );
      expect(r.text()).not.toContain('Auto');
      if (mode === 'dirty' || mode === 'untracked') {
        await r.poll(); // A clean checkout alone does not re-enable auto-repair.
        expect(r.sendUserMessage).not.toHaveBeenCalled();
        expect(r.text()).not.toContain('Auto');
        await r.toggle();
        expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('cleans up observable dispatch failure without awaiting the native void API', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    r.sendUserMessage.mockImplementationOnce(() => {
      throw new Error('send failed');
    });
    r.status(blocked());
    await r.poll();
    expect(r.text()).not.toContain('Repairing');
    expect(r.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining('send failed'), 'warning');
  });

  it.each([false, true])(
    'disables unchanged failure after settlement (aborted=%s) and preserves attempts across off/on',
    async (aborted) => {
      const r = runtime();
      await r.event('session_start');
      await r.toggle();
      r.status(blocked());
      await r.poll();
      await r.start();
      r.idle(true);
      await r.event('agent_settled', { aborted });
      expect(r.text()).not.toContain('Auto');
      expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
      await r.toggle();
      await r.poll();
      expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
    },
  );

  it('disables A to B to A without resetting history', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    r.status(blocked());
    await r.poll();
    await r.start();
    r.status(blocked('merge_conflicts'));
    await r.settle();
    await r.poll();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(2);
    await r.start();
    r.status(blocked());
    await r.settle();
    expect(r.text()).not.toContain('Auto');
  });

  it.each(['unknown-item', 'unknown-state', 'waiting'] as const)(
    '%s completion only resets attempts and compacts if recovery is known',
    async (kind) => {
      const r = runtime();
      r.loadConfig.mockResolvedValue({ ...DEFAULT_MERGE_READY_CONFIG, autoCompactRepair: true });
      await r.event('session_start');
      await r.toggle();
      r.status(blocked());
      await r.poll();
      await r.start();
      r.status(
        kind === 'unknown-item'
          ? unknown()
          : kind === 'unknown-state'
            ? { ...waiting(), state: 'unknown' }
            : waiting(),
      );
      await r.settle();
      expect(r.ctx.compact).toHaveBeenCalledTimes(kind === 'waiting' ? 1 : 0);
      r.status(blocked());
      await r.poll();
      expect(r.sendUserMessage).toHaveBeenCalledTimes(kind === 'waiting' ? 2 : 1);
    },
  );

  it('holds the reservation through completion refresh and callback compaction, including off/on', async () => {
    const r = runtime();
    r.loadConfig.mockResolvedValue({ ...DEFAULT_MERGE_READY_CONFIG, autoCompactRepair: true });
    await r.event('session_start');
    await r.toggle();
    r.status(blocked());
    await r.poll();
    await r.start();
    const refreshGate = deferred<MergeReadyStatus>();
    r.getStatus.mockImplementationOnce(() => refreshGate.promise);
    r.idle(true);
    const finishing = r.event('agent_settled');
    await drain();
    await r.toggle();
    await r.toggle();
    await r.poll();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
    // Superseded completion cannot compact; next run demonstrates compaction reservation.
    refreshGate.resolve(ready());
    await finishing;
    r.status(ready());
    await r.poll();
    r.status(blocked('merge_conflicts'));
    await r.poll();
    await r.start();
    let done: (() => void) | undefined;
    r.ctx.compact.mockImplementationOnce((options) => {
      done = options?.onComplete;
    });
    r.status(ready());
    const compacting = r.settle();
    await drain();
    expect(done).toBeTypeOf('function');
    await r.toggle();
    await r.toggle();
    r.status(blocked());
    await r.poll();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(2);
    done!();
    await compacting;
  });

  it('warns on compaction failure; config failure skips compaction but still dispatches', async () => {
    const r = runtime();
    r.loadConfig.mockResolvedValue({ ...DEFAULT_MERGE_READY_CONFIG, autoCompactRepair: true });
    r.ctx.compact.mockImplementationOnce((options) =>
      options?.onError?.(new Error('compact failed')),
    );
    await r.event('session_start');
    await r.toggle();
    r.status(blocked());
    await r.poll();
    await r.start();
    r.status(ready());
    await r.settle();
    expect(r.ctx.ui.notify).toHaveBeenCalledWith(
      'Compaction failed after repair: compact failed',
      'warning',
    );
    r.loadConfig.mockRejectedValueOnce(new Error('config failed'));
    r.status(blocked());
    await r.poll();
    await r.start();
    r.status(ready());
    await r.settle();
    expect(r.ctx.compact).toHaveBeenCalledTimes(1);
    expect(r.sendUserMessage).toHaveBeenCalledTimes(2);
  });

  it('refreshes but does not recover or compact repair A against a newly observed target B', async () => {
    const r = runtime();
    r.loadConfig.mockResolvedValue({ ...DEFAULT_MERGE_READY_CONFIG, autoCompactRepair: true });
    await r.event('session_start');
    await r.toggle();
    r.status(blocked());
    await r.poll();
    await r.start();

    const nextPr = { ...pr, number: 65, url: 'https://forge.example/team/repo/pull/65' };
    r.status({ ...blocked(), pr: nextPr });
    await r.poll();
    expect(r.ctx.ui.notify).toHaveBeenCalledWith(
      'Auto-repair disabled: the current PR target changed.',
      'warning',
    );

    r.status({ ...ready(), pr: nextPr });
    const reads = r.getStatus.mock.calls.length;
    await r.settle();
    expect(r.getStatus).toHaveBeenCalledTimes(reads + 1);
    expect(r.ctx.compact).not.toHaveBeenCalled();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(r.text()).toBe('dim:✅ #65 Ready');

    // Release A's reservation without preventing a later same-target B completion.
    await r.toggle();
    r.status({ ...blocked(), pr: nextPr });
    await r.poll();
    await r.start();
    r.status({ ...ready(), pr: nextPr });
    await r.settle();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(2);
    expect(r.ctx.compact).toHaveBeenCalledTimes(1);
    expect(r.text()).toBe('dim:✅ #65 Ready · Auto');
  });

  it('ignores late completion and compaction callbacks after replacement', async () => {
    const r = runtime();
    r.loadConfig.mockResolvedValue({ ...DEFAULT_MERGE_READY_CONFIG, autoCompactRepair: true });
    await r.event('session_start');
    await r.toggle();
    r.status(blocked());
    await r.poll();
    await r.start();
    let failure: ((error: Error) => void) | undefined;
    r.ctx.compact.mockImplementationOnce((options) => {
      failure = options?.onError;
    });
    r.status(ready());
    const finishing = r.settle();
    await drain();
    await r.event('session_start');
    const count = r.ctx.ui.notify.mock.calls.length;
    const publishes = publisher.enqueue.mock.calls.length;
    failure!(new Error('old compact failed'));
    await finishing;
    expect(r.ctx.ui.notify).toHaveBeenCalledTimes(count);
    expect(publisher.enqueue).toHaveBeenCalledTimes(publishes);
    expect(r.text()).not.toContain('Auto');
  });

  it.each(['merged', 'closed'] as const)(
    'disables on %s PRs while ready remains monitored',
    async (lifecycle) => {
      const r = runtime();
      await r.event('session_start');
      await r.toggle();
      r.status({ ...ready(), pr: { ...pr, lifecycle } });
      await r.poll();
      expect(r.ctx.ui.notify).toHaveBeenCalledWith(
        `Auto-repair disabled: the PR is ${lifecycle}.`,
        'warning',
      );
      expect(vi.getTimerCount()).toBe(1);
    },
  );

  it('does not disable for a title update on the same provider-neutral target', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    r.status({ ...blocked(), pr: { ...pr, title: 'New title' } });
    await r.poll();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps ambient command rendering Auto/Repairing; URL inspection cannot publish or authorize repair', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    await r.command('');
    expect(r.text()).toContain('Ready · Auto');
    const publishes = publisher.enqueue.mock.calls.length;
    const text = r.text();
    await r.command(`--url ${pr.url}`);
    expect(publisher.enqueue).toHaveBeenCalledTimes(publishes);
    expect(r.text()).toBe(text);
    expect(r.sendUserMessage).not.toHaveBeenCalled();
    r.status(blocked());
    await r.poll();
    await r.command('');
    expect(r.text()).toContain('Repairing · CI');
    expect(publisher.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ value: expect.stringContaining('Repairing · CI') }),
    );
  });

  it('does not repair from cached reads, direct syncs, unknown or incomplete observations', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    syncMergeReadyStatusBar({ owner: r.api, ctx: r.ctx, status: blocked() });
    await drain();
    expect(r.sendUserMessage).not.toHaveBeenCalled();
    const cached = await refreshMergeReadyStatusBar({
      owner: r.api,
      exec: r.exec,
      getStatus: r.getStatus,
      ctx: r.ctx,
    });
    await drain();
    expect(cached?.cached).toBe(true);
    expect(r.sendUserMessage).not.toHaveBeenCalled();
    for (const status of [
      unknown(),
      { ...blocked(), pr: null },
      { ...blocked(), target: { mode: 'current_branch' as const } },
    ]) {
      r.status(status);
      await r.poll();
    }
    expect(r.sendUserMessage).not.toHaveBeenCalled();
  });

  it('rejects toggle arguments and removed forms via ordinary usage validation', async () => {
    const r = runtime();
    await r.event('session_start');
    for (const args of ['auto --url x', 'auto --interval 15', 'watch', 'watch-ui', '--interval 15'])
      await r.command(args);
    expect(
      r.ctx.ui.notify.mock.calls
        .slice(-5)
        .every((call) => call[1] === 'error' && call[0].includes('Usage:')),
    ).toBe(true);
    expect(r.sendUserMessage).not.toHaveBeenCalled();
  });

  it.each(['busy', 'pending', 'off-on', 'session', 'owner'] as const)(
    'guards the final awaited fresh-read boundary against %s',
    async (change) => {
      const r = runtime();
      await r.event('session_start');
      await r.toggle();
      r.status(blocked());
      const gate = deferred<MergeReadyStatus>();
      r.getStatus.mockResolvedValueOnce(blocked()).mockImplementationOnce(() => gate.promise);
      await r.poll();
      expect(r.sendUserMessage).not.toHaveBeenCalled();
      if (change === 'busy') r.idle(false);
      if (change === 'pending') r.pending(true);
      if (change === 'off-on') {
        await r.toggle();
        await r.toggle();
      }
      if (change === 'session') await r.event('session_start');
      if (change === 'owner') await r.poll();
      gate.resolve(blocked());
      await drain();
      expect(r.sendUserMessage).not.toHaveBeenCalled();
    },
  );

  it.each([
    'ci_missing',
    'draft',
    'changes_requested',
    'unresolved_conversations',
    'merge_blocked',
    'status_ambiguous',
  ] as const)('preserves the %s eligibility veto beside failing CI', async (id) => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    const status = { ...blocked(), openItems: [...blocked().openItems, { id, summary: id }] };
    // Missing reports alone do not veto an actual failure, but never authorize their own repair.
    if (id === 'ci_missing') status.openItems = [{ id, summary: id }];
    r.status(status);
    await r.poll();
    expect(r.sendUserMessage).not.toHaveBeenCalled();
    expect(r.text()).toContain('Auto'); // Suppressed, not silently disabled.
  });

  it('does not clear retry history on transient active-turn waiting observations', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    r.status(blocked());
    await r.poll();
    await r.start();
    r.status(waiting());
    await r.poll();
    r.status(blocked());
    await r.settle();
    expect(r.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(r.text()).not.toContain('Auto');
  });

  it('does not publish or compact a completion read after session replacement', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    r.status(blocked());
    await r.poll();
    await r.start();
    const gate = deferred<MergeReadyStatus>();
    r.getStatus.mockImplementationOnce(() => gate.promise);
    const finishing = r.settle();
    await drain();
    r.status(ready());
    await r.event('session_start');
    const publishes = publisher.enqueue.mock.calls.length;
    gate.resolve(ready());
    await finishing;
    expect(publisher.enqueue).toHaveBeenCalledTimes(publishes);
    expect(r.ctx.compact).not.toHaveBeenCalled();
    expect(r.text()).not.toContain('Auto');
  });

  it('keeps Auto/Repairing visible on read errors and does not compact unknown completion', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    r.getStatus.mockRejectedValueOnce(new Error('temporary failure'));
    await r.poll();
    expect(r.text()).toBe('dim:❔ Unknown · Auto');
    r.status(blocked());
    await r.poll();
    await r.start();
    r.getStatus.mockRejectedValueOnce(new Error('temporary failure'));
    await r.poll();
    expect(r.text()).toBe('dim:🟠 #64 Repairing · CI');
    r.getStatus.mockRejectedValueOnce(new Error('temporary failure'));
    await r.settle();
    expect(r.text()).toBe('dim:❔ Unknown · Auto');
    expect(r.ctx.compact).not.toHaveBeenCalled();
  });

  it('passes the footer rendering to the publisher without observing attention on mode-only changes', async () => {
    const r = runtime();
    await r.event('session_start');
    await r.toggle();
    const observations = publisher.observeAttention.mock.calls.length;
    await r.toggle();
    expect(publisher.observeAttention).toHaveBeenCalledTimes(observations);
    const assertSurfaces = () => {
      const text = r.text()!.replace(/^dim:/, '');
      const cmux = publisher.enqueue.mock.calls
        .at(-1)?.[0]
        .value.replace('[PR #64](https://forge.example/team/repo/pull/64)', '#64');
      expect(cmux).toBe(text);
    };
    assertSurfaces();
    await r.toggle();
    assertSurfaces();
    r.status(blocked());
    await r.poll();
    assertSurfaces();
    await r.toggle();
    assertSurfaces();
  });

  it('passes trust explicitly to guidance loading and does not mutate settings for toggles', async () => {
    const r = runtime();
    r.ctx.isProjectTrusted = () => false;
    await r.event('session_start');
    await r.toggle();
    r.status(blocked());
    await r.poll();
    expect(r.loadConfig).toHaveBeenCalledWith('/repo', false, {
      repairGuidanceProjectTrusted: false,
    });
  });

  it('does not enable auto or add polling in headless mode', async () => {
    const r = runtime();
    r.ctx.hasUI = false;
    await r.event('session_start');
    await r.toggle();
    expect(r.getStatus).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(r.sendUserMessage).not.toHaveBeenCalled();
    expect(r.ctx.ui.notify).toHaveBeenCalledWith(
      'Auto-repair requires interactive status polling.',
      'warning',
    );
  });
});
