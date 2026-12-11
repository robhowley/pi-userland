import type { MergeReadyExec } from './git.js';
import type { MergeReadyGitHubPullRequest } from './github.js';
import { normalizeExecResult } from './internal.js';
import { parseGitHubPullRequestUrl } from './target.js';
import type { MergeReadyStatus, MergeReadyUrlTarget } from './types.js';

type StackRoutePin = MergeReadyUrlTarget & {
  cwd: string;
  headRefName: string;
  baseRefName: string;
  headRefOid: string;
  headRepositoryId?: string;
};

// Preserve the opaque Node ID and actual head SHA without adding either to public status.
export const gitHubHeadRepositoryIds = new WeakMap<MergeReadyGitHubPullRequest, string>();
const pins = new WeakMap<MergeReadyStatus, StackRoutePin>();

const QUERY = `query StackRoute($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    id nameWithOwner
    pullRequest(number: $number) {
      id number url state mergedAt isDraft isCrossRepository
      baseRefName headRefName headRefOid
      repository { id nameWithOwner }
      baseRepository { id nameWithOwner }
      headRepository { id nameWithOwner }
      stack { id number baseRefName size }
      stackEntry { id position stack { id } pullRequest { id } }
    }
  }
}`;

/** Only the built-in ambient read can pin facts for a ready footer. */
export function pinGitHubStackRoute(
  status: MergeReadyStatus,
  pr: MergeReadyGitHubPullRequest,
  cwd: string,
): void {
  const { target } = status;
  if (
    status.state !== 'ready' ||
    target.mode !== 'current_branch' ||
    !target.owner ||
    !target.repo ||
    target.branch !== pr.headRefName ||
    pr.lifecycle !== 'open' ||
    pr.draft !== 'no' ||
    !pr.headRefOid ||
    !/^[0-9a-f]{40}$/i.test(pr.headRefOid) ||
    !pr.headRepository
  ) {
    return;
  }
  const pinned = parseGitHubPullRequestUrl(pr.url);
  const repo = repositoryName(target.owner, target.repo);
  if (
    !pinned ||
    pinned.prNumber !== pr.number ||
    repositoryName(pinned.owner, pinned.repo) !== repo ||
    repositoryName(pr.headRepository.owner, pr.headRepository.repo) !== repo
  ) {
    return;
  }
  const headRepositoryId = gitHubHeadRepositoryIds.get(pr);
  pins.set(status, {
    ...pinned,
    url: pr.url,
    cwd,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    headRefOid: pr.headRefOid,
    ...(headRepositoryId === undefined ? {} : { headRepositoryId }),
  });
}

export async function verifyGitHubStackRoute(
  status: MergeReadyStatus,
  exec: MergeReadyExec,
  timeout: number,
): Promise<boolean> {
  const pin = pins.get(status);
  if (!pin) return false;
  pins.delete(status);
  if (!(timeout > 0)) return false;

  const deadline = Date.now() + timeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stop = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeout);
      timer.unref?.();
    });
    const result = await Promise.race([
      exec(
        'gh',
        [
          'api',
          'graphql',
          '--hostname',
          'github.com',
          '-f',
          `query=${QUERY}`,
          '-f',
          `owner=${pin.owner}`,
          '-f',
          `name=${pin.repo}`,
          '-F',
          `number=${String(pin.prNumber)}`,
        ],
        { cwd: pin.cwd, timeout },
      ),
      stop,
    ]);
    if (!result || ('killed' in result && result.killed === true) || Date.now() >= deadline) {
      return false;
    }
    const { exitCode, stdout } = normalizeExecResult(result);
    return exitCode === 0 && matchesStackEntry(JSON.parse(stdout), pin) && Date.now() < deadline;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function matchesStackEntry(value: unknown, pin: StackRoutePin): boolean {
  const payload = record(value);
  const errors = payload['errors'];
  if (errors !== undefined && (!Array.isArray(errors) || errors.length > 0)) return false;
  const repo = record(record(payload['data'])['repository']);
  const pr = record(repo['pullRequest']);
  if (
    !nonBlank(repo['id']) ||
    (pin.headRepositoryId !== undefined && repo['id'] !== pin.headRepositoryId) ||
    !nonBlank(pr['id']) ||
    pr['number'] !== pin.prNumber ||
    pr['url'] !== pin.url ||
    pr['state'] !== 'OPEN' ||
    pr['mergedAt'] !== null ||
    pr['isDraft'] !== false ||
    pr['isCrossRepository'] !== false ||
    pr['headRefName'] !== pin.headRefName ||
    pr['baseRefName'] !== pin.baseRefName ||
    pr['headRefOid'] !== pin.headRefOid
  ) {
    return false;
  }

  const expectedRepo = repositoryName(pin.owner, pin.repo);
  for (const candidate of [repo, pr['repository'], pr['baseRepository'], pr['headRepository']]) {
    const identity = record(candidate);
    const name = identity['nameWithOwner'];
    if (
      identity['id'] !== repo['id'] ||
      typeof name !== 'string' ||
      name.toLowerCase() !== expectedRepo
    ) {
      return false;
    }
  }

  // Every verified open member uses GitHub's async stack route, including the lowest.
  if (pr['stack'] === null || pr['stackEntry'] === null) return false;
  const stack = record(pr['stack']);
  const entry = record(pr['stackEntry']);
  const size = stack['size'];
  const position = entry['position'];
  return (
    nonBlank(stack['id']) &&
    positiveInteger(stack['number']) &&
    nonBlank(stack['baseRefName']) &&
    positiveInteger(size) &&
    nonBlank(entry['id']) &&
    positiveInteger(position) &&
    position <= size &&
    record(entry['stack'])['id'] === stack['id'] &&
    record(entry['pullRequest'])['id'] === pr['id']
  );
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Missing or malformed GitHub stack route response');
  }
  return value as Record<string, unknown>;
}

function repositoryName(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
