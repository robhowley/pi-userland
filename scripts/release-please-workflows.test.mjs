import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const readWorkflow = (name) =>
  readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
const autoMerge = readWorkflow('auto-merge-release-prs');
const guard = autoMerge.match(/    if: \|\n([\s\S]*?)    runs-on:/)?.[1];
assert.ok(guard, 'auto-merge job must have a guard');
// Evaluate only stable author/repository fields and distinct title prefixes here.
// This is not a GitHub expression interpreter: Actions string comparisons ignore
// case. Exact, case-sensitive refs are tested through the actual script below.
const jobPrefilter = new Function('github', 'startsWith', `return (${guard.trim()});`);
const source = autoMerge.split('          script: |\n')[1];
assert.ok(source, 'auto-merge must have an inline script');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const mergeRelease = new AsyncFunction('github', 'context', 'core', source.replace(/^ {12}/gm, ''));
const trustedAuthors = [
  { login: 'github-actions[bot]', id: 41898282, type: 'Bot' },
  { login: 'robhowley', id: 5652308, type: 'User' },
];
function releasePr(author) {
  return {
    user: { ...author },
    title: 'chore: release main',
    head: {
      ref: 'release-please--branches--main',
      repo: { id: 1224703157, full_name: 'robhowley/pi-userland' },
    },
    base: { ref: 'main', repo: { id: 1224703157 } },
  };
}
function passesJobPrefilter(pr) {
  return jobPrefilter(
    { repository: 'robhowley/pi-userland', event: { pull_request: pr } },
    (value, prefix) => value.startsWith(prefix),
  );
}

for (const author of trustedAuthors) {
  test(`job prefilter accepts the trusted author ${author.login}`, () => {
    assert.equal(passesJobPrefilter(releasePr(author)), true);
  });

  const otherAuthor = trustedAuthors.find((other) => other.login !== author.login);
  for (const [field, value] of [
    ['user.login', 'app/github-actions'],
    ['user.login', otherAuthor.login],
    ['user.id', otherAuthor.id],
    ['user.type', otherAuthor.type],
    ['head.repo.id', 99],
    ['base.repo.id', 99],
    ['head.repo.full_name', 'fork/pi-userland'],
    ['title', 'feat: release main'],
  ]) {
    test(`job prefilter rejects ${author.login} with ${field}=${value}`, () => {
      const pr = releasePr(author);
      const keys = field.split('.');
      const key = keys.pop();
      keys.reduce((object, part) => object[part], pr)[key] = value;
      assert.equal(passesJobPrefilter(pr), false);
    });
  }
}

test('job prefilter rejects unrelated users and bots on the release branch', () => {
  for (const type of ['User', 'Bot']) {
    assert.equal(passesJobPrefilter(releasePr({ login: 'contributor', id: 123, type })), false);
  }
});

async function runMergeScript(pr, merge = { merged: true }) {
  const calls = [];
  const failures = [];
  await mergeRelease(
    {
      rest: {
        pulls: {
          async merge(request) {
            calls.push(['merge', request]);
            return { data: merge };
          },
        },
        actions: {
          async createWorkflowDispatch(request) {
            calls.push(['dispatch', request]);
          },
        },
      },
    },
    {
      repo: { owner: 'robhowley', repo: 'pi-userland' },
      issue: { number: 263 },
      payload: { pull_request: pr, repository: { default_branch: 'main' } },
    },
    { setFailed: (message) => failures.push(message) },
  );
  return { calls, failures };
}

for (const [side, ref] of [
  ['head', 'feature'],
  ['head', 'release-please--branches--other'],
  ['head', 'release-please--branches--MAIN'],
  ['base', 'other'],
  ['base', 'MAIN'],
]) {
  test(`script never merges or dispatches with ${side}.ref=${ref}`, async () => {
    const pr = releasePr(trustedAuthors[1]);
    pr[side].ref = ref;
    assert.equal(passesJobPrefilter(pr), true);
    assert.deepEqual(await runMergeScript(pr), { calls: [], failures: [] });
  });
}

for (const author of trustedAuthors) {
  test(`script merges exact release refs then dispatches for ${author.login}`, async () => {
    assert.deepEqual(await runMergeScript(releasePr(author)), {
      calls: [
        [
          'merge',
          { owner: 'robhowley', repo: 'pi-userland', pull_number: 263, merge_method: 'squash' },
        ],
        [
          'dispatch',
          {
            owner: 'robhowley',
            repo: 'pi-userland',
            workflow_id: 'release-please.yml',
            ref: 'main',
          },
        ],
      ],
      failures: [],
    });
  });
}

test('script reports an unsuccessful merge without dispatching', async () => {
  const result = await runMergeScript(releasePr(trustedAuthors[0]), {
    merged: false,
    message: 'Merge blocked',
  });
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0][0], 'merge');
  assert.deepEqual(result.failures, ['Merge blocked']);
});

test('Release Please explicitly uses only the approved secret and config paths', () => {
  const release = readWorkflow('release-please');
  const inputs = release.match(
    /      - uses: googleapis\/release-please-action@v4\n        id: release\n        with:\n((?:          .+\n)+)/,
  )?.[1];
  assert.equal(
    inputs,
    `          token: \${{ secrets.RELEASE_PLEASE_TOKEN }}
          config-file: .github/release-please-config.json
          manifest-file: .github/release-please-manifest.json
`,
  );
  assert.equal(release.match(/secrets\.RELEASE_PLEASE_TOKEN/g)?.length, 1);
  assert.doesNotMatch(release, /GITHUB_TOKEN/);
});

test('Release Please always refreshes the release PR', () => {
  const config = JSON.parse(
    readFileSync(new URL('../.github/release-please-config.json', import.meta.url), 'utf8'),
  );
  assert.equal(config['always-update'], true);
});

test('CI runs both changelog policy and release workflow regression tests', () => {
  assert.match(
    readWorkflow('ci'),
    /run: node --test scripts\/changelog-policy\.test\.mjs scripts\/release-please-workflows\.test\.mjs/,
  );
});
