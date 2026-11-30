import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assembleNativeArtifacts,
  command,
  recover,
  selectCreatedReleases,
  selectReleases,
} from './recover-release.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'test-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, value) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), JSON.stringify(value));
  };
  const git = (...args) => command('git', args, root);
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  write('.github/release-please-config.json', {
    packages: { 'packages/pi-one': {}, 'packages/pi-two': {} },
  });
  for (const component of ['pi-one', 'pi-two']) {
    write(`packages/${component}/package.json`, {
      name: `@robhowley/${component}`,
      version: '1.0.0',
    });
  }
  git('add', '.');
  git('commit', '-qm', 'release');
  const commit = git('rev-parse', 'HEAD');
  git('tag', '-a', 'pi-one-v1.0.0', '-m', 'annotated release');
  git('tag', 'pi-two-v1.0.0');
  write('packages/pi-one/package.json', { name: '@robhowley/pi-one', version: '2.0.0' });
  git('add', '.');
  git('commit', '-qm', 'later changes');
  return { root, write, git, commit };
}

function mockCommands(root, behavior = {}) {
  const calls = [];
  const run = (file, args, cwd) => {
    calls.push({ file, args, cwd });
    if (file === 'git') return command(file, args, cwd);
    if (file === 'npm' && args[0] === 'view') return behavior.view?.(args[1]) ?? '["0.9.0"]';
    if (file === 'npm' && args[0] === 'publish') return behavior.publish?.(cwd) ?? '';
    if (file === 'pnpm') return '';
    assert.fail(`Unexpected command: ${file} ${args}`);
  };
  const logs = [];
  return {
    calls,
    run,
    logs,
    recover: (input) => recover(input, root, run, (value) => logs.push(value)),
  };
}

test('native recovery requires tested artifacts and verifies the copied set before publication', (t) => {
  const { root, write } = fixture(t);
  const packageDirectory = path.join(root, 'packages/pi-structured-return');
  write('packages/pi-structured-return/scripts/native-artifacts.mjs', {});
  assert.throws(() => assembleNativeArtifacts(packageDirectory, ''), /requires tested/);
  const artifacts = path.join(root, 'artifacts');
  write('artifacts/linux-x64-musl/structured-return-native', 'fixture');
  write('packages/pi-structured-return/native/bin/stale/structured-return-native', 'stale');
  const calls = [];
  assembleNativeArtifacts(packageDirectory, artifacts, (file, args, cwd) =>
    calls.push({ file, args, cwd }),
  );
  assert.deepEqual(
    calls.map((c) => c.args),
    [['scripts/native-artifacts.mjs'], ['scripts/pack-smoke.mjs']],
  );
  assert.ok(calls.every((c) => c.file === 'node' && c.cwd === packageDirectory));
  assert.throws(() =>
    readFileSync(path.join(packageDirectory, 'native/bin/stale/structured-return-native')),
  );
  assert.equal(
    readFileSync(
      path.join(packageDirectory, 'native/bin/linux-x64-musl/structured-return-native'),
      'utf8',
    ),
    '"fixture"',
  );
  assert.throws(
    () =>
      assembleNativeArtifacts(packageDirectory, artifacts, () => {
        throw Error('mismatched source');
      }),
    /mismatched source/,
  );
});

test('selection accepts explicit allowlisted existing tags and resolves annotated tags to commits', (t) => {
  const { root, commit } = fixture(t);
  const releases = selectReleases('pi-one-v1.0.0,\npi-two-v1.0.0', root);
  assert.equal(releases.length, 2);
  assert.ok(releases.every((release) => release.commit === commit));
});

test('created releases use each path tag, not HEAD or another package release commit', (t) => {
  const { root, commit, git, write } = fixture(t);
  const newerCommit = git('rev-parse', 'HEAD');
  git('tag', '-a', 'pi-one-v2.0.0', '-m', 'second release');
  write('later-source.json', { unreleased: true });
  git('add', '.');
  git('commit', '-qm', 'unreleased main changes');
  const releases = selectCreatedReleases(
    {
      paths_released: '["packages/pi-two","packages/pi-one"]',
      'packages/pi-one--tag_name': 'pi-one-v2.0.0',
      'packages/pi-two--tag_name': 'pi-two-v1.0.0',
      'packages/pi-unreleased--tag_name': 'pi-unreleased-v9.0.0',
    },
    root,
  );
  assert.deepEqual(
    releases.map(({ packagePath, tag, commit }) => ({ packagePath, tag, commit })),
    [
      { packagePath: 'packages/pi-two', tag: 'pi-two-v1.0.0', commit },
      { packagePath: 'packages/pi-one', tag: 'pi-one-v2.0.0', commit: newerCommit },
    ],
  );
  git('tag', '-f', 'pi-one-v2.0.0');
  assert.equal(releases[1].commit, newerCommit);
  assert.notEqual(releases[1].commit, git('rev-parse', 'HEAD'));
});

test('created releases reject missing, wrong, or unresolvable tags and invalid path selections', (t) => {
  const { root, git } = fixture(t);
  git('tag', 'pi-one-v3.0.0');
  git('tag', 'pi-one-v4.0.0', git('rev-parse', 'HEAD:packages/pi-one/package.json'));
  const valid = {
    paths_released: '["packages/pi-one"]',
    'packages/pi-one--tag_name': 'pi-one-v1.0.0',
  };
  for (const [tag, error] of [
    [undefined, /Missing or invalid release tag/],
    ['', /Missing or invalid release tag/],
    ['main', /Invalid release tag/],
    ['pi-one-v1.0.0 pi-two-v1.0.0', /Missing or invalid release tag/],
    ['pi-two-v1.0.0', /does not match package path/],
    ['pi-one-v3.0.0', /mismatch/],
    ['pi-one-v4.0.0', /rev-parse.*failed/],
    ['pi-one-v9.0.0', /rev-parse.*failed/],
  ]) {
    assert.throws(
      () => selectCreatedReleases({ ...valid, 'packages/pi-one--tag_name': tag }, root),
      error,
    );
  }
  for (const paths of ['[]', '{}', 'null', '[null]', 'not JSON', undefined]) {
    assert.throws(() => selectCreatedReleases({ ...valid, paths_released: paths }, root));
  }
  assert.throws(
    () =>
      selectCreatedReleases(
        { ...valid, paths_released: '["packages/pi-one","packages/pi-one"]' },
        root,
      ),
    /one tag per package/,
  );
  assert.throws(() => selectCreatedReleases(valid, root, () => 'not-a-commit'), /Invalid commit/);
});

test('invalid, missing, duplicate, unlisted, and shell-like selections fail before publication', (t) => {
  const { root, write } = fixture(t);
  const mock = mockCommands(root);
  write('.github/release-please-config.json', { packages: { 'packages/pi-two': {} } });
  assert.throws(() => mock.recover('pi-one-v1.0.0'), /not allowlisted/);
  write('.github/release-please-config.json', {
    packages: { 'packages/pi-one': {}, 'packages/pi-two': {} },
  });
  for (const input of [
    '',
    'main',
    'pi-one-v1.0.0;echo',
    '$(touch /tmp/no)',
    'pi-one-v9.0.0',
    'pi-one-v1.0.0 pi-one-v1.0.0',
    'pi-one-v1.0.0 pi-two-v9.0.0',
  ]) {
    assert.throws(() => mock.recover(input));
  }
  assert.ok(mock.calls.every((call) => call.file === 'git'));
});

test('tag version, package name, and public package must match', (t) => {
  const { root, git, write } = fixture(t);
  git('tag', 'pi-one-v3.0.0');
  assert.throws(() => selectReleases('pi-one-v3.0.0', root), /mismatch/);
  for (const metadata of [
    { name: '@someone/pi-one', version: '4.0.0' },
    { name: '@robhowley/pi-one', version: '4.0.0', private: true },
  ]) {
    write('packages/pi-one/package.json', metadata);
    git('add', '.');
    git('commit', '-qm', 'invalid metadata');
    git('tag', '-f', 'pi-one-v4.0.0');
    assert.throws(() => selectReleases('pi-one-v4.0.0', root), /mismatch|private/);
  }
});

test('already published exact versions skip checkout, install, build, and publish', (t) => {
  const { root } = fixture(t);
  const mock = mockCommands(root, { view: () => '["2.0.0","1.0.0"]' });
  assert.equal(mock.recover('pi-one-v1.0.0'), 0);
  assert.ok(mock.logs[0].includes('skipped'));
  assert.equal(mock.calls.filter((call) => call.file !== 'git').length, 1);
  assert.ok(!mock.calls.some((call) => call.file === 'git' && call.args[0] === 'worktree'));
  assert.ok(!mock.calls.some((call) => call.file === 'pnpm' || call.args[0] === 'publish'));
});

test('missing older versions are refused without install, build, or publish', (t) => {
  const { root } = fixture(t);
  const mock = mockCommands(root, { view: () => '["1.1.0"]' });
  assert.equal(mock.recover('pi-one-v1.0.0'), 1);
  assert.match(mock.logs.at(-1), /pi-one-v1.0.0: refused.*1.1.0/);
  assert.ok(
    !mock.calls.some(
      (call) => call.file === 'pnpm' || (call.file === 'npm' && call.args[0] === 'publish'),
    ),
  );
  assert.ok(
    !mock.calls.some(
      (call) => call.file === 'git' && call.args[0] === 'worktree' && call.args[1] === 'add',
    ),
  );
});

test('a refusal does not stop later selected packages', (t) => {
  const { root } = fixture(t);
  const published = [];
  const mock = mockCommands(root, {
    view: (name) => (name.endsWith('pi-one') ? '["1.1.0"]' : '["0.9.0"]'),
    publish: (cwd) => {
      published.push(JSON.parse(readFileSync(path.join(cwd, 'package.json'))).name);
    },
  });
  assert.equal(mock.recover('pi-one-v1.0.0 pi-two-v1.0.0'), 1);
  assert.deepEqual(published, ['@robhowley/pi-two']);
  assert.equal(
    mock.calls.filter((call) => call.file === 'npm' && call.args[0] === 'publish').length,
    1,
  );
  assert.match(mock.logs.at(-1), /pi-one-v1.0.0: refused[\s\S]*pi-two-v1.0.0: published/);
});

test('stable version ordering compares numeric components', (t) => {
  const { root, write, git } = fixture(t);
  write('packages/pi-one/package.json', { name: '@robhowley/pi-one', version: '0.9.0' });
  git('add', '.');
  git('commit', '-qm', 'older release');
  git('tag', 'pi-one-v0.9.0');
  const mock = mockCommands(root, { view: () => '["0.10.0"]' });
  assert.equal(mock.recover('pi-one-v0.9.0'), 1);
  assert.match(mock.logs.at(-1), /newer stable version 0.10.0/);
  assert.ok(!mock.calls.some((call) => call.file === 'pnpm' || call.args[0] === 'publish'));
});

test('query errors and malformed responses never permit publication', (t) => {
  const { root } = fixture(t);
  for (const error of ['E404 package not found', 'invalid JSON', '{}']) {
    const mock = mockCommands(root, {
      view: () => {
        if (error.startsWith('E')) throw new Error(error);
        return error;
      },
    });
    assert.equal(mock.recover('pi-one-v1.0.0'), 1);
    assert.ok(!mock.calls.some((call) => call.file === 'pnpm' || call.args[0] === 'publish'));
  }
});

test('publication failure does not prevent later selections; uses exact resolved commits and existing build commands', (t) => {
  const { root, commit, git } = fixture(t);
  const published = [];
  const mock = mockCommands(root, {
    publish: (cwd) => {
      const metadata = JSON.parse(readFileSync(path.join(cwd, 'package.json')));
      assert.equal(command('git', ['rev-parse', 'HEAD'], cwd), commit);
      assert.equal(metadata.version, '1.0.0');
      published.push(metadata.name);
      if (metadata.name.endsWith('pi-one')) throw new Error('publish denied');
    },
  });
  const originalRun = mock.run;
  const run = (file, args, cwd) => {
    const result = originalRun(file, args, cwd);
    // Simulate a tag moving after resolution. Checkout must still use the saved SHA.
    if (file === 'git' && args[0] === 'rev-parse') git('tag', '-f', 'pi-one-v1.0.0');
    return result;
  };
  assert.equal(
    recover('pi-one-v1.0.0 pi-two-v1.0.0', root, run, (value) => mock.logs.push(value)),
    1,
  );
  assert.deepEqual(published, ['@robhowley/pi-one', '@robhowley/pi-two']);
  const worktreePaths = mock.calls
    .filter((call) => call.file === 'git' && call.args[0] === 'worktree' && call.args[1] === 'add')
    .map((call) => call.args[3]);
  const pnpmCalls = mock.calls.filter((call) => call.file === 'pnpm');
  assert.deepEqual(
    pnpmCalls.map((call) => call.args),
    [
      ['install', '--frozen-lockfile'],
      ['-r', '--filter', './packages/*', '--if-present', 'build'],
      ['install', '--frozen-lockfile'],
      ['-r', '--filter', './packages/*', '--if-present', 'build'],
    ],
  );
  assert.deepEqual(
    pnpmCalls.map((call) => call.cwd),
    [worktreePaths[0], worktreePaths[0], worktreePaths[1], worktreePaths[1]],
  );
  assert.match(mock.logs.at(-1), /pi-one-v1.0.0: FAILED[\s\S]*pi-two-v1.0.0: published/);
  assert.equal(git('worktree', 'list', '--porcelain').split('worktree ').length, 2);
});

test('query failure also continues to later eligible packages', (t) => {
  const { root } = fixture(t);
  const mock = mockCommands(root, {
    view: (name) => {
      if (name.endsWith('pi-one')) throw new Error('E401');
      return '["0.9.0"]';
    },
  });
  assert.equal(mock.recover('pi-one-v1.0.0 pi-two-v1.0.0'), 1);
  assert.equal(mock.calls.filter((call) => call.args[0] === 'publish').length, 1);
});
