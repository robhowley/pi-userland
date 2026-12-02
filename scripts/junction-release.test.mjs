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

test('CI selects the Junction matrix only for its package, workflows and shared inputs', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const changes = workflow.match(/^  changes:\n[\s\S]*?(?=^  junction-native:)/m)[0];
  assert.match(changes, /junction: \$\{\{ steps\.paths\.outputs\.junction \}\}/);
  const filter = changes.match(/^            junction:\n([\s\S]*)/m)[1];
  const patterns = [...filter.matchAll(/^              - '([^']+)'/gm)].map((match) => match[1]);
  for (const [file, expected] of [
    ['packages/pi-cmux-junction/native/src/main.rs', true],
    ['packages/pi-cmux-junction/native/Cargo.lock', true],
    ['packages/pi-cmux-junction/extensions/cmux-junction/index.ts', true],
    ['packages/pi-cmux-junction/__tests__/native-runtime.test.ts', true],
    ['packages/pi-cmux-junction/scripts/build-native.mjs', true],
    ['.github/workflows/ci.yml', true],
    ['.github/workflows/junction-native.yml', true],
    ['package.json', true],
    ['pnpm-lock.yaml', true],
    ['pnpm-workspace.yaml', true],
    ['tsconfig.base.json', true],
    ['README.md', false],
    ['packages/pi-structured-return/native/src/main.rs', false],
    ['packages/pi-remembrancer/package.json', false],
    ['.github/workflows/pr-title-check.yml', false],
  ]) {
    assert.equal(patterns.some((pattern) => path.matchesGlob(file, pattern)), expected, file);
  }
  const junction = workflow.match(/^  junction-native:\n[\s\S]*?(?=^  structured-return-native:)/m)[0];
  assert.match(junction, /needs: changes\n    if: needs\.changes\.outputs\.junction == 'true'/);
  assert.match(junction, /uses: \.\/\.github\/workflows\/junction-native\.yml/);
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
