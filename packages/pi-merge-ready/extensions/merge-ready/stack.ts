import { discoverMergeReadyGitContext, parseGitHubRemoteUrl, type MergeReadyExec } from './git.js';
import type { MergeReadyStatusReader, MergeReadyUrlStatusReaderFactory } from './merge-ready.js';
import { parseGitHubPullRequestUrl } from './target.js';
import type { MergeReadyStatus, MergeReadyUrlTarget } from './types.js';

export type MergeReadyStackSnapshot = { readAt: string } & (
  | {
      kind: 'stack';
      current: number;
      rows: Array<{
        number: number;
        title?: string;
        result:
          | { kind: 'status'; status: MergeReadyStatus }
          | { kind: 'unavailable'; reason: string };
      }>;
    }
  | { kind: 'current'; reason: string; status?: MergeReadyStatus }
);

type Member = {
  number: number;
  title?: string;
  url: string;
  head: string;
  base: string;
  lifecycle: 'open' | 'closed' | 'merged';
};
type Json = Record<string, unknown>;
const DEADLINE_MS = 20_000;
const MAX_PAGES = 10;
const MAX_MEMBERS = 20;
const CONCURRENCY = 3;

/** Private command snapshot. Discovery never reads readiness for descendants. */
export async function readMergeReadyStackSnapshot(options: {
  exec: MergeReadyExec;
  cwd: string;
  getStatus: MergeReadyStatusReader;
  createUrlStatusReader: MergeReadyUrlStatusReaderFactory;
  signal: AbortSignal;
}): Promise<MergeReadyStackSnapshot | undefined> {
  const readAt = new Date().toISOString();
  const deadline = Date.now() + DEADLINE_MS;
  const cancelled = new Error('Stack read cancelled');
  const timedOut = new Error('Stack read timed out');
  let stopped: Error | undefined;
  let wake: () => void = () => {};
  const stop = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const halt = (error: Error) => {
    stopped ??= error;
    wake();
  };
  const abort = () => halt(cancelled);
  const timer = setTimeout(() => halt(timedOut), DEADLINE_MS);
  options.signal.addEventListener('abort', abort, { once: true });
  if (options.signal.aborted) abort();
  const remaining = () => {
    if (Date.now() >= deadline) halt(timedOut);
    if (stopped) throw stopped;
    return Math.max(1, deadline - Date.now());
  };
  // Both branches observe rejection, including a provider that finishes after close.
  const run = async <T>(work: () => Promise<T>): Promise<T> => {
    remaining();
    const result = await Promise.race([
      work(),
      stop.then(() => {
        throw stopped;
      }),
    ]);
    remaining();
    return result;
  };
  const exec: MergeReadyExec = (command, args, execOptions) =>
    run(() =>
      options.exec(command, args, {
        ...execOptions,
        timeout: Math.min(execOptions?.timeout ?? Infinity, remaining()),
      }),
    );
  let currentStatus: MergeReadyStatus | undefined;
  const fallback = (reason: string): MergeReadyStackSnapshot => ({
    kind: 'current',
    readAt,
    reason,
    ...(currentStatus ? { status: currentStatus } : {}),
  });

  try {
    currentStatus = await run(() =>
      options.getStatus({ exec, cwd: options.cwd, timeout: remaining() }),
    );
    const { facts, selectedRemote } = await run(() =>
      discoverMergeReadyGitContext({
        exec,
        cwd: options.cwd,
        timeout: remaining(),
      }),
    );
    const target = currentStatus.target;
    const pr = currentStatus.pr;
    if (
      facts.branch.kind === 'known' &&
      ((target.mode === 'current_branch' &&
        target.branch !== undefined &&
        target.branch !== facts.branch.name) ||
        (pr && pr.headRefName !== facts.branch.name))
    ) {
      currentStatus = undefined;
      throw new Error('Current status does not match the checkout branch');
    }
    if (selectedRemote.kind !== 'known') throw new Error('Checkout remote unavailable');
    const repository = parseGitHubRemoteUrl(selectedRemote.url);
    if (!repository) return fallback('Stack source unsupported');
    if (facts.repository.kind !== 'git' || facts.branch.kind !== 'known') {
      throw new Error('Checkout branch unavailable');
    }
    if (
      target.mode !== 'current_branch' ||
      (target.owner !== undefined && !same(target.owner, repository.owner)) ||
      (target.repo !== undefined && !same(target.repo, repository.repo))
    ) {
      currentStatus = undefined;
      throw new Error('Current status does not match the checkout');
    }
    if (!pr) throw new Error('Current pull request unavailable');
    const pinned = parseGitHubPullRequestUrl(pr.url);
    if (
      (pinned &&
        (!same(pinned.owner, repository.owner) ||
          !same(pinned.repo, repository.repo) ||
          pinned.prNumber !== pr.number)) ||
      (pr.headRepository &&
        (!same(pr.headRepository.owner, repository.owner) ||
          !same(pr.headRepository.repo, repository.repo)))
    ) {
      currentStatus = undefined;
      throw new Error('Current pull request does not match the checkout repository and branch');
    }
    if (!pinned) throw new Error('Current pull request URL unavailable');
    if (!target.owner || !target.repo || !target.branch) {
      throw new Error('Current status target incomplete');
    }

    const apiRepo = `https://api.github.com/repos/${pinned.owner}/${pinned.repo}`;
    const endpoint = `repos/${encodeURIComponent(pinned.owner)}/${encodeURIComponent(pinned.repo)}/stacks`;
    // Documented member-filtered listing and exact detail, REST API 2026-03-10:
    // https://docs.github.com/en/rest/pulls/stacks?apiVersion=2026-03-10
    const api = async (path: string): Promise<unknown> => {
      const result = await exec(
        'gh',
        [
          'api',
          '--hostname',
          'github.com',
          '--method',
          'GET',
          path,
          '-H',
          'Accept: application/vnd.github+json',
          '-H',
          'X-GitHub-Api-Version: 2026-03-10',
        ],
        { cwd: options.cwd },
      );
      if ((result.exitCode ?? result.code ?? 0) !== 0) {
        throw new Error(result.stderr?.trim() || 'GitHub stack request failed');
      }
      try {
        return JSON.parse(result.stdout ?? '') as unknown;
      } catch {
        throw new Error('Invalid GitHub stack response');
      }
    };

    const stacks: Json[] = [];
    let complete = false;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const response = await api(
        `${endpoint}?pull_request=${pinned.prNumber}&per_page=100&page=${page}`,
      );
      if (!Array.isArray(response) || response.length > 100)
        throw new Error('Invalid stack listing');
      stacks.push(...response.map(object));
      if (response.length < 100) {
        complete = true;
        break;
      }
    }
    if (!complete) throw new Error('Stack discovery page limit reached');
    if (!stacks.length) return fallback('Not in a published native stack');
    if (stacks.length !== 1) throw new Error('Stack membership is ambiguous');
    const listed = stacks[0]!;
    const stackNumber = integer(listed['number']);
    const stackUrl = `${apiRepo}/stacks/${stackNumber}`;
    const detail = object(await api(`${endpoint}/${stackNumber}`));
    if (
      integer(listed['id']) !== integer(detail['id']) ||
      integer(detail['number']) !== stackNumber ||
      !same(string(listed['url']), stackUrl) ||
      !same(string(detail['url']), stackUrl) ||
      string(object(listed['base'])['ref']) !== string(object(detail['base'])['ref'])
    ) {
      throw new Error('Stack identity changed during discovery');
    }
    const listedMembers = array(listed['pull_requests']).map(object);
    const detailedMembers = array(detail['pull_requests']).map(object);
    if (listedMembers.length !== detailedMembers.length)
      throw new Error('Stack membership changed during discovery');
    const identities = new Map<number, string>();
    for (const row of listedMembers) {
      const number = integer(row['number']);
      if (identities.has(number)) throw new Error('Duplicate stack member');
      identities.set(number, memberIdentity(row));
    }
    let repositoryId: number | undefined;
    const members = detailedMembers.map((row): Member => {
      const number = integer(row['number']);
      if (identities.get(number) !== memberIdentity(row))
        throw new Error('Stack membership changed during discovery');
      identities.delete(number);
      const head = object(row['head']);
      const base = object(row['base']);
      for (const ref of [head, base]) {
        const repo = object(ref['repo']);
        const id = integer(repo['id']);
        repositoryId ??= id;
        if (
          id !== repositoryId ||
          !same(string(repo['url']), apiRepo) ||
          !same(string(repo['name']), pinned.repo)
        )
          throw new Error('Forked or inconsistent stack repository');
      }
      const url = `https://github.com/${pinned.owner}/${pinned.repo}/pull/${number}`;
      if (
        !same(string(row['html_url']), url) ||
        !same(string(row['url']), `${apiRepo}/pulls/${number}`)
      ) {
        throw new Error('Stack member URL does not match its repository');
      }
      return {
        number,
        url,
        head: string(head['ref']),
        base: string(base['ref']),
        ...(typeof row['title'] === 'string' ? { title: row['title'] } : {}),
        lifecycle: lifecycle(row),
      };
    });
    if (identities.size) throw new Error('Stack membership is incomplete');
    const current = members.find((member) => member.number === pr.number);
    if (
      !current ||
      current.head !== pr.headRefName ||
      current.base !== pr.baseRefName ||
      current.lifecycle !== pr.lifecycle ||
      current.lifecycle === 'merged'
    ) {
      throw new Error('Current pull request does not match native stack membership');
    }
    const retained = orderMembers(members, string(object(detail['base'])['ref']));
    const prefix = retained.slice(
      0,
      retained.findIndex((member) => member.number === pr.number) + 1,
    );
    if (!prefix.length) throw new Error('Current pull request is missing from the remaining stack');
    if (prefix.length > MAX_MEMBERS) throw new Error('Stack exceeds 20 retained members');

    const rows: Extract<MergeReadyStackSnapshot, { kind: 'stack' }>['rows'] = prefix.map(
      (member) => ({
        number: member.number,
        ...(member.title === undefined ? {} : { title: member.title }),
        result: { kind: 'unavailable', reason: timedOut.message },
      }),
    );
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, prefix.length) }, async () => {
        while (!stopped && next < prefix.length) {
          try {
            remaining();
          } catch {
            return;
          }
          const index = next++;
          const member = prefix[index]!;
          const row = rows[index]!;
          try {
            const status = await run(() =>
              options.createUrlStatusReader({ exec, url: member.url })({
                exec,
                cwd: options.cwd,
                timeout: remaining(),
              }),
            );
            validateRow(status, member, pinned);
            row.result = { kind: 'status', status };
          } catch (error) {
            row.result = { kind: 'unavailable', reason: message(error) };
          }
        }
      }),
    );
    if (options.signal.aborted) return undefined;
    return { kind: 'stack', readAt, current: pr.number, rows };
  } catch (error) {
    if (options.signal.aborted) return undefined;
    return fallback(`Stack membership unavailable: ${message(error)}`);
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', abort);
  }
}

function validateRow(status: MergeReadyStatus, member: Member, pinned: MergeReadyUrlTarget): void {
  const target = status.target;
  if (
    target.mode !== 'url' ||
    !same(target.url, member.url) ||
    target.prNumber !== member.number ||
    !same(target.owner, pinned.owner) ||
    !same(target.repo, pinned.repo)
  ) {
    throw new Error('Status target does not match the stack member');
  }
  // Null PRs retain the provider's absent/unknown distinction unchanged.
  if (!status.pr) return;
  const pr = status.pr;
  if (
    pr.number !== member.number ||
    !same(pr.url, member.url) ||
    pr.headRefName !== member.head ||
    pr.baseRefName !== member.base ||
    pr.lifecycle !== member.lifecycle ||
    !pr.headRepository ||
    !same(pr.headRepository.owner, pinned.owner) ||
    !same(pr.headRepository.repo, pinned.repo)
  ) {
    throw new Error('Pull request identity changed or does not match the stack member');
  }
}

function orderMembers(members: Member[], baseRef: string): Member[] {
  const remaining = members.filter((member) => member.lifecycle !== 'merged');
  const byBase = new Map<string, Member>();
  const heads = new Set<string>();
  for (const member of remaining) {
    if (heads.has(member.head) || byBase.has(member.base))
      throw new Error('Stack branch links are ambiguous');
    heads.add(member.head);
    byBase.set(member.base, member);
  }
  if (heads.has(baseRef)) throw new Error('Stack base is also a member head');
  const ordered: Member[] = [];
  let member = byBase.get(baseRef);
  while (member && ordered.length < remaining.length) {
    ordered.push(member);
    member = byBase.get(member.head);
  }
  if (member || ordered.length !== remaining.length)
    throw new Error('Stack bottom or complete branch order cannot be verified');
  return ordered;
}

function memberIdentity(row: Json): string {
  const head = object(row['head']);
  return JSON.stringify([
    integer(row['number']),
    lifecycle(row),
    row['merged_at'],
    string(head['ref']),
    string(head['sha']),
  ]);
}
function lifecycle(row: Json): Member['lifecycle'] {
  if (row['state'] !== 'open' && row['state'] !== 'closed')
    throw new Error('Invalid stack member lifecycle');
  if (row['merged_at'] === null) return row['state'];
  if (row['state'] === 'closed' && typeof row['merged_at'] === 'string' && row['merged_at'])
    return 'merged';
  throw new Error('Invalid stack member merge state');
}
function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid stack response object');
  return value as Json;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Incomplete stack membership');
  return value;
}
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    throw new Error('Invalid stack identity');
  return value;
}
function string(value: unknown): string {
  if (typeof value !== 'string' || !value.trim())
    throw new Error('Missing stack identity or branch ref');
  return value;
}
function same(left: string | undefined, right: string): boolean {
  return left?.toLowerCase() === right.toLowerCase();
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
