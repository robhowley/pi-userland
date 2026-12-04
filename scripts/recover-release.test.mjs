import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  assembleNativeArtifacts,
  assembleRemembrancerArtifacts,
  command,
  recover,
  planRecovery,
  selectCreatedReleases,
  selectReleases,
  validatePinnedReleases,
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
    if (file === 'node' && behavior.node) return behavior.node(args, cwd);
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

test('tag version and package name must match for public and private packages', (t) => {
  const { root, git, write } = fixture(t);
  git('tag', 'pi-one-v3.0.0');
  assert.throws(() => selectReleases('pi-one-v3.0.0', root), /mismatch/);
  for (const isPrivate of [false, true]) {
    for (const metadata of [
      { name: '@someone/pi-one', version: '4.0.0' },
      { name: '@robhowley/pi-one', version: '4.0.1' },
    ]) {
      write('packages/pi-one/package.json', { ...metadata, private: isPrivate });
      git('add', '.');
      git('commit', '-qm', 'invalid metadata');
      git('tag', '-f', 'pi-one-v4.0.0');
      assert.throws(() => selectReleases('pi-one-v4.0.0', root), /mismatch/);
    }
  }
});

test('private releases keep validation and skip recovery work using tagged metadata', (t) => {
  const { root, git, write, commit } = fixture(t);
  const metadata = { name: '@robhowley/pi-one', version: '2.0.0', private: true };
  write('packages/pi-one/package.json', metadata);
  git('add', '.');
  git('commit', '-qm', 'private release');
  const tag = 'pi-one-v2.0.0';
  git('tag', tag);
  write('packages/pi-one/package.json', { ...metadata, private: false });
  const [release] = selectReleases(tag, root);
  assert.equal(release.private, true);
  const outputs = {
    paths_released: '["packages/pi-one"]',
    'packages/pi-one--tag_name': tag,
  };
  assert.deepEqual(selectCreatedReleases(outputs, root), []);
  assert.throws(
    () => selectCreatedReleases({ ...outputs, 'packages/pi-one--sha': commit }, root),
    /does not match reported commit/,
  );
  assert.throws(
    () =>
      selectCreatedReleases(
        { paths_released: '["packages/pi-two"]', 'packages/pi-two--tag_name': tag },
        root,
      ),
    /does not match package path/,
  );
  assert.throws(
    () => validatePinnedReleases([{ ...release, name: '@someone/other' }], root),
    /Pinned release name mismatch/,
  );

  const privateOnly = mockCommands(root);
  assert.deepEqual(
    planRecovery(tag, root, privateOnly.run, () => {}),
    {
      releases: [],
      native_ref: '',
      junction_ref: '',
    },
  );
  assert.equal(privateOnly.recover(tag), 0);
  assert.equal(privateOnly.recover([{ ...release, private: false }]), 0);
  assert.ok(privateOnly.calls.every((call) => call.file === 'git'));
  assert.match(privateOnly.logs.at(-1), /skipped \(private package\)/);

  const mixed = mockCommands(root);
  assert.equal(mixed.recover(`${tag} pi-two-v1.0.0`), 0);
  assert.deepEqual(
    mixed.calls
      .filter((call) => call.file === 'npm' && call.args[0] === 'view')
      .map((call) => call.args[1]),
    ['@robhowley/pi-two'],
  );
  assert.equal(mixed.calls.filter((call) => call.args[0] === 'publish').length, 1);
  assert.match(mixed.logs.at(-1), /pi-one-v2.0.0: skipped[\s\S]*pi-two-v1.0.0: published/);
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

test('publication failure does not prevent later selections; uses exact resolved commits and excludes native builds', (t) => {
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
      [
        '-r',
        '--filter',
        './packages/*',
        '--filter',
        '!./packages/pi-structured-return',
        '--filter',
        '!./packages/pi-cmux-junction',
        '--filter',
        '!./packages/pi-remembrancer',
        '--if-present',
        'build',
      ],
      ['install', '--frozen-lockfile'],
      [
        '-r',
        '--filter',
        './packages/*',
        '--filter',
        '!./packages/pi-structured-return',
        '--filter',
        '!./packages/pi-cmux-junction',
        '--filter',
        '!./packages/pi-remembrancer',
        '--if-present',
        'build',
      ],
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

const workflow = readFileSync(
  new URL('../.github/workflows/release-please.yml', import.meta.url),
  'utf8',
);
function workflowJob(name) {
  const job = workflow.match(
    new RegExp(`^  ${name}:\\n[\\s\\S]*?(?=^  [a-z-]+:|$(?![\\s\\S]))`, 'm'),
  );
  assert.ok(job, `Missing workflow job ${name}`);
  return job[0];
}

function workflowSelection(root, job, env) {
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  cpSync(
    new URL('./recover-release.mjs', import.meta.url),
    path.join(root, 'scripts/recover-release.mjs'),
  );
  const bin = path.join(root, 'mock-bin');
  mkdirSync(bin, { recursive: true });
  // The selection snippets may only read a mocked registry, never publish or access the network.
  writeFileSync(
    path.join(bin, 'npm'),
    `#!${process.execPath}\nif(process.argv[2] !== 'view') process.exit(99);\nif(process.env.MOCK_VERSIONS === 'E401') process.exit(1);\nconsole.log(process.env.MOCK_VERSIONS);\n`,
  );
  chmodSync(path.join(bin, 'npm'), 0o755);
  const output = path.join(root, 'workflow-output');
  writeFileSync(output, '');
  const snippet = workflowJob(job).match(/node --input-type=module <<'JS'\n([\s\S]*?)          JS/);
  assert.ok(snippet, `Missing selection snippet for ${job}`);
  const result = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: root,
    input: snippet[1].replace(/^          /gm, ''),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      GITHUB_OUTPUT: output,
      ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries(
    readFileSync(output, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

async function nativeFixture(t) {
  const value = fixture(t);
  const { root, write, git } = value;
  const packagePath = 'packages/pi-structured-return';
  const junctionPath = 'packages/pi-cmux-junction';
  write('.github/release-please-config.json', {
    packages: { 'packages/pi-one': {}, [packagePath]: {}, [junctionPath]: {} },
  });
  write(`${junctionPath}/package.json`, {
    name: '@robhowley/pi-cmux-junction',
    version: '1.0.0',
  });
  write(`${junctionPath}/scripts/verify-native.mjs`, 'native release marker');
  git('add', '.');
  git('commit', '-qm', 'Junction release');
  const junctionCommit = git('rev-parse', 'HEAD');
  const junctionTag = 'pi-cmux-junction-v1.0.0';
  git('tag', junctionTag);
  write(`${packagePath}/package.json`, {
    name: '@robhowley/pi-structured-return',
    version: '1.0.0',
  });
  for (const file of [
    'native/src/main.rs',
    'native/Cargo.toml',
    'native/Cargo.lock',
    'scripts/build-native.mjs',
  ]) {
    write(`${packagePath}/${file}`, 'unchanged native input');
  }
  cpSync(
    new URL('../packages/pi-structured-return/scripts/native-artifacts.mjs', import.meta.url),
    path.join(root, packagePath, 'scripts/native-artifacts.mjs'),
  );
  // Fixture smoke proves selected JS source is retained. Real packed-consumer tests belong to the native workflow.
  writeFileSync(
    path.join(root, packagePath, 'scripts/pack-smoke.mjs'),
    "import assert from 'node:assert/strict'; import {readFileSync} from 'node:fs'; assert.equal(JSON.parse(readFileSync('source.json')), 'A');",
  );
  write(`${packagePath}/source.json`, 'A');
  git('add', '.');
  git('commit', '-qm', 'native release A');
  const commit = git('rev-parse', 'HEAD');
  const tag = 'pi-structured-return-v1.0.0';
  git('tag', tag);
  const verifier = await import(
    pathToFileURL(path.join(root, packagePath, 'scripts/native-artifacts.mjs'))
  );
  const binary = 'fixture binary, not a compiled release';
  for (const [key, target] of Object.entries(verifier.targets)) {
    write(`artifacts/${key}/build.json`, {
      target,
      version: '1.0.0',
      rust: '1.88.0',
      sourceHash: verifier.sourceHash(),
      sha256: verifier.sha256(binary),
    });
    writeFileSync(path.join(root, 'artifacts', key, 'structured-return-native'), binary);
  }
  return { ...value, commit, tag, packagePath, junctionPath, junctionTag, junctionCommit };
}

test('normal and recovery publishers exclude native builds and have no Rust setup', (t) => {
  const { root, write } = fixture(t);
  const publish = workflowJob('publish');
  const recovery = workflowJob('recover');
  for (const job of [publish, recovery]) assert.doesNotMatch(job, /rust-toolchain|musl-tools/);
  const normalBuild = publish.match(/run: (pnpm -r[^\n]+ build)/)[1];
  assert.match(normalBuild, /--filter '!\.\/packages\/pi-structured-return'/);
  assert.ok(
    publish.indexOf('rm -rf packages/pi-structured-return/native/bin') <
      publish.indexOf('actions/download-artifact'),
  );
  write('pnpm-workspace.yaml', null);
  writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
  for (const component of ['pi-one', 'pi-structured-return']) {
    write(`packages/${component}/package.json`, {
      name: `@robhowley/${component}`,
      version: '1.0.0',
      scripts: {
        build:
          component === 'pi-one'
            ? 'node -e "console.log(\'JS_BUILD_RAN\')"'
            : 'node -e "throw Error(\'Rust must not be required\')"',
      },
    });
  }
  const normal = command('sh', ['-c', normalBuild], root);
  assert.match(normal, /JS_BUILD_RAN/);
  const mock = mockCommands(root);
  assert.equal(mock.recover('pi-one-v1.0.0'), 0);
  const build = mock.calls.find((call) => call.file === 'pnpm' && call.args.at(-1) === 'build');
  assert.match(command('pnpm', build.args, root), /JS_BUILD_RAN/);
});

test('recovery workflow checks registry eligibility before selecting native work', async (t) => {
  const { root, tag, commit, junctionTag, junctionCommit } = await nativeFixture(t);
  for (const [versions, expected] of [
    ['["0.9.0"]', commit],
    ['["1.0.0"]', ''],
    ['["1.1.0"]', ''],
    ['{}', ''],
    ['not JSON', ''],
    ['E401', ''],
  ]) {
    const output = workflowSelection(root, 'recover-select', {
      RECOVERY_TAGS: `${tag} ${junctionTag}`,
      MOCK_VERSIONS: versions,
    });
    assert.equal(output.native_ref, expected, versions);
    assert.equal(output.junction_ref, expected ? junctionCommit : '', versions);
    assert.equal(JSON.parse(output.releases)[0].commit, commit);
  }
  assert.match(
    workflowJob('recover-select'),
    /releases: \$\{\{ steps\.select\.outputs\.releases \}\}/,
  );
  assert.match(
    workflowJob('recover-native'),
    /if: needs\.recover-select\.outputs\.native_ref != ''/,
  );
  assert.match(
    workflowJob('recover-native'),
    /ref: \$\{\{ needs\.recover-select\.outputs\.native_ref \}\}/,
  );
  assert.match(
    workflowJob('recover-junction'),
    /if: needs\.recover-select\.outputs\.junction_ref != ''/,
  );
  assert.match(
    workflowJob('recover-junction'),
    /ref: \$\{\{ needs\.recover-select\.outputs\.junction_ref \}\}/,
  );
  assert.match(
    workflowJob('recover-select'),
    /junction_ref: \$\{\{ steps\.select\.outputs\.junction_ref \}\}/,
  );
});

test('normal workflow passes selected immutable commits to native and publish jobs', async (t) => {
  const { root, tag, commit, packagePath, junctionPath, junctionTag, junctionCommit } =
    await nativeFixture(t);
  for (const paths of [[packagePath], [junctionPath], [packagePath, junctionPath]]) {
    const output = workflowSelection(root, 'release', {
      RELEASE_OUTPUTS: JSON.stringify({
        paths_released: JSON.stringify(paths),
        [`${packagePath}--tag_name`]: tag,
        [`${packagePath}--sha`]: commit,
        [`${junctionPath}--tag_name`]: junctionTag,
        [`${junctionPath}--sha`]: junctionCommit,
      }),
    });
    assert.equal(output.native_ref, paths.includes(packagePath) ? commit : '');
    assert.equal(output.junction_ref, paths.includes(junctionPath) ? junctionCommit : '');
    assert.deepEqual(
      JSON.parse(output.releases).map((release) => release.commit),
      paths.map((selected) => (selected === junctionPath ? junctionCommit : commit)),
    );
  }
  assert.match(workflowJob('native'), /ref: \$\{\{ needs\.release\.outputs\.native_ref \}\}/);
  assert.match(
    workflowJob('junction-native'),
    /ref: \$\{\{ needs\.release\.outputs\.junction_ref \}\}/,
  );
  assert.match(
    workflowJob('release'),
    /junction_ref: \$\{\{ steps\.select\.outputs\.junction_ref \}\}/,
  );
  assert.match(workflowJob('publish'), /ref: \$\{\{ matrix\.commit \}\}/);
});

test('workflow selections skip private native packages and empty publish jobs', (t) => {
  const { root, write, git, commit } = fixture(t);
  const components = ['pi-structured-return', 'pi-cmux-junction', 'pi-remembrancer'];
  const paths = components.map((component) => `packages/${component}`);
  write('.github/release-please-config.json', {
    packages: Object.fromEntries(
      ['packages/pi-two', ...paths].map((packagePath) => [packagePath, {}]),
    ),
  });
  for (const component of components) {
    write(`packages/${component}/package.json`, {
      name: `@robhowley/${component}`,
      version: '1.0.0',
      private: true,
    });
  }
  git('add', '.');
  git('commit', '-qm', 'private native releases');
  const tags = components.map((component) => `${component}-v1.0.0`);
  for (const tag of tags) git('tag', tag);
  for (const mixed of [false, true]) {
    const selectedPaths = [...paths, ...(mixed ? ['packages/pi-two'] : [])];
    const selectedTags = [...tags, ...(mixed ? ['pi-two-v1.0.0'] : [])];
    for (const [selection, publisher, env] of [
      [
        'release',
        'publish',
        {
          RELEASE_OUTPUTS: JSON.stringify({
            paths_released: JSON.stringify(selectedPaths),
            ...Object.fromEntries(selectedPaths.map((p, i) => [`${p}--tag_name`, selectedTags[i]])),
          }),
        },
      ],
      ['recover-select', 'recover', { RECOVERY_TAGS: selectedTags.join(' ') }],
    ]) {
      const output = workflowSelection(root, selection, env);
      assert.equal(output.native_ref, '');
      assert.equal(output.junction_ref, '');
      assert.equal(output.remembrancer_ref, '');
      assert.deepEqual(
        JSON.parse(output.releases).map((release) => [release.tag, release.commit]),
        mixed ? [['pi-two-v1.0.0', commit]] : [],
      );
      const job = workflowJob(publisher);
      const needs = Object.fromEntries(
        job
          .match(/^    needs: \[(.*)\]/m)[1]
          .split(', ')
          .map((name) => [name, { result: 'skipped' }]),
      );
      needs[selection] = { result: 'success', outputs: { ...output, releases_created: 'true' } };
      const guard = job.match(/^    if: (.*)$/m)[1];
      const shouldRun = new Function(
        'needs',
        'always',
        `return ${guard.replace(/needs\.([\w-]+)/g, 'needs["$1"]')}`,
      );
      assert.equal(
        shouldRun(needs, () => true),
        mixed,
        publisher,
      );
    }
  }
});

test('cross-job recovery retains A source and A artifacts after the tag moves to B', async (t) => {
  const { root, tag, commit, packagePath, write, git } = await nativeFixture(t);
  const output = workflowSelection(root, 'recover-select', {
    RECOVERY_TAGS: tag,
    MOCK_VERSIONS: '["0.9.0"]',
  });
  assert.equal(output.junction_ref, '');
  write(`${packagePath}/source.json`, 'B');
  git('add', `${packagePath}/source.json`);
  git('commit', '-qm', 'JS-only change B');
  git('tag', '-f', tag);
  assert.notEqual(git('rev-parse', `refs/tags/${tag}^{commit}`), commit);
  assert.equal(git('diff', '--name-only', commit, 'HEAD'), `${packagePath}/source.json`);
  assert.equal(output.native_ref, commit);
  const bin = path.join(root, 'mock-bin');
  // Only npm and pnpm are mocked. Recovery runs real worktree checkout, artifact verification,
  // source-asserting smoke and cleanup using the JSON emitted by the workflow selection step.
  writeFileSync(
    path.join(bin, 'npm'),
    `#!${process.execPath}
    const {writeFileSync, readFileSync} = require('node:fs');
    const {execFileSync} = require('node:child_process');
    if (process.argv[2] === 'view') console.log('["0.9.0"]');
    else if (process.argv[2] === 'publish') writeFileSync(process.env.PUBLICATION_RECORD, JSON.stringify({
      commit: execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim(),
      source: JSON.parse(readFileSync('source.json'))
    }));
    else process.exit(99);
  `,
  );
  writeFileSync(path.join(bin, 'pnpm'), `#!${process.execPath}\n`);
  chmodSync(path.join(bin, 'pnpm'), 0o755);
  const publication = path.join(root, 'publication.json');
  const result = spawnSync(process.execPath, ['scripts/recover-release.mjs'], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      RECOVERY_RELEASES: output.releases,
      RECOVERY_TAGS: tag,
      STRUCTURED_RETURN_RELEASE_ARTIFACTS: path.join(root, 'artifacts'),
      PUBLICATION_RECORD: publication,
    },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(readFileSync(publication)), { commit, source: 'A' });
  assert.ok(result.stdout.includes(`published (${commit})`));
  assert.equal(git('worktree', 'list', '--porcelain').split('worktree ').length, 2);
  const recovery = workflowJob('recover');
  assert.match(recovery, /RECOVERY_RELEASES: \$\{\{ needs\.recover-select\.outputs\.releases \}\}/);
  assert.doesNotMatch(recovery, /RECOVERY_TAGS/);
});

test('registry is rechecked after preflight and blocks checkout when eligibility changes', async (t) => {
  const { root, tag } = await nativeFixture(t);
  const eligible = mockCommands(root);
  const plan = planRecovery(tag, root, eligible.run, () => {});
  assert.ok(plan.native_ref);
  for (const versions of ['["1.0.0"]', '["1.1.0"]', '{}', 'E401']) {
    const mock = mockCommands(root, {
      view: () => {
        if (versions === 'E401') throw Error('E401');
        return versions;
      },
    });
    assert.equal(
      recover(plan.releases, root, mock.run, () => {}),
      versions === '["1.0.0"]' ? 0 : 1,
    );
    assert.ok(
      !mock.calls.some(
        (call) => call.file === 'pnpm' || call.args[0] === 'worktree' || call.args[0] === 'publish',
      ),
    );
  }
});

test('pinned records reject malformed or mismatched inputs before registry/build/publish', (t) => {
  const { root } = fixture(t);
  const [release] = selectReleases('pi-one-v1.0.0', root);
  for (const input of [
    null,
    {},
    [],
    [null],
    [{ ...release, commit: undefined }],
    [{ ...release, commit: 'main' }],
    [{ ...release, commit: 'f'.repeat(40) }],
    [{ ...release, name: '@someone/other' }],
    [{ ...release, packagePath: '../other' }],
    [{ ...release, version: '9.0.0' }],
    [release, release],
  ]) {
    const mock = mockCommands(root);
    assert.throws(() => recover(input, root, mock.run, () => {}));
    assert.ok(mock.calls.every((call) => call.file === 'git'));
  }
  assert.deepEqual(validatePinnedReleases(JSON.parse(JSON.stringify([release])), root), [release]);
});

test('recovery CLI never treats malformed pinned JSON as tags or falls back to RECOVERY_TAGS', (t) => {
  const { root } = fixture(t);
  for (const input of ['', 'null', '{}', '"pi-one-v1.0.0"', '[{"tag":"pi-one-v1.0.0"}]']) {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./recover-release.mjs', import.meta.url))],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, RECOVERY_RELEASES: input, RECOVERY_TAGS: 'pi-one-v1.0.0' },
      },
    );
    assert.equal(result.status, 1, input);
    assert.match(result.stderr, /JSON|Expected pinned release records|Invalid commit/);
    assert.equal(result.stdout, '');
  }
});

test('created releases reject a moved tag that disagrees with the reported SHA', (t) => {
  const { root, commit, git, write } = fixture(t);
  write('packages/pi-one/package.json', { name: '@robhowley/pi-one', version: '1.0.0' });
  git('add', '.');
  git('commit', '-qm', 'same version, different source');
  git('tag', '-f', 'pi-one-v1.0.0');
  assert.throws(
    () =>
      selectCreatedReleases(
        {
          paths_released: '["packages/pi-one"]',
          'packages/pi-one--tag_name': 'pi-one-v1.0.0',
          'packages/pi-one--sha': commit,
        },
        root,
      ),
    /does not match reported commit/,
  );
});

test('historical recovery omits native work, but probe failures fail selection', (t) => {
  const { root, write, git } = fixture(t);
  write('.github/release-please-config.json', {
    packages: { 'packages/pi-structured-return': {} },
  });
  write('packages/pi-structured-return/package.json', {
    name: '@robhowley/pi-structured-return',
    version: '1.0.0',
  });
  git('add', '.');
  git('commit', '-qm', 'historical JS release');
  const tag = 'pi-structured-return-v1.0.0';
  git('tag', tag);
  const mock = mockCommands(root);
  assert.equal(planRecovery(tag, root, mock.run, () => {}).native_ref, '');
  assert.throws(
    () =>
      planRecovery(
        tag,
        root,
        (file, args, cwd) => {
          if (file === 'git' && args[0] === 'ls-tree') throw Error('git probe failed');
          return mock.run(file, args, cwd);
        },
        () => {},
      ),
    /git probe failed/,
  );
});

test('Remembrancer recovery assembles tagged assets before smoke and publication', (t) => {
  const { root, write, git } = fixture(t);
  const packagePath = 'packages/pi-remembrancer';
  write('.github/release-please-config.json', { packages: { [packagePath]: {} } });
  write(`${packagePath}/package.json`, {
    name: '@robhowley/pi-remembrancer',
    version: '1.0.0',
  });
  write(`${packagePath}/source.json`, 'A');
  const directory = path.join(root, 'packages/pi-remembrancer');
  const artifacts = path.join(root, 'artifacts');
  write('packages/pi-remembrancer/scripts/verify-native.mjs', {});
  assert.throws(() => assembleRemembrancerArtifacts(directory, ''), /requires tested Remembrancer/);
  for (const key of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']) {
    write(`artifacts/${key}/build.json`, { key });
    write(`artifacts/${key}/session-reader.node`, key);
  }
  const notices = 'native/THIRD_PARTY_LICENSES.txt';
  write(`${packagePath}/${notices}`, { source: 'A' });
  git('add', '.github', 'packages');
  git('commit', '-qm', 'native remembrancer A');
  const commit = git('rev-parse', 'HEAD');
  const tag = 'pi-remembrancer-v1.0.0';
  git('tag', tag);
  write(`${packagePath}/source.json`, 'B');
  write(`${packagePath}/${notices}`, { source: 'B' });
  git('add', 'packages');
  git('commit', '-qm', 'later source B');
  assert.notEqual(git('rev-parse', 'HEAD'), commit);

  const mock = mockCommands(root);
  const plan = planRecovery(tag, root, mock.run, () => {});
  assert.equal(plan.remembrancer_ref, commit);
  assert.equal(plan.releases[0].commit, commit);
  assert.throws(
    () =>
      planRecovery(
        tag,
        root,
        (file, args, cwd) => {
          if (file === 'git' && args[0] === 'ls-tree') throw Error('git probe failed');
          return mock.run(file, args, cwd);
        },
        () => {},
      ),
    /git probe failed/,
  );
  const unavailable = mockCommands(root, {
    view: () => {
      throw Error('registry unavailable');
    },
  });
  const unavailablePlan = planRecovery(tag, root, unavailable.run, (value) =>
    unavailable.logs.push(value),
  );
  assert.equal(unavailablePlan.remembrancer_ref, '');
  assert.equal(unavailable.recover(unavailablePlan.releases), 1);
  assert.match(unavailable.logs.join('\n'), /registry unavailable/);
  assert.ok(
    unavailable.calls.every(
      (call) =>
        (call.file === 'git' && ['rev-parse', 'show'].includes(call.args[0])) ||
        (call.file === 'npm' && call.args[0] === 'view'),
    ),
  );
  // Selection has finished, so even a moved tag must not change checkout or artifact refs.
  git('tag', '-f', tag);
  const assertAssets = (cwd) => {
    assert.equal(command('git', ['rev-parse', 'HEAD'], cwd), commit);
    assert.equal(JSON.parse(readFileSync(path.join(cwd, 'source.json'))), 'A');
    assert.deepEqual(JSON.parse(readFileSync(path.join(cwd, notices))), { source: 'A' });
    for (const key of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']) {
      for (const file of ['build.json', 'session-reader.node']) {
        assert.deepEqual(
          readFileSync(path.join(cwd, 'native', key, file)),
          readFileSync(path.join(artifacts, key, file)),
        );
      }
    }
  };
  const previousArtifacts = process.env.REMEMBRANCER_RELEASE_ARTIFACTS;
  t.after(() => {
    if (previousArtifacts === undefined) delete process.env.REMEMBRANCER_RELEASE_ARTIFACTS;
    else process.env.REMEMBRANCER_RELEASE_ARTIFACTS = previousArtifacts;
  });
  process.env.REMEMBRANCER_RELEASE_ARTIFACTS = artifacts;
  const events = [];
  const publisher = mockCommands(root, {
    node: (args, cwd) => {
      assert.deepEqual(args, ['scripts/pack-smoke.mjs']);
      assertAssets(cwd);
      events.push('smoke');
    },
    publish: (cwd) => {
      assertAssets(cwd);
      events.push('publish');
    },
  });
  assert.equal(publisher.recover(plan.releases), 0, publisher.logs.join('\n'));
  assert.deepEqual(events, ['smoke', 'publish']);
  const checkout = publisher.calls.find(
    (call) => call.file === 'git' && call.args[0] === 'worktree' && call.args[1] === 'add',
  );
  assert.equal(checkout.args.at(-1), commit);
  assert.ok(
    publisher.calls
      .filter((call) => call.file === 'node' || call.args[0] === 'publish')
      .every((call) => call.cwd === path.join(checkout.args[3], packagePath)),
  );
  const broken = mockCommands(root, {
    node: () => {
      throw Error('package smoke failed');
    },
  });
  assert.equal(broken.recover(plan.releases), 1);
  assert.match(broken.logs.at(-1), /package smoke failed/);
  assert.ok(!broken.calls.some((call) => call.args[0] === 'publish'));
  assert.equal(git('worktree', 'list', '--porcelain').split('worktree ').length, 2);

  const published = mockCommands(root, { view: () => '["1.0.0"]' });
  assert.equal(planRecovery(tag, root, published.run, () => {}).remembrancer_ref, '');
  assert.equal(published.recover(plan.releases), 0);
  assert.ok(published.calls.every((call) => call.file === 'git' || call.args[0] === 'view'));
  assert.match(
    workflowJob('remembrancer-native'),
    /ref: \$\{\{ needs.release.outputs.remembrancer_ref \}\}/,
  );
  assert.match(
    workflowJob('recover-remembrancer-native'),
    /ref: \$\{\{ needs.recover-select.outputs.remembrancer_ref \}\}/,
  );
});
