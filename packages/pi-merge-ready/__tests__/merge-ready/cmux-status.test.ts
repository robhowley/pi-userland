import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyMergeReadyAttention,
  createMergeReadyCmuxAction,
  createMergeReadyCmuxPublisher,
  type MergeReadyAttentionBucket,
  type MergeReadyCmuxEventEmitter,
} from '../../extensions/merge-ready/cmux-status.js';
import { createMergeReadyStatus } from '../../extensions/merge-ready/status.js';
import type {
  MergeReadyOpenItemId,
  MergeReadyStatus,
  PullRequestLifecycle,
} from '../../extensions/merge-ready/types.js';

const STATUS_EVENT = 'pi-cmux-junction:status';
const NOTIFY_EVENT = 'pi-cmux-junction:notify';
const sandboxes: Array<() => void> = [];
type CmuxEmit = MergeReadyCmuxEventEmitter['emit'];

function createEmitMock(implementation: CmuxEmit = () => undefined) {
  return vi.fn(implementation);
}

function createPullRequestStatus(
  options: { number?: number; url?: string } = {},
): MergeReadyStatus {
  const number = options.number ?? 170;
  return createMergeReadyStatus({
    generatedAt: '2026-08-17T00:00:00.000Z',
    pr: {
      lifecycle: 'open',
      number,
      title: 'Link the cmux status pill',
      url: options.url ?? `https://github.com/robhowley/pi-userland/pull/${String(number)}`,
      headRefName: 'feat/linked-cmux-pill',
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

function createStatusWithItems(
  ids: MergeReadyOpenItemId[],
  options: { number?: number; url?: string; lifecycle?: PullRequestLifecycle } = {},
): MergeReadyStatus {
  const status = createPullRequestStatus(options);
  return createMergeReadyStatus({
    generatedAt: status.generatedAt,
    pr: { ...status.pr!, lifecycle: options.lifecycle ?? 'open' },
    signals: status.signals,
    openItems: ids.map((id) => ({ id, summary: id })),
  });
}

const ATTENTION_ITEM: Record<
  Exclude<MergeReadyAttentionBucket, 'unknown' | 'ready'>,
  MergeReadyOpenItemId
> = {
  waiting: 'ci_running',
  action_required: 'ci_failing',
  quiet_blocked: 'draft',
};

function createAttentionStatus(
  bucket: Exclude<MergeReadyAttentionBucket, 'unknown'>,
  number = 170,
) {
  return createStatusWithItems(bucket === 'ready' ? [] : [ATTENTION_ITEM[bucket]], { number });
}

function notificationCalls(emit: ReturnType<typeof createEmitMock>) {
  return emit.mock.calls
    .filter(([channel]) => channel === NOTIFY_EVENT)
    .map(([, data]) => data as { producer: string; title: string; subtitle: string; body: string });
}

function statusSnapshot(value?: string, format?: 'markdown') {
  return {
    producer: 'pi-merge-ready',
    statuses:
      value === undefined
        ? []
        : [{ key: 'current-branch', value, ...(format === undefined ? {} : { format }) }],
  };
}

function createSandbox() {
  const originalAgentDir = process.env['PI_CODING_AGENT_DIR'];
  const root = mkdtempSync(join(tmpdir(), 'pi-merge-ready-cmux-'));
  const cwd = join(root, 'repo');
  const agentDir = join(root, 'agent');
  mkdirSync(cwd, { recursive: true });
  process.env['PI_CODING_AGENT_DIR'] = agentDir;

  const writeJson = (path: string, value: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(value), 'utf8');
  };
  sandboxes.push(() => {
    if (originalAgentDir === undefined) delete process.env['PI_CODING_AGENT_DIR'];
    else process.env['PI_CODING_AGENT_DIR'] = originalAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  return {
    cwd,
    writeGlobal(value: unknown) {
      writeJson(join(agentDir, 'settings.json'), value);
    },
    writeProject(value: unknown) {
      writeJson(join(cwd, '.pi', 'settings.json'), value);
    },
  };
}

function eligibleEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    CMUX_WORKSPACE_ID: ' workspace:1 ',
    CMUX_SOCKET_PATH: ' /tmp/cmux.sock ',
    ...overrides,
  };
}

function createPublisher(
  options: {
    env?: NodeJS.ProcessEnv;
    mode?: string;
    projectTrusted?: boolean;
    emit?: CmuxEmit;
  } = {},
) {
  const sandbox = createSandbox();
  return createMergeReadyCmuxPublisher({
    cwd: sandbox.cwd,
    mode: options.mode ?? 'tui',
    projectTrusted: options.projectTrusted ?? false,
    env: options.env ?? eligibleEnv(),
    events: { emit: options.emit ?? createEmitMock() },
  });
}

afterEach(() => {
  while (sandboxes.length > 0) sandboxes.pop()?.();
  vi.restoreAllMocks();
});

describe('merge-ready cmux status', () => {
  it('withdraws only confirmed no_pull_request and preserves ambiguous Unknown rendering', () => {
    const noPullRequest = createMergeReadyStatus({
      generatedAt: '2026-08-17T00:00:00.000Z',
      pr: null,
    });
    const ambiguous = createMergeReadyStatus({
      generatedAt: '2026-08-17T00:00:00.000Z',
      pr: null,
      hasPr: true,
      openItems: [{ id: 'status_ambiguous', summary: 'Unknown' }],
    });

    expect(createMergeReadyCmuxAction(noPullRequest, '❔ No PR')).toEqual({ kind: 'clear' });
    expect(createMergeReadyCmuxAction(ambiguous, '❔ Unknown')).toEqual({
      kind: 'set',
      value: '❔ Unknown',
    });
  });

  it('links only the PR token and emits the complete public snapshot without targeting fields', async () => {
    const action = createMergeReadyCmuxAction(createPullRequestStatus(), '✅ #170 Ready');
    const value = '✅ [PR #170](https://github.com/robhowley/pi-userland/pull/170) Ready';
    expect(action).toEqual({ kind: 'set', value, format: 'markdown' });
    const emit = createEmitMock();
    const publisher = createPublisher({ emit })!;
    publisher.enqueue(action);
    await publisher.shutdown();

    expect(emit.mock.calls).toEqual([
      [STATUS_EVENT, statusSnapshot(value, 'markdown')],
      [STATUS_EVENT, statusSnapshot()],
    ]);
  });

  it('replaces a linked status with unlinked Unknown, then withdraws confirmed absence', () => {
    const emit = createEmitMock();
    const publisher = createPublisher({ emit })!;
    publisher.enqueue(createMergeReadyCmuxAction(createPullRequestStatus(), '✅ #170 Ready'));
    publisher.enqueue({ kind: 'set', value: '❔ Unknown' });
    publisher.enqueue(
      createMergeReadyCmuxAction(
        createMergeReadyStatus({ generatedAt: '2026-08-17T00:00:00.000Z', pr: null }),
        '❔ No PR',
      ),
    );
    expect(emit.mock.calls.slice(1)).toEqual([
      [STATUS_EVENT, statusSnapshot('❔ Unknown')],
      [STATUS_EVENT, statusSnapshot()],
    ]);
  });

  it.each(['merged', 'closed'] as const)('keeps a %s PR visible', (lifecycle) => {
    expect(
      createMergeReadyCmuxAction(createStatusWithItems([], { lifecycle }), `✅ #170 ${lifecycle}`),
    ).toEqual({
      kind: 'set',
      value: `✅ [PR #170](https://github.com/robhowley/pi-userland/pull/170) ${lifecycle}`,
      format: 'markdown',
    });
  });

  it('ignores explicit-URL actions and observations without resetting the current-branch baseline', () => {
    const emit = createEmitMock();
    const publisher = createPublisher({ emit })!;
    const status = createAttentionStatus('action_required');
    const urlStatus: MergeReadyStatus = {
      ...status,
      target: {
        mode: 'url',
        url: status.pr!.url,
        owner: 'robhowley',
        repo: 'pi-userland',
        prNumber: 170,
      },
    };
    publisher.observeAttention(createAttentionStatus('waiting'));
    publisher.enqueue(createMergeReadyCmuxAction(urlStatus, '❌ #170 Checks failing'));
    publisher.observeAttention(urlStatus);
    expect(emit).not.toHaveBeenCalled();
    publisher.observeAttention(createAttentionStatus('ready'));
    expect(notificationCalls(emit)).toHaveLength(1);
    expect(notificationCalls(emit)[0]?.body).toContain('✅ Ready to merge');
  });

  it.each([
    { name: 'eligible TUI', mode: 'tui', env: eligibleEnv(), active: true },
    { name: 'print mode', mode: 'print', env: eligibleEnv(), active: false },
    { name: 'RPC mode', mode: 'rpc', env: eligibleEnv(), active: false },
    { name: 'JSON mode', mode: 'json', env: eligibleEnv(), active: false },
    { name: 'missing mode', mode: '', env: eligibleEnv(), active: false },
    {
      name: 'blank workspace',
      mode: 'tui',
      env: eligibleEnv({ CMUX_WORKSPACE_ID: '  ' }),
      active: false,
    },
    {
      name: 'missing workspace',
      mode: 'tui',
      env: eligibleEnv({ CMUX_WORKSPACE_ID: undefined }),
      active: false,
    },
    {
      name: 'blank socket',
      mode: 'tui',
      env: eligibleEnv({ CMUX_SOCKET_PATH: '\t' }),
      active: false,
    },
    {
      name: 'missing socket',
      mode: 'tui',
      env: eligibleEnv({ CMUX_SOCKET_PATH: undefined }),
      active: false,
    },
    { name: 'nonblank CI', mode: 'tui', env: eligibleEnv({ CI: '0' }), active: false },
    { name: 'blank CI', mode: 'tui', env: eligibleEnv({ CI: ' ' }), active: true },
    { name: 'nested tmux', mode: 'tui', env: eligibleEnv({ TMUX: '/tmp/tmux' }), active: true },
  ])('$name eligibility is $active', async ({ mode, env, active }) => {
    const emit = createEmitMock();
    const publisher = createPublisher({ mode, env, emit });
    expect(publisher !== null).toBe(active);
    publisher?.enqueue({ kind: 'set', value: 'Ready' });
    publisher?.observeAttention(createAttentionStatus('waiting'));
    publisher?.observeAttention(createAttentionStatus('ready'));
    await publisher?.shutdown();
    if (!active) expect(emit).not.toHaveBeenCalled();
  });

  it('makes no event call when disabled, including attempted notification and shutdown', async () => {
    const sandbox = createSandbox();
    sandbox.writeGlobal({ 'pi-merge-ready': { cmux: { enabled: false } } });
    const emit = createEmitMock();
    const publisher = createMergeReadyCmuxPublisher({
      cwd: sandbox.cwd,
      mode: 'tui',
      projectTrusted: false,
      env: eligibleEnv(),
      events: { emit },
    });
    publisher?.enqueue({ kind: 'set', value: 'Ready' });
    publisher?.observeAttention(createAttentionStatus('waiting'));
    publisher?.observeAttention(createAttentionStatus('ready'));
    await publisher?.shutdown();
    expect(publisher).toBeNull();
    expect(emit).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'defaults enabled', global: {}, project: {}, trusted: false, active: true },
    {
      name: 'global false',
      global: { 'pi-merge-ready': { cmux: { enabled: false } } },
      project: {},
      trusted: false,
      active: false,
    },
    {
      name: 'trusted project overrides global',
      global: { 'pi-merge-ready': { cmux: { enabled: false } } },
      project: { 'pi-merge-ready': { cmux: { enabled: true } } },
      trusted: true,
      active: true,
    },
    {
      name: 'trusted project disables',
      global: { 'pi-merge-ready': { cmux: { enabled: true } } },
      project: { 'pi-merge-ready': { cmux: { enabled: false } } },
      trusted: true,
      active: false,
    },
    {
      name: 'untrusted project is ignored',
      global: { 'pi-merge-ready': { cmux: { enabled: true } } },
      project: { 'pi-merge-ready': { cmux: { enabled: false } } },
      trusted: false,
      active: true,
    },
    {
      name: 'malformed project falls through',
      global: { 'pi-merge-ready': { cmux: { enabled: false } } },
      project: { 'pi-merge-ready': { cmux: { enabled: 'yes' } } },
      trusted: true,
      active: false,
    },
  ])('$name config layering', async ({ global, project, trusted, active }) => {
    const sandbox = createSandbox();
    sandbox.writeGlobal(global);
    sandbox.writeProject(project);
    const emit = createEmitMock();
    const publisher = createMergeReadyCmuxPublisher({
      cwd: sandbox.cwd,
      mode: 'tui',
      projectTrusted: trusted,
      env: eligibleEnv(),
      events: { emit },
    });
    expect(publisher !== null).toBe(active);
    publisher?.enqueue({ kind: 'clear' });
    await publisher?.shutdown();
    if (!active) expect(emit).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'Meteorite provider URL',
      number: 2033794,
      url: 'https://meteorite.shopify.io/repos/shop/world/pulls/2033794',
    },
    { name: 'generic provider URL', number: 7, url: 'https://code.example/shop/pi/changes/7' },
    { name: 'HTTP provider URL', number: 8, url: 'http://code.example/shop/pi/changes/8' },
  ])('links the $name without rebuilding its destination', ({ number, url }) => {
    expect(
      createMergeReadyCmuxAction(
        createPullRequestStatus({ number, url }),
        `✅ #${String(number)} Ready`,
      ),
    ).toEqual({
      kind: 'set',
      value: `✅ [PR #${String(number)}](${url}) Ready`,
      format: 'markdown',
    });
  });

  it('normalizes provider URLs before linking', () => {
    const status = createPullRequestStatus({
      url: 'HTTPS://Code.Example:443/shop/pi/changes/170?title=hello world',
    });
    expect(createMergeReadyCmuxAction(status, '✅ #170 Ready')).toEqual({
      kind: 'set',
      value: '✅ [PR #170](https://code.example/shop/pi/changes/170?title=hello%20world) Ready',
      format: 'markdown',
    });
  });

  it('escapes Markdown-sensitive URL delimiters without changing the URL', () => {
    const status = createPullRequestStatus({
      url: 'https://code.example/shop/repo(with)/changes/170?note=(a)\\b#part=(c)\\d',
    });
    expect(createMergeReadyCmuxAction(status, '✅ #170 Ready')).toEqual({
      kind: 'set',
      value:
        '✅ [PR #170](https://code.example/shop/repo\\(with\\)/changes/170?note=\\(a\\)\\\\b#part=\\(c\\)\\\\d) Ready',
      format: 'markdown',
    });
  });

  it.each([
    { name: 'non-HTTP URL', url: 'ftp://code.example/shop/pi/changes/170' },
    { name: 'javascript URL', url: 'javascript:alert(1)' },
    { name: 'malformed URL', url: 'https://[invalid' },
    { name: 'invalid URL', url: 'not a URL' },
    { name: 'credentials', url: 'https://user:secret@code.example/170' },
    { name: 'empty userinfo', url: 'https://@code.example/170' },
    { name: 'C0 control', url: 'https://code.example/170\u0000' },
    { name: 'C1 control', url: 'https://code.example/170\u0085' },
    { name: 'embedded newline', url: 'https://code.example/17\n0' },
    { name: 'lone high surrogate', url: 'https://code.example/170\ud800' },
    { name: 'lone low surrogate', url: 'https://code.example/170\udc00' },
    {
      name: 'missing PR token',
      url: 'https://github.com/robhowley/pi-userland/pull/170',
      renderedStatus: '✅ 170 Ready',
    },
    {
      name: 'different PR token',
      url: 'https://github.com/robhowley/pi-userland/pull/170',
      renderedStatus: '✅ #1700 Ready',
    },
  ])('$name keeps the plain action', ({ url, renderedStatus = '✅ #170 Ready' }) => {
    expect(createMergeReadyCmuxAction(createPullRequestStatus({ url }), renderedStatus)).toEqual({
      kind: 'set',
      value: renderedStatus,
    });
  });

  it.each([1_024, 1_025])('caps the complete Markdown value at 1024 UTF-8 bytes (%i)', (bytes) => {
    const prefix = 'https://code.example/';
    const overhead = Buffer.byteLength('✅ [PR #170]() Ready', 'utf8');
    const url = `${prefix}${'a'.repeat(bytes - overhead - Buffer.byteLength(prefix))}`;
    const action = createMergeReadyCmuxAction(createPullRequestStatus({ url }), '✅ #170 Ready');
    expect(action).toEqual(
      bytes === 1_024
        ? { kind: 'set', value: `✅ [PR #170](${url}) Ready`, format: 'markdown' }
        : { kind: 'set', value: '✅ #170 Ready' },
    );
  });

  it('measures normalized and escaped URL bytes, not raw URL length', () => {
    const url = `https://code.example/${'é('.repeat(160)}`;
    expect(url.length).toBeLessThan(1_024);
    expect(createMergeReadyCmuxAction(createPullRequestStatus({ url }), '✅ #170 Ready')).toEqual({
      kind: 'set',
      value: '✅ #170 Ready',
    });
  });

  it('caps oversized plain captions at whole UTF-8 characters without clipping Markdown', () => {
    const caption = `✅ #170 ${'😀'.repeat(400)}`;
    const action = createMergeReadyCmuxAction(createPullRequestStatus(), caption);
    const expected = `✅ #170 ${'😀'.repeat(253)}`;
    expect(action).toEqual({ kind: 'set', value: expected });
    expect(Buffer.byteLength(expected, 'utf8')).toBeLessThanOrEqual(1_024);
  });

  it('dedupes identical snapshots but treats plain and Markdown formats as distinct', async () => {
    const emit = createEmitMock();
    const publisher = createPublisher({ emit })!;
    publisher.enqueue({ kind: 'set', value: '✅ #170 Ready' });
    publisher.enqueue({ kind: 'set', value: '✅ #170 Ready' });
    publisher.enqueue({ kind: 'set', value: '✅ #170 Ready', format: 'markdown' });
    await publisher.shutdown();
    expect(emit.mock.calls).toEqual([
      [STATUS_EVENT, statusSnapshot('✅ #170 Ready')],
      [STATUS_EVENT, statusSnapshot('✅ #170 Ready', 'markdown')],
      [STATUS_EVENT, statusSnapshot()],
    ]);
  });

  it('publishes every changed snapshot immediately instead of keeping a pending queue', async () => {
    const emit = createEmitMock(() => new Promise<void>(() => undefined));
    const publisher = createPublisher({ emit })!;
    for (const value of ['A', 'B', 'C']) publisher.enqueue({ kind: 'set', value });
    await publisher.shutdown();
    expect(emit.mock.calls).toEqual([
      [STATUS_EVENT, statusSnapshot('A')],
      [STATUS_EVENT, statusSnapshot('B')],
      [STATUS_EVENT, statusSnapshot('C')],
      [STATUS_EVENT, statusSnapshot()],
    ]);
  });

  it('works without an event bus or Junction listener and never needs a fallback', async () => {
    const sandbox = createSandbox();
    const publisher = createMergeReadyCmuxPublisher({
      cwd: sandbox.cwd,
      mode: 'tui',
      projectTrusted: false,
      env: eligibleEnv(),
    })!;
    expect(() => {
      publisher.enqueue({ kind: 'set', value: 'Ready' });
      publisher.observeAttention(createAttentionStatus('waiting'));
      publisher.observeAttention(createAttentionStatus('ready'));
    }).not.toThrow();
    await expect(publisher.shutdown()).resolves.toBeUndefined();
  });

  it.each(['sync', 'async'] as const)(
    'swallows %s emitter failures and dedupes attempted status',
    async (failure) => {
      const emit = createEmitMock(() => {
        if (failure === 'sync') throw new Error('Junction unavailable');
        return Promise.reject(new Error('Junction unavailable'));
      });
      const publisher = createPublisher({ emit })!;
      publisher.enqueue({ kind: 'set', value: 'A' });
      publisher.enqueue({ kind: 'set', value: 'A' });
      publisher.observeAttention(createAttentionStatus('waiting'));
      publisher.observeAttention(createAttentionStatus('ready'));
      await expect(publisher.shutdown()).resolves.toBeUndefined();
      expect(emit.mock.calls).toEqual([
        [STATUS_EVENT, statusSnapshot('A')],
        [
          NOTIFY_EVENT,
          {
            producer: 'pi-merge-ready',
            title: 'Merge Ready',
            subtitle: 'robhowley/pi-userland PR #170',
            body: 'robhowley/pi-userland PR #170 · ✅ Ready to merge',
          },
        ],
        [STATUS_EVENT, statusSnapshot()],
      ]);
    },
  );

  it('closes intake before withdrawal and makes shutdown idempotent', async () => {
    const emit = createEmitMock();
    const publisher = createPublisher({ emit })!;
    publisher.enqueue({ kind: 'set', value: 'current' });
    publisher.observeAttention(createAttentionStatus('waiting'));
    const shutdown = publisher.shutdown();
    expect(publisher.shutdown()).toBe(shutdown);
    publisher.enqueue({ kind: 'set', value: 'late' });
    publisher.observeAttention(createAttentionStatus('ready'));
    publisher.observeUnknown();
    await shutdown;
    expect(emit.mock.calls).toEqual([
      [STATUS_EVENT, statusSnapshot('current')],
      [STATUS_EVENT, statusSnapshot()],
    ]);
  });

  it('keeps status, attention, and closure scoped to each publisher', async () => {
    const firstEmit = createEmitMock();
    const secondEmit = createEmitMock();
    const first = createPublisher({ emit: firstEmit })!;
    const second = createPublisher({ emit: secondEmit })!;
    first.enqueue({ kind: 'set', value: 'Ready' });
    second.enqueue({ kind: 'set', value: 'Ready' });
    first.observeAttention(createAttentionStatus('waiting'));
    second.observeAttention(createAttentionStatus('ready'));
    expect(notificationCalls(secondEmit)).toHaveLength(0);
    await first.shutdown();
    first.observeAttention(createAttentionStatus('ready'));
    second.observeAttention(createAttentionStatus('action_required'));
    expect(notificationCalls(firstEmit)).toHaveLength(0);
    expect(notificationCalls(secondEmit)).toHaveLength(1);
    expect(secondEmit.mock.calls[0]).toEqual([STATUS_EVENT, statusSnapshot('Ready')]);
    await second.shutdown();
  });

  it('rejects reentrant work during withdrawal', async () => {
    const emit = createEmitMock();
    const publisher = createPublisher({ emit })!;
    publisher.observeAttention(createAttentionStatus('waiting'));
    emit.mockImplementation(() => {
      publisher.enqueue({ kind: 'set', value: 'reentrant' });
      publisher.observeAttention(createAttentionStatus('ready'));
      void publisher.shutdown();
    });
    await publisher.shutdown();
    expect(emit.mock.calls).toEqual([[STATUS_EVENT, statusSnapshot()]]);
  });

  it('withdraws on shutdown even after an earlier clear', async () => {
    const emit = createEmitMock();
    const publisher = createPublisher({ emit })!;
    publisher.enqueue({ kind: 'clear' });
    publisher.enqueue({ kind: 'clear' });
    await publisher.shutdown();
    expect(emit.mock.calls).toEqual([
      [STATUS_EVENT, statusSnapshot()],
      [STATUS_EVENT, statusSnapshot()],
    ]);
  });

  describe('attention notifications', () => {
    it.each([
      ['no_pull_request', 'unknown'],
      ['status_ambiguous', 'unknown'],
      ['merge_conflicts', 'action_required'],
      ['branch_out_of_date', 'action_required'],
      ['merge_blocked', 'action_required'],
      ['draft', 'quiet_blocked'],
      ['ci_failing', 'action_required'],
      ['changes_requested', 'action_required'],
      ['unresolved_conversations', 'quiet_blocked'],
      ['ci_missing', 'quiet_blocked'],
      ['ci_running', 'waiting'],
      ['review_pending', 'waiting'],
    ] satisfies Array<[MergeReadyOpenItemId, MergeReadyAttentionBucket]>)(
      'maps %s to %s',
      (item, expected) => {
        expect(classifyMergeReadyAttention(createStatusWithItems([item])).bucket).toBe(expected);
      },
    );

    it('maps a valid open PR without open items to ready', () => {
      expect(classifyMergeReadyAttention(createStatusWithItems([])).bucket).toBe('ready');
    });

    it.each([
      ['no PR', createMergeReadyStatus({ generatedAt: '2026-08-17T00:00:00.000Z', pr: null })],
      [
        'malformed PR URL',
        createStatusWithItems([], { url: 'https://github.com/owner/repo/pull/nope' }),
      ],
      [
        'mismatched PR number',
        createStatusWithItems([], { url: 'https://github.com/owner/repo/pull/171' }),
      ],
      [
        'non-GitHub provider URL',
        createStatusWithItems([], {
          url: 'https://meteorite.shopify.io/repos/shop/world/pulls/2033794',
        }),
      ],
      ['unsafe PR number', createStatusWithItems([], { number: Number.MAX_SAFE_INTEGER + 1 })],
      ['closed PR', createStatusWithItems([], { lifecycle: 'closed' })],
      ['merged PR', createStatusWithItems([], { lifecycle: 'merged' })],
    ])('maps %s to unknown', (_name, status) => {
      expect(classifyMergeReadyAttention(status).bucket).toBe('unknown');
    });

    it.each([
      {
        items: ['status_ambiguous', 'merge_conflicts', 'draft', 'ci_running'],
        bucket: 'action_required',
        reason: 'merge_conflicts',
      },
      {
        items: ['changes_requested', 'ci_failing', 'merge_blocked', 'branch_out_of_date'],
        bucket: 'action_required',
        reason: 'branch_out_of_date',
      },
      {
        items: ['draft', 'unresolved_conversations', 'ci_running'],
        bucket: 'quiet_blocked',
        reason: null,
      },
      { items: ['review_pending', 'ci_running'], bucket: 'waiting', reason: null },
      { items: ['ci_missing', 'ci_running'], bucket: 'waiting', reason: null },
    ] as const)('applies mixed precedence for $items', ({ items, bucket, reason }) => {
      const attention = classifyMergeReadyAttention(createStatusWithItems([...items]));
      expect(attention.bucket).toBe(bucket);
      expect(attention.bucket === 'unknown' ? undefined : attention.reason).toBe(reason);
    });

    it.each([
      [
        [
          'merge_conflicts',
          'branch_out_of_date',
          'merge_blocked',
          'ci_failing',
          'changes_requested',
        ],
        'merge_conflicts',
      ],
      [
        ['branch_out_of_date', 'merge_blocked', 'ci_failing', 'changes_requested'],
        'branch_out_of_date',
      ],
      [['merge_blocked', 'ci_failing', 'changes_requested'], 'merge_blocked'],
      [['ci_failing', 'changes_requested'], 'ci_failing'],
      [['changes_requested'], 'changes_requested'],
    ] satisfies Array<[MergeReadyOpenItemId[], MergeReadyOpenItemId]>)(
      'selects action reason %s from %j',
      (items, reason) => {
        const attention = classifyMergeReadyAttention(createStatusWithItems(items));
        expect(attention.bucket === 'unknown' ? null : attention.reason).toBe(reason);
      },
    );

    it('implements the complete 5x5 transition matrix', async () => {
      const buckets: MergeReadyAttentionBucket[] = [
        'unknown',
        'ready',
        'waiting',
        'action_required',
        'quiet_blocked',
      ];
      const notifyingEdges = new Set([
        'ready->action_required',
        'waiting->ready',
        'waiting->action_required',
        'action_required->ready',
        'quiet_blocked->ready',
      ]);
      for (const from of buckets) {
        for (const to of buckets) {
          const emit = createEmitMock();
          const publisher = createPublisher({ emit })!;
          if (from === 'unknown') publisher.observeUnknown();
          else publisher.observeAttention(createAttentionStatus(from));
          if (to === 'unknown') publisher.observeUnknown();
          else publisher.observeAttention(createAttentionStatus(to));
          await publisher.shutdown();
          expect(notificationCalls(emit).length, `${from}->${to}`).toBe(
            notifyingEdges.has(`${from}->${to}`) ? 1 : 0,
          );
        }
      }
    });

    it.each([
      { item: 'merge_conflicts', body: '❌ Merge conflicts need attention' },
      { item: 'branch_out_of_date', body: '🔄 Branch is out of date' },
      { item: 'merge_blocked', body: '❌ GitHub reports merge is blocked' },
      { item: 'ci_failing', body: '❌ Required checks are failing' },
      { item: 'changes_requested', body: '❌ Changes requested by reviewers' },
    ] satisfies Array<{ item: MergeReadyOpenItemId; body: string }>)(
      'uses exact notification text for $item with effects omitted',
      async ({ item, body }) => {
        const emit = createEmitMock();
        const publisher = createPublisher({ emit })!;
        publisher.observeAttention(createAttentionStatus('ready'));
        publisher.observeAttention(createStatusWithItems([item]));
        await publisher.shutdown();
        expect(notificationCalls(emit)).toEqual([
          {
            producer: 'pi-merge-ready',
            title: 'Merge Ready',
            subtitle: 'robhowley/pi-userland PR #170',
            body: `robhowley/pi-userland PR #170 · ${body}`,
          },
        ]);
      },
    );

    it('treats first observations and PR identity changes as baselines', async () => {
      const emit = createEmitMock();
      const publisher = createPublisher({ emit })!;
      publisher.observeAttention(createAttentionStatus('action_required'));
      publisher.observeAttention(createAttentionStatus('ready', 171));
      publisher.observeAttention(createAttentionStatus('action_required', 171));
      publisher.observeAttention(createAttentionStatus('ready', 171));
      await publisher.shutdown();
      expect(notificationCalls(emit).map(({ body }) => body)).toEqual([
        'robhowley/pi-userland PR #171 · ❌ Required checks are failing',
        'robhowley/pi-userland PR #171 · ✅ Ready to merge',
      ]);
    });

    it('keeps same-bucket details, comments, and blocker churn silent', async () => {
      const emit = createEmitMock();
      const publisher = createPublisher({ emit })!;
      const failing = createStatusWithItems(['ci_failing']);
      publisher.observeAttention(failing);
      publisher.observeAttention({
        ...failing,
        openItems: [
          {
            id: 'ci_failing',
            summary: 'Two failures',
            details: [{ label: 'new check', status: 'failing', url: 'https://example.test' }],
          },
        ],
      });
      publisher.observeAttention(createStatusWithItems(['changes_requested']));
      publisher.observeAttention(createStatusWithItems(['merge_conflicts']));
      publisher.observeAttention(createStatusWithItems(['draft']));
      publisher.observeAttention(createStatusWithItems(['unresolved_conversations']));
      await publisher.shutdown();
      expect(notificationCalls(emit)).toHaveLength(0);
    });

    it('unknown observations reset the baseline, while display-only enqueues do not observe', async () => {
      const emit = createEmitMock();
      const publisher = createPublisher({ emit })!;
      publisher.observeAttention(createAttentionStatus('waiting'));
      publisher.observeUnknown();
      publisher.observeAttention(createAttentionStatus('ready'));
      expect(notificationCalls(emit)).toHaveLength(0);
      publisher.observeAttention(createAttentionStatus('waiting'));
      publisher.enqueue({ kind: 'set', value: '❔ Unknown' });
      publisher.observeAttention(createAttentionStatus('ready'));
      await publisher.shutdown();
      expect(notificationCalls(emit)).toHaveLength(1);
    });

    it('stores the baseline before a failed emitter and does not retry unchanged observations', async () => {
      const emit = createEmitMock((channel) => {
        if (channel === NOTIFY_EVENT) throw new Error('notification failed');
      });
      const publisher = createPublisher({ emit })!;
      publisher.observeAttention(createAttentionStatus('waiting'));
      publisher.observeAttention(createAttentionStatus('action_required'));
      publisher.observeAttention(createAttentionStatus('action_required'));
      publisher.enqueue({ kind: 'set', value: 'pill survives' });
      await publisher.shutdown();
      expect(notificationCalls(emit)).toHaveLength(1);
      expect(emit.mock.calls.slice(-2)).toEqual([
        [STATUS_EVENT, statusSnapshot('pill survives')],
        [STATUS_EVENT, statusSnapshot()],
      ]);
    });

    it('emits every notification across repeated cycles without a delivery queue', async () => {
      const emit = createEmitMock(() => new Promise<void>(() => undefined));
      const publisher = createPublisher({ emit })!;
      publisher.observeAttention(createAttentionStatus('waiting'));
      publisher.observeAttention(createAttentionStatus('ready'));
      publisher.observeAttention(createAttentionStatus('action_required'));
      publisher.observeAttention(createAttentionStatus('ready'));
      await publisher.shutdown();
      expect(notificationCalls(emit).map(({ body }) => body)).toEqual([
        'robhowley/pi-userland PR #170 · ✅ Ready to merge',
        'robhowley/pi-userland PR #170 · ❌ Required checks are failing',
        'robhowley/pi-userland PR #170 · ✅ Ready to merge',
      ]);
      expect(emit.mock.calls.at(-1)).toEqual([STATUS_EVENT, statusSnapshot()]);
    });
  });
});
