import {
  createMergeReadyStatus,
  type MergeReadyExecResult,
  type MergeReadyTarget,
} from '../../extensions/merge-ready/index.js';
import { createGitHubProvider } from '../../extensions/merge-ready/github-provider.js';
import {
  buildConversationsPayload,
  buildPullRequestPayload,
  createConversationsSuccessCall,
  createFakeExec,
  createNoRequiredCheckPolicyCall,
  createPullRequestViewSuccessCall,
  createRequiredChecksCall,
} from './test-fixtures.js';

export const EMPTY_POLICY_REQUIRED_RESULTS: MergeReadyExecResult[] = [
  {
    stdout: '',
    stderr: "no required checks reported on the 'feature' branch\n",
    exitCode: 1,
  },
  { stdout: '[]', exitCode: 0 },
];

export async function readEmptyPolicyConflict(
  requiredResult = EMPTY_POLICY_REQUIRED_RESULTS[0]!,
  mode: 'current_branch' | 'url' = 'current_branch',
) {
  const urlTarget = {
    mode: 'url' as const,
    owner: 'team',
    repo: 'repo',
    prNumber: 64,
    url: 'https://github.com/team/repo/pull/64',
  };
  const target: MergeReadyTarget =
    mode === 'url'
      ? urlTarget
      : { mode: 'current_branch', owner: 'team', repo: 'repo', branch: 'feature' };
  const cliOptions = { timeout: 5_000, ...(mode === 'url' ? { target: urlTarget } : {}) };
  const identity = {
    repositoryOwner: 'team',
    repositoryName: 'repo',
    pullRequestNumber: 64,
  };
  const policyCall = createNoRequiredCheckPolicyCall({ ...identity, headRefName: 'feature' });
  const policy = JSON.parse(policyCall.result!.stdout!);
  const policyPr = policy.data.repository.pullRequest;
  policyPr.baseRefName = 'parent-feature';
  policyPr.baseRef.name = 'parent-feature';
  policyPr.baseRef.id = 'ref-parent-feature';
  policyPr.potentialMergeCommit = null;
  policyCall.result = { stdout: JSON.stringify(policy) };
  const fake = createFakeExec([
    createPullRequestViewSuccessCall(
      buildPullRequestPayload({
        number: 64,
        url: urlTarget.url,
        headRefName: 'feature',
        headRepository: { name: 'repo' },
        headRepositoryOwner: { login: 'team' },
        baseRefName: 'parent-feature',
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        statusCheckRollup: [],
      }),
      cliOptions,
    ),
    createRequiredChecksCall(requiredResult, cliOptions),
    policyCall,
    createConversationsSuccessCall(buildConversationsPayload(), { ...identity, timeout: 5_000 }),
  ]);
  const result = await createGitHubProvider(fake.exec).read({
    ...(mode === 'url'
      ? { mode: 'url' as const, target: urlTarget }
      : {
          mode: 'ambient' as const,
          remote: { name: 'origin', url: 'git@github.com:team/repo.git' },
          repository: { owner: 'team', repo: 'repo' },
        }),
    cwd: '/repo',
    timeoutMs: 5_000,
  });
  fake.assertDone();
  if (result.kind !== 'found' || result.signals === undefined)
    throw new Error('Expected GitHub provider facts');
  return {
    result,
    status: createMergeReadyStatus({
      generatedAt: new Date(),
      target,
      pr: result.pullRequest,
      signals: result.signals,
      forceStatusAmbiguous: Boolean(result.issues?.length),
    }),
  };
}
