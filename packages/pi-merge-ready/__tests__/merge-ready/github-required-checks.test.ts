import { describe, expect, it, vi } from 'vitest';
import { fetchGitHubRequiredCheckAbsence } from '../../extensions/merge-ready/github-required-checks.js';
import { createGitHubProvider } from '../../extensions/merge-ready/github-provider.js';
import {
  createMergeReadyStatus,
  selectMergeReadyBadgeId,
} from '../../extensions/merge-ready/status.js';
import type { MergeReadyExec, MergeReadyExecResult } from '../../extensions/merge-ready/git.js';
import {
  buildConversationsPayload,
  buildPullRequestPayload,
  createConversationsSuccessCall,
  createFakeExec,
  createPullRequestViewSuccessCall,
  createRequiredChecksCall,
  type ExpectedExecCall,
} from './test-fixtures.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MERGE = 'c'.repeat(40);
const REQUIREMENTS = ['package-checks', 'package-tests', 'check-title', 'changelog-policy'];

function connection(
  nodes: unknown[],
  hasNextPage = false,
  totalCount = nodes.length,
  endCursor: string | null = null,
) {
  return { nodes, totalCount, pageInfo: { hasNextPage, endCursor } };
}

function commit(oid: string, nodes: unknown[] | null = null) {
  return { oid, statusCheckRollup: nodes === null ? null : { contexts: connection(nodes) } };
}

function rule(names: string[], integrationId: number | null = 15368) {
  return {
    id: 'rule-1',
    type: 'REQUIRED_STATUS_CHECKS',
    parameters: { requiredStatusChecks: names.map((context) => ({ context, integrationId })) },
  };
}

function payload(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      repository: {
        pullRequest: {
          id: 'pr-42',
          number: 42,
          state: 'OPEN',
          headRefOid: HEAD,
          headRefName: 'feat/merge-ready',
          baseRefOid: BASE,
          baseRefName: 'main',
          commits: { nodes: [{ commit: commit(HEAD) }] },
          potentialMergeCommit: commit(MERGE),
          baseRef: {
            id: 'ref-main',
            name: 'main',
            target: { oid: BASE },
            branchProtectionRule: null,
            rules: connection([rule(REQUIREMENTS)]),
          },
          ...overrides,
        },
      },
    },
  };
}

function object(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

async function collect(
  responses: MergeReadyExecResult[],
  overrides: Partial<Parameters<typeof fetchGitHubRequiredCheckAbsence>[0]> = {},
) {
  const exec = vi.fn<MergeReadyExec>().mockImplementation(async () => {
    const response = responses.shift();
    if (!response) throw new Error('Unexpected page request');
    return response;
  });
  const result = await fetchGitHubRequiredCheckAbsence({
    exec,
    owner: 'robhowley',
    repo: 'pi-userland',
    number: 42,
    headRefOid: HEAD,
    headRefName: 'feat/merge-ready',
    baseRefName: 'main',
    cwd: '/repo',
    timeout: 5_000,
    ...overrides,
  });
  return { result, exec };
}

function response(value: unknown): MergeReadyExecResult {
  return { stdout: JSON.stringify(value) };
}

const rawCheck = (name: string, id = name) => ({ __typename: 'CheckRun', id, name });
const rawStatus = (context: string) => ({
  __typename: 'StatusContext',
  id: `status-${context}`,
  context,
});

function emptyRequiredCheckPolicyPayload() {
  const value = payload();
  value.data.repository.pullRequest.baseRef.rules = connection([]);
  return value;
}

function conflictingEmptyPolicyPayload(baseRefName = 'main') {
  const value = emptyRequiredCheckPolicyPayload();
  const pr = value.data.repository.pullRequest;
  pr.headRefName = 'feature';
  pr.baseRefName = baseRefName;
  pr.baseRef.name = baseRefName;
  // The current base target need not equal the PR's recorded base OID.
  pr.baseRef.target.oid = 'd'.repeat(40);
  object(pr)['potentialMergeCommit'] = null;
  return value;
}

describe('GitHub required-check raw-name absence', () => {
  it.each(['main', 'parent-feature'])(
    'proves empty policy on %s without a test-merge commit or reports',
    async (baseRefName) => {
      for (const nodes of [null, [rawCheck('optional')]]) {
        const value = conflictingEmptyPolicyPayload(baseRefName);
        value.data.repository.pullRequest.commits.nodes = [{ commit: commit(HEAD, nodes) }];
        const { result } = await collect([response(value)], {
          headRefName: 'feature',
          baseRefName,
        });
        expect(result).toEqual({ kind: 'known', requirements: [], missing: [] });
      }
    },
  );

  it.each([null, []])(
    'proves the four historical ruleset names missing with rollups %j in one response',
    async (nodes) => {
      const { result, exec } = await collect([
        response(
          payload({
            commits: { nodes: [{ commit: commit(HEAD, nodes) }] },
            potentialMergeCommit: commit(MERGE, nodes),
          }),
        ),
      ]);
      expect(result).toEqual({
        kind: 'known',
        requirements: REQUIREMENTS.map((name) => ({ name, appId: 15368, source: 'ruleset' })),
        missing: REQUIREMENTS.map((name) => ({ name, appId: 15368, source: 'ruleset' })),
      });
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec.mock.calls[0]?.[1].join(' ')).toContain('potentialMergeCommit');
      expect(exec.mock.calls[0]?.[1].join(' ')).toContain(
        'requiredStatusChecks { context integrationId }',
      );
      expect(exec.mock.calls[0]?.[2]).toMatchObject({ cwd: '/repo', timeout: expect.any(Number) });
    },
  );

  it.each([false, true])(
    'finishes policy pages before deciding whether reports are needed (later checks: %s)',
    async (laterChecks) => {
      const first = conflictingEmptyPolicyPayload();
      first.data.repository.pullRequest.baseRef.rules = connection(
        [{ id: 'other-rule', type: 'PULL_REQUEST' }],
        true,
        2,
        'rules-next',
      );
      // Reports are deliberately unavailable. Empty policy must not inspect them.
      object(first.data.repository.pullRequest.commits.nodes[0])['commit'] = { oid: HEAD };
      const second = conflictingEmptyPolicyPayload();
      second.data.repository.pullRequest.baseRef.rules = connection(
        laterChecks ? [rule(['later-check'])] : [{ id: 'last-rule', type: 'CREATION' }],
        false,
        2,
        'rules-end',
      );
      object(second.data.repository.pullRequest.commits.nodes[0])['commit'] = { oid: HEAD };
      const { result, exec } = await collect([response(first), response(second)], {
        headRefName: 'feature',
      });
      if (laterChecks) {
        expect(result).toMatchObject({
          kind: 'unknown',
          message: expect.stringContaining('test-merge commit is unavailable'),
        });
      } else expect(result).toEqual({ kind: 'known', requirements: [], missing: [] });
      expect(exec).toHaveBeenCalledTimes(2);
      expect(exec.mock.calls[1]?.[1]).toContain('rulesAfter=rules-next');
    },
  );

  it.each([
    [
      'missing PR id',
      (pr) => {
        pr['id'] = '';
      },
    ],
    [
      'wrong PR number',
      (pr) => {
        pr['number'] = 43;
      },
    ],
    [
      'closed PR',
      (pr) => {
        pr['state'] = 'CLOSED';
      },
    ],
    [
      'wrong head OID',
      (pr) => {
        pr['headRefOid'] = BASE;
      },
    ],
    [
      'wrong head branch',
      (pr) => {
        pr['headRefName'] = 'other';
      },
    ],
    [
      'wrong base branch',
      (pr) => {
        pr['baseRefName'] = 'other';
      },
    ],
    [
      'invalid base OID',
      (pr) => {
        pr['baseRefOid'] = 'bad';
      },
    ],
    [
      'mismatched head commit',
      (pr) => {
        pr['commits'] = { nodes: [{ commit: commit(BASE) }] };
      },
    ],
    [
      'missing base ref',
      (pr) => {
        pr['baseRef'] = null;
      },
    ],
    [
      'missing base ref id',
      (pr) => {
        object(pr['baseRef'])['id'] = '';
      },
    ],
    [
      'wrong base ref name',
      (pr) => {
        object(pr['baseRef'])['name'] = 'other';
      },
    ],
    [
      'invalid base target',
      (pr) => {
        object(pr['baseRef'])['target'] = { oid: 'bad' };
      },
    ],
    [
      'inaccessible classic policy',
      (pr) => {
        delete object(pr['baseRef'])['branchProtectionRule'];
      },
    ],
    [
      'inaccessible rules',
      (pr) => {
        delete object(pr['baseRef'])['rules'];
      },
    ],
    [
      'incomplete rules',
      (pr) => {
        object(pr['baseRef'])['rules'] = connection([], false, 1);
      },
    ],
    [
      'invalid merge identity',
      (pr) => {
        pr['potentialMergeCommit'] = { oid: 'bad' };
      },
    ],
  ] satisfies [string, (pr: Record<string, unknown>) => void][])(
    'does not prove empty policy with %s',
    async (_name, corrupt) => {
      const value = conflictingEmptyPolicyPayload();
      corrupt(value.data.repository.pullRequest);
      const { result } = await collect([response(value)], { headRefName: 'feature' });
      expect(result.kind).toBe('unknown');
      expect(result).not.toHaveProperty('missing');
    },
  );

  it.each([
    'id',
    'headRefOid',
    'baseRefOid',
    'base target',
    'base ref id',
    'merge',
    'changed merge',
    'classic',
  ])('rejects changed %s while collecting otherwise empty policy', async (change) => {
    const first = conflictingEmptyPolicyPayload();
    const second = conflictingEmptyPolicyPayload();
    first.data.repository.pullRequest.baseRef.rules = connection(
      [{ id: 'first-rule', type: 'PULL_REQUEST' }],
      true,
      2,
      'next',
    );
    second.data.repository.pullRequest.baseRef.rules = connection(
      [{ id: 'last-rule', type: 'CREATION' }],
      false,
      2,
      'end',
    );
    const pr = second.data.repository.pullRequest;
    if (change === 'id') pr.id = 'another-pr';
    if (change === 'headRefOid') {
      pr.headRefOid = MERGE;
      pr.commits.nodes = [{ commit: commit(MERGE) }];
    }
    if (change === 'baseRefOid') pr.baseRefOid = MERGE;
    if (change === 'base target') pr.baseRef.target.oid = MERGE;
    if (change === 'base ref id') pr.baseRef.id = 'another-ref';
    if (change === 'merge') object(pr)['potentialMergeCommit'] = commit(MERGE);
    if (change === 'changed merge') {
      object(first.data.repository.pullRequest)['potentialMergeCommit'] = commit(MERGE);
      object(pr)['potentialMergeCommit'] = commit(BASE);
    }
    if (change === 'classic')
      object(pr.baseRef)['branchProtectionRule'] = {
        requiresStatusChecks: false,
        requiredStatusChecks: null,
      };
    const { result } = await collect([response(first), response(second)], {
      headRefName: 'feature',
    });
    expect(result).toMatchObject({
      kind: 'unknown',
      message: expect.stringContaining('identity'),
    });
  });

  it('keeps GraphQL errors conservative even with otherwise complete empty policy', async () => {
    const { result } = await collect(
      [
        response({
          ...conflictingEmptyPolicyPayload(),
          errors: [{ message: 'Forbidden' }],
        }),
      ],
      { headRefName: 'feature' },
    );
    expect(result).toMatchObject({
      kind: 'unknown',
      message: expect.stringContaining('GraphQL returned errors'),
    });
  });

  it('accepts complete empty applicable policy but preserves classic and ruleset app bindings', async () => {
    const empty = await collect([response(emptyRequiredCheckPolicyPayload())]);
    expect(empty.result).toEqual({ kind: 'known', requirements: [], missing: [] });
    const value = payload();
    object(value.data.repository.pullRequest.baseRef)['branchProtectionRule'] = {
      requiresStatusChecks: true,
      requiredStatusChecks: [
        { context: 'package-tests', app: null },
        { context: 'package-tests', app: { databaseId: 7 } },
      ],
    };
    const { result } = await collect([response(value)]);
    expect(result).toMatchObject({
      kind: 'known',
      missing: [
        { name: 'package-tests', appId: null, source: 'classic' },
        { name: 'package-tests', appId: 7, source: 'classic' },
        ...REQUIREMENTS.map((name) => ({ name, appId: 15368, source: 'ruleset' })),
      ],
    });
  });

  it('distinguishes explicitly disabled classic checks from unavailable active classic requirements', async () => {
    for (const requiresStatusChecks of [false, true]) {
      const value = emptyRequiredCheckPolicyPayload();
      object(value.data.repository.pullRequest.baseRef)['branchProtectionRule'] = {
        requiresStatusChecks,
        requiredStatusChecks: null,
      };
      const { result } = await collect([response(value)]);
      expect(result.kind).toBe(requiresStatusChecks ? 'unknown' : 'known');
      if (result.kind === 'known') expect(result.requirements).toEqual([]);
    }
  });

  it.each(['head', 'merge'])(
    'a same-name raw report on %s prevents absence, never proves passing',
    async (location) => {
      const value = payload();
      if (location === 'head')
        value.data.repository.pullRequest.commits.nodes = [
          { commit: commit(HEAD, [rawCheck('package-tests')]) },
        ];
      else
        value.data.repository.pullRequest.potentialMergeCommit = commit(MERGE, [
          rawStatus('package-tests'),
        ]);
      const { result } = await collect([response(value)]);
      expect(result).toMatchObject({
        kind: 'known',
        missing: REQUIREMENTS.filter((name) => name !== 'package-tests').map((name) => ({ name })),
      });
      expect(result).not.toHaveProperty('passing');
    },
  );

  it('compares raw names, not workflow-prefixed display names', async () => {
    const value = payload({
      commits: { nodes: [{ commit: commit(HEAD, [rawCheck('ci / package-tests')]) }] },
    });
    const { result } = await collect([response(value)]);
    expect(result).toMatchObject({
      kind: 'known',
      missing: REQUIREMENTS.map((name) => ({ name })),
    });
  });

  it.each(['head', 'merge'])(
    'finishes rules and both report connections with a required name only on the later %s page',
    async (location) => {
      const first = payload();
      first.data.repository.pullRequest.baseRef.rules = connection(
        [rule(['package-tests', 'later-report'])],
        true,
        2,
        'rule-cursor',
      );
      first.data.repository.pullRequest.commits.nodes = [
        {
          commit: {
            oid: HEAD,
            statusCheckRollup: {
              contexts: connection([rawCheck('package-tests')], true, 2, 'head-cursor'),
            },
          },
        },
      ];
      first.data.repository.pullRequest.potentialMergeCommit = {
        oid: MERGE,
        statusCheckRollup: {
          contexts: connection([rawStatus('package-tests')], true, 2, 'merge-cursor'),
        },
      };
      const second = payload();
      second.data.repository.pullRequest.baseRef.rules = connection(
        [{ ...rule(['missing']), id: 'rule-2' }],
        false,
        2,
        'rule-end',
      );
      second.data.repository.pullRequest.commits.nodes = [
        {
          commit: {
            oid: HEAD,
            statusCheckRollup: {
              contexts: connection(
                [rawCheck(location === 'head' ? 'later-report' : 'optional')],
                false,
                2,
                'head-end',
              ),
            },
          },
        },
      ];
      second.data.repository.pullRequest.potentialMergeCommit = {
        oid: MERGE,
        statusCheckRollup: {
          contexts: connection(
            [rawStatus(location === 'merge' ? 'later-report' : 'optional')],
            false,
            2,
            'merge-end',
          ),
        },
      };
      // Reports are collected only after all policy pages have been read.
      const policyComplete = payload({
        ...first.data.repository.pullRequest,
        baseRef: second.data.repository.pullRequest.baseRef,
      });
      const { result, exec } = await collect([
        response(first),
        response(policyComplete),
        response(second),
      ]);
      expect(result).toMatchObject({
        kind: 'known',
        requirements: [{ name: 'package-tests' }, { name: 'later-report' }, { name: 'missing' }],
        missing: [{ name: 'missing' }],
      });
      if (result.kind === 'known')
        expect(result.missing.map(({ name }) => name)).not.toContain('later-report');
      expect(exec).toHaveBeenCalledTimes(3);
      expect(exec.mock.calls[1]?.[1]).toContain('rulesAfter=rule-cursor');
      expect(exec.mock.calls[1]?.[1].join(' ')).not.toMatch(/(?:head|merge)After=/);
      expect(exec.mock.calls[2]?.[1]).toEqual(
        expect.arrayContaining([
          'headAfter=head-cursor',
          'mergeAfter=merge-cursor',
          'rulesAfter=rule-cursor',
        ]),
      );
    },
  );

  it.each([
    [
      'omitted rollup',
      (pr: Record<string, unknown>) => {
        pr['potentialMergeCommit'] = { oid: MERGE };
      },
    ],
    [
      'unavailable merge commit',
      (pr: Record<string, unknown>) => {
        pr['potentialMergeCommit'] = null;
      },
    ],
    [
      'mismatched head commit',
      (pr: Record<string, unknown>) => {
        pr['commits'] = { nodes: [{ commit: commit(BASE) }] };
      },
    ],
    [
      'missing base ref',
      (pr: Record<string, unknown>) => {
        pr['baseRef'] = null;
      },
    ],
    [
      'inaccessible classic policy',
      (pr: Record<string, unknown>) => {
        delete object(pr['baseRef'])['branchProtectionRule'];
      },
    ],
    [
      'malformed source binding',
      (pr: Record<string, unknown>) => {
        object(pr['baseRef'])['rules'] = connection([
          {
            ...rule(['package-tests']),
            parameters: { requiredStatusChecks: [{ context: 'package-tests' }] },
          },
        ]);
      },
    ],
    [
      'truncated final page',
      (pr: Record<string, unknown>) => {
        object(pr['baseRef'])['rules'] = connection([], false, 1);
      },
    ],
    [
      'next page without cursor',
      (pr: Record<string, unknown>) => {
        object(pr['baseRef'])['rules'] = connection([rule(['package-tests'])], true, 2);
      },
    ],
    [
      'invalid count',
      (pr: Record<string, unknown>) => {
        object(pr['baseRef'])['rules'] = connection([], false, -1);
      },
    ],
    [
      'missing pageInfo',
      (pr: Record<string, unknown>) => {
        object(pr['baseRef'])['rules'] = { nodes: [], totalCount: 0 };
      },
    ],
    [
      'malformed raw report',
      (pr: Record<string, unknown>) => {
        pr['potentialMergeCommit'] = commit(MERGE, [{ __typename: 'CheckRun', id: 'run' }]);
      },
    ],
  ] as const)('does not manufacture missing or passing from %s', async (_name, corrupt) => {
    const value = payload();
    corrupt(value.data.repository.pullRequest);
    const { result } = await collect([response(value)]);
    expect(result.kind).toBe('unknown');
    expect(result).not.toHaveProperty('missing');
  });

  it.each(['identity', 'count', 'duplicate', 'completed connection'])(
    'rejects changed %s across pages',
    async (change) => {
      const first = payload();
      first.data.repository.pullRequest.baseRef.rules = connection(
        [rule(['package-tests'])],
        true,
        2,
        'next',
      );
      const second = payload();
      second.data.repository.pullRequest.baseRef.rules = connection(
        [{ ...rule(['other']), id: 'rule-2' }],
        false,
        2,
        'end',
      );
      if (change === 'identity')
        second.data.repository.pullRequest.potentialMergeCommit = commit(BASE);
      if (change === 'count') second.data.repository.pullRequest.baseRef.rules.totalCount = 3;
      if (change === 'duplicate')
        second.data.repository.pullRequest.baseRef.rules.nodes = [rule(['package-tests'])];
      if (change === 'completed connection') {
        first.data.repository.pullRequest.commits.nodes = [
          {
            commit: {
              oid: HEAD,
              statusCheckRollup: {
                contexts: connection([rawCheck('package-tests')], true, 3, 'head-next'),
              },
            },
          },
        ];
        first.data.repository.pullRequest.potentialMergeCommit = {
          oid: MERGE,
          statusCheckRollup: {
            contexts: connection([rawCheck('optional')], true, 2, 'merge-next'),
          },
        };
        second.data.repository.pullRequest.potentialMergeCommit = {
          oid: MERGE,
          statusCheckRollup: {
            contexts: connection([rawCheck('other')], false, 2, 'merge-end'),
          },
        };
        second.data.repository.pullRequest.commits.nodes = [
          {
            commit: {
              oid: HEAD,
              statusCheckRollup: {
                contexts: connection([rawCheck('head-other')], true, 3, 'head-last'),
              },
            },
          },
        ];
      }
      const policyComplete = payload({
        ...first.data.repository.pullRequest,
        baseRef: second.data.repository.pullRequest.baseRef,
      });
      if (change === 'identity')
        policyComplete.data.repository.pullRequest.potentialMergeCommit =
          second.data.repository.pullRequest.potentialMergeCommit;
      const responses = [response(first), response(policyComplete), response(second)];
      if (change === 'completed connection') {
        // Keep collecting head pages after the merge connection has completed.
        responses.push(
          response(
            payload({
              ...second.data.repository.pullRequest,
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: HEAD,
                      statusCheckRollup: {
                        contexts: connection([rawCheck('head-last')], false, 3, 'head-end'),
                      },
                    },
                  },
                ],
              },
              potentialMergeCommit: commit(MERGE, [rawCheck('changed')]),
            }),
          ),
        );
      }
      const { result, exec } = await collect(responses);
      expect(result.kind).toBe('unknown');
      if (change === 'completed connection') {
        expect(exec).toHaveBeenCalledTimes(4);
        expect(result).toEqual({
          kind: 'unknown',
          message:
            'GitHub required-check absence is unknown: completed connection changed across pages',
        });
      }
    },
  );

  it.each([
    {
      stdout: JSON.stringify({
        ...payload(),
        errors: [{ message: 'Resource not accessible by integration' }],
      }),
    },
    { stdout: JSON.stringify(payload()), stderr: 'Forbidden', exitCode: 1 },
    { stdout: '{bad JSON' },
  ])('rejects GraphQL/transport errors or malformed JSON', async (result) => {
    expect((await collect([result])).result.kind).toBe('unknown');
  });

  it('rejects a response that arrives after the deadline', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const exec = vi.fn<MergeReadyExec>().mockImplementation(async () => {
        clock.mockReturnValue(5_000);
        return response(payload());
      });
      const { result } = await collect([], { exec });
      expect(result).toMatchObject({
        kind: 'unknown',
        message: expect.stringContaining('timed out'),
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('does not start collection without a head identity or after the deadline', async () => {
    const noHead = await collect([], { headRefOid: null });
    const timedOut = await collect([], { timeout: 0 });
    expect(noHead.result.kind).toBe('unknown');
    expect(timedOut.result.kind).toBe('unknown');
    expect(noHead.exec).not.toHaveBeenCalled();
    expect(timedOut.exec).not.toHaveBeenCalled();
  });
});

async function providerFixture(
  options: {
    requiredResult?: MergeReadyExecResult;
    requiredRows?: unknown[];
    evidence?: unknown;
    rollup?: unknown[];
    prOverrides?: Record<string, unknown>;
    expectAbsence?: boolean;
  } = {},
) {
  const expectedCalls: ExpectedExecCall[] = [
    createPullRequestViewSuccessCall(
      buildPullRequestPayload({
        headRefOid: HEAD,
        mergeStateStatus: 'BLOCKED',
        statusCheckRollup: options.rollup ?? [],
        ...options.prOverrides,
      }),
      { timeout: 5_000 },
    ),
    createRequiredChecksCall(options.requiredResult ?? response(options.requiredRows ?? []), {
      timeout: 5_000,
    }),
  ];
  if (options.expectAbsence !== false)
    expectedCalls.push({
      command: 'gh',
      args: [
        'api',
        'graphql',
        '-f',
        expect.stringContaining('query=query MergeReadyRequiredCheckAbsence('),
        '-F',
        'owner=robhowley',
        '-F',
        'name=pi-userland',
        '-F',
        'number=42',
      ],
      cwd: '/repo',
      result: response(options.evidence ?? payload()),
    });
  expectedCalls.push(
    createConversationsSuccessCall(buildConversationsPayload(), { timeout: 5_000 }),
  );
  const fake = createFakeExec(expectedCalls);
  const result = await createGitHubProvider(fake.exec).read({
    mode: 'ambient',
    remote: { name: 'origin', url: 'git@github.com:robhowley/pi-userland.git' },
    repository: { owner: 'robhowley', repo: 'pi-userland' },
    cwd: '/repo',
    timeoutMs: 5_000,
  });
  fake.assertDone();
  if (result.kind !== 'found' || result.signals === undefined)
    throw new Error('Expected provider facts');
  const status = createMergeReadyStatus({
    generatedAt: '2026-12-02T00:00:00Z',
    pr: result.pullRequest,
    signals: result.signals,
    forceStatusAmbiguous: Boolean(result.issues?.length),
  });
  return { result: { ...result, signals: result.signals }, status, calls: fake.getCalls() };
}

describe('GitHub collector to merge-ready status', () => {
  it.each(['main', 'parent-feature'])(
    'keeps conflicts as the only blocker with empty policy on %s and no test-merge commit',
    async (baseRefName) => {
      for (const requiredResult of [
        {
          stdout: '',
          stderr: "no required checks reported on the 'feature' branch\n",
          exitCode: 1,
        },
        { stdout: '[]', exitCode: 0 },
      ]) {
        const { result, status } = await providerFixture({
          requiredResult,
          evidence: conflictingEmptyPolicyPayload(baseRefName),
          prOverrides: {
            headRefName: 'feature',
            baseRefName,
            mergeable: 'CONFLICTING',
            mergeStateStatus: 'DIRTY',
          },
        });
        expect(result.signals.checks).toBe('passing');
        expect(result.issues).toBeUndefined();
        expect(status.state).toBe('blocked');
        expect(status.summary).toBe('Merge conflicts detected');
        expect(status.openItems.map((item) => item.id)).toEqual(['merge_conflicts']);
      }
    },
  );

  it.each([
    { stdout: '', stderr: "no checks reported on the 'feat/merge-ready' branch\n", exitCode: 1 },
    {
      stdout: '',
      stderr: "no required checks reported on the 'feat/merge-ready' branch\n",
      exitCode: 1,
    },
    { stdout: '[]' },
  ])(
    'turns historical zero-report input into four named missing items without CLI ambiguity',
    async (requiredResult) => {
      const { result, status, calls } = await providerFixture({ requiredResult });
      expect(result.signals.checks).toBe('missing');
      expect(result.issues).toBeUndefined();
      expect(result.signals.checkDetails?.missing).toEqual(
        REQUIREMENTS.map((label) => ({ label, status: 'missing' })),
      );
      expect(status.state).toBe('blocked');
      expect(selectMergeReadyBadgeId(status)).toBe('ci_missing');
      expect(status.openItems.map((item) => item.id)).toEqual(['ci_missing']);
      expect(status.summary).toBe('Required checks have not reported');
      expect(status.openItems[0]?.details).toEqual(
        REQUIREMENTS.map((label) => ({ label, status: 'missing' })),
      );
      expect(calls).toHaveLength(4);
    },
  );

  it.each([
    { bucket: 'fail', state: 'FAILURE', signal: 'failing', item: 'ci_failing', overall: 'blocked' },
    {
      bucket: 'pending',
      state: 'IN_PROGRESS',
      signal: 'running',
      item: 'ci_running',
      overall: 'pending',
    },
  ])(
    'retains observed $signal behavior and missing details from actual collection',
    async (fixture) => {
      const { result, status } = await providerFixture({
        requiredRows: [
          {
            name: 'package-tests',
            bucket: fixture.bucket,
            state: fixture.state,
            link: 'https://github.example/checks/test',
          },
        ],
        evidence: payload({
          commits: { nodes: [{ commit: commit(HEAD, [rawCheck('package-tests')]) }] },
        }),
      });
      expect(result.signals.checks).toBe(fixture.signal);
      const missing = REQUIREMENTS.filter((name) => name !== 'package-tests').map((label) => ({
        label,
        status: 'missing',
      }));
      expect(result.signals.checkDetails?.missing).toEqual(missing);
      expect(status.signals.checkDetails?.missing).toEqual(missing);
      expect(status.state).toBe(fixture.overall);
      expect(selectMergeReadyBadgeId(status)).toBe(fixture.item);
      expect(status.openItems.map((item) => item.id)).toEqual(
        expect.arrayContaining([fixture.item, 'ci_missing']),
      );
      expect(status.openItems.map((item) => item.id)).not.toContain('merge_blocked');
    },
  );

  it('only resolves empty required rows to passing after complete empty policy', async () => {
    const { result } = await providerFixture({
      evidence: emptyRequiredCheckPolicyPayload(),
      prOverrides: { mergeStateStatus: 'CLEAN' },
    });
    expect(result.signals.checks).toBe('passing');
    expect(result.issues).toBeUndefined();
  });

  it('keeps optional failures nonrequired and preserves optional-running fallback without a test-merge commit', async () => {
    for (const conclusion of ['FAILURE', 'ACTION_REQUIRED', null]) {
      const { result, status } = await providerFixture({
        evidence: conflictingEmptyPolicyPayload(),
        prOverrides: {
          headRefName: 'feature',
          mergeable: 'CONFLICTING',
          mergeStateStatus: 'DIRTY',
        },
        rollup: [
          {
            __typename: 'CheckRun',
            name: 'preview',
            workflowName: 'optional',
            status: conclusion ? 'COMPLETED' : 'IN_PROGRESS',
            conclusion,
          },
        ],
      });
      expect(result.signals.checks).toBe(conclusion ? 'passing' : 'running');
      expect(result.issues).toBeUndefined();
      expect(status.state).toBe('blocked');
      expect(status.openItems.map((item) => item.id)).toEqual(
        conclusion ? ['merge_conflicts'] : ['merge_conflicts', 'ci_running'],
      );
    }
  });

  it('same-name/test-merge reports prevent missing without promoting a raw report to passing', async () => {
    const { result, status } = await providerFixture({
      evidence: payload({
        potentialMergeCommit: commit(MERGE, REQUIREMENTS.map(rawStatus)),
      }),
    });
    expect(result.signals.checks).toBe('unknown');
    expect(result.signals.checkDetails?.missing).toEqual([]);
    expect(result.issues?.join(' ')).toContain('did not determine their required results');
    expect(status.openItems.map((item) => item.id)).toContain('status_ambiguous');
  });

  it('retains optional-running precedence over missing alongside passed required rows', async () => {
    const { result } = await providerFixture({
      requiredRows: [{ name: 'package-tests', bucket: 'pass' }],
      rollup: [
        { __typename: 'CheckRun', name: 'preview', status: 'IN_PROGRESS', conclusion: null },
      ],
      evidence: payload({
        commits: { nodes: [{ commit: commit(HEAD, [rawCheck('package-tests')]) }] },
      }),
    });
    expect(result.signals.checks).toBe('running');
    expect(result.signals.checkDetails?.missing).toHaveLength(3);
    expect(result.signals.checkDetails?.running).toEqual([{ label: 'preview', status: 'running' }]);
  });

  it('retains uncertainty about reported names alongside proven missing names', async () => {
    const { result } = await providerFixture({
      evidence: payload({
        potentialMergeCommit: commit(MERGE, [rawCheck('package-tests')]),
      }),
    });
    expect(result.signals.checks).toBe('missing');
    expect(result.signals.checkDetails?.missing).toHaveLength(3);
    expect(result.issues?.join(' ')).toContain('did not determine their required results');
  });

  it.each(['pass', 'future'])(
    'missing beats a reported %s row without discarding incomplete facts',
    async (bucket) => {
      const { result } = await providerFixture({
        requiredRows: [{ name: 'package-tests', bucket }],
        evidence: payload({
          commits: { nodes: [{ commit: commit(HEAD, [rawCheck('package-tests')]) }] },
        }),
      });
      expect(result.signals.checks).toBe('missing');
      expect(result.signals.checkDetails?.missing).toHaveLength(3);
      if (bucket === 'future')
        expect(result.issues).toContain('GitHub returned incomplete required check facts');
      else expect(result.issues).toBeUndefined();
    },
  );

  it('test-merge presence cannot erase an observed failed check', async () => {
    const { result } = await providerFixture({
      requiredRows: [{ name: 'package-tests', bucket: 'fail', state: 'FAILURE' }],
      evidence: payload({
        potentialMergeCommit: commit(
          MERGE,
          REQUIREMENTS.map((name) => rawCheck(name)),
        ),
      }),
    });
    expect(result.signals.checks).toBe('failing');
    expect(result.signals.checkDetails?.missing).toEqual([]);
  });

  it('does not turn empty CLI rows into passing when policy is inaccessible', async () => {
    const { result } = await providerFixture({
      evidence: { ...payload(), errors: [{ message: 'Forbidden' }] },
      prOverrides: { mergeStateStatus: 'CLEAN' },
    });
    expect(result.signals.checks).toBe('unknown');
    expect(result.signals.checkDetails?.missing).toEqual([]);
    expect(result.issues?.join(' ')).toContain('GraphQL returned errors');
  });

  it('retains CLI authentication uncertainty alongside independent missing evidence', async () => {
    const { result } = await providerFixture({
      requiredResult: { stdout: '', stderr: 'authentication required', exitCode: 1 },
    });
    expect(result.signals.checks).toBe('missing');
    expect(result.issues).toContain('GitHub CLI could not determine required checks');
  });

  it.each(['fail', 'pending', 'pass'])(
    'access errors retain %s observations and independent ambiguity',
    async (bucket) => {
      const { result, status } = await providerFixture({
        requiredRows: [{ name: 'package-tests', bucket }],
        evidence: { ...payload(), errors: [{ message: 'Forbidden' }] },
      });
      expect(result.signals.checks).toBe(
        bucket === 'fail' ? 'failing' : bucket === 'pending' ? 'running' : 'unknown',
      );
      expect(result.issues?.join(' ')).toContain('GraphQL returned errors');
      expect(result.signals.checkDetails?.missing).toEqual([]);
      expect(status.openItems.map((item) => item.id)).toContain('status_ambiguous');
    },
  );

  it('preserves unrelated malformed PR facts alongside a valid absence proof', async () => {
    const { result, status } = await providerFixture({ prOverrides: { isDraft: 'bad' } });
    expect(result.signals.checks).toBe('missing');
    expect(result.issues).toEqual(['gh pr view JSON payload had an invalid draft flag']);
    expect(status.openItems.map((item) => item.id)).toEqual(
      expect.arrayContaining(['ci_missing', 'status_ambiguous']),
    );
  });

  it('leaves the ordinary healthy path alone', async () => {
    const { result, calls } = await providerFixture({
      requiredRows: [{ name: 'package-tests', bucket: 'pass' }],
      prOverrides: { mergeStateStatus: 'CLEAN' },
      expectAbsence: false,
    });
    expect(result.signals.checks).toBe('passing');
    expect(calls).toHaveLength(3);
  });
});
