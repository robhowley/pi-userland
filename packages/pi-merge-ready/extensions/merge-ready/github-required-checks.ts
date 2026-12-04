import type { MergeReadyExec } from './git.js';
import { runNormalizedExecCommand } from './internal.js';

export type GitHubCheckRequirement = {
  name: string;
  appId: number | null;
  source: 'classic' | 'ruleset';
};

export type GitHubRequiredCheckAbsence =
  | {
      kind: 'known';
      requirements: GitHubCheckRequirement[];
      missing: GitHubCheckRequirement[];
    }
  | { kind: 'unknown'; message: string };

type Options = {
  exec: MergeReadyExec;
  owner: string;
  repo: string;
  number: number;
  headRefOid: string | null;
  headRefName: string;
  baseRefName: string;
  cwd?: string;
  timeout: number;
};

type Page = {
  cursor: string | null;
  total: number | null;
  nodes: Record<string, unknown>[];
  ids: Set<string>;
  done: boolean;
  lastPage: string | null;
};

const CONTEXT_FIELDS = `totalCount nodes {
  __typename ... on CheckRun { id name } ... on StatusContext { id context }
} pageInfo { hasNextPage endCursor }`;
const QUERY = `query MergeReadyRequiredCheckAbsence(
  $owner: String!, $name: String!, $number: Int!,
  $headAfter: String, $mergeAfter: String, $rulesAfter: String
) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id number state headRefOid headRefName baseRefOid baseRefName
      commits(last: 1) { nodes { commit {
        oid statusCheckRollup { contexts(first: 100, after: $headAfter) { ${CONTEXT_FIELDS} } }
      } } }
      potentialMergeCommit {
        oid statusCheckRollup { contexts(first: 100, after: $mergeAfter) { ${CONTEXT_FIELDS} } }
      }
      baseRef {
        id name target { oid }
        branchProtectionRule {
          requiresStatusChecks requiredStatusChecks { context app { databaseId } }
        }
        rules(first: 100, after: $rulesAfter) {
          totalCount nodes { id type parameters {
            ... on RequiredStatusChecksParameters { requiredStatusChecks { context integrationId } }
          } } pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
}`;

/** Proves raw-name absence only, never whether a reported check satisfies policy. */
export async function fetchGitHubRequiredCheckAbsence(
  options: Options,
): Promise<GitHubRequiredCheckAbsence> {
  const deadline = Date.now() + options.timeout;
  const head = createPage();
  const merge = createPage();
  const rules = createPage();
  let identity: string | undefined;
  let classic: GitHubCheckRequirement[] = [];

  try {
    requireShape(isOid(options.headRefOid), 'initial head identity is unavailable');
    // The deadline is the primary bound. Also cap pathological/changing connections.
    for (let page = 0; page < 100; page += 1) {
      const timeout = deadline - Date.now();
      requireShape(timeout > 0, 'collection timed out');
      const args = [
        'api',
        'graphql',
        '-f',
        `query=${QUERY}`,
        '-F',
        `owner=${options.owner}`,
        '-F',
        `name=${options.repo}`,
        '-F',
        `number=${String(options.number)}`,
      ];
      for (const [name, connection] of [
        ['headAfter', head],
        ['mergeAfter', merge],
        ['rulesAfter', rules],
      ] as const) {
        if (connection.cursor !== null) args.push('-f', `${name}=${connection.cursor}`);
      }
      const result = await runNormalizedExecCommand(options.exec, 'gh', args, options.cwd, timeout);
      requireShape(Date.now() < deadline, 'collection timed out');
      requireShape(result.ok, 'GitHub could not read required-check policy and reports');
      const payload: unknown = JSON.parse(result.stdout);
      requireShape(isRecord(payload), 'invalid GraphQL response');
      requireShape(
        payload['errors'] === undefined ||
          (Array.isArray(payload['errors']) && payload['errors'].length === 0),
        'GraphQL returned errors while reading required-check policy and reports',
      );
      const data = record(payload['data']);
      const repository = record(data['repository']);
      const pr = record(repository['pullRequest']);
      const base = record(pr['baseRef']);
      const target = record(base['target']);
      const commits = record(pr['commits']);
      requireShape(
        Array.isArray(commits['nodes']) && commits['nodes'].length === 1,
        'invalid head commit',
      );
      const headCommit = record(record(commits['nodes'][0])['commit']);
      const mergeCommit =
        pr['potentialMergeCommit'] === null ? null : record(pr['potentialMergeCommit']);
      requireShape(
        nonBlank(pr['id']) &&
          pr['number'] === options.number &&
          pr['state'] === 'OPEN' &&
          pr['headRefOid'] === options.headRefOid &&
          pr['headRefName'] === options.headRefName &&
          pr['baseRefName'] === options.baseRefName &&
          isOid(pr['baseRefOid']) &&
          headCommit['oid'] === pr['headRefOid'] &&
          (mergeCommit === null || isOid(mergeCommit['oid'])) &&
          nonBlank(base['id']) &&
          base['name'] === pr['baseRefName'] &&
          isOid(target['oid']),
        'pull request or commit identity changed or is unavailable',
      );
      const currentIdentity = JSON.stringify([
        pr['id'],
        pr['number'],
        pr['headRefOid'],
        pr['headRefName'],
        pr['baseRefOid'],
        pr['baseRefName'],
        base['id'],
        target['oid'],
        mergeCommit?.['oid'] ?? null,
        base['branchProtectionRule'],
      ]);
      requireShape(
        identity === undefined || identity === currentIdentity,
        'identity or classic policy changed across pages',
      );
      identity = currentIdentity;
      classic = readClassicRequirements(base['branchProtectionRule']);
      readPage(base['rules'], rules);
      if (!rules.done) continue;

      const requirements = [...classic, ...readRuleRequirements(rules.nodes)];
      // Empty policy needs no reports, even when conflicts prevent a test-merge commit.
      if (requirements.length === 0) return { kind: 'known', requirements: [], missing: [] };

      requireShape(mergeCommit !== null, 'test-merge commit is unavailable');
      readCommitPage(headCommit, head);
      readCommitPage(mergeCommit, merge);
      if (!head.done || !merge.done) continue;
      const names = new Set([...readNames(head.nodes), ...readNames(merge.nodes)]);
      return {
        kind: 'known',
        requirements,
        missing: requirements.filter((requirement) => !names.has(requirement.name)),
      };
    }
    throw new Error('required-check collection exceeded the page limit');
  } catch (error) {
    return {
      kind: 'unknown',
      message: `GitHub required-check absence is unknown: ${error instanceof Error ? error.message : 'invalid response'}`,
    };
  }
}

function createPage(): Page {
  return { cursor: null, total: null, nodes: [], ids: new Set(), done: false, lastPage: null };
}

function readCommitPage(commit: Record<string, unknown>, page: Page): void {
  // Explicit null on an accessible commit is empty. Omitted fields are not.
  if (commit['statusCheckRollup'] === null) {
    requireShape(page.total === null || page.total === 0, 'rollup changed across pages');
    page.total = 0;
    page.done = true;
    return;
  }
  const rollup = record(commit['statusCheckRollup']);
  requireShape(!(page.done && page.lastPage === null), 'rollup changed across pages');
  readPage(rollup['contexts'], page);
}

function readPage(value: unknown, page: Page): void {
  const connection = record(value);
  const nodes = connection['nodes'];
  const total = connection['totalCount'];
  const info = record(connection['pageInfo']);
  requireShape(
    Array.isArray(nodes) &&
      nodes.length <= 100 &&
      typeof total === 'number' &&
      Number.isSafeInteger(total) &&
      total >= 0 &&
      typeof info['hasNextPage'] === 'boolean' &&
      (info['endCursor'] === null || nonBlank(info['endCursor'])),
    'invalid connection counts or pageInfo',
  );
  const serialized = JSON.stringify(value);
  if (page.done) {
    requireShape(page.lastPage === serialized, 'completed connection changed across pages');
    return;
  }
  requireShape(
    page.total === null || page.total === total,
    'connection count changed across pages',
  );
  page.total = total;
  for (const node of nodes) {
    const row = record(node);
    const id = row['id'];
    requireShape(nonBlank(id) && !page.ids.has(id), 'invalid or repeated page identity');
    page.ids.add(id);
    page.nodes.push(row);
  }
  requireShape(page.nodes.length <= total, 'connection exceeds total count');
  if (info['hasNextPage']) {
    requireShape(
      nodes.length > 0 &&
        page.nodes.length < total &&
        nonBlank(info['endCursor']) &&
        info['endCursor'] !== page.cursor,
      'incomplete connection has no next page',
    );
    page.cursor = info['endCursor'];
  } else {
    requireShape(page.nodes.length === total, 'connection is incomplete');
    page.done = true;
    page.lastPage = serialized;
  }
}

function readClassicRequirements(value: unknown): GitHubCheckRequirement[] {
  if (value === null) return [];
  const policy = record(value);
  requireShape(typeof policy['requiresStatusChecks'] === 'boolean', 'invalid classic protection');
  if (policy['requiresStatusChecks'] === false && policy['requiredStatusChecks'] === null)
    return [];
  requireShape(Array.isArray(policy['requiredStatusChecks']), 'invalid classic required checks');
  const requirements = policy['requiredStatusChecks'].map((value) => {
    const check = record(value);
    const app = check['app'];
    return readRequirement(
      check['context'],
      app === null ? null : record(app)['databaseId'],
      'classic',
    );
  });
  return policy['requiresStatusChecks'] ? requirements : [];
}

function readRuleRequirements(nodes: Record<string, unknown>[]): GitHubCheckRequirement[] {
  const requirements: GitHubCheckRequirement[] = [];
  for (const rule of nodes) {
    requireShape(nonBlank(rule['type']), 'invalid applicable rule');
    if (rule['type'] !== 'REQUIRED_STATUS_CHECKS') continue;
    const parameters = record(rule['parameters']);
    const checks = parameters['requiredStatusChecks'];
    requireShape(Array.isArray(checks), 'invalid ruleset required checks');
    for (const value of checks) {
      const check = record(value);
      requirements.push(readRequirement(check['context'], check['integrationId'], 'ruleset'));
    }
  }
  return requirements;
}

function readRequirement(
  name: unknown,
  appId: unknown,
  source: GitHubCheckRequirement['source'],
): GitHubCheckRequirement {
  requireShape(nonBlank(name), 'required check has no name');
  requireShape(
    appId === null || (typeof appId === 'number' && Number.isSafeInteger(appId) && appId > 0),
    'invalid required check source',
  );
  return { name, appId, source };
}

function readNames(nodes: Record<string, unknown>[]): string[] {
  return nodes.map((node) => {
    const kind = node['__typename'];
    requireShape(kind === 'CheckRun' || kind === 'StatusContext', 'invalid report kind');
    const name = kind === 'CheckRun' ? node['name'] : node['context'];
    requireShape(nonBlank(name), 'report has no raw name');
    return name;
  });
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  requireShape(isRecord(value), 'required policy, commit, or report field is unavailable');
  return value;
}

function requireShape(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
