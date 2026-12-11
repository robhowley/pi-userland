import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(
  new URL('../.github/workflows/changelog-policy.yml', import.meta.url),
  'utf8',
);
const [wiring, source] = workflow.split('          script: |\n');
assert.ok(source, 'workflow must have an inline script');
assert.ok(
  source
    .trimEnd()
    .split('\n')
    .every((line) => !line || line.startsWith('            ')),
);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const policy = new AsyncFunction('github', 'context', 'core', source.replace(/^ {12}/gm, ''));

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const changelog = { filename: 'packages/pi-one/CHANGELOG.md', status: 'modified' };
const removedChangelog = { ...changelog, status: 'removed' };
const removedManifest = { filename: 'packages/pi-one/package.json', status: 'removed' };
const ordinary = { filename: 'packages/pi-one/index.ts', status: 'modified' };
function metadata(changedFiles) {
  return {
    user: { login: 'contributor', id: 123, type: 'User' },
    head: { sha: head, ref: 'feature', repo: { id: 1224703157 } },
    base: { sha: base, ref: 'main', repo: { id: 1224703157 } },
    changed_files: changedFiles,
  };
}
const trustedAuthors = [
  { login: 'github-actions[bot]', id: 41898282, type: 'Bot' },
  { login: 'robhowley', id: 5652308, type: 'User' },
];
function releaseMetadata(changedFiles, author = trustedAuthors[0]) {
  const pr = metadata(changedFiles);
  pr.user = { ...author };
  pr.head.ref = 'release-please--branches--main';
  return pr;
}
async function run(files = [changelog], options = {}) {
  const pr = options.pr ?? metadata(files.length);
  const context = {
    repo: { owner: 'robhowley', repo: 'pi-userland' },
    issue: { number: 263 },
    payload: { pull_request: { head: { sha: head } } },
    actor: options.actor ?? 'contributor',
  };
  const failures = [];
  const messages = [];
  const pages = [];
  let reads = 0;
  const github = {
    rest: {
      pulls: {
        async get(request) {
          assert.deepEqual(request, { ...context.repo, pull_number: 263 });
          reads++;
          if (options.getError === reads) throw new Error('metadata API unavailable');
          return { data: reads === 1 ? pr : (options.after ?? pr) };
        },
        async listFiles(request) {
          assert.deepEqual(request, {
            ...context.repo,
            pull_number: 263,
            per_page: 100,
            page: pages.length + 1,
          });
          pages.push(request.page);
          if (options.pageError === request.page) throw new Error('files API unavailable');
          return {
            data:
              options.pageData === undefined
                ? files.slice((request.page - 1) * 100, request.page * 100)
                : options.pageData,
          };
        },
      },
    },
  };
  await policy(github, context, {
    setFailed: (message) => failures.push(message),
    info: (message) => messages.push(message),
  });
  return { failures, messages, pages, reads };
}
function passed(result) {
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.messages, ['Changelog policy passed.']);
}
function failed(result, pattern) {
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0], pattern);
  assert.deepEqual(result.messages, []);
}

test('workflow runs every PR with only read permission and no PR code execution', () => {
  // Lock the small YAML surface too, without a test-only YAML dependency.
  assert.equal(
    wiring,
    `name: Changelog Policy

on:
  pull_request:
    types: [opened, synchronize, reopened, edited]

permissions:
  pull-requests: read

jobs:
  changelog-policy:
    name: changelog-policy
    runs-on: ubuntu-latest
    steps:
      - uses: actions/github-script@v7
        with:
`,
  );
  assert.doesNotMatch(source, /\$\{\{|secrets|require\(|import\(|exec\(|fetch\(/);
});

for (const file of [
  changelog,
  { filename: 'packages/new-package/CHANGELOG.md', status: 'added' },
  removedChangelog,
  { ...changelog, status: 'renamed', previous_filename: 'notes.md' },
  { filename: 'notes.md', status: 'renamed', previous_filename: changelog.filename },
  { filename: 'notes.md', status: 'copied', previous_filename: changelog.filename },
  { ...changelog, status: 'renamed', previous_filename: 'packages/old/CHANGELOG.md' },
]) {
  test(`rejects protected ${file.status}: ${file.previous_filename ?? ''} -> ${file.filename}`, async () => {
    const result = await run([file]);
    failed(result, /maintained by Release Please\. Remove these edits:/);
    for (const path of [file.filename, file.previous_filename].filter((p) =>
      p?.startsWith('packages/'),
    )) {
      assert.ok(result.failures[0].includes(path));
    }
  });
}

test('ordinary files, empty diffs, and changelogs outside packages pass', async () => {
  passed(await run([]));
  passed(
    await run([
      ordinary,
      { filename: 'CHANGELOG.md', status: 'modified' },
      { filename: 'packages/pi-one/docs/CHANGELOG.md', status: 'added' },
    ]),
  );
});

for (const author of trustedAuthors) {
  test(`${author.login}-owned release PR passes in the same repository, including deletions`, async () => {
    for (const repoId of [1224703157, 99]) {
      const pr = releaseMetadata(1, author);
      pr.head.repo.id = pr.base.repo.id = repoId;
      passed(await run([changelog], { pr }));
      passed(await run([{ ...changelog, status: 'removed' }], { pr }));
    }
  });
}

for (const [field, value] of [
  ['user.id', 123],
  ['user.id', 5652309],
  ['head.repo.id', 99],
  ['base.repo.id', 99],
  ['head.ref', 'release-please--branches--other'],
  ['base.ref', 'other'],
]) {
  test(`release exception requires ${field}`, async () => {
    const pr = releaseMetadata(1);
    const keys = field.split('.');
    const key = keys.pop();
    keys.reduce((object, part) => object[part], pr)[key] = value;
    failed(await run([changelog], { pr }), /maintained by Release Please/);
  });
}

test('forks pass without changelog edits, spoofed release branches do not', async () => {
  const pr = releaseMetadata(1);
  pr.head.repo.id = 99;
  passed(await run([ordinary], { pr }));
  failed(await run([changelog], { pr }), /maintained by Release Please/);
});

test('rerunning actor, labels, title, and commit author do not grant or revoke the exception', async () => {
  const pr = metadata(1);
  pr.title = 'chore: release';
  pr.labels = [{ name: 'autorelease: pending' }];
  pr.head.user = { login: 'github-actions[bot]' };
  failed(
    await run([changelog], { pr, actor: 'github-actions[bot]' }),
    /maintained by Release Please/,
  );
  passed(await run([changelog], { pr: releaseMetadata(1), actor: 'human-rerunner' }));
});

const manyFiles = (count) =>
  Array.from({ length: count }, (_, i) => ({
    filename: `src/file-${i}.ts`,
    status: 'modified',
  }));
test('paginates with 100 per page and finds protected paths after page one', async () => {
  const files = [...manyFiles(100), changelog];
  const result = await run(files);
  failed(result, /packages\/pi-one\/CHANGELOG\.md/);
  assert.deepEqual(result.pages, [1, 2]);
  assert.equal(result.reads, 2);
  passed(await run(manyFiles(200)));
});

test('allows a changelog and its manifest to be removed across pages in either order', async () => {
  for (const [first, last] of [
    [removedChangelog, removedManifest],
    [removedManifest, removedChangelog],
  ]) {
    const result = await run([first, ...manyFiles(99), last]);
    passed(result);
    assert.deepEqual(result.pages, [1, 2]);
    assert.equal(result.reads, 2);
  }
});

for (const manifest of [
  { ...removedManifest, filename: 'packages/pi-two/package.json' },
  { ...removedManifest, filename: 'packages/pi-one/docs/package.json' },
  { ...removedManifest, status: 'modified' },
  { ...removedManifest, previous_filename: 'package.json' },
  { ...removedManifest, status: 'renamed', previous_filename: 'package.json' },
  { filename: 'package.json', status: 'renamed', previous_filename: removedManifest.filename },
]) {
  test(`rejects a changelog removal with manifest ${manifest.status}: ${manifest.previous_filename ?? ''} -> ${manifest.filename}`, async () => {
    failed(await run([removedChangelog, manifest]), /packages\/pi-one\/CHANGELOG\.md/);
  });
}

test('a removed manifest does not exempt other changelog changes', async () => {
  for (const file of [
    changelog,
    { ...changelog, status: 'added' },
    { ...changelog, status: 'renamed', previous_filename: 'notes.md' },
    { filename: 'notes.md', status: 'renamed', previous_filename: changelog.filename },
  ]) {
    failed(await run([file, removedManifest]), /packages\/pi-one\/CHANGELOG\.md/);
  }
});

test('retiring a package does not exempt edits to another changelog', async () => {
  const retained = { ...changelog, filename: 'packages/pi-two/CHANGELOG.md' };
  const result = await run([removedChangelog, removedManifest, retained]);
  failed(result, /packages\/pi-two\/CHANGELOG\.md/);
  assert.doesNotMatch(result.failures[0], /packages\/pi-one\/CHANGELOG\.md/);
});

test('a removal record cannot exempt a copied source', async () => {
  for (const previous_filename of [changelog.filename, removedManifest.filename]) {
    const copy = { filename: 'copy.md', status: 'copied', previous_filename };
    failed(await run([removedChangelog, removedManifest, copy]), /packages\/pi-one\/CHANGELOG\.md/);
  }
});

for (const options of [{ getError: 1 }, { getError: 2 }, { pageError: 1 }, { pageError: 2 }]) {
  test(`API errors fail closed: ${JSON.stringify(options)}`, async () => {
    failed(await run(manyFiles(101), options), /API unavailable/);
  });
}

test('count mismatch, duplicate files, malformed lists and the API cap fail closed', async () => {
  failed(await run([ordinary], { pr: metadata(2) }), /count differs/);
  failed(await run([removedChangelog, removedManifest], { pr: metadata(3) }), /count differs/);
  failed(await run([ordinary], { pr: metadata(0) }), /count differs/);
  failed(await run([ordinary, ordinary]), /duplicate/);
  failed(await run([], { pageData: {} }), /Invalid changed-files response/);
  failed(await run([], { pageData: manyFiles(101) }), /Invalid changed-files response/);
  failed(await run([], { pr: metadata(3000) }), /3000-file API cap/);
  failed(await run(manyFiles(3000), { pr: metadata(2999) }), /3000-file cap/);
  passed(await run(manyFiles(2999)));
});

for (const [field, value] of [
  ['head', null],
  ['base', null],
  ['user', null],
  ['head.sha', 'invalid'],
  ['base.sha', null],
  ['head.sha', ['a'.repeat(40)]],
  ['head.repo', null],
  ['base.repo.id', '1224703157'],
  ['head.ref', null],
  ['base.ref', ''],
  ['user.id', '41898282'],
  ['user.type', null],
  ['user.login', ''],
  ['changed_files', -1],
  ['changed_files', 1.5],
  ['changed_files', null],
]) {
  test(`malformed metadata fails closed: ${field}=${JSON.stringify(value)}`, async () => {
    const pr = releaseMetadata(1);
    const keys = field.split('.');
    const key = keys.pop();
    keys.reduce((object, part) => object[part], pr)[key] = value;
    failed(await run([changelog], { pr }), /Invalid PR metadata/);
  });
}

test('malformed file records fail closed', async () => {
  for (const file of [
    null,
    {},
    { ...ordinary, filename: '' },
    { ...ordinary, status: 'unknown' },
    { ...ordinary, previous_filename: null },
    { ...ordinary, status: 'renamed' },
  ]) {
    failed(await run([file]), /Invalid or duplicate changed-file metadata/);
  }
});

test('never approves a different SHA than the event head', async () => {
  const pr = metadata(1);
  pr.head.sha = 'c'.repeat(40);
  const result = await run([ordinary], { pr });
  failed(result, /head changed since this run was scheduled/);
  assert.deepEqual(result.pages, []);
});

for (const field of [
  'head.sha',
  'base.sha',
  'base.ref',
  'head.ref',
  'head.repo.id',
  'base.repo.id',
  'user.id',
  'changed_files',
]) {
  test(`metadata change during pagination fails closed: ${field}`, async () => {
    const after = metadata(101);
    const keys = field.split('.');
    const key = keys.pop();
    const object = keys.reduce((object, part) => object[part], after);
    object[key] = typeof object[key] === 'number' ? object[key] + 1 : 'c'.repeat(40);
    failed(await run(manyFiles(101), { after }), /metadata changed during file collection/);
  });
}
