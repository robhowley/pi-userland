import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mergeReadyExtension, {
  claimMergeReadyStatusBarOwnership,
  classifyMergeReadyAutoStatus,
  getMergeReadyStatus,
  refreshMergeReadyStatusBar,
  resetMergeReadyStatusBarCache,
  type MergeReadyExec,
  type MergeReadyExecResult,
} from '../../extensions/merge-ready/index.js';
import {
  buildConversationsPayload,
  buildPullRequestPayload,
  createConversationsSuccessCall,
  createCurrentBranchProbeCall,
  createFakeExec,
  createGitDiscoveryCalls,
  createPullRequestViewFailureCall,
  createPullRequestViewSuccessCall,
  type ExpectedExecCall,
} from './test-fixtures.js';

const repo = { id: 'repo-node-id', nameWithOwner: 'robhowley/pi-userland' };
const view = buildPullRequestPayload({ headRepository: { id: repo.id, name: 'pi-userland' } });
const ready = '✅ #42 Ready';
const stack = '✅ #42 PR ready · Merge via stack';
const timeout = 8_000;
const owners: object[] = [];

function membership(
  pr = view,
  position = 1,
  overrides: Record<string, unknown> = {},
  repository = repo,
) {
  return {
    data: {
      repository: {
        ...repository,
        pullRequest: {
          id: 'pr-node-id',
          url: pr.url,
          number: pr.number,
          state: 'OPEN',
          mergedAt: null,
          isDraft: false,
          isCrossRepository: false,
          headRefName: pr.headRefName,
          headRefOid: pr.headRefOid,
          baseRefName: pr.baseRefName,
          repository,
          headRepository: repository,
          baseRepository: repository,
          stack: { id: 'stack-node-id', number: 192, size: 9, baseRefName: 'main' },
          stackEntry: {
            id: 'entry-node-id',
            position,
            stack: { id: 'stack-node-id' },
            pullRequest: { id: 'pr-node-id' },
          },
          ...overrides,
        },
      },
    },
  };
}

function conversations(required: boolean) {
  return buildConversationsPayload({
    reviewThreads: {
      nodes: [{ isResolved: false, path: 'a.ts' }],
      pageInfo: { hasNextPage: false },
    },
    baseRef: {
      branchProtectionRule: { requiresConversationResolution: required },
      rules: { nodes: [], pageInfo: { hasNextPage: false } },
    },
  });
}

function baselineCalls(pr = view, conv = buildConversationsPayload()) {
  return [
    ...createGitDiscoveryCalls({ branch: view.headRefName }),
    createPullRequestViewSuccessCall(pr),
    createConversationsSuccessCall(conv),
  ];
}

function runtime(expected: ExpectedExecCall[], readRoute: MergeReadyExec = async () => ({})) {
  const fake = createFakeExec(expected);
  const lookup = vi.fn(readRoute);
  const exec = vi.fn<MergeReadyExec>((command, args, options) =>
    command === 'gh' && args.some((arg) => arg.startsWith('query=query StackRoute('))
      ? lookup(command, args, options)
      : fake.exec(command, args, options),
  );
  const owner = {};
  owners.push(owner);
  const setStatus = vi.fn();
  const ctx = { cwd: '/repo', hasUI: true, ui: { setStatus } };
  return {
    owner,
    exec,
    ctx,
    lookup,
    setStatus,
    refresh: (force = true, budget = timeout) =>
      refreshMergeReadyStatusBar({ exec, ctx, owner, force, timeout: budget }),
    assertDone() {
      fake.assertDone();
      expect(exec.mock.calls).toHaveLength(fake.getCalls().length + lookup.mock.calls.length);
    },
  };
}

function reply(payload: unknown): MergeReadyExecResult {
  return { stdout: JSON.stringify(payload), exitCode: 0 };
}

function waitingReply() {
  let resolve!: (value: MergeReadyExecResult) => void;
  const result = new Promise<MergeReadyExecResult>((done) => (resolve = done));
  return { result, resolve };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const owner of owners.splice(0)) resetMergeReadyStatusBarCache(owner);
  vi.useRealTimers();
});

describe('GitHub stack route in the ready footer', () => {
  it('publishes the startup baseline immediately and pins one lookup for the lowest member', async () => {
    const deferred = waitingReply();
    const r = runtime(baselineCalls(), () => deferred.result);
    type Api = Parameters<typeof mergeReadyExtension>[0];
    const starts: Array<Parameters<Api['on']>[1]> = [];
    const api: Api = {
      async exec(command, args, options) {
        const {
          stdout = '',
          stderr = '',
          exitCode,
          code = 0,
        } = await r.exec(command, args, options);
        return { stdout, stderr, code: exitCode ?? code, killed: false };
      },
      on(event, handler) {
        if (event === 'session_start') starts.push(handler);
      },
      registerCommand: vi.fn(),
      registerTool: vi.fn(),
    };
    owners.push(api);
    mergeReadyExtension(api);
    for (const start of starts) await start({}, r.ctx);

    expect(r.setStatus.mock.calls).toEqual([['merge-ready', ready]]);
    expect(r.lookup.mock.calls).toEqual([
      [
        'gh',
        [
          'api',
          'graphql',
          '--hostname',
          'github.com',
          '-f',
          expect.stringContaining('stackEntry { id position stack { id } pullRequest { id } }'),
          '-f',
          'owner=robhowley',
          '-f',
          'name=pi-userland',
          '-F',
          'number=42',
        ],
        { cwd: '/repo', timeout: 1_500 },
      ],
    ]);
    deferred.resolve(reply(membership()));
    await vi.advanceTimersByTimeAsync(0);
    expect(r.setStatus.mock.lastCall).toEqual(['merge-ready', stack]);
    r.assertDone();
  });

  it('keeps optional comments, raw status and Auto input separate, and reuses the caption on cache hits', async () => {
    const pr = { ...view, baseRefName: 'first-branch' };
    const calls = baselineCalls(pr, conversations(false));
    const plain = await getMergeReadyStatus({ exec: createFakeExec(calls).exec, cwd: '/repo' });
    const r = runtime([...calls, createCurrentBranchProbeCall()], async () =>
      reply(membership(pr, 8)),
    );
    const fresh = await r.refresh();
    expect(fresh?.text).toBe('✅ #42 Mergeable · 💬 1 comment');
    await vi.advanceTimersByTimeAsync(0);
    expect(fresh?.observation?.status).toEqual({ ...plain, generatedAt: expect.any(String) });
    expect(fresh?.observation?.status.pr).not.toHaveProperty('mergeRoute');
    expect(classifyMergeReadyAutoStatus(fresh!.observation!.status)).toEqual(
      classifyMergeReadyAutoStatus(plain),
    );
    expect(await r.refresh(false)).toEqual({ text: `${stack} · 💬 1 comment`, cached: true });
    expect(r.lookup).toHaveBeenCalledTimes(1);
    r.assertDone();
  });

  it('finishes the existing lookup after a same-branch cache hit repaints the baseline', async () => {
    const deferred = waitingReply();
    const r = runtime(
      [...baselineCalls(), createCurrentBranchProbeCall(), createCurrentBranchProbeCall()],
      () => deferred.result,
    );
    const fresh = await r.refresh();
    expect(fresh?.observation?.isCurrent()).toBe(true);

    const setStatus = vi.fn();
    const ctx = { ...r.ctx, ui: { setStatus } };
    expect(await refreshMergeReadyStatusBar({ owner: r.owner, exec: r.exec, ctx })).toEqual({
      text: ready,
      cached: true,
    });
    expect(fresh?.observation?.isCurrent()).toBe(false);
    expect(setStatus.mock.calls).toEqual([['merge-ready', ready]]);

    deferred.resolve(reply(membership()));
    await vi.advanceTimersByTimeAsync(0);
    expect(setStatus.mock.lastCall).toEqual(['merge-ready', stack]);
    expect(r.setStatus.mock.calls).toEqual([['merge-ready', ready]]);
    expect(await r.refresh(false)).toEqual({ text: stack, cached: true });
    expect(r.lookup).toHaveBeenCalledTimes(1);
    r.assertDone();
  });

  it.each([
    { sameBranch: true, delay: 0, text: stack },
    { sameBranch: false, delay: 0, text: '❔ No PR' },
    { sameBranch: true, delay: 1_500, text: ready },
  ])(
    'only paints a result received during a matching branch probe before expiry ($sameBranch, $delay ms)',
    async ({ sameBranch, delay, text }) => {
      const route = waitingReply();
      const branch = waitingReply();
      const nextBranch = 'next-branch';
      const next = sameBranch
        ? []
        : [
            ...createGitDiscoveryCalls({ branch: nextBranch }),
            createPullRequestViewFailureCall({ exitCode: 1, stderr: 'no pull requests found' }),
          ];
      const r = runtime([...baselineCalls(), ...next], () => route.result);
      expect((await r.refresh())?.text).toBe(ready);

      const setStatus = vi.fn();
      const ctx = { ...r.ctx, ui: { setStatus } };
      const exec = vi.fn<MergeReadyExec>().mockImplementationOnce(() => branch.result);
      exec.mockImplementation(r.exec);
      const refresh = refreshMergeReadyStatusBar({ owner: r.owner, exec, ctx });
      expect(exec).toHaveBeenCalledExactlyOnceWith('git', ['branch', '--show-current'], {
        cwd: ctx.cwd,
        timeout,
      });
      route.resolve(reply(membership()));
      await vi.advanceTimersByTimeAsync(0);
      expect(setStatus).not.toHaveBeenCalled();
      expect(r.setStatus.mock.calls).toEqual([['merge-ready', ready]]);

      await vi.advanceTimersByTimeAsync(delay);
      branch.resolve({ stdout: sameBranch ? view.headRefName : nextBranch });
      expect(await refresh).toMatchObject({ text, cached: sameBranch });
      expect(setStatus.mock.calls).toEqual([['merge-ready', text]]);
      expect(r.lookup).toHaveBeenCalledTimes(1);
      r.assertDone();
    },
  );

  const entry = membership().data.repository.pullRequest.stackEntry;
  const routeReply = (fields: Record<string, unknown>) => reply(membership(view, 1, fields));
  it.each([
    ['standalone', routeReply({ stack: null, stackEntry: null })],
    ['partial GraphQL data', reply({ ...membership(), errors: [{ message: 'Denied' }] })],
    ['missing entry', routeReply({ stackEntry: undefined })],
    ['malformed JSON', { stdout: '{' }],
    ['empty data', reply({ data: { repository: null } })],
    ['failed command with otherwise matching data', { ...reply(membership()), exitCode: 1 }],
    ['cancelled command with otherwise matching data', { ...reply(membership()), killed: true }],
    ['changed head SHA', routeReply({ headRefOid: 'b'.repeat(40) })],
    ['changed PR identity', routeReply({ url: `${view.url}1` })],
    ['changed base ref', routeReply({ baseRefName: 'other' })],
    [
      'entry points to another PR',
      routeReply({ stackEntry: { ...entry, pullRequest: { id: 'other' } } }),
    ],
    [
      'entry points to another stack',
      routeReply({ stackEntry: { ...entry, stack: { id: 'other' } } }),
    ],
    ['out of bounds position', reply(membership(view, 10))],
    ['head belongs to another repository', routeReply({ headRepository: { ...repo, id: 'fork' } })],
    [
      'all repositories disagree with view ID',
      reply(membership(view, 1, {}, { ...repo, id: 'other' })),
    ],
    ['new draft', routeReply({ isDraft: true })],
    ['no longer open', routeReply({ state: 'CLOSED' })],
  ] satisfies Array<[string, MergeReadyExecResult & { killed?: boolean }]>)(
    'keeps the baseline for %s',
    async (_label, result) => {
      const r = runtime(baselineCalls(), async () => result);
      await r.refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(r.setStatus.mock.calls).toEqual([['merge-ready', ready]]);
      expect(r.lookup).toHaveBeenCalledTimes(1);
      r.assertDone();
    },
  );

  it.each([
    [
      'review block',
      baselineCalls({ ...view, reviewDecision: 'CHANGES_REQUESTED' }),
      '🔁 #42 Changes requested',
      'changes_requested',
    ],
    [
      'required conversations',
      baselineCalls(view, conversations(true)),
      '❌ #42 💬 1 unresolved',
      'unresolved_conversations',
    ],
    [
      'conflict',
      baselineCalls({ ...view, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
      '⚠️ #42 Conflicts',
      'merge_conflicts',
    ],
    [
      'checkout mismatch',
      baselineCalls({ ...view, headRefName: 'other-branch' }),
      ready,
      undefined,
    ],
    [
      'wrong PR repository',
      baselineCalls({ ...view, url: 'https://github.com/other/repo/pull/42' }),
      ready,
      undefined,
    ],
    [
      'no PR',
      [
        ...createGitDiscoveryCalls(),
        createPullRequestViewFailureCall({ exitCode: 1, stderr: 'no pull requests found' }),
      ],
      '❔ No PR',
      'no_pull_request',
    ],
    [
      'unsupported host',
      createGitDiscoveryCalls().map((call) =>
        call.args[0] === 'remote' && call.args[1] === 'get-url'
          ? { ...call, result: { stdout: 'https://ghe.example/robhowley/pi-userland.git\n' } }
          : call,
      ),
      '❔ No PR',
      'no_pull_request',
    ],
  ] as const)('does not probe for %s', async (_label, calls, expected, blocker) => {
    const r = runtime([...calls]);
    const fresh = await r.refresh();
    if (blocker) expect(fresh?.observation?.status.openItems[0]?.id).toBe(blocker);
    expect(fresh?.text).toBe(expected);
    if (blocker === 'merge_conflicts') {
      expect(classifyMergeReadyAutoStatus(fresh!.observation!.status).actionability).toBe('repair');
    }
    expect(r.lookup).not.toHaveBeenCalled();
    r.assertDone();
  });

  it('does not probe for ordinary current or URL status reads', async () => {
    const target = {
      mode: 'url',
      url: view.url,
      owner: 'robhowley',
      repo: 'pi-userland',
      prNumber: 42,
    } as const;
    const r = runtime([
      ...baselineCalls(),
      createPullRequestViewSuccessCall(view, { target }),
      createConversationsSuccessCall(buildConversationsPayload()),
    ]);
    for (const options of [{}, { url: view.url }]) {
      const status = await getMergeReadyStatus({ exec: r.exec, cwd: '/repo', ...options });
      expect(status.summary).toBe('Ready to merge');
      expect(status.pr).not.toHaveProperty('mergeRoute');
    }
    expect(r.lookup).not.toHaveBeenCalled();
    r.assertDone();
  });

  it('uses only remaining footer time and rejects a late success', async () => {
    const deferred = waitingReply();
    const r = runtime(baselineCalls(), () => deferred.result);
    expect((await r.refresh(true, 400))?.text).toBe(ready);
    expect(r.lookup.mock.lastCall?.[2]?.timeout).toBe(400);
    expect(vi.getTimerCount()).toBe(2); // TTL and the optional lookup, not a provider timer.
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(1);
    deferred.resolve(reply(membership()));
    await vi.advanceTimersByTimeAsync(0);
    expect(r.setStatus.mock.calls).toEqual([['merge-ready', ready]]);
    r.assertDone();
  });

  it.each(['new target', 'unconfirmed ownership', 'shutdown'])(
    'discards an in-flight result after %s',
    async (why) => {
      const deferred = waitingReply();
      const next =
        why === 'new target'
          ? [
              ...createGitDiscoveryCalls({ branch: 'next-branch' }),
              createPullRequestViewFailureCall({ exitCode: 1, stderr: 'no pull requests found' }),
              createCurrentBranchProbeCall({ branch: 'next-branch' }),
            ]
          : [];
      const r = runtime([...baselineCalls(), ...next], () => deferred.result);
      expect((await r.refresh())?.text).toBe(ready);
      if (why === 'new target') await r.refresh();
      else if (why === 'unconfirmed ownership') {
        claimMergeReadyStatusBarOwnership({ owner: r.owner, ctx: r.ctx });
      } else resetMergeReadyStatusBarCache(r.owner);
      const published = [...r.setStatus.mock.calls];
      deferred.resolve(reply(membership()));
      await vi.advanceTimersByTimeAsync(0);
      expect(r.setStatus.mock.calls).toEqual(published);
      if (why === 'new target')
        expect(await r.refresh(false)).toEqual({ text: published.at(-1)?.[1], cached: true });
      expect(r.lookup).toHaveBeenCalledTimes(1);
      r.assertDone();
    },
  );
});
