import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { sourceDigest, verifyNative } from './verify-native.mjs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
function fixture(t) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'remembrancer-native-build-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('explicit-target builds reject a wrong toolchain before invoking cargo', (t) => {
  const directory = fixture(t);
  const rustc = path.join(directory, 'rustc');
  const cargo = path.join(directory, 'cargo');
  const marker = path.join(directory, 'cargo-called');
  writeFileSync(
    cargo,
    `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'called');\nprocess.exit(1);\n`,
  );
  chmodSync(cargo, 0o755);
  for (const version of [
    'release: 1.100.1\ncommit-hash: 4a4ef493e3a1488c6e321570238084b38948f6db\n',
    'release: 1.94.0\ncommit-hash: wrong\n',
  ]) {
    writeFileSync(
      rustc,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(version)});\n`,
    );
    chmodSync(rustc, 0o755);
    const result = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/build-native.mjs'), '--target', 'x86_64-unknown-linux-gnu'],
      {
        encoding: 'utf8',
        env: { ...process.env, RUSTC: rustc, CARGO: cargo },
      },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /require Rust|commit/);
    assert.equal(existsSync(marker), false, 'cargo ran before the toolchain guard');
  }
});

test('rebuild replaces a malformed manifest and source, recipe and binary edits invalidate it', (t) => {
  const directory = fixture(t);
  cpSync(path.join(root, 'native/session-reader'), path.join(directory, 'native/session-reader'), {
    recursive: true,
    filter: (file) => path.basename(file) !== 'target',
  });
  mkdirSync(path.join(directory, 'scripts'));
  for (const name of ['build-native.mjs', 'verify-native.mjs'])
    cpSync(path.join(root, 'scripts', name), path.join(directory, 'scripts', name));
  // Use a non-host target so this fixture verifies provenance without loading fake bytes.
  const platform = process.platform === 'darwin' ? 'linux-x64' : 'darwin-arm64';
  mkdirSync(path.join(directory, 'native', platform), { recursive: true });
  const binary = Buffer.from('fixture addon');
  const binaryPath = path.join(directory, 'native', platform, 'session-reader.node');
  const manifestFile = path.join(directory, 'native', platform, 'build.json');
  writeFileSync(manifestFile, '{broken JSON');
  const target = platform === 'linux-x64' ? 'x86_64-unknown-linux-gnu' : 'aarch64-apple-darwin';
  const targetDirectory = path.join(directory, 'target');
  const releaseDirectory = path.join(targetDirectory, target, 'release');
  mkdirSync(releaseDirectory, { recursive: true });
  writeFileSync(
    path.join(releaseDirectory, `libsession_reader.${platform === 'linux-x64' ? 'so' : 'dylib'}`),
    binary,
  );
  const rustc = path.join(directory, 'rustc');
  writeFileSync(
    rustc,
    `#!${process.execPath}\nprocess.stdout.write('release: 1.94.0\\ncommit-hash: 4a4ef493e3a1488c6e321570238084b38948f6db\\n');\n`,
  );
  chmodSync(rustc, 0o755);
  const cargo = path.join(directory, 'cargo');
  const metadata = {
    target_directory: targetDirectory,
    packages: [
      {
        manifest_path: path.join(directory, 'native/session-reader/Cargo.toml'),
        targets: [{ name: 'session_reader', kind: ['cdylib'] }],
      },
    ],
  };
  writeFileSync(
    cargo,
    `#!${process.execPath}\nif (process.argv[2] === 'metadata') process.stdout.write(${JSON.stringify(JSON.stringify(metadata))});\n`,
  );
  chmodSync(cargo, 0o755);
  const result = spawnSync(
    process.execPath,
    [path.join(directory, 'scripts/build-native.mjs'), '--target', target],
    { encoding: 'utf8', env: { ...process.env, RUSTC: rustc, CARGO: cargo } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(manifestFile, 'utf8')), {
    schemaVersion: 1,
    napiVersion: 9,
    builds: {
      [platform]: {
        file: `native/${platform}/session-reader.node`,
        target,
        sha256: createHash('sha256').update(binary).digest('hex'),
        sourceSha256: sourceDigest(directory),
      },
    },
  });
  assert.deepEqual(readFileSync(binaryPath), binary);
  verifyNative([platform], directory);
  for (const name of [
    'scripts/build-native.mjs',
    'scripts/verify-native.mjs',
    'native/session-reader/Cargo.toml',
    'native/session-reader/Cargo.lock',
    'native/session-reader/build.rs',
    'native/session-reader/src/lib.rs',
  ]) {
    const file = path.join(directory, name);
    const original = readFileSync(file);
    writeFileSync(file, Buffer.concat([original, Buffer.from('\n// source edit\n')]));
    assert.throws(() => verifyNative([platform], directory), /binary is stale/, name);
    writeFileSync(file, original);
  }
  writeFileSync(binaryPath, 'changed binary');
  assert.throws(() => verifyNative([platform], directory), /does not match its build manifest/);
  writeFileSync(binaryPath, binary);
  verifyNative([platform], directory);
});
