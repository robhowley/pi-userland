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

test('normal release and recovery both use Junction tag refs and verified artifacts', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/release-please.yml', import.meta.url),
    'utf8',
  );
  assert.match(workflow, /ref: \$\{\{ needs\.release\.outputs\.junction_ref \}\}/);
  assert.match(workflow, /ref: \$\{\{ needs\.recover-select\.outputs\.junction_ref \}\}/);
  assert.match(workflow, /JUNCTION_RELEASE_ARTIFACTS:/);
  assert.match(workflow, /name: junction-release/);
  assert.match(workflow, /node scripts\/verify-native\.mjs --release/);
});
