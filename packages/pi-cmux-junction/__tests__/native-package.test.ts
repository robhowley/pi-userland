import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

let root: string;
let artifacts: typeof import('../scripts/native-package.mjs');
let digest: string;
const target = 'aarch64-apple-darwin';
let binary: string;
let metadata: string;
const external = `[[package]]
name = "example"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "${'a'.repeat(64)}"
`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'junction-package-contract-'));
  await mkdir(join(root, 'scripts'));
  await mkdir(join(root, 'native/src'), { recursive: true });
  await mkdir(join(root, 'native/bin/darwin-arm64'), { recursive: true });
  for (const script of ['native-package.mjs', 'build-native.mjs', 'verify-native.mjs']) {
    await copyFile(new URL(`../scripts/${script}`, import.meta.url), join(root, 'scripts', script));
  }
  await writeFile(join(root, 'package.json'), '{"version":"1.2.3"}');
  await writeFile(
    join(root, 'native/Cargo.toml'),
    '[package]\nname = "pi-junction-coordinator"\nversion = "1.2.3"\n',
  );
  await writeFile(
    join(root, 'native/Cargo.lock'),
    `[[package]]\nname = "pi-junction-coordinator"\nversion = "1.2.3" # x-release-please-version\n\n${external}`,
  );
  await writeFile(join(root, 'native/src/main.rs'), 'fn main() {}\n');
  artifacts = await import(pathToFileURL(join(root, 'scripts/native-package.mjs')).href);
  digest = await artifacts.sourceDigest();
  await writeFile(
    join(root, 'THIRD_PARTY_LICENSES.txt'),
    `Rust release: 1.88.0 (6b00bc388 2025-06-23)\nLocked third-party inventory SHA-256: ${artifacts.inventoryDigest(await readFile(join(root, 'native/Cargo.lock'), 'utf8'))}\n`,
  );
  // Synthetic headers exercise verifier predicates, never run as an executable.
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeUInt32LE(0x0100000c, 4);
  binary = join(root, 'native/bin/darwin-arm64/pi-junction-coordinator');
  metadata = join(root, 'native/bin/darwin-arm64/metadata.json');
  await writeFile(binary, bytes, { mode: 0o755 });
  await writeFile(
    metadata,
    JSON.stringify({
      target,
      packageVersion: '1.2.3',
      sourceDigest: digest,
      ...(await artifacts.noticeMetadata()),
      sha256: artifacts.sha256(bytes),
      macosDeploymentTarget: '13.0',
    }),
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('verifies matching architecture, executable permission, package version and source checksum', async () => {
  await expect(artifacts.verifyTarget(target, digest)).resolves.toBe('darwin-arm64');
});

it.each([
  'sha256',
  'sourceDigest',
  'packageVersion',
  'target',
  'macosDeploymentTarget',
  'rustc',
  'noticesSha256',
])('rejects mismatched %s metadata', async (field) => {
  const value = JSON.parse(await readFile(metadata, 'utf8'));
  value[field] = 'mismatched';
  await writeFile(metadata, JSON.stringify(value));
  await expect(artifacts.verifyTarget(target, digest)).rejects.toThrow('stale');
});

it('rejects changed notices even when source and binary digests still match', async () => {
  const path = join(root, 'THIRD_PARTY_LICENSES.txt');
  await writeFile(path, `${await readFile(path, 'utf8')}Changed license terms\n`);
  await expect(artifacts.verifyTarget(target, digest)).rejects.toThrow('stale');
});

it.each([
  ['version', external.replace('1.0.0', '1.0.1')],
  ['checksum', external.replace('a'.repeat(64), 'b'.repeat(64))],
  ['removed component', ''],
  ['added component', external + external.replace('example', 'another')],
])('rejects notices for changed third-party %s', async (_label, replacement) => {
  const path = join(root, 'native/Cargo.lock');
  await writeFile(path, (await readFile(path, 'utf8')).replace(external, replacement));
  await expect(artifacts.noticeMetadata()).rejects.toThrow('stale');
});

it.each([
  external.replace(
    'registry+https://github.com/rust-lang/crates.io-index',
    'git+https://example.com',
  ),
  external.replace(/^source = .+\n/m, ''),
  external.replace(/^checksum = .+\n/m, ''),
])('rejects unreviewed dependency sources or missing checksums', (entry) => {
  expect(() => artifacts.inventoryDigest(entry)).toThrow('Unreviewed');
});

it.each(['Cargo.lock', 'Cargo.toml'])(
  'still invalidates binary metadata after %s changes',
  async (name) => {
    const path = join(root, 'native', name);
    await writeFile(path, `${await readFile(path, 'utf8')}\n`);
    await expect(artifacts.noticeMetadata()).resolves.toBeDefined();
    await expect(artifacts.verifyTarget(target, await artifacts.sourceDigest())).rejects.toThrow(
      'stale',
    );
  },
);

it('preserves notices across a release-please version bump but requires rebuilt binaries', async () => {
  const notices = await artifacts.noticeMetadata();
  for (const name of ['package.json', 'native/Cargo.toml', 'native/Cargo.lock']) {
    const path = join(root, name);
    await writeFile(path, (await readFile(path, 'utf8')).replace('1.2.3', '1.3.0'));
  }
  await expect(artifacts.packageVersion()).resolves.toBe('1.3.0');
  await expect(artifacts.noticeMetadata()).resolves.toEqual(notices);
  await expect(artifacts.verifyTarget(target, await artifacts.sourceDigest())).rejects.toThrow(
    'stale',
  );
});

it('rejects non-executable binaries', async () => {
  await chmod(binary, 0o644);
  await expect(artifacts.verifyTarget(target, digest)).rejects.toThrow('not executable');
});

it('invalidates binaries after a source or build-script change', async () => {
  await writeFile(join(root, 'scripts/build-native.mjs'), '// changed build\n');
  await expect(artifacts.verifyTarget(target, await artifacts.sourceDigest())).rejects.toThrow(
    'stale',
  );
});

it('rejects incoherent release-please npm/Cargo versions', async () => {
  await writeFile(
    join(root, 'native/Cargo.lock'),
    'name = "pi-junction-coordinator"\nversion = "1.2.2"\n',
  );
  await expect(artifacts.verifyTarget(target, digest)).rejects.toThrow('versions must agree');
});

it('release verification refuses host-only artifacts instead of silently publishing an incomplete package', () => {
  const result = spawnSync(
    process.execPath,
    [join(root, 'scripts/verify-native.mjs'), '--release'],
    { encoding: 'utf8' },
  );
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Release requires exactly darwin-arm64, darwin-x64');
});
