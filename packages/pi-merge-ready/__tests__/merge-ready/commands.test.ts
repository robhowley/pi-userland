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

const readStackSnapshot = vi.hoisted(() => vi.fn());
vi.mock('../../extensions/merge-ready/stack.js', () => ({
  readMergeReadyStackSnapshot: readStackSnapshot,
}));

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
    compact?: MergeReadyCommandContext['compact'];
    isProjectTrusted?: MergeReadyCommandContext['isProjectTrusted'];
  } = {},
): MergeReadyCommandContext {
  return {
    cwd: options.cwd ?? '/repo',
    mode: options.mode ?? 'tui',
    isIdle: vi.fn(() => true),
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

    expect(api.on).toHaveBeenCalledTimes(9);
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
      owner: api,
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
        owner: api,
        exec: expect.any(Function),
        ctx,
      });
      expect(syncMergeReadyStatusBar).toHaveBeenCalledWith({
        owner: api,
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
        owner: api,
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
      owner: api,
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

type PopupComponent = {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
};

function attachPopup(ctx: MergeReadyCommandContext, onDone?: () => void) {
  const overlays: Array<{
    component: PopupComponent;
    done: ReturnType<typeof vi.fn>;
    requestRender: ReturnType<typeof vi.fn>;
  }> = [];
  ctx.ui.custom = vi.fn((factory) => {
    return new Promise<void>((resolve) => {
      const requestRender = vi.fn();
      const done = vi.fn(() => {
        onDone?.();
        resolve();
      });
      const component = factory(
        { terminal: { rows: 30 }, requestRender } as Parameters<typeof factory>[0],
        { fg: (_color: string, text: string) => text } as Parameters<typeof factory>[1],
        { matches: () => false } as unknown as Parameters<typeof factory>[2],
        done,
      );
      expect(component).not.toBeInstanceOf(Promise);
      overlays.push({ component: component as PopupComponent, done, requestRender });
    });
  }) as NonNullable<MergeReadyCommandContext['ui']['custom']>;
  return overlays;
}

describe('/merge-ready stack', () => {
  beforeEach(() => readStackSnapshot.mockReset());
  afterEach(() => vi.restoreAllMocks());

  it('accepts only the exact stack token and completes it', async () => {
    const { parseMergeReadyCommandArgs, registerMergeReadyCommand } =
      await import('../../extensions/merge-ready/commands.js');
    expect(parseMergeReadyCommandArgs('  stack  ')).toEqual({ ok: true, mode: 'stack' });
    for (const args of [
      'stack stack',
      'stack --json',
      '--json stack',
      'stack auto',
      'stack #1',
      'stack --url https://github.com/o/r/pull/1',
      'Stack',
    ]) {
      expect(parseMergeReadyCommandArgs(args)).toMatchObject({ ok: false });
    }
    const { api } = createMockAPI();
    registerMergeReadyCommand(api);
    const completions = vi.mocked(api.registerCommand).mock.calls[0]?.[1].getArgumentCompletions;
    expect(await completions?.('st')).toEqual([{ value: 'stack', label: 'stack' }]);
    expect(await completions?.('stack ')).toEqual([]);
    expect(await completions?.('')).toEqual([
      { value: 'auto', label: 'auto' },
      { value: 'stack', label: 'stack' },
      { value: '--url', label: '--url' },
      { value: '--json', label: '--json' },
    ]);
  });

  it.each(['rpc', 'json', 'print'] as const)(
    'does no discovery outside interactive mode (%s)',
    async (mode) => {
      const { registerMergeReadyCommand } =
        await import('../../extensions/merge-ready/commands.js');
      const { api, getCommand } = createMockAPI();
      const getStatus = vi.fn();
      const createUrlStatusReader = vi.fn();
      registerMergeReadyCommand(api, { getStatus, createUrlStatusReader });
      const ctx = createCommandContext();
      ctx.mode = mode;
      ctx.hasUI = true;
      attachPopup(ctx);
      await getCommand(MERGE_READY_COMMAND_NAME)?.('stack', ctx);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('requires interactive Pi'),
        'warning',
      );
      expect(ctx.ui.custom).not.toHaveBeenCalled();
      expect(api.exec).not.toHaveBeenCalled();
      expect(getStatus).not.toHaveBeenCalled();
      expect(createUrlStatusReader).not.toHaveBeenCalled();
      expect(readStackSnapshot).not.toHaveBeenCalled();
      expect(ctx.ui.setStatus).not.toHaveBeenCalled();
    },
  );

  it.each(['missing custom', 'no UI', 'legacy missing UI', 'legacy no UI'])(
    'does no reads when interactive UI is unavailable (%s)',
    async (condition) => {
      const { registerMergeReadyCommand } =
        await import('../../extensions/merge-ready/commands.js');
      const { api, getCommand } = createMockAPI();
      registerMergeReadyCommand(api);
      const ctx = createCommandContext();
      if (condition !== 'missing custom') {
        attachPopup(ctx);
        ctx.hasUI = false;
      }
      if (condition.startsWith('legacy')) delete ctx.mode;
      if (condition === 'legacy missing UI') delete ctx.hasUI;
      await getCommand(MERGE_READY_COMMAND_NAME)?.('stack', ctx);
      expect(api.exec).not.toHaveBeenCalled();
      expect(readStackSnapshot).not.toHaveBeenCalled();
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('requires interactive Pi'),
        'warning',
      );
    },
  );

  it.each([
    'stack --json',
    'stack auto',
    'stack stack',
    '--url https://github.com/o/r/pull/1 stack',
  ])('rejects %s before reads or a popup', async (args) => {
    const { registerMergeReadyCommand } = await import('../../extensions/merge-ready/commands.js');
    const { api, getCommand } = createMockAPI();
    registerMergeReadyCommand(api);
    const ctx = createCommandContext();
    attachPopup(ctx);
    await getCommand(MERGE_READY_COMMAND_NAME)?.(args, ctx);
    expect(ctx.ui.custom).not.toHaveBeenCalled();
    expect(api.exec).not.toHaveBeenCalled();
    expect(readStackSnapshot).not.toHaveBeenCalled();
  });

  it.each(['tui', 'legacy'])(
    'opens loading immediately, passes injected readers, and bypasses ownership, sync, and repairs (%s)',
    async (mode) => {
      const { registerMergeReadyCommand } =
        await import('../../extensions/merge-ready/commands.js');
      const statusBar = await import('../../extensions/merge-ready/status-bar.js');
      const claim = vi.spyOn(statusBar, 'claimMergeReadyStatusBarOwnership');
      const sync = vi.spyOn(statusBar, 'syncMergeReadyStatusBar');
      const auto = vi.spyOn(statusBar, 'toggleMergeReadyAutoRepair');
      const { api, getCommand } = createMockAPI();
      const getStatus = vi.fn();
      const createUrlStatusReader = vi.fn();
      registerMergeReadyCommand(api, { getStatus, createUrlStatusReader });
      const ctx = createCommandContext();
      if (mode === 'legacy') delete ctx.mode;
      ctx.hasUI = true;
      const overlays = attachPopup(ctx);
      const pending = getCommand(MERGE_READY_COMMAND_NAME)!('stack', ctx);
      expect(overlays[0]?.component.render(80).join('\n')).toContain(
        'Loading stack through current PR…',
      );
      expect(readStackSnapshot).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(readStackSnapshot).toHaveBeenCalledWith({
        exec: expect.any(Function),
        cwd: '/repo',
        getStatus,
        createUrlStatusReader,
        signal: expect.any(AbortSignal),
      });
      overlays[0]?.component.handleInput?.('\u001b');
      await pending;
      expect(claim).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
      expect(auto).not.toHaveBeenCalled();
      expect(api.exec).not.toHaveBeenCalled();
      expect(api.sendUserMessage).not.toHaveBeenCalled();
      expect(ctx.ui.setStatus).not.toHaveBeenCalled();
      expect(ctx.ui.notify).not.toHaveBeenCalled();
    },
  );

  it('warns for legacy RPC custom noop without starting discovery', async () => {
    const { registerMergeReadyCommand } = await import('../../extensions/merge-ready/commands.js');
    const { api, getCommand } = createMockAPI();
    const getStatus = vi.fn();
    const createUrlStatusReader = vi.fn();
    registerMergeReadyCommand(api, { getStatus, createUrlStatusReader });
    const ctx = createCommandContext();
    delete ctx.mode;
    ctx.hasUI = true;
    ctx.ui.custom = vi.fn(async () => undefined) as NonNullable<
      MergeReadyCommandContext['ui']['custom']
    >;
    await getCommand(MERGE_READY_COMMAND_NAME)!('stack', ctx);
    expect(ctx.ui.custom).toHaveBeenCalledOnce();
    expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('requires interactive Pi'),
      'warning',
    );
    expect(readStackSnapshot).not.toHaveBeenCalled();
    expect(api.exec).not.toHaveBeenCalled();
    expect(getStatus).not.toHaveBeenCalled();
    expect(createUrlStatusReader).not.toHaveBeenCalled();
  });

  it.each(['shutdown', 'replacement'])(
    'does not warn when a noop factory completes after %s',
    async (trigger) => {
      const { registerMergeReadyCommand } =
        await import('../../extensions/merge-ready/commands.js');
      const { api, getCommand, getHandler } = createMockAPI();
      registerMergeReadyCommand(api);
      const ctx = createCommandContext();
      delete ctx.mode;
      ctx.hasUI = true;
      let finish!: () => void;
      ctx.ui.custom = (() =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })) as NonNullable<MergeReadyCommandContext['ui']['custom']>;
      const handler = getCommand(MERGE_READY_COMMAND_NAME)!;
      const first = handler('stack', ctx);
      let second: Promise<void> | undefined;
      if (trigger === 'shutdown') getHandler('session_shutdown')?.({}, ctx);
      else {
        const overlays = attachPopup(ctx);
        second = handler('stack', ctx);
        overlays[0]?.component.handleInput?.('\u001b');
      }
      finish();
      await first;
      await second;
      expect(ctx.ui.notify).not.toHaveBeenCalled();
      expect(readStackSnapshot).not.toHaveBeenCalled();
      expect(api.exec).not.toHaveBeenCalled();
    },
  );

  it.each(['new', 'resume', 'fork', 'reload', 'quit'])(
    'closes in-flight work on session shutdown (%s), safely reopens, and ignores old callbacks',
    async (reason) => {
      const { registerMergeReadyCommand } =
        await import('../../extensions/merge-ready/commands.js');
      const { api, getCommand, getHandler } = createMockAPI();
      registerMergeReadyCommand(api);
      let resolveOld!: (value: unknown) => void;
      readStackSnapshot.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      );
      const ctx = createCommandContext();
      const overlays = attachPopup(ctx);
      const first = getCommand(MERGE_READY_COMMAND_NAME)!('stack', ctx);
      await Promise.resolve();
      const oldSignal = readStackSnapshot.mock.calls[0]?.[0].signal as AbortSignal;
      getHandler('session_shutdown')?.({ reason }, ctx);
      expect(oldSignal.aborted).toBe(true);
      expect(overlays[0]?.done).toHaveBeenCalledTimes(1);
      const second = getCommand(MERGE_READY_COMMAND_NAME)!('stack', ctx);
      await first;
      await Promise.resolve();
      resolveOld({ kind: 'current', reason: 'late old response', readAt: GENERATED_AT });
      await Promise.resolve();
      await Promise.resolve();
      expect(overlays[0]?.requestRender).not.toHaveBeenCalled();
      expect(overlays[1]?.done).not.toHaveBeenCalled();
      getHandler('session_shutdown')?.({ reason }, ctx);
      overlays[0]?.component.dispose?.();
      overlays[1]?.component.handleInput?.('\u001b');
      await second;
      expect(overlays[0]?.done).toHaveBeenCalledTimes(1);
      expect(overlays[1]?.done).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['replacement', 'shutdown'])(
    'preserves a newer interaction opened reentrantly during %s',
    async (trigger) => {
      const { registerMergeReadyCommand } =
        await import('../../extensions/merge-ready/commands.js');
      const { api, getCommand, getHandler } = createMockAPI();
      registerMergeReadyCommand(api);
      readStackSnapshot.mockImplementation(() => new Promise(() => {}));
      const ctx = createCommandContext();
      const handler = getCommand(MERGE_READY_COMMAND_NAME)!;
      let reentrant: Promise<void> | undefined;
      const overlays = attachPopup(ctx, () => {
        if (overlays.length === 1) reentrant = handler('stack', ctx);
      });
      const first = handler('stack', ctx);
      if (trigger === 'replacement') await handler('stack', ctx);
      else getHandler('session_shutdown')?.({}, ctx);
      await first;
      expect(overlays).toHaveLength(2);
      expect(overlays[0]?.done).toHaveBeenCalledTimes(1);
      expect(overlays[1]?.done).not.toHaveBeenCalled();
      getHandler('session_shutdown')?.({}, ctx);
      await reentrant;
      expect(overlays[1]?.done).toHaveBeenCalledTimes(1);
    },
  );

  it('replaces an active popup before opening another', async () => {
    const { registerMergeReadyCommand } = await import('../../extensions/merge-ready/commands.js');
    const { api, getCommand, getHandler } = createMockAPI();
    registerMergeReadyCommand(api);
    readStackSnapshot.mockImplementation(() => new Promise(() => {}));
    const ctx = createCommandContext();
    const overlays = attachPopup(ctx);
    const first = getCommand(MERGE_READY_COMMAND_NAME)!('stack', ctx);
    await Promise.resolve();
    const second = getCommand(MERGE_READY_COMMAND_NAME)!('stack', ctx);
    expect(overlays[0]?.done).toHaveBeenCalledTimes(1);
    await first;
    expect(overlays[1]?.done).not.toHaveBeenCalled();
    getHandler('session_shutdown')?.({}, ctx);
    await second;
    expect(overlays[1]?.done).toHaveBeenCalledTimes(1);
  });
});
