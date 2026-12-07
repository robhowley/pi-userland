import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MergeReadyExec } from '../../extensions/merge-ready/git.js';
import type { MergeReadyStatusReader } from '../../extensions/merge-ready/merge-ready.js';
import { readMergeReadyStackSnapshot } from '../../extensions/merge-ready/stack.js';
import { createMergeReadyStatus } from '../../extensions/merge-ready/status.js';
import type { MergeReadyStatus } from '../../extensions/merge-ready/types.js';
import { createFakeExec, createGitDiscoveryCalls } from './test-fixtures.js';

const owner = 'robhowley';
const repo = 'pi-userland';
const apiRepo = `https://api.github.com/repos/${owner}/${repo}`;
const repoIdentity = { id: 123, name: repo, url: apiRepo };
const url = (number: number) => `https://github.com/${owner}/${repo}/pull/${number}`;
const target = (number: number) =>
  ({ mode: 'url', owner, repo, prNumber: number, url: url(number) }) as const;
const healthy = {
  mergeability: 'mergeable',
  checks: 'passing',
  review: 'approved',
  unresolvedConversationRequirement: 'optional',
} as const;

// Shapes follow the documented 2026-03-10 listing and detail examples, without live PR calls.
function member(number: number, base = number === 1 ? 'develop' : `layer-${number - 1}`) {
  return {
    id: 1000 + number,
    node_id: `PR_${number}`,
    number,
    title: `Layer ${number}`,
    url: `${apiRepo}/pulls/${number}`,
    html_url: url(number),
    state: 'open',
    draft: false,
    merged_at: null as string | null,
    head: { ref: `layer-${number}`, sha: `head-${number}`, repo: { ...repoIdentity } },
    base: { ref: base, sha: `base-${number}`, repo: { ...repoIdentity } },
  };
}
function fixture(members = [member(1), member(2), member(3)]) {
  return {
    id: 456,
    number: 77,
    node_id: 'S_77',
    url: `${apiRepo}/stacks/77`,
    base: { ref: 'develop' },
    open: true,
    created_at: '2026-12-07T00:00:00Z',
    pull_requests: members,
  };
}
function listing(detail: ReturnType<typeof fixture>) {
  return [
    {
      ...detail,
      pull_requests: detail.pull_requests.map((row) => ({
        number: row.number,
        state: row.state,
        draft: row.draft,
        merged_at: row.merged_at,
        head: { ref: row.head.ref, sha: row.head.sha },
      })),
    },
  ];
}
function status(row = member(2)): MergeReadyStatus {
  return createMergeReadyStatus({
    generatedAt: '2026-12-07T00:00:00Z',
    target: target(row.number),
    signals: healthy,
    pr: {
      number: row.number,
      title: row.title,
      url: row.html_url,
      headRefName: row.head.ref,
      baseRefName: row.base.ref,
      headRepository: { owner, repo },
      lifecycle: row.merged_at ? 'merged' : row.state === 'closed' ? 'closed' : 'open',
    },
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function harness(
  settings: {
    members?: ReturnType<typeof member>[];
    current?: number;
    remote?: string;
    read?: (number: number) => Promise<MergeReadyStatus>;
  } = {},
) {
  const detail = fixture(settings.members);
  const current = settings.current ?? 2;
  const currentRow = detail.pull_requests.find((row) => row.number === current)!;
  const ambient = status(currentRow);
  ambient.target = { mode: 'current_branch', owner, repo, branch: currentRow.head.ref };
  const gitCalls = createGitDiscoveryCalls({ branch: currentRow.head.ref });
  if (settings.remote) gitCalls[3]!.result = { stdout: settings.remote };
  const git = createFakeExec(gitCalls);
  const apiCalls: string[] = [];
  let list: unknown = listing(detail);
  let apiRead: ((path: string) => Promise<unknown>) | undefined;
  const exec: MergeReadyExec = vi.fn(async (command, args, execOptions) => {
    expect(execOptions?.timeout).toBeGreaterThan(0);
    expect(execOptions?.timeout).toBeLessThanOrEqual(20_000);
    expect(execOptions?.cwd).toBe('/repo');
    if (command === 'git') return git.exec(command, args, execOptions);
    expect(command).toBe('gh');
    expect(args.slice(0, 5)).toEqual(['api', '--hostname', 'github.com', '--method', 'GET']);
    expect(args.slice(6)).toEqual([
      '-H',
      'Accept: application/vnd.github+json',
      '-H',
      'X-GitHub-Api-Version: 2026-03-10',
    ]);
    const path = args[5]!;
    apiCalls.push(path);
    const result = apiRead ? await apiRead(path) : path.includes('?') ? list : detail;
    return { stdout: JSON.stringify(result), exitCode: 0 };
  });
  const getStatus = vi.fn<MergeReadyStatusReader>(async () => ambient);
  const rowCalls: number[] = [];
  const createUrlStatusReader = vi.fn(
    ({ url: readUrl, exec: readExec }: { url: string; exec: MergeReadyExec }) => {
      expect(readExec).not.toBe(exec); // All provider work gets the deadline-bound wrapper.
      const number = Number(readUrl.split('/').at(-1));
      expect(readUrl).toBe(url(number));
      rowCalls.push(number);
      return vi.fn<MergeReadyStatusReader>(async (options) => {
        expect(options.exec).toBe(readExec);
        expect(options.cwd).toBe('/repo');
        expect(options.timeout).toBeGreaterThan(0);
        return settings.read
          ? settings.read(number)
          : status(detail.pull_requests.find((row) => row.number === number)!);
      });
    },
  );
  const controller = new AbortController();
  const options: Parameters<typeof readMergeReadyStackSnapshot>[0] = {
    exec,
    cwd: '/repo',
    getStatus,
    createUrlStatusReader,
    signal: controller.signal,
  };
  return {
    detail,
    ambient,
    getStatus,
    exec,
    rowCalls,
    apiCalls,
    controller,
    options,
    git,
    setList(value: unknown) {
      list = value;
    },
    setApi(read: (path: string) => Promise<unknown>) {
      apiRead = read;
    },
    read: () => readMergeReadyStackSnapshot(options),
  };
}

async function flush() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}
afterEach(() => {
  vi.useRealTimers();
});

describe('native stack snapshot', () => {
  it('verifies shuffled member links, omits merged members, and reads bottom through current only', async () => {
    const merged = member(9, 'develop');
    merged.state = 'closed';
    merged.merged_at = '2026-12-06T00:00:00Z';
    const h = harness({ members: [member(3), merged, member(2), member(1)] });
    // Detail repository IDs establish identity even if the ambient reader omitted headRepository.
    delete h.ambient.pr!.headRepository;
    const result = await h.read();
    expect(result).toMatchObject({
      kind: 'stack',
      current: 2,
      rows: [{ number: 1 }, { number: 2 }],
    });
    expect(h.rowCalls).toEqual([1, 2]);
    expect(h.apiCalls).toEqual([
      `repos/${owner}/${repo}/stacks?pull_request=2&per_page=100&page=1`,
      `repos/${owner}/${repo}/stacks/77`,
    ]);
    expect(h.getStatus).toHaveBeenCalledTimes(1);
    h.git.assertDone();
    if (result?.kind !== 'stack') throw new Error('Expected stack');
    expect(result.rows[0]?.result).toMatchObject({
      kind: 'status',
      status: { state: 'ready', openItems: [] },
    });
    expect(Number.isNaN(Date.parse(result.readAt))).toBe(false);
  });

  it('uses ref links, not PR numbers, and accepts a non-default stack base', async () => {
    const h = harness({
      current: 7,
      members: [member(40, 'layer-7'), member(7, 'layer-94'), member(94, 'release/v2')],
    });
    h.detail.base.ref = 'release/v2';
    h.setList(listing(h.detail));
    expect(await h.read()).toMatchObject({
      kind: 'stack',
      current: 7,
      rows: [{ number: 94 }, { number: 7 }],
    });
    expect(h.rowCalls).toEqual([94, 7]);
  });

  it('preserves terminal closed nonmerged members in verified order', async () => {
    const closed = member(1);
    closed.state = 'closed';
    const h = harness({ members: [member(3), member(2), closed] });
    expect(await h.read()).toMatchObject({
      kind: 'stack',
      rows: [
        { number: 1, result: { kind: 'status', status: { pr: { lifecycle: 'closed' } } } },
        { number: 2 },
      ],
    });
  });

  it('settles unknown, absent and transport failures independently without changing provider results', async () => {
    const unknown = createMergeReadyStatus({
      generatedAt: new Date(),
      target: target(1),
      hasPr: true,
    });
    const absent = createMergeReadyStatus({ generatedAt: new Date(), target: target(2) });
    const h = harness({
      current: 4,
      members: [member(4), member(2), member(1), member(3)],
      read: async (number) => {
        if (number === 1) return unknown;
        if (number === 2) return absent;
        if (number === 3) throw new Error('Transport disconnected');
        return status(member(4));
      },
    });
    const result = await h.read();
    expect(result?.kind).toBe('stack');
    if (result?.kind !== 'stack') throw new Error('Expected stack');
    expect(result.rows.map((row) => row.result.kind)).toEqual([
      'status',
      'status',
      'unavailable',
      'status',
    ]);
    expect(result.rows[0]?.result).toEqual({ kind: 'status', status: unknown });
    expect(result.rows[1]?.result).toEqual({ kind: 'status', status: absent });
    expect(unknown.openItems[0]?.id).toBe('status_ambiguous');
    expect(absent.openItems[0]?.id).toBe('no_pull_request');
    expect(result.rows[2]?.result).toEqual({
      kind: 'unavailable',
      reason: 'Transport disconnected',
    });
    expect(result.rows[3]?.result).toMatchObject({ kind: 'status', status: { state: 'ready' } });
  });

  it('keeps every authoritative open item unchanged', async () => {
    const reported = status(member(1));
    reported.openItems = [
      {
        id: 'ci_missing',
        summary: 'Missing unit',
        details: [{ label: 'unit', status: 'missing' }],
      },
    ];
    reported.state = 'pending';
    const h = harness({
      read: async (number) => (number === 1 ? reported : status(member(number))),
    });
    const result = await h.read();
    if (result?.kind !== 'stack') throw new Error('Expected stack');
    expect(result.rows[0]?.result).toEqual({ kind: 'status', status: reported });
  });

  it('accepts 20 retained members, even with a verified descendant', async () => {
    const h = harness({
      current: 20,
      members: Array.from({ length: 21 }, (_, index) => member(index + 1)),
    });
    const result = await h.read();
    expect(result?.kind).toBe('stack');
    expect(h.rowCalls).toHaveLength(20);
    expect(h.rowCalls).not.toContain(21);
  });

  it('falls back rather than truncating more than 20 retained members', async () => {
    const h = harness({
      current: 21,
      members: Array.from({ length: 21 }, (_, index) => member(index + 1)),
    });
    expect(await h.read()).toMatchObject({
      kind: 'current',
      reason: 'Stack membership unavailable: Stack exceeds 20 retained members',
      status: h.ambient,
    });
    expect(h.rowCalls).toEqual([]);
  });

  it('distinguishes verified empty membership from an unsupported source', async () => {
    const h = harness();
    h.setList([]);
    expect(await h.read()).toMatchObject({
      kind: 'current',
      reason: 'Not in a published native stack',
      status: h.ambient,
    });
    const unsupported = harness({ remote: 'git@gitlab.com:robhowley/pi-userland.git' });
    expect(await unsupported.read()).toMatchObject({
      kind: 'current',
      reason: 'Stack source unsupported',
    });
    expect(unsupported.apiCalls).toEqual([]);
    expect(h.rowCalls).toEqual([]);
  });

  it.each(['HTTP 401', 'HTTP 404', 'HTTP 500'])(
    'does not turn %s into confirmed absence',
    async (reason) => {
      const h = harness();
      h.setApi(async () => {
        throw new Error(reason);
      });
      expect(await h.read()).toMatchObject({
        kind: 'current',
        reason: `Stack membership unavailable: ${reason}`,
        status: h.ambient,
      });
      expect(h.rowCalls).toEqual([]);
    },
  );

  it.each([
    { stdout: 'not JSON', exitCode: 0, reason: 'Invalid GitHub stack response' },
    { stdout: '', stderr: 'HTTP 403', code: 1, reason: 'HTTP 403' },
  ])('keeps invalid or failed CLI responses unavailable: $reason', async ({ reason, ...raw }) => {
    const h = harness();
    const delegate = vi.mocked(h.exec).getMockImplementation()!;
    vi.mocked(h.exec).mockImplementation((command, args, options) =>
      command === 'gh' ? Promise.resolve(raw) : delegate(command, args, options),
    );
    expect(await h.read()).toMatchObject({
      kind: 'current',
      reason: `Stack membership unavailable: ${reason}`,
      status: h.ambient,
    });
    expect(h.rowCalls).toEqual([]);
  });

  it('bounds the complete member-filtered listing to ten pages', async () => {
    const h = harness();
    const fullPage = Array.from({ length: 100 }, () => listing(h.detail)[0]);
    h.setList(fullPage);
    expect(await h.read()).toMatchObject({
      kind: 'current',
      reason: 'Stack membership unavailable: Stack discovery page limit reached',
    });
    expect(h.apiCalls).toHaveLength(10);
    expect(h.apiCalls.at(-1)).toContain('pull_request=2&per_page=100&page=10');
    expect(h.rowCalls).toEqual([]);
  });

  it('continues full pages before rejecting ambiguous membership', async () => {
    const h = harness();
    h.setApi(async (path) =>
      path.endsWith('page=1') ? Array.from({ length: 100 }, () => listing(h.detail)[0]) : [],
    );
    expect(await h.read()).toMatchObject({
      kind: 'current',
      reason: 'Stack membership unavailable: Stack membership is ambiguous',
    });
    expect(h.apiCalls).toHaveLength(2);
    expect(h.rowCalls).toEqual([]);
  });
});

describe('membership and pinned identity gates', () => {
  const cases: Array<[string, (h: ReturnType<typeof harness>) => void]> = [
    ['multiple stacks', (h) => h.setList([...listing(h.detail), ...listing(h.detail)])],
    ['invalid listing', (h) => h.setList({ pull_requests: [] })],
    [
      'duplicate listed members',
      (h) => {
        const list = listing(h.detail);
        list[0]!.pull_requests.push(list[0]!.pull_requests[0]!);
        h.setList(list);
      },
    ],
    [
      'missing current member',
      (h) => {
        h.detail.pull_requests.splice(1, 1);
        h.setList(listing(h.detail));
      },
    ],
    [
      'changed page/detail members',
      (h) => {
        h.detail.pull_requests.pop();
      },
    ],
    [
      'duplicate detail member',
      (h) => {
        h.detail.pull_requests[2] = h.detail.pull_requests[0]!;
      },
    ],
    [
      'changed stack identity',
      (h) => {
        h.detail.id++;
      },
    ],
    [
      'wrong stack URL',
      (h) => {
        h.detail.url = 'https://api.github.com/repos/other/repo/stacks/77';
      },
    ],
    [
      'wrong PR URL',
      (h) => {
        h.detail.pull_requests[0]!.html_url = 'https://github.com/other/repo/pull/1';
      },
    ],
    [
      'fork repository ID',
      (h) => {
        h.detail.pull_requests[0]!.head.repo.id++;
      },
    ],
    [
      'contradictory repository IDs',
      (h) => {
        h.detail.pull_requests[0]!.base.repo.id++;
      },
    ],
    [
      'fork repository URL',
      (h) => {
        h.detail.pull_requests[0]!.head.repo.url = 'https://api.github.com/fork/repo';
      },
    ],
    [
      'missing bottom',
      (h) => {
        h.detail.pull_requests[0]!.base.ref = 'unknown-trunk';
      },
    ],
    [
      'ambiguous links',
      (h) => {
        h.detail.pull_requests[2]!.base.ref = 'layer-1';
      },
    ],
    [
      'unconnected cycle',
      (h) => {
        h.detail.pull_requests.push(member(4, 'layer-5'), member(5, 'layer-4'));
        h.setList(listing(h.detail));
      },
    ],
    [
      'duplicate heads',
      (h) => {
        h.detail.pull_requests[2]!.head.ref = 'layer-1';
        h.setList(listing(h.detail));
      },
    ],
    [
      'missing repository ref contract',
      (h) => {
        delete (h.detail.pull_requests[0]!.base as Partial<ReturnType<typeof member>['base']>).ref;
      },
    ],
    [
      'merged current',
      (h) => {
        h.detail.pull_requests[1]!.state = 'closed';
        h.detail.pull_requests[1]!.merged_at = '2026-12-07T00:00:00Z';
        h.setList(listing(h.detail));
      },
    ],
    [
      'missing merged_at',
      (h) => {
        delete (h.detail.pull_requests[0] as Partial<ReturnType<typeof member>>).merged_at;
      },
    ],
    [
      'ambient wrong base',
      (h) => {
        h.ambient.pr!.baseRefName = 'wrong';
      },
    ],
    [
      'absent ambient PR',
      (h) => {
        h.ambient.pr = null;
      },
    ],
    [
      'unparseable ambient URL',
      (h) => {
        h.ambient.pr!.url = 'unavailable';
      },
    ],
  ];
  it.each(cases)('uses only current status for %s', async (_name, change) => {
    const h = harness();
    change(h);
    const result = await h.read();
    expect(result).toMatchObject({ kind: 'current', status: h.ambient });
    expect(result?.kind === 'current' && result.reason).toMatch(/^Stack membership unavailable:/);
    expect(h.rowCalls).toEqual([]);
  });

  it.each([['owner'], ['repo'], ['branch'], ['owner', 'repo', 'branch']] as const)(
    'preserves current status without native reads when target fields are missing: %j',
    async (...fields) => {
      const h = harness();
      if (h.ambient.target.mode !== 'current_branch') throw new Error('Expected branch target');
      for (const field of fields) delete h.ambient.target[field];
      const result = await h.read();
      expect(result).toMatchObject({
        kind: 'current',
        reason: 'Stack membership unavailable: Current status target incomplete',
      });
      expect(result?.kind === 'current' && result.status).toBe(h.ambient);
      expect(h.apiCalls).toEqual([]);
      expect(h.rowCalls).toEqual([]);
    },
  );

  it.each(['target branch', 'PR head'])(
    'omits stale status for a known %s contradiction even on an unsupported source',
    async (field) => {
      const h = harness({ remote: 'git@gitlab.com:robhowley/pi-userland.git' });
      if (field === 'target branch' && h.ambient.target.mode === 'current_branch') {
        h.ambient.target.branch = 'old-branch';
      } else {
        h.ambient.pr!.headRefName = 'old-branch';
      }
      const result = await h.read();
      expect(result).toMatchObject({
        kind: 'current',
        reason: 'Stack membership unavailable: Current status does not match the checkout branch',
      });
      expect(result).not.toHaveProperty('status');
      expect(h.apiCalls).toEqual([]);
      expect(h.rowCalls).toEqual([]);
    },
  );

  const contradictions: typeof cases = [
    [
      'ambient wrong mode',
      (h) => {
        h.ambient.target = target(2);
      },
    ],
    [
      'ambient wrong branch',
      (h) => {
        if (h.ambient.target.mode === 'current_branch') h.ambient.target.branch = 'wrong';
      },
    ],
    [
      'ambient wrong repository',
      (h) => {
        if (h.ambient.target.mode === 'current_branch') h.ambient.target.owner = 'wrong';
      },
    ],
    [
      'ambient wrong URL',
      (h) => {
        h.ambient.pr!.url = 'https://github.com/other/repo/pull/2';
      },
    ],
    [
      'ambient wrong PR number',
      (h) => {
        h.ambient.pr!.number++;
      },
    ],
    [
      'ambient fork',
      (h) => {
        h.ambient.pr!.headRepository = { owner: 'fork', repo };
      },
    ],
    [
      'ambient wrong head',
      (h) => {
        h.ambient.pr!.headRefName = 'wrong';
      },
    ],
  ];
  it.each(contradictions)('omits current status for proven %s', async (_name, change) => {
    const h = harness();
    change(h);
    const result = await h.read();
    expect(result).toMatchObject({ kind: 'current' });
    expect(result).not.toHaveProperty('status');
    expect(result?.kind === 'current' && result.reason).toMatch(/^Stack membership unavailable:/);
    expect(h.apiCalls).toEqual([]);
    expect(h.rowCalls).toEqual([]);
  });

  it.each(['branch unavailable', 'no remote', 'remote lookup failed'])(
    'preserves ambient status when checkout identity is uncertain: %s',
    async (failure) => {
      const h = harness();
      const calls = createGitDiscoveryCalls({ branch: 'layer-2' });
      h.options.exec = vi.fn(async (command, args) => {
        expect(command).toBe('git');
        if (failure === 'branch unavailable' && args[0] === 'branch') {
          return { exitCode: 1 };
        }
        if (failure === 'no remote' && args.length === 1 && args[0] === 'remote') {
          return { stdout: '' };
        }
        if (failure === 'remote lookup failed' && args[1] === 'get-url') {
          return { exitCode: 1 };
        }
        return (
          calls.find((call) => JSON.stringify(call.args) === JSON.stringify(args))?.result ?? {}
        );
      });
      expect(await h.read()).toMatchObject({
        kind: 'current',
        status: h.ambient,
        reason: `Stack membership unavailable: Checkout ${failure === 'branch unavailable' ? 'branch' : 'remote'} unavailable`,
      });
      expect(h.rowCalls).toEqual([]);
    },
  );

  it.each([
    'target',
    'number',
    'url',
    'head',
    'base',
    'fork',
    'missing head repository',
    'lifecycle',
  ])('rejects a pinned row with mismatching %s', async (field) => {
    const wrong = status(member(1));
    switch (field) {
      case 'target':
        wrong.target = target(99);
        break;
      case 'number':
        wrong.pr!.number = 99;
        break;
      case 'url':
        wrong.pr!.url = url(99);
        break;
      case 'head':
        wrong.pr!.headRefName = 'wrong';
        break;
      case 'base':
        wrong.pr!.baseRefName = 'wrong';
        break;
      case 'fork':
        wrong.pr!.headRepository = { owner: 'fork', repo };
        break;
      case 'missing head repository':
        delete wrong.pr!.headRepository;
        break;
      case 'lifecycle':
        wrong.pr!.lifecycle = 'merged';
        break;
    }
    const h = harness({ read: async (number) => (number === 1 ? wrong : status(member(number))) });
    const result = await h.read();
    if (result?.kind !== 'stack') throw new Error('Expected stack');
    expect(result.rows[0]?.result.kind).toBe('unavailable');
    expect(result.rows[1]?.result.kind).toBe('status');
  });

  it('does not invent current identity when the ambient reader rejects', async () => {
    const h = harness();
    h.getStatus.mockRejectedValue(new Error('Ambient unavailable'));
    expect(await h.read()).toEqual(
      expect.objectContaining({
        kind: 'current',
        reason: 'Stack membership unavailable: Ambient unavailable',
      }),
    );
    expect(await h.read()).not.toHaveProperty('status');
    expect(h.exec).not.toHaveBeenCalled();
  });
});

describe('deadline and close', () => {
  it('admits at most three independent row reads', async () => {
    const pending = Array.from({ length: 6 }, () => deferred<MergeReadyStatus>());
    const h = harness({
      current: 6,
      members: Array.from({ length: 6 }, (_, index) => member(index + 1)),
      read: (number) => pending[number - 1]!.promise,
    });
    const result = h.read();
    await flush();
    expect(h.rowCalls).toEqual([1, 2, 3]);
    pending[1]!.resolve(status(member(2)));
    await flush();
    expect(h.rowCalls).toEqual([1, 2, 3, 4]);
    pending[0]!.resolve(status(member(1)));
    await flush();
    expect(h.rowCalls).toEqual([1, 2, 3, 4, 5]);
    pending[2]!.resolve(status(member(3)));
    await flush();
    expect(h.rowCalls).toEqual([1, 2, 3, 4, 5, 6]);
    for (let i = 3; i < 6; i++) pending[i]!.resolve(status(member(i + 1)));
    expect((await result)?.kind).toBe('stack');
  });

  it('bounds exec by remaining time and clears the single deadline on success', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.getStatus.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 5_000);
      return h.ambient;
    });
    expect((await h.read())?.kind).toBe('stack');
    const timeouts = vi.mocked(h.exec).mock.calls.map((call) => call[2]!.timeout!);
    expect(timeouts.every((timeout) => timeout <= 15_000 && timeout > 0)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns current-only on discovery timeout, ignores late rejection, and starts no detail read', async () => {
    vi.useFakeTimers();
    const pending = deferred<unknown>();
    const h = harness();
    h.setApi(async () => pending.promise);
    const result = h.read();
    await flush();
    expect(h.apiCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toMatchObject({
      kind: 'current',
      status: h.ambient,
      reason: 'Stack membership unavailable: Stack read timed out',
    });
    expect(vi.getTimerCount()).toBe(0);
    pending.reject(new Error('Late failure'));
    await flush();
    expect(h.apiCalls).toHaveLength(1);
    expect(h.rowCalls).toEqual([]);
  });

  it('preserves settled rows and marks outstanding and unscheduled rows unavailable at deadline', async () => {
    vi.useFakeTimers();
    const pending = deferred<MergeReadyStatus>();
    const h = harness({
      current: 5,
      members: Array.from({ length: 5 }, (_, index) => member(index + 1)),
      read: async (number) => (number === 1 ? status(member(1)) : pending.promise),
    });
    const result = h.read();
    await flush();
    expect(h.rowCalls).toEqual([1, 2, 3, 4]);
    await vi.advanceTimersByTimeAsync(20_000);
    const snapshot = await result;
    if (snapshot?.kind !== 'stack') throw new Error('Expected stack');
    expect(snapshot.rows.map((row) => row.result.kind)).toEqual([
      'status',
      'unavailable',
      'unavailable',
      'unavailable',
      'unavailable',
    ]);
    expect(vi.getTimerCount()).toBe(0);
    pending.resolve(status(member(2)));
    await flush();
    expect(h.rowCalls).toEqual([1, 2, 3, 4]);
    expect(snapshot.rows[1]?.result.kind).toBe('unavailable');
  });

  it.each(['ambient', 'discovery', 'rows'])(
    'cancels during %s and ignores late completions',
    async (phase) => {
      vi.useFakeTimers();
      const pending = deferred<MergeReadyStatus>();
      const apiPending = deferred<unknown>();
      const h = harness({
        current: 5,
        members: Array.from({ length: 5 }, (_, index) => member(index + 1)),
        read: () => pending.promise,
      });
      if (phase === 'ambient') h.getStatus.mockReturnValue(pending.promise);
      if (phase === 'discovery') h.setApi(() => apiPending.promise);
      const result = h.read();
      await flush();
      const admitted = [...h.rowCalls];
      const commands = vi.mocked(h.exec).mock.calls.length;
      h.controller.abort();
      expect(await result).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      if (phase === 'discovery') pending.resolve(status(member(2)));
      else pending.reject(new Error('Late provider failure'));
      apiPending.resolve(listing(h.detail));
      await flush();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(h.rowCalls).toEqual(admitted);
      expect(vi.mocked(h.exec).mock.calls).toHaveLength(commands);
    },
  );

  it.each(['close', 'timeout'])('refuses late provider subprocesses after %s', async (event) => {
    vi.useFakeTimers();
    const gate = deferred<void>();
    const h = harness();
    h.options.createUrlStatusReader =
      ({ exec }) =>
      async () => {
        await gate.promise;
        await exec('gh', ['late-provider-command'], { cwd: '/repo' });
        return status(member(1));
      };
    const result = h.read();
    await flush();
    const admitted = vi.mocked(h.exec).mock.calls.length;
    if (event === 'close') h.controller.abort();
    else await vi.advanceTimersByTimeAsync(20_000);
    await result;
    gate.resolve();
    await flush();
    expect(vi.mocked(h.exec).mock.calls).toHaveLength(admitted);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does no work for an already closed interaction', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.controller.abort();
    expect(await h.read()).toBeUndefined();
    expect(h.getStatus).not.toHaveBeenCalled();
    expect(h.exec).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out a hung ambient read without inventing status', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.getStatus.mockReturnValue(new Promise(() => {}));
    const result = h.read();
    await vi.advanceTimersByTimeAsync(20_000);
    const snapshot = await result;
    expect(snapshot).toEqual(
      expect.objectContaining({
        kind: 'current',
        reason: 'Stack membership unavailable: Stack read timed out',
      }),
    );
    expect(snapshot).not.toHaveProperty('status');
    expect(h.exec).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
