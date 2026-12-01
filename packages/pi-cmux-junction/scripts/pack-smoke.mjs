import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  binaryName,
  hostTarget,
  nativeTargets,
  packageRoot,
  releaseTargets,
  sourceDigest,
  verifyTarget,
} from './native-package.mjs';

const hostOnly = process.argv.includes('--host');
const targets = hostOnly ? [hostTarget()] : releaseTargets;
const digest = await sourceDigest();
for (const target of targets) await verifyTarget(target, digest);
if (!hostOnly)
  execFileSync(process.execPath, ['scripts/verify-native.mjs', '--release'], {
    cwd: packageRoot,
    stdio: 'inherit',
  });
const temporary = mkdtempSync(join(tmpdir(), 'junction-pack-'));
try {
  // Verification above replaces prepack only for an explicitly host-only developer smoke.
  const [pack] = JSON.parse(
    execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', temporary], {
      cwd: packageRoot,
      encoding: 'utf8',
    }),
  );
  for (const target of targets) {
    assert.ok(
      pack.files.some(
        (file) => file.path === `native/bin/${nativeTargets[target].directory}/${binaryName}`,
      ),
    );
  }
  for (const name of [
    'native/Cargo.toml',
    'native/Cargo.lock',
    'native/NOTICES.md',
    'scripts/native-notices.py',
    'native/src/main.rs',
    'LICENSE',
    'THIRD_PARTY_LICENSES.txt',
  ]) {
    assert.ok(
      pack.files.some((file) => file.path === name),
      `Missing ${name}`,
    );
  }
  assert.ok(
    !pack.files.some((file) =>
      /__tests__|native\/target|\/coordinator\.mjs|presentation-core\.mjs|description-publisher\.mjs/.test(
        file.path,
      ),
    ),
  );
  writeFileSync(join(temporary, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--legacy-peer-deps',
      '--no-audit',
      '--no-fund',
      join(temporary, pack.filename),
    ],
    { cwd: temporary, stdio: 'pipe' },
  );
  const consumer = join(temporary, 'node_modules/@robhowley/pi-cmux-junction');
  assert.deepEqual(
    readFileSync(join(consumer, 'THIRD_PARTY_LICENSES.txt')),
    readFileSync(join(packageRoot, 'THIRD_PARTY_LICENSES.txt')),
  );
  const metadata = JSON.parse(readFileSync(join(consumer, 'package.json')));
  assert.ok(
    !metadata.scripts.install && !metadata.scripts.postinstall && !metadata.scripts.preinstall,
  );
  const home = join(temporary, 'home');
  mkdirSync(home);
  // No Cargo, Rust, cmux or shell lookup is available to the installed consumer.
  execFileSync(process.execPath, [join(consumer, 'scripts/packed-runtime-smoke.mjs')], {
    cwd: temporary,
    stdio: 'inherit',
    env: { ...process.env, HOME: home, PATH: '/no-runtime-build-tools' },
  });
  console.log('Packed consumer ran the native coordinator without Cargo.');
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
