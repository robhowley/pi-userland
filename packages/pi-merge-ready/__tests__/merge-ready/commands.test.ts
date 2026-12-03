import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import mergeReadyExtension, {
  MERGE_READY_COMMAND_NAME,
  MERGE_READY_COMMAND_TIMEOUT_MS,
  MERGE_READY_COMMAND_USAGE,
  MERGE_READY_STATUS_BAR_KEY,
  MERGE_READY_STATUS_BAR_TIMEOUT_MS,
  MERGE_READY_STATUS_BAR_TTL_MS,
  createMergeReadyStatus,
  refreshMergeReadyStatusBar,
  renderMergeReadyStatus,
  resetMergeReadyStatusBarCache,
  type MergeReadyCommandAPI,
  type MergeReadyCommandContext,
} from '../../extensions/merge-ready/index.js';
import {
  CURRENT_BRANCH_TARGET,
  GH_PR_VIEW_JSON_FIELDS,
  REQUESTED_REVIEWER_SCENARIO,
  buildConversationsPayload,
  buildPullRequestPayload,
  createConversationsSuccessCall,
  createCurrentBranchProbeCall,
  createGitDiscoveryCalls,
  createImplicitRequiredChecksResult,
  createPullRequestViewSuccessCall,
  type ExpectedExecCall,
} from './test-fixtures.js';

const GENERATED_AT = '2026-05-26T22:00:00.000Z';

type CommandEvent = 'session_start' | 'turn_end' | 'session_shutdown' | 'agent_settled';

function createMockAPI(expectedCalls: ExpectedExecCall[] = []): {
  api: MergeReadyCommandAPI & {
    on: ReturnType<typeof vi.fn>;
    registerShortcut: ReturnType<typeof vi.fn>;
    registerTool: ReturnType<typeof vi.fn>;
    sendUserMessage: ReturnType<typeof vi.fn>;
  };
  assertDone: () => void;
  getCommand: (
    name: string,
  ) => ((args: string, ctx: MergeReadyCommandContext) => Promise<void>) | undefined;
  getHandler: (event: CommandEvent) => ((event: unknown, ctx: unknown) => unknown) | undefined;
  getShortcutHandler: (
    shortcut: string,
  ) =>
    | ((ctx: {
        isIdle: () => boolean;
        hasPendingMessages: () => boolean;
        abort: () => void;
      }) => Promise<void> | void)
    | undefined;
} {
  let index = 0;
  const handlers = new Map<CommandEvent, (event: unknown, ctx: unknown) => unknown>();
  const shortcutHandlers = new Map<
    string,
    (ctx: {
      isIdle: () => boolean;
      hasPendingMessages: () => boolean;
      abort: () => void;
    }) => Promise<void> | void
  >();

  const api = {
    on: vi.fn((event: CommandEvent, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(event, handler);
    }),
    registerCommand: vi.fn(),
    registerShortcut: vi.fn(
      (
        shortcut: string,
        options: {
          description?: string;
          handler: (ctx: {
            isIdle: () => boolean;
            hasPendingMessages: () => boolean;
            abort: () => void;
          }) => Promise<void> | void;
        },
      ) => {
        shortcutHandlers.set(shortcut, options.handler);
      },
    ),
    registerTool: vi.fn(),
    sendUserMessage: vi.fn(async () => undefined),
    exec: vi.fn(
      async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
        const expectedCall = expectedCalls[index];
        const implicitRequiredChecks = createImplicitRequiredChecksResult(
          command,
          args,
          options,
          expectedCalls[index - 1],
          expectedCall,
        );
        if (implicitRequiredChecks) return implicitRequiredChecks;

        expect(expectedCall, `Unexpected exec call ${command} ${args.join(' ')}`).toBeDefined();
        index += 1;

        expect({
          command,
          args,
          cwd: options?.cwd,
          timeout: options?.timeout,
        }).toEqual({
          command: expectedCall?.command,
          args: expectedCall?.args,
          cwd: expectedCall?.cwd,
          timeout: expectedCall?.timeout,
        });

        if (expectedCall?.error !== undefined) {
          throw expectedCall.error;
        }

        return {
          stdout: expectedCall?.result?.stdout ?? '',
          stderr: expectedCall?.result?.stderr ?? '',
          code: expectedCall?.result?.code ?? 0,
          killed: expectedCall?.result?.killed ?? false,
        };
      },
    ),
  };

  const getCommand = (name: string) =>
    vi.mocked(api.registerCommand).mock.calls.find((call) => call[0] === name)?.[1].handler;

  return {
    api,
    assertDone: () => {
      expect(index).toBe(expectedCalls.length);
    },
    getCommand,
    getHandler: (event: CommandEvent) => handlers.get(event),
    getShortcutHandler: (shortcut: string) => shortcutHandlers.get(shortcut),
  };
}

function createCommandContext(
  options: {
    cwd?: string;
    mode?: MergeReadyCommandContext['mode'];
    signal?: AbortSignal;
    compact?: MergeReadyCommandContext['compact'];
    isProjectTrusted?: MergeReadyCommandContext['isProjectTrusted'];
  } = {},
): MergeReadyCommandContext {
  return {
    cwd: options.cwd ?? '/repo',
    mode: options.mode ?? 'tui',
    isIdle: vi.fn(() => true),
    waitForIdle: vi.fn(async () => undefined),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.compact === undefined ? {} : { compact: options.compact }),
    ...(options.isProjectTrusted === undefined
      ? {}
      : { isProjectTrusted: options.isProjectTrusted }),
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
    },
  };
}

function createSettingsSandbox() {
  const originalAgentDir = process.env['PI_CODING_AGENT_DIR'];
  const root = mkdtempSync(join(tmpdir(), 'pi-merge-ready-command-'));
  const cwd = join(root, 'repo');
  const agentDir = join(root, 'agent');

  mkdirSync(cwd, { recursive: true });
  process.env['PI_CODING_AGENT_DIR'] = agentDir;

  const writeJsonFile = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value, null, 2), 'utf-8');
  };

  return {
    cwd,
    writeGlobalSettings(settings: unknown) {
      writeJsonFile(join(agentDir, 'settings.json'), settings);
    },
    writeProjectSettings(settings: unknown) {
      writeJsonFile(join(cwd, '.pi', 'settings.json'), settings);
    },
    cleanup() {
      if (originalAgentDir === undefined) {
        delete process.env['PI_CODING_AGENT_DIR'];
      } else {
        process.env['PI_CODING_AGENT_DIR'] = originalAgentDir;
      }

      rmSync(root, { recursive: true, force: true });
    },
  };
}

function buildOpenPr() {
  return {
    lifecycle: 'open' as const,
    number: 42,
    title: 'Compose merge-ready status boundary',
    url: 'https://github.com/robhowley/pi-userland/pull/42',
    headRefName: 'feat/merge-ready',
    baseRefName: 'main',
  };
}

describe('merge-ready command', () => {
  beforeEach(() => {
    resetMergeReadyStatusBarCache();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(GENERATED_AT));
  });

  afterEach(async () => {
    resetMergeReadyStatusBarCache();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([
    {
      name: 'merge conflicts',
      status: createMergeReadyStatus({
        generatedAt: GENERATED_AT,
        target: CURRENT_BRANCH_TARGET,
        pr: buildOpenPr(),
        signals: {
          draft: false,
          mergeability: 'conflicting',
          checks: 'passing',
          review: 'approved',
          unresolvedConversations: false,
          unresolvedConversationRequirement: 'optional',
        },
      }),
      expected: {
        level: 'error',
        message: [
          '⚠️ Merge conflicts detected',
          'Target: current branch feat/merge-ready (robhowley/pi-userland)',
          'PR: #42 — Compose merge-ready status boundary',
          'State: blocked',
          'Open items:',
          '- Merge conflicts detected',
        ].join('\n'),
      },
    },
    {
      name: 'branch out of date',
      status: createMergeReadyStatus({
        generatedAt: GENERATED_AT,
        target: CURRENT_BRANCH_TARGET,
        pr: buildOpenPr(),
        signals: {
          draft: false,
          mergeability: 'behind',
          checks: 'passing',
          review: 'approved',
          unresolvedConversations: false,
          unresolvedConversationRequirement: 'optional',
        },
      }),
      expected: {
        level: 'warning',
        message: [
          '🔄 Branch is out of date with base',
          'Target: current branch feat/merge-ready (robhowley/pi-userland)',
          'PR: #42 — Compose merge-ready status boundary',
          'State: blocked',
          'Open items:',
          '- Branch is out of date with base',
        ].join('\n'),
      },
    },
    {
      name: 'explicit URL target',
      status: createMergeReadyStatus({
        generatedAt: GENERATED_AT,
        target: {
          mode: 'url',
          url: 'https://github.com/shopify/pi/pull/64',
          owner: 'shopify',
          repo: 'pi',
          prNumber: 64,
        },
        pr: {
          lifecycle: 'open',
          number: 64,
          title: 'Support explicit PR URL targets',
          url: 'https://github.com/shopify/pi/pull/64',
          headRefName: 'feat/explicit-pr-url',
          baseRefName: 'main',
        },
        signals: {
          draft: false,
          mergeability: 'mergeable',
          checks: 'passing',
          review: 'approved',
          unresolvedConversations: false,
          unresolvedConversationRequirement: 'optional',
        },
      }),
      expected: {
        level: 'info',
        message: [
          '✅ Ready to merge',
          'Target: https://github.com/shopify/pi/pull/64',
          'PR: #64 — Support explicit PR URL targets',
          'State: ready',
          'Open items: none',
        ].join('\n'),
      },
    },
  ])('renders $name via mergeability-aware badges', ({ status, expected }) => {
    expect(renderMergeReadyStatus(status)).toEqual(expected);
  });

  it('renders check detail rows under check open items', () => {
    const status = createMergeReadyStatus({
      generatedAt: GENERATED_AT,
      target: CURRENT_BRANCH_TARGET,
      pr: buildOpenPr(),
      signals: {
        draft: false,
        mergeability: 'mergeable',
        checks: 'failing',
        checkDetails: {
          missing: [],
          failing: [
            {
              label: 'linting',
              status: 'failing',
              url: 'https://github.com/robhowley/pi-userland/actions/runs/123/jobs/456',
            },
            { label: 'PR Title Check', status: 'failing' },
          ],
          running: [],
          unknown: [],
        },
        review: 'approved',
        unresolvedConversations: false,
        unresolvedConversationRequirement: 'optional',
      },
    });

    expect(renderMergeReadyStatus(status)).toEqual({
      level: 'error',
      message: [
        '❌ Required checks are failing',
        'Target: current branch feat/merge-ready (robhowley/pi-userland)',
        'PR: #42 — Compose merge-ready status boundary',
        'State: blocked',
        'Open items:',
        '- Required checks are failing',
        '  - linting ❌ — https://github.com/robhowley/pi-userland/actions/runs/123/jobs/456',
        '  - PR Title Check ❌',
      ].join('\n'),
    });
  });

  it('renders URL-only open-item details uniformly', () => {
    const status = createMergeReadyStatus({
      generatedAt: GENERATED_AT,
      target: CURRENT_BRANCH_TARGET,
      pr: buildOpenPr(),
      openItems: [
        {
          id: 'changes_requested',
          summary: 'Changes requested by reviewers',
          details: [
            {
              label: 'alice requested changes',
              url: 'https://github.com/robhowley/pi-userland/pull/42#pullrequestreview-123456',
            },
          ],
        },
      ],
    });

    expect(renderMergeReadyStatus(status)).toEqual({
      level: 'error',
      message: [
        '🔁 Changes requested by reviewers',
        'Target: current branch feat/merge-ready (robhowley/pi-userland)',
        'PR: #42 — Compose merge-ready status boundary',
        'State: blocked',
        'Open items:',
        '- Changes requested by reviewers',
        '  - alice requested changes — https://github.com/robhowley/pi-userland/pull/42#pullrequestreview-123456',
      ].join('\n'),
    });
  });

  it('registers the /merge-ready command, status-bar hooks, and merge_ready_status tool from the default export', () => {
    const { api, getCommand } = createMockAPI();

    mergeReadyExtension(api as Parameters<typeof mergeReadyExtension>[0]);

    expect(api.on).toHaveBeenCalledTimes(8);
    expect(api.on).toHaveBeenCalledWith('session_start', expect.any(Function));
    expect(api.on).toHaveBeenCalledWith('turn_end', expect.any(Function));
    expect(api.on).toHaveBeenCalledWith('session_shutdown', expect.any(Function));
    expect(api.on).toHaveBeenCalledWith('agent_settled', expect.any(Function));
    expect(api.on).toHaveBeenCalledWith('before_agent_start', expect.any(Function));
    expect(api.on).toHaveBeenCalledWith('agent_start', expect.any(Function));
    expect(api.registerShortcut).not.toHaveBeenCalled();
    expect(api.registerCommand).toHaveBeenCalledTimes(1);
    expect(api.registerCommand).toHaveBeenCalledWith(
      MERGE_READY_COMMAND_NAME,
      expect.objectContaining({
        description:
          'Show merge readiness for the current pull request or an explicit pull request URL',
        handler: expect.any(Function),
      }),
    );
    expect(getCommand(MERGE_READY_COMMAND_NAME)).toBeTypeOf('function');
    expect(api.registerTool).toHaveBeenCalledTimes(1);
    expect(api.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'merge_ready_status',
        execute: expect.any(Function),
      }),
    );
  });

  it('renders concise ready output by default', async () => {
    const { api, assertDone, getCommand } = createMockAPI([
      ...createGitDiscoveryCalls({ timeout: MERGE_READY_COMMAND_TIMEOUT_MS }),
      createPullRequestViewSuccessCall(buildPullRequestPayload(), {
        timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
      }),
      createConversationsSuccessCall(
        buildConversationsPayload({
          reviewThreads: {
            nodes: [{ isResolved: true }],
            pageInfo: { hasNextPage: false },
          },
        }),
        { timeout: MERGE_READY_COMMAND_TIMEOUT_MS },
      ),
    ]);

    mergeReadyExtension(api);
    const handler = getCommand(MERGE_READY_COMMAND_NAME);
    const ctx = createCommandContext();

    await handler?.('', ctx);

    assertDone();
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(MERGE_READY_STATUS_BAR_KEY, '✅ #42 Ready');
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      [
        '✅ Ready to merge',
        'Target: current branch feat/merge-ready (robhowley/pi-userland)',
        'PR: #42 — Compose merge-ready status boundary',
        'State: ready',
        'Open items: none',
      ].join('\n'),
      'info',
    );
  });

  it('renders merged lifecycle output distinctly from ready', async () => {
    const { api, assertDone, getCommand } = createMockAPI([
      ...createGitDiscoveryCalls({ timeout: MERGE_READY_COMMAND_TIMEOUT_MS }),
      createPullRequestViewSuccessCall(
        buildPullRequestPayload({
          state: 'MERGED',
        }),
        { timeout: MERGE_READY_COMMAND_TIMEOUT_MS },
      ),
    ]);

    mergeReadyExtension(api);
    const handler = getCommand(MERGE_READY_COMMAND_NAME);
    const ctx = createCommandContext();

    await handler?.('', ctx);

    assertDone();
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(MERGE_READY_STATUS_BAR_KEY, '🎉 #42 Merged');
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      [
        '🎉 PR is already merged',
        'Target: current branch feat/merge-ready (robhowley/pi-userland)',
        'PR: #42 — Compose merge-ready status boundary',
        'State: unknown',
        'Open items: none',
      ].join('\n'),
      'info',
    );
  });

  it('renders requested reviewers under pending review output', async () => {
    const { api, assertDone, getCommand } = createMockAPI([
      ...createGitDiscoveryCalls({ timeout: MERGE_READY_COMMAND_TIMEOUT_MS }),
      createPullRequestViewSuccessCall(
        buildPullRequestPayload(REQUESTED_REVIEWER_SCENARIO.pullRequestOverrides),
        { timeout: MERGE_READY_COMMAND_TIMEOUT_MS },
      ),
      createConversationsSuccessCall(buildConversationsPayload(), {
        timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
      }),
    ]);

    mergeReadyExtension(api);
    const handler = getCommand(MERGE_READY_COMMAND_NAME);
    const ctx = createCommandContext();

    await handler?.('', ctx);

    assertDone();
    expect(ctx.ui.setStatus).toHaveBeenCalledWith(
      MERGE_READY_STATUS_BAR_KEY,
      '👀 #42 Review pending',
    );
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      [
        '👀 Waiting for review',
        'Target: current branch feat/merge-ready (robhowley/pi-userland)',
        'PR: #42 — Compose merge-ready status boundary',
        'State: pending',
        'Open items:',
        '- Waiting for review',
        '  - @alice',
        '  - team/core-reviewers',
      ].join('\n'),
      'warning',
    );
  });

  it('syncs the ambient status bar cache from the command status without an extra fetch', async () => {
    const { api, assertDone, getCommand } = createMockAPI([
      ...createGitDiscoveryCalls({ timeout: MERGE_READY_COMMAND_TIMEOUT_MS }),
      createPullRequestViewSuccessCall(buildPullRequestPayload(), {
        timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
      }),
      createConversationsSuccessCall(
        buildConversationsPayload({
          reviewThreads: {
            nodes: [{ isResolved: true }],
            pageInfo: { hasNextPage: false },
          },
        }),
        { timeout: MERGE_READY_COMMAND_TIMEOUT_MS },
      ),
      createCurrentBranchProbeCall({ timeout: MERGE_READY_STATUS_BAR_TIMEOUT_MS }),
    ]);

    mergeReadyExtension(api);
    const handler = getCommand(MERGE_READY_COMMAND_NAME);
    const ctx = createCommandContext();

    await handler?.('', ctx);

    const refreshCtx = {
      cwd: ctx.cwd,
      hasUI: true,
      ui: {
        setStatus: vi.fn(),
      },
    };
    const refreshed = await refreshMergeReadyStatusBar({
      exec: api.exec,
      ctx: refreshCtx,
      now: new Date(GENERATED_AT).getTime() + MERGE_READY_STATUS_BAR_TTL_MS - 1,
    });

    assertDone();
    expect(refreshed).toEqual({ text: '✅ #42 Ready', cached: true });
    expect(refreshCtx.ui.setStatus).toHaveBeenCalledWith(
      MERGE_READY_STATUS_BAR_KEY,
      '✅ #42 Ready',
    );
  });

  it('captures ambient ownership before current-branch status fetch and passes it into sync', async () => {
    const status = createMergeReadyStatus({
      generatedAt: GENERATED_AT,
      target: CURRENT_BRANCH_TARGET,
      pr: buildOpenPr(),
      signals: {
        draft: false,
        mergeability: 'mergeable',
        checks: 'passing',
        review: 'approved',
        unresolvedConversations: false,
        unresolvedConversationRequirement: 'optional',
      },
    });
    const ownership = { generation: 0, ownerSeq: 1 };
    const events: string[] = [];
    const claimMergeReadyStatusBarOwnership = vi.fn(() => {
      events.push('claim');
      return ownership;
    });
    const getMergeReadyStatus = vi.fn(async () => {
      events.push('get');
      return status;
    });
    const syncMergeReadyStatusBar = vi.fn(() => {
      events.push('sync');
      return { text: '✅ #42 Ready', cached: false };
    });

    try {
      vi.resetModules();
      vi.doMock('../../extensions/merge-ready/status-bar.js', () => ({
        claimMergeReadyStatusBarOwnership,
        syncMergeReadyStatusBar,
      }));
      vi.doMock('../../extensions/merge-ready/merge-ready.js', async () => {
        const actual = await vi.importActual<
          typeof import('../../extensions/merge-ready/merge-ready.js')
        >('../../extensions/merge-ready/merge-ready.js');
        return {
          ...actual,
          getMergeReadyStatus,
        };
      });

      const { registerMergeReadyCommand } =
        await import('../../extensions/merge-ready/commands.js');
      const { api, assertDone, getCommand } = createMockAPI();
      registerMergeReadyCommand(api);
      const handler = getCommand(MERGE_READY_COMMAND_NAME);
      const ctx = createCommandContext();

      expect(handler).toBeTypeOf('function');
      if (!handler) {
        return;
      }

      await handler('', ctx);

      assertDone();
      expect(events).toEqual(['claim', 'get', 'sync']);
      expect(claimMergeReadyStatusBarOwnership).toHaveBeenCalledWith({
        exec: expect.any(Function),
        ctx,
      });
      expect(syncMergeReadyStatusBar).toHaveBeenCalledWith({
        ctx,
        status,
        projectTrusted: false,
        ownership,
      });
    } finally {
      vi.doUnmock('../../extensions/merge-ready/status-bar.js');
      vi.doUnmock('../../extensions/merge-ready/merge-ready.js');
      vi.resetModules();
    }
  });

  it('does not claim ambient ownership for explicit URL status commands', async () => {
    const url = 'https://github.com/shopify/pi/pull/64';
    const status = createMergeReadyStatus({
      generatedAt: GENERATED_AT,
      target: {
        mode: 'url',
        url,
        owner: 'shopify',
        repo: 'pi',
        prNumber: 64,
      },
      pr: {
        lifecycle: 'open',
        number: 64,
        title: 'Support explicit PR URL targets',
        url,
        headRefName: 'feat/explicit-pr-url',
        baseRefName: 'main',
      },
      signals: {
        draft: false,
        mergeability: 'mergeable',
        checks: 'passing',
        review: 'approved',
        unresolvedConversations: false,
        unresolvedConversationRequirement: 'optional',
      },
    });
    const events: string[] = [];
    const claimMergeReadyStatusBarOwnership = vi.fn(() => {
      events.push('claim');
      return { generation: 0, ownerSeq: 1 };
    });
    const getMergeReadyStatus = vi.fn(async () => {
      events.push('get');
      return status;
    });
    const syncMergeReadyStatusBar = vi.fn((options: { ownership?: unknown }) => {
      void options;
      events.push('sync');
      return { text: '✅ #64 Ready', cached: false };
    });

    try {
      vi.resetModules();
      vi.doMock('../../extensions/merge-ready/status-bar.js', () => ({
        claimMergeReadyStatusBarOwnership,
        syncMergeReadyStatusBar,
      }));

      const { registerMergeReadyCommand } =
        await import('../../extensions/merge-ready/commands.js');
      const { api, assertDone, getCommand } = createMockAPI();
      registerMergeReadyCommand(api, {
        createUrlStatusReader: () => getMergeReadyStatus,
      });
      const handler = getCommand(MERGE_READY_COMMAND_NAME);
      const ctx = createCommandContext();

      expect(handler).toBeTypeOf('function');
      if (!handler) {
        return;
      }

      await handler(`--url ${url}`, ctx);

      assertDone();
      expect(events).toEqual(['get', 'sync']);
      expect(claimMergeReadyStatusBarOwnership).not.toHaveBeenCalled();
      expect(syncMergeReadyStatusBar).toHaveBeenCalledTimes(1);
      expect(syncMergeReadyStatusBar.mock.calls[0]?.[0]).not.toHaveProperty('ownership');
    } finally {
      vi.doUnmock('../../extensions/merge-ready/status-bar.js');
      vi.resetModules();
    }
  });

  it('uses trusted project cache TTL settings when command status seeds the ambient cache', async () => {
    const sandbox = createSettingsSandbox();

    try {
      sandbox.writeProjectSettings({
        'pi-merge-ready': {
          cacheTTLSeconds: 5,
        },
      });

      const { api, assertDone, getCommand } = createMockAPI([
        ...createGitDiscoveryCalls({
          cwd: sandbox.cwd,
          timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
        }),
        createPullRequestViewSuccessCall(buildPullRequestPayload(), {
          cwd: sandbox.cwd,
          timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
        }),
        createConversationsSuccessCall(buildConversationsPayload(), {
          cwd: sandbox.cwd,
          timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
        }),
        ...createGitDiscoveryCalls({
          cwd: sandbox.cwd,
          timeout: MERGE_READY_STATUS_BAR_TIMEOUT_MS,
        }),
        createPullRequestViewSuccessCall(buildPullRequestPayload(), {
          cwd: sandbox.cwd,
          timeout: MERGE_READY_STATUS_BAR_TIMEOUT_MS,
        }),
        createConversationsSuccessCall(buildConversationsPayload(), {
          cwd: sandbox.cwd,
          timeout: MERGE_READY_STATUS_BAR_TIMEOUT_MS,
        }),
      ]);

      mergeReadyExtension(api);
      const handler = getCommand(MERGE_READY_COMMAND_NAME);
      const ctx = createCommandContext({
        cwd: sandbox.cwd,
        isProjectTrusted: () => true,
      });

      await handler?.('', ctx);

      const refreshCtx = {
        cwd: ctx.cwd,
        hasUI: true,
        ui: {
          setStatus: vi.fn(),
        },
      };
      const refreshed = await refreshMergeReadyStatusBar({
        exec: api.exec,
        ctx: refreshCtx,
        now: new Date(GENERATED_AT).getTime() + 5_000,
      });

      assertDone();
      expect(refreshed).toMatchObject({ text: '✅ #42 Ready', cached: false });
    } finally {
      sandbox.cleanup();
    }
  });

  it('does not sync URL-targeted command results into the ambient status bar cache', async () => {
    const url = 'https://github.com/shopify/pi/pull/64';
    const { api, assertDone, getCommand } = createMockAPI([
      {
        command: 'gh',
        args: ['pr', 'view', '64', '--repo', 'shopify/pi', '--json', GH_PR_VIEW_JSON_FIELDS],
        cwd: '/repo',
        timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
        result: {
          stdout: `${JSON.stringify(
            buildPullRequestPayload({
              number: 64,
              title: 'Support explicit PR URL targets',
              url,
              headRefName: 'feat/explicit-pr-url',
              baseRefName: 'main',
            }),
          )}\n`,
        },
      },
      createConversationsSuccessCall(buildConversationsPayload(), {
        cwd: '/repo',
        timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
        repositoryOwner: 'shopify',
        repositoryName: 'pi',
        pullRequestNumber: 64,
      }),
      ...createGitDiscoveryCalls({ timeout: MERGE_READY_STATUS_BAR_TIMEOUT_MS }),
      createPullRequestViewSuccessCall(buildPullRequestPayload(), {
        timeout: MERGE_READY_STATUS_BAR_TIMEOUT_MS,
      }),
      createConversationsSuccessCall(buildConversationsPayload(), {
        timeout: MERGE_READY_STATUS_BAR_TIMEOUT_MS,
      }),
    ]);

    mergeReadyExtension(api);
    const handler = getCommand(MERGE_READY_COMMAND_NAME);
    const ctx = createCommandContext();

    await handler?.(`--url ${url}`, ctx);

    const refreshed = await refreshMergeReadyStatusBar({
      exec: api.exec,
      ctx: {
        cwd: ctx.cwd,
        hasUI: true,
        ui: { setStatus: vi.fn() },
      },
      force: false,
      now: new Date(GENERATED_AT).getTime(),
    });

    assertDone();
    expect(ctx.ui.setStatus).not.toHaveBeenCalledWith(
      MERGE_READY_STATUS_BAR_KEY,
      expect.anything(),
    );
    expect(refreshed).toMatchObject({ text: '✅ #42 Ready', cached: false });
  });

  it('keeps optional unresolved comments out of human blocker output', async () => {
    const { api, assertDone, getCommand } = createMockAPI([
      ...createGitDiscoveryCalls({ timeout: MERGE_READY_COMMAND_TIMEOUT_MS }),
      createPullRequestViewSuccessCall(
        buildPullRequestPayload({
          statusCheckRollup: [
            {
              __typename: 'CheckRun',
              workflowName: 'ci',
              name: 'unit',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              detailsUrl: 'https://github.com/robhowley/pi-userland/actions/runs/123/jobs/456',
            },
          ],
        }),
        { timeout: MERGE_READY_COMMAND_TIMEOUT_MS },
      ),
      createConversationsSuccessCall(
        buildConversationsPayload({
          reviewThreads: {
            nodes: [{ isResolved: false }, { isResolved: true }],
            pageInfo: { hasNextPage: false },
          },
        }),
        { timeout: MERGE_READY_COMMAND_TIMEOUT_MS },
      ),
    ]);

    mergeReadyExtension(api);
    const handler = getCommand(MERGE_READY_COMMAND_NAME);
    const ctx = createCommandContext();

    await handler?.('', ctx);

    assertDone();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      [
        '❌ Required checks are failing',
        'Target: current branch feat/merge-ready (robhowley/pi-userland)',
        'PR: #42 — Compose merge-ready status boundary',
        'State: blocked',
        'Open items:',
        '- Required checks are failing',
        '  - ci / unit ❌ — https://github.com/robhowley/pi-userland/actions/runs/123/jobs/456',
      ].join('\n'),
      'error',
    );
  });

  it('renders no-PR unknown output', async () => {
    const { api, assertDone, getCommand } = createMockAPI([
      ...createGitDiscoveryCalls({ timeout: MERGE_READY_COMMAND_TIMEOUT_MS }),
      {
        command: 'gh',
        args: ['pr', 'view', '--json', GH_PR_VIEW_JSON_FIELDS],
        cwd: '/repo',
        timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
        result: {
          code: 1,
          stderr: 'no pull requests found for branch "feat/merge-ready"\n',
        },
      },
    ]);

    mergeReadyExtension(api);
    const handler = getCommand(MERGE_READY_COMMAND_NAME);
    const ctx = createCommandContext();

    await handler?.('', ctx);

    assertDone();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      [
        '❔ No pull request found',
        'Target: current branch feat/merge-ready (robhowley/pi-userland)',
        'State: unknown',
        'Open items:',
        '- No pull request found',
      ].join('\n'),
      'warning',
    );
  });

  it('renders restrained MergeReadyStatus JSON with --json', async () => {
    const { api, assertDone, getCommand } = createMockAPI([
      ...createGitDiscoveryCalls({ timeout: MERGE_READY_COMMAND_TIMEOUT_MS }),
      createPullRequestViewSuccessCall(buildPullRequestPayload(), {
        timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
      }),
      createConversationsSuccessCall(
        buildConversationsPayload({
          reviewThreads: {
            nodes: [{ isResolved: false }, { isResolved: true }],
            pageInfo: { hasNextPage: false },
          },
        }),
        { timeout: MERGE_READY_COMMAND_TIMEOUT_MS },
      ),
    ]);

    mergeReadyExtension(api);
    const handler = getCommand(MERGE_READY_COMMAND_NAME);
    const ctx = createCommandContext();

    await handler?.('--json', ctx);

    assertDone();
    const [message, level] = vi.mocked(ctx.ui.notify).mock.calls[0] ?? [];
    expect(level).toBe('info');
    expect(JSON.parse(message as string)).toEqual({
      state: 'ready',
      target: CURRENT_BRANCH_TARGET,
      pr: {
        lifecycle: 'open',
        number: 42,
        title: 'Compose merge-ready status boundary',
        url: 'https://github.com/robhowley/pi-userland/pull/42',
        headRefName: 'feat/merge-ready',
        baseRefName: 'main',
      },
      summary: 'Ready to merge',
      openItems: [],
      signals: {
        draft: false,
        mergeability: 'mergeable',
        checks: 'passing',
        review: 'approved',
        unresolvedConversations: true,
        unresolvedConversationCount: 1,
        unresolvedConversationRequirement: 'optional',
      },
      generatedAt: GENERATED_AT,
    });
  });

  it('accepts --json and --url in either order', async () => {
    const url = 'https://github.com/shopify/pi/pull/64';
    const expectedCalls = [
      {
        command: 'gh',
        args: ['pr', 'view', '64', '--repo', 'shopify/pi', '--json', GH_PR_VIEW_JSON_FIELDS],
        cwd: '/repo',
        timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
        result: {
          stdout: `${JSON.stringify(
            buildPullRequestPayload({
              number: 64,
              title: 'Support explicit PR URL targets',
              url,
              headRefName: 'feat/explicit-pr-url',
              baseRefName: 'main',
            }),
          )}\n`,
        },
      },
      createConversationsSuccessCall(buildConversationsPayload(), {
        cwd: '/repo',
        timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
        repositoryOwner: 'shopify',
        repositoryName: 'pi',
        pullRequestNumber: 64,
      }),
    ];

    for (const args of [`--json --url ${url}`, `--url ${url} --json`]) {
      const { api, assertDone, getCommand } = createMockAPI(expectedCalls);
      mergeReadyExtension(api);
      const handler = getCommand(MERGE_READY_COMMAND_NAME);
      const ctx = createCommandContext();

      await handler?.(args, ctx);

      assertDone();
      const [message] = vi.mocked(ctx.ui.notify).mock.calls[0] ?? [];
      expect(JSON.parse(message as string)).toMatchObject({
        target: {
          mode: 'url',
          url,
        },
      });
    }
  });

  it('reports missing and duplicate --url errors clearly', async () => {
    const { api, getCommand } = createMockAPI();
    mergeReadyExtension(api);
    const handler = getCommand(MERGE_READY_COMMAND_NAME);
    const ctx = createCommandContext();

    await handler?.('--url', ctx);
    await handler?.(
      '--url https://github.com/owner/repo/pull/1 --url https://github.com/owner/repo/pull/2',
      ctx,
    );

    expect(vi.mocked(ctx.ui.notify).mock.calls).toEqual([
      [`Missing value for --url. ${MERGE_READY_COMMAND_USAGE}`, 'error'],
      [`Duplicate --url. ${MERGE_READY_COMMAND_USAGE}`, 'error'],
    ]);
  });

  it.each([
    '--url 64',
    '--json --url branch-name',
    '--url https://gitlab.example/shop/pi/-/merge_requests/7',
  ])('rejects unsupported one-shot target %s before status work starts', async (args) => {
    const { api, getCommand } = createMockAPI();
    mergeReadyExtension(api);
    const handler = getCommand(MERGE_READY_COMMAND_NAME)!;
    const ctx = createCommandContext();

    await expect(handler(args, ctx)).resolves.toBeUndefined();

    expect(api.exec).not.toHaveBeenCalled();
    expect(ctx.ui.setStatus).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledOnce();
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining('No merge-ready provider recognizes'),
      'error',
    );
  });
});
