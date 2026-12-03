import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assembleNativeArtifacts, command, planRecovery } from './recover-release.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'junction-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (name, text) => {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const git = (...args) => command('git', args, root);
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  write(
    '.github/release-please-config.json',
    JSON.stringify({
      packages: { 'packages/pi-cmux-junction': {}, 'packages/pi-structured-return': {} },
    }),
  );
  for (const component of ['pi-cmux-junction', 'pi-structured-return']) {
    write(
      `packages/${component}/package.json`,
      JSON.stringify({ name: `@robhowley/${component}`, version: '1.0.0' }),
    );
  }
  return { root, write, git };
}

test('Junction recovery builds its own tag commit, not HEAD or another native package commit', (t) => {
  const { root, write, git } = fixture(t);
  write('packages/pi-cmux-junction/scripts/verify-native.mjs', '// native release');
  git('add', '.');
  git('commit', '-qm', 'Junction release');
  const junction = git('rev-parse', 'HEAD');
  git('tag', 'pi-cmux-junction-v1.0.0');
  write('packages/pi-structured-return/scripts/native-artifacts.mjs', '// native release');
  git('add', '.');
  git('commit', '-qm', 'other native release');
  const structuredReturn = git('rev-parse', 'HEAD');
  git('tag', 'pi-structured-return-v1.0.0');
  const run = (file, args, cwd) => (file === 'npm' ? '["0.9.0"]' : command(file, args, cwd));
  const plan = planRecovery('pi-cmux-junction-v1.0.0 pi-structured-return-v1.0.0', root, run);
  assert.equal(plan.junction_ref, junction);
  assert.equal(plan.native_ref, structuredReturn);
  const published = planRecovery(
    'pi-cmux-junction-v1.0.0',
    root,
    (file, args, cwd) => (file === 'npm' ? '["1.0.0"]' : command(file, args, cwd)),
    () => {},
  );
  assert.equal(published.junction_ref, '');
});

test('Junction recovery refuses missing artifacts and validates the replaced binary set', (t) => {
  const { root, write } = fixture(t);
  const packageDirectory = path.join(root, 'packages/pi-cmux-junction');
  write('packages/pi-cmux-junction/scripts/verify-native.mjs', '// verifier');
  assert.throws(() => assembleNativeArtifacts(packageDirectory, ''), /requires tested/);
  write('artifacts/darwin-arm64/pi-junction-coordinator', 'test binary');
  chmodSync(path.join(root, 'artifacts/darwin-arm64/pi-junction-coordinator'), 0o644);
  write('packages/pi-cmux-junction/native/bin/stale/pi-junction-coordinator', 'stale');
  const calls = [];
  assembleNativeArtifacts(packageDirectory, path.join(root, 'artifacts'), (file, args, cwd) =>
    calls.push({ file, args, cwd }),
  );
  assert.deepEqual(calls, [
    { file: 'node', args: ['scripts/verify-native.mjs', '--release'], cwd: packageDirectory },
  ]);
  assert.equal(
    statSync(path.join(packageDirectory, 'native/bin/darwin-arm64/pi-junction-coordinator')).mode &
      0o777,
    0o755,
  );
  assert.throws(() =>
    readFileSync(path.join(packageDirectory, 'native/bin/stale/pi-junction-coordinator')),
  );
  assert.throws(
    () =>
      assembleNativeArtifacts(packageDirectory, path.join(root, 'artifacts'), () => {
        throw new Error('stale sources');
      }),
    /stale sources/,
  );
});

test('CI selects each native matrix only for its own package', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const changes = workflow.match(/^  changes:\n[\s\S]*?(?=^  junction-native:)/m)[0];
  const filters = [
    [
      'native',
      'pi-structured-return',
      'structured-return-native',
      [
        'native/src/main.rs',
        'native/Cargo.lock',
        'extensions/structured-return/index.ts',
        '__tests__/native-protocol.test.ts',
      ],
    ],
    [
      'remembrancer',
      'pi-remembrancer',
      'remembrancer-native',
      [
        'native/session-reader/src/lib.rs',
        'native/session-reader/Cargo.lock',
        'extensions/remembrancer/index.ts',
        '__tests__/native-reader.test.ts',
      ],
    ],
    [
      'junction',
      'pi-cmux-junction',
      'junction-native',
      [
        'native/src/main.rs',
        'native/Cargo.lock',
        'extensions/cmux-junction/index.ts',
        '__tests__/native-coordinator.test.ts',
      ],
    ],
  ];
  for (const [output, component, job, examples] of filters) {
    assert.ok(changes.includes(`${output}: \${{ steps.paths.outputs.${output} }}`));
    const filter = changes.match(
      new RegExp(`^            ${output}:\\n((?:              - '[^']+'\\n)+)`, 'm'),
    )[1];
    const patterns = [...filter.matchAll(/^              - '([^']+)'/gm)].map((match) => match[1]);
    const packagePath = `packages/${component}`;
    for (const [files, expected] of [
      ...['package.json', 'scripts/build-native.mjs', ...examples].map((file) => [
        [`${packagePath}/${file}`],
        true,
      ]),
      ...[
        'package.json',
        'pnpm-lock.yaml',
        'pnpm-workspace.yaml',
        'tsconfig.base.json',
        'README.md',
        '.github/workflows/ci.yml',
        '.github/workflows/junction-native.yml',
        '.github/workflows/structured-return-native.yml',
        '.github/workflows/remembrancer-native.yml',
        '.github/workflows/pr-title-check.yml',
        'packages/pi-merge-ready/extensions/merge-ready/index.ts',
        ...filters
          .filter(([, other]) => other !== component)
          .map(([, other]) => `packages/${other}/package.json`),
      ].map((file) => [[file], false]),
      [['packages/pi-merge-ready/extensions/merge-ready/index.ts', 'pnpm-lock.yaml'], false],
    ]) {
      assert.equal(
        files.some((file) => patterns.some((pattern) => path.matchesGlob(file, pattern))),
        expected,
        `${output}: ${files.join(', ')}`,
      );
    }
    assert.deepEqual(patterns, [`${packagePath}/**`]);
    const invocation = workflow.match(new RegExp(`^  ${job}:\\n[\\s\\S]*?(?=^  [a-z-]+:)`, 'm'))[0];
    assert.ok(invocation.includes(`needs: changes\n    if: needs.changes.outputs.${output} == 'true'`));
    assert.ok(invocation.includes(`uses: ./.github/workflows/${job}.yml`));
  }
});

test('CI accepts intentionally skipped matrices but fails any selected matrix without success', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const guard = workflow.match(
    /- name: Require native target checks\n        if: (.*)\n        run: exit 1/,
  )[1];
  const fails = new Function('needs', `return ${guard.replace(/needs\.([\w-]+)/g, 'needs["$1"]')}`);
  for (const native of [false, true]) {
    for (const junction of [false, true]) {
      for (const result of ['success', 'skipped', 'failure', 'cancelled']) {
        const needs = {
          changes: {
            result: 'success',
            outputs: { native: String(native), junction: String(junction) },
          },
          'structured-return-native': { result: native ? 'success' : 'skipped' },
          'junction-native': { result: junction ? result : 'skipped' },
        };
        assert.equal(fails(needs), junction && result !== 'success');
        needs['structured-return-native'].result = 'failure';
        assert.equal(fails(needs), native || (junction && result !== 'success'));
        needs.changes.result = 'failure';
        assert.equal(fails(needs), true);
      }
    }
  }
});

test('normal release and recovery transfer verified Junction artifacts', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/release-please.yml', import.meta.url),
    'utf8',
  );
  for (const [job, selection, prefix] of [
    ['junction-native', 'release', 'junction-release'],
    ['recover-junction', 'recover-select', 'junction-recovery'],
  ]) {
    const invocation = workflow.match(new RegExp(`^  ${job}:\\n[\\s\\S]*?(?=^  [a-z-]+:)`, 'm'))[0];
    assert.equal(invocation.match(/^    if: (.*)$/m)[1], `needs.${selection}.outputs.junction_ref != ''`);
    assert.match(invocation, /uses: \.\/\.github\/workflows\/junction-native\.yml/);
    assert.ok(invocation.includes(`ref: \${{ needs.${selection}.outputs.junction_ref }}`));
    assert.ok(invocation.includes(`artifact-prefix: ${prefix}`));
  }
  assert.match(workflow, /JUNCTION_RELEASE_ARTIFACTS:/);
  assert.match(workflow, /name: junction-release/);
  assert.match(workflow, /node scripts\/verify-native\.mjs --release/);
});
