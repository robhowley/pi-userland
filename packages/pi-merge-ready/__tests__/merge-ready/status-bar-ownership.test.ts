import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  DEFAULT_MERGE_READY_CONFIG,
  MERGE_READY_STATUS_BAR_TTL_MS,
  createMergeReadyStatus,
  registerMergeReadyCommand,
  registerMergeReadyStatusBar,
  resetMergeReadyStatusBarCache,
  type MergeReadyCommandRegistration,
  type MergeReadyStatusBarAPI,
  type MergeReadyStatusBarEventName,
} from '../../extensions/merge-ready/index.js';

function createStatus(checks: 'failing' | 'passing' = 'failing') {
  return createMergeReadyStatus({
    generatedAt: '2026-12-03T00:00:00.000Z',
    target: { mode: 'current_branch', owner: 'team', repo: 'repo', branch: 'feat/repair' },
    pr: {
      lifecycle: 'open',
      number: 42,
      title: 'Repair the current PR',
      url: 'https://github.com/team/repo/pull/42',
      headRefName: 'feat/repair',
      baseRefName: 'main',
    },
    signals: {
      draft: false,
      mergeability: 'mergeable',
      checks,
      review: 'approved',
      unresolvedConversations: false,
      unresolvedConversationRequirement: 'optional',
    },
  });
}

const model = {
  id: 'test-model',
  name: 'Test model',
  provider: 'test',
  api: 'openai-completions',
  baseUrl: 'https://example.test',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 4_000,
} satisfies NonNullable<ExtensionContext['model']>;

const owners: object[] = [];

function createRuntime(options: { prepare?: Promise<void>; isIdle?: () => boolean } = {}) {
  let status = createStatus();
  let selectedModel = model;
  const handlers = new Map<
    MergeReadyStatusBarEventName,
    Parameters<MergeReadyStatusBarAPI['on']>[1]
  >();
  let command!: MergeReadyCommandRegistration;
  const api = {
    on: (
      event: MergeReadyStatusBarEventName,
      handler: Parameters<MergeReadyStatusBarAPI['on']>[1],
    ) => {
      handlers.set(event, handler);
    },
    registerCommand: (_name: string, registration: MergeReadyCommandRegistration) => {
      command = registration;
    },
    sendUserMessage: vi.fn((_content: string) => {}),
    exec: vi.fn(async (_command: string, args: string[]) => {
      let stdout = '';
      if (args[0] === 'branch' || args.includes('--abbrev-ref')) stdout = 'feat/repair\n';
      else if (args.includes('--show-toplevel')) stdout = '/repo\n';
      else if (args[0] === 'remote') stdout = 'origin\tgit@github.com:team/repo.git (fetch)\n';
      else if (args[0] !== 'status') throw new Error(`Unexpected git probe: ${args.join(' ')}`);
      return { stdout, stderr: '', code: 0, killed: false };
    }),
  };
  const ctx = {
    cwd: '/repo',
    mode: 'tui' as const,
    hasUI: true,
    isIdle: options.isIdle ?? (() => true),
    hasPendingMessages: () => false,
    isProjectTrusted: () => true,
    get model() {
      return selectedModel;
    },
    modelRegistry: {
      getApiKeyAndHeaders: vi.fn<ExtensionContext['modelRegistry']['getApiKeyAndHeaders']>(
        async () => ({ ok: true, apiKey: 'test-key' }),
      ),
      hasConfiguredAuth: vi.fn(() => true),
    },
    ui: { notify: vi.fn(), setStatus: vi.fn() },
  };
  const getStatus = vi.fn(async () => status);
  const loadConfig = vi.fn(async () => {
    await options.prepare;
    return DEFAULT_MERGE_READY_CONFIG;
  });
  registerMergeReadyStatusBar(api, { getStatus, loadConfig });
  registerMergeReadyCommand(api, { getStatus });
  owners.push(api);
  const emit = async (event: MergeReadyStatusBarEventName, payload: unknown = {}) => {
    await handlers.get(event)?.(payload, ctx);
  };
  return {
    api,
    ctx,
    loadConfig,
    emit,
    command: (args: string) => command.handler(args, ctx),
    selectModel: (value: typeof model) => {
      selectedModel = value;
    },
    recover: () => {
      status = createStatus('passing');
    },
    startRepair: async () => {
      await emit('before_agent_start', {
        messageType: 'user',
        prompt: api.sendUserMessage.mock.calls[0]![0],
      });
      await emit('agent_start');
    },
  };
}

afterEach(() => {
  for (const owner of owners.splice(0)) resetMergeReadyStatusBarCache(owner);
  vi.useRealTimers();
});

describe('merge-ready registration ownership', () => {
  it('routes commands, dispatch and completion to each registering API, even for the same checkout', async () => {
    const a = createRuntime();
    const b = createRuntime();
    await a.emit('session_start');
    await b.emit('session_start');

    await a.command('auto');
    await vi.waitFor(() => expect(a.api.sendUserMessage).toHaveBeenCalledOnce());
    expect(b.api.sendUserMessage).not.toHaveBeenCalled();
    expect(a.ctx.ui.setStatus).toHaveBeenLastCalledWith('merge-ready', '🟠 #42 Repairing · CI');
    expect(b.ctx.ui.setStatus).toHaveBeenLastCalledWith('merge-ready', '❌ #42 Checks failing');

    await b.command('auto');
    await vi.waitFor(() => expect(b.api.sendUserMessage).toHaveBeenCalledOnce());
    await a.startRepair();
    await b.startRepair();
    a.recover();
    await a.command('');
    expect(a.ctx.ui.setStatus).toHaveBeenLastCalledWith('merge-ready', '🟠 #42 Repairing · CI');
    expect(b.ctx.ui.setStatus).toHaveBeenLastCalledWith('merge-ready', '🟠 #42 Repairing · CI');
    await a.emit('agent_settled');
    expect(a.ctx.ui.setStatus).toHaveBeenLastCalledWith('merge-ready', '✅ #42 Ready · Auto');
    expect(b.ctx.ui.setStatus).toHaveBeenLastCalledWith('merge-ready', '🟠 #42 Repairing · CI');

    b.recover();
    await b.emit('agent_settled');
    expect(b.ctx.ui.setStatus).toHaveBeenLastCalledWith('merge-ready', '✅ #42 Ready · Auto');
    expect(a.api.sendUserMessage).toHaveBeenCalledOnce();
    expect(b.api.sendUserMessage).toHaveBeenCalledOnce();
  });

  it('dispatches a deferred repair from its own timer using the captured native context', async () => {
    vi.useFakeTimers();
    let idle = false;
    const a = createRuntime();
    const b = createRuntime({ isIdle: () => idle });
    await a.emit('session_start');
    await b.emit('session_start');
    await b.command('auto');
    expect(b.api.sendUserMessage).not.toHaveBeenCalled();

    idle = true;
    await vi.advanceTimersByTimeAsync(MERGE_READY_STATUS_BAR_TTL_MS);
    expect(b.api.sendUserMessage).toHaveBeenCalledOnce();
    expect(a.api.sendUserMessage).not.toHaveBeenCalled();
    expect(b.ctx.ui.setStatus).toHaveBeenLastCalledWith('merge-ready', '🟠 #42 Repairing · CI');
  });

  it.each(['command', 'timer'] as const)(
    'disables after native OAuth resolution fails through the %s path without retaining an attempt',
    async (path) => {
      vi.useFakeTimers();
      let idle = path === 'command';
      const r = createRuntime({ isIdle: () => idle });
      const registry = r.ctx.modelRegistry;
      expect(registry.hasConfiguredAuth()).toBe(true);
      // Pi 1.7 returns a failed resolution when stored OAuth cannot refresh,
      // even though its configured-auth snapshot can still be true.
      registry.getApiKeyAndHeaders.mockResolvedValueOnce({
        ok: false,
        error: 'OAuth refresh failed for test',
      });
      await r.emit('session_start');
      await r.command('auto');
      if (path === 'timer') {
        idle = true;
        await vi.advanceTimersByTimeAsync(MERGE_READY_STATUS_BAR_TTL_MS);
      }
      await vi.waitFor(() =>
        expect(r.ctx.ui.notify).toHaveBeenLastCalledWith(
          'Auto-repair disabled: model authentication failed: OAuth refresh failed for test',
          'warning',
        ),
      );
      expect(r.api.sendUserMessage).not.toHaveBeenCalled();
      expect(r.ctx.ui.setStatus).toHaveBeenLastCalledWith('merge-ready', '❌ #42 Checks failing');
      await r.command('auto');
      await vi.waitFor(() => expect(r.api.sendUserMessage).toHaveBeenCalledOnce());
    },
  );

  it.each(['command', 'timer'] as const)(
    'does not dispatch with stale model credentials through the %s path',
    async (path) => {
      vi.useFakeTimers();
      let idle = path === 'command';
      const r = createRuntime({ isIdle: () => idle });
      let resolveAuth!: (auth: { ok: true; apiKey: string }) => void;
      const auth = new Promise<{ ok: true; apiKey: string }>((resolve) => {
        resolveAuth = resolve;
      });
      const registry = r.ctx.modelRegistry;
      registry.getApiKeyAndHeaders.mockImplementationOnce(async function (this: unknown) {
        expect(this).toBe(registry);
        return auth;
      });
      await r.emit('session_start');
      await r.command('auto');
      if (path === 'timer') {
        idle = true;
        await vi.advanceTimersByTimeAsync(MERGE_READY_STATUS_BAR_TTL_MS);
      }
      await vi.waitFor(() => expect(registry.getApiKeyAndHeaders).toHaveBeenCalledWith(model));
      const nextModel = { ...model, id: 'next-model' };
      r.selectModel(nextModel);
      resolveAuth({ ok: true, apiKey: 'old-model-key' });
      await vi.advanceTimersByTimeAsync(0);
      expect(r.api.sendUserMessage).not.toHaveBeenCalled();
      expect(r.ctx.ui.setStatus).toHaveBeenLastCalledWith(
        'merge-ready',
        '❌ #42 Checks failing · Auto',
      );

      // A fresh enable can retry the unchanged blocker with the live model.
      await r.command('auto');
      await r.command('auto');
      await vi.waitFor(() => expect(r.api.sendUserMessage).toHaveBeenCalledOnce());
      expect(registry.getApiKeyAndHeaders).toHaveBeenLastCalledWith(nextModel);
    },
  );

  it.each(['session_start', 'session_shutdown', 'reset'] as const)(
    '%s on A does not cancel B preparation or clear B retry history',
    async (lifecycle) => {
      let release!: () => void;
      const prepare = new Promise<void>((resolve) => {
        release = resolve;
      });
      const a = createRuntime();
      const b = createRuntime({ prepare });
      await a.emit('session_start');
      await b.emit('session_start');
      await b.command('auto');
      await vi.waitFor(() => expect(b.loadConfig).toHaveBeenCalledOnce());
      expect(b.api.sendUserMessage).not.toHaveBeenCalled();

      await a.command('auto');
      await vi.waitFor(() => expect(a.api.sendUserMessage).toHaveBeenCalledOnce());
      if (lifecycle === 'reset') resetMergeReadyStatusBarCache(a.api);
      else await a.emit(lifecycle);
      release();
      await vi.waitFor(() => expect(b.api.sendUserMessage).toHaveBeenCalledOnce());
      await b.startRepair();

      // A's later lifecycle must not release B's dispatched/running reservation either.
      if (lifecycle === 'reset') resetMergeReadyStatusBarCache(a.api);
      else await a.emit(lifecycle);
      await b.command('auto');
      expect(b.ctx.ui.notify).toHaveBeenLastCalledWith('Auto-repair disabled', 'info');
      expect(b.ctx.ui.setStatus).toHaveBeenLastCalledWith('merge-ready', '🟠 #42 Repairing · CI');
      await b.emit('agent_settled');
      expect(b.ctx.ui.setStatus).toHaveBeenLastCalledWith('merge-ready', '❌ #42 Checks failing');

      await b.command('auto');
      expect(b.api.sendUserMessage).toHaveBeenCalledOnce();
      expect(b.ctx.ui.notify).toHaveBeenLastCalledWith(
        'Auto-repair disabled: the same actionable blocker is still present after one attempt.',
        'warning',
      );
    },
  );
});
