import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  createMergeReadyAutoRepair,
  getMergeReadyAutoDirtyWorktreeState,
  type MergeReadyAutoContext,
  type MergeReadyAutoObservation,
} from '../../extensions/merge-ready/auto-repair.js';
import { DEFAULT_MERGE_READY_CONFIG } from '../../extensions/merge-ready/config.js';
import type { MergeReadyStatus } from '../../extensions/merge-ready/types.js';

const model: NonNullable<MergeReadyAutoContext['model']> = {
  id: 'test',
  name: 'Test',
  provider: 'test',
  api: 'openai-completions',
  baseUrl: 'https://model.example',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1000,
  maxTokens: 100,
};
const blocked = (branch = 'feature'): MergeReadyStatus => ({
  state: 'blocked',
  target: { mode: 'current_branch', owner: 'team', repo: 'repo', branch },
  pr: {
    lifecycle: 'open',
    number: 64,
    title: 'Feature',
    url: 'https://forge.example/team/repo/pull/64',
    headRefName: branch,
    baseRefName: 'main',
  },
  summary: 'Checks failing',
  openItems: [{ id: 'ci_failing', summary: 'Checks failing' }],
  signals: {
    draft: false,
    mergeability: 'mergeable',
    checks: 'failing',
    review: 'approved',
    unresolvedConversations: false,
    unresolvedConversationRequirement: 'optional',
  },
  generatedAt: '2026-12-03T00:00:00Z',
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
  for (let n = 0; n < 100; n++) await Promise.resolve();
};
type Stage = 'initial-checkout' | 'auth' | 'final-checkout' | 'final-dirty';

function harness() {
  let status = blocked();
  let current = true;
  let idle = true;
  let pending = false;
  let gate: { stage: Stage; promise: Promise<void> } | undefined;
  let rootReads = 0;
  let dirtyReads = 0;
  const local = {
    branch: 'feature',
    root: '/repo',
    remote: 'origin\tssh://forge.example/team/repo (fetch)',
    dirty: '',
  };
  const exec = vi.fn(async (_command: string, args: string[]) => {
    const command = args.join(' ');
    const stage =
      args[0] === 'rev-parse'
        ? ++rootReads === 1
          ? 'initial-checkout'
          : 'final-checkout'
        : args[0] === 'status' && ++dirtyReads > 1
          ? 'final-dirty'
          : null;
    if (gate?.stage === stage) await gate.promise;
    return {
      stdout:
        command === 'branch --show-current'
          ? local.branch
          : command === 'rev-parse --show-toplevel'
            ? local.root
            : command === 'remote -v'
              ? local.remote
              : args[0] === 'status'
                ? local.dirty
                : '',
      code: 0,
    };
  });
  const auth = vi.fn(
    async (): Promise<{ ok: true; apiKey?: string } | { ok: false; error: string }> => {
      if (gate?.stage === 'auth') await gate.promise;
      return { ok: true, apiKey: 'test-key' };
    },
  );
  const notify = vi.fn();
  const hasConfiguredAuth = vi.fn(() => true);
  const ctx: MergeReadyAutoContext = {
    cwd: '/repo',
    model,
    modelRegistry: { getApiKeyAndHeaders: auth, hasConfiguredAuth },
    isIdle: () => idle,
    hasPendingMessages: () => pending,
    ui: { notify },
  };
  const observation = (value = status): MergeReadyAutoObservation => ({
    status: value,
    isCurrent: () => current,
  });
  const refresh = vi.fn(async () => observation());
  const send = vi.fn((_content: string): void => {});
  const controller = createMergeReadyAutoRepair({
    exec,
    refresh,
    sendUserMessage: send,
    repaint: vi.fn(),
    loadConfig: async () => DEFAULT_MERGE_READY_CONFIG,
  });
  const poll = async () => {
    controller.observe(ctx, observation());
    await drain();
  };
  return {
    controller,
    ctx,
    local,
    exec,
    auth,
    hasConfiguredAuth,
    notify,
    refresh,
    send,
    observation,
    poll,
    toggle: () => controller.toggle(ctx),
    status: (value: MergeReadyStatus) => {
      status = value;
    },
    stale: () => {
      current = false;
    },
    busy: () => {
      idle = false;
    },
    pending: () => {
      pending = true;
    },
    gate: (stage: Stage, promise: Promise<void>) => {
      gate = { stage, promise };
    },
  };
}

describe('auto repair final dispatch safety', () => {
  it.each([
    'branch',
    'root',
    'remote',
    'dirty',
    'unreadable-branch',
    'unreadable-root',
    'unreadable-remote',
  ] as const)('refuses a provider snapshot after the live checkout changes: %s', async (change) => {
    const r = harness();
    r.toggle();
    const provider = deferred<MergeReadyAutoObservation>();
    r.refresh.mockImplementationOnce(() => provider.promise);
    await r.poll();
    expect(r.refresh).toHaveBeenCalledTimes(1);
    if (change === 'branch') r.local.branch = 'other';
    if (change === 'root') r.local.root = '/other';
    if (change === 'remote') r.local.remote = 'origin\tssh://forge.example/other/repo (fetch)';
    if (change === 'dirty') r.local.dirty = '?? user-file';
    if (change === 'unreadable-branch') r.local.branch = '';
    if (change === 'unreadable-root') r.local.root = '';
    if (change === 'unreadable-remote') r.local.remote = '';
    provider.resolve(r.observation()); // The remote snapshot still authorizes A.
    await drain();
    expect(r.send).not.toHaveBeenCalled();
    expect(r.controller.presentation()).toMatchObject({ enabled: false, repairing: false });
    expect(r.notify).toHaveBeenCalledWith(
      change === 'dirty'
        ? 'Auto-repair disabled: local Git changes are present. No repair was started. Save your work and run /merge-ready auto again from a clean checkout.'
        : expect.stringContaining('Auto-repair disabled:'),
      'warning',
    );
    if (change === 'dirty') {
      r.local.dirty = '';
      await r.poll();
      expect(r.send).not.toHaveBeenCalled();
      expect(r.controller.presentation()).toMatchObject({ enabled: false, repairing: false });
      r.toggle();
      await r.poll();
      expect(r.send).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['initial-checkout', 'auth', 'final-checkout', 'final-dirty'] as const)(
    'revalidates ownership, target, idle and freshness after %s',
    async (stage) => {
      for (const change of ['reset', 'toggle', 'target', 'busy', 'pending', 'stale'] as const) {
        const r = harness();
        const gate = deferred<void>();
        r.gate(stage, gate.promise);
        r.toggle();
        await r.poll();
        expect(r.send).not.toHaveBeenCalled();
        if (change === 'reset') r.controller.reset();
        if (change === 'toggle') {
          r.toggle();
          r.toggle();
        }
        if (change === 'target') {
          r.status(blocked('other'));
          r.controller.observe(r.ctx, r.observation());
        }
        if (change === 'busy') r.busy();
        if (change === 'pending') r.pending();
        if (change === 'stale') r.stale();
        gate.resolve();
        await drain();
        expect(r.send, `${stage}: ${change}`).not.toHaveBeenCalled();
        expect(r.controller.presentation().repairing).toBe(false);
      }
    },
  );

  it.each(['model', 'registry', 'credentials', 'failed-lookup', 'rejection'] as const)(
    'refuses missing %s without consuming an attempt or retaining a reservation',
    async (missing) => {
      const r = harness();
      if (missing === 'model') r.ctx.model = undefined;
      if (missing === 'registry') delete r.ctx.modelRegistry;
      if (missing === 'credentials') {
        r.auth.mockResolvedValueOnce({ ok: true });
        r.hasConfiguredAuth.mockReturnValueOnce(false);
      }
      if (missing === 'failed-lookup')
        r.auth.mockResolvedValueOnce({ ok: false, error: 'No API key found' });
      if (missing === 'rejection')
        r.auth.mockRejectedValueOnce(new Error('credential lookup failed'));
      r.toggle();
      await r.poll();
      expect(r.send).not.toHaveBeenCalled();
      expect(r.controller.presentation()).toMatchObject({ enabled: false, repairing: false });
      expect(r.notify).toHaveBeenCalledWith(
        expect.stringContaining('Auto-repair disabled:'),
        'warning',
      );
      r.ctx.model = model;
      r.ctx.modelRegistry = { getApiKeyAndHeaders: r.auth, hasConfiguredAuth: r.hasConfiguredAuth };
      r.toggle();
      await r.poll();
      expect(r.send).toHaveBeenCalledTimes(1);
    },
  );

  it('ignores a credential lookup rejection after off/on invalidates preparation', async () => {
    const r = harness();
    const lookup = deferred<Awaited<ReturnType<typeof r.auth>>>();
    r.auth.mockImplementationOnce(() => lookup.promise);
    r.toggle();
    await r.poll();
    r.toggle();
    r.toggle();
    lookup.reject(new Error('stale lookup failed'));
    await drain();
    expect(r.send).not.toHaveBeenCalled();
    expect(r.notify).not.toHaveBeenCalled();
    expect(r.controller.presentation()).toMatchObject({ enabled: true, repairing: false });
    await r.poll();
    expect(r.send).toHaveBeenCalledTimes(1);
  });

  it('does not use credentials resolved for a model that changed during the lookup', async () => {
    const r = harness();
    const gate = deferred<void>();
    r.gate('auth', gate.promise);
    r.toggle();
    await r.poll();
    r.ctx.model = { ...model, id: 'other' };
    gate.resolve();
    await drain();
    expect(r.send).not.toHaveBeenCalled();
    await r.poll();
    expect(r.send).toHaveBeenCalledTimes(1);
  });

  it('keeps unknown completion distinct from known recovery or a repeated actionable failure', async () => {
    const r = harness();
    r.toggle();
    await r.poll();
    r.controller.beforeStart({ messageType: 'user', prompt: r.send.mock.calls[0]![0] });
    r.controller.started();
    r.status({ ...blocked(), state: 'unknown' });
    await r.controller.settled(r.ctx);
    expect(r.controller.presentation()).toMatchObject({ enabled: true, repairing: false });
    r.status(blocked());
    await r.poll();
    expect(r.send).toHaveBeenCalledTimes(1);
    expect(r.controller.presentation().enabled).toBe(false);
  });

  it('enables B without changing the outstanding repair owned by A', async () => {
    const r = harness();
    r.toggle();
    await r.poll();
    r.toggle();
    r.local.branch = 'other';
    r.status(blocked('other'));
    r.toggle();
    await r.poll();
    expect(r.send).toHaveBeenCalledTimes(1);
    expect(r.controller.presentation()).toMatchObject({ enabled: true, repairing: true });
    expect(r.notify).not.toHaveBeenCalled();
    r.controller.beforeStart({ messageType: 'user', prompt: r.send.mock.calls[0]![0] });
    r.controller.started();
    await r.controller.settled(r.ctx);
    expect(r.controller.presentation().repairing).toBe(false);
    await r.poll();
    expect(r.send).toHaveBeenCalledTimes(2);
  });

  it('binds explicit enabling to B rather than an off-mode observation of A', async () => {
    const r = harness();
    await r.poll(); // Remember A while off.
    r.local.branch = 'other';
    r.status(blocked('other'));
    r.toggle();
    await r.poll();
    expect(r.send).toHaveBeenCalledTimes(1);
    expect(r.controller.presentation().enabled).toBe(true);
    expect(r.notify).not.toHaveBeenCalled();
  });

  it('preserves same-target retry history across off/on and provider object metadata changes', async () => {
    const r = harness();
    r.status({
      ...blocked(),
      pr: { ...blocked().pr!, headRepository: { owner: 'team', repo: 'repo' } },
    });
    r.toggle();
    await r.poll();
    r.controller.beforeStart({ messageType: 'user', prompt: r.send.mock.calls[0]![0] });
    r.controller.started();
    r.toggle();
    r.toggle();
    const reordered = { repo: 'repo', owner: 'team', metadata: 'ignored' };
    r.status({ ...blocked(), pr: { ...blocked().pr!, headRepository: reordered } });
    await r.controller.settled(r.ctx);
    expect(r.notify).toHaveBeenCalledWith(
      expect.stringContaining('same actionable blocker'),
      'warning',
    );
    r.toggle();
    await r.poll();
    expect(r.send).toHaveBeenCalledTimes(1);
    expect(
      r.notify.mock.calls.some(([message]) => String(message).includes('target changed')),
    ).toBe(false);
  });
});

it('detects untracked user files even when Git configuration hides them', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'merge-ready-hidden-untracked-'));
  const run = promisify(execFile);
  try {
    await run('git', ['init', '--quiet', cwd]);
    await run('git', ['config', 'status.showUntrackedFiles', 'no'], { cwd });
    await writeFile(join(cwd, 'user-file'), 'user work');
    expect((await run('git', ['status', '--porcelain=v1'], { cwd })).stdout).toBe('');
    const dirty = await getMergeReadyAutoDirtyWorktreeState({
      cwd,
      exec: async (command, args, options) => ({
        ...(await run(command, args, { cwd: options?.cwd })),
        exitCode: 0,
      }),
    });
    expect(dirty).toEqual({ ok: true, dirty: true });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
