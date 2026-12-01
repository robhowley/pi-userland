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
    'name = "pi-junction-coordinator"\nversion = "1.2.3"\n',
  );
  await writeFile(join(root, 'native/src/main.rs'), 'fn main() {}\n');
  artifacts = await import(pathToFileURL(join(root, 'scripts/native-package.mjs')).href);
  digest = await artifacts.sourceDigest();
  await writeFile(
    join(root, 'THIRD_PARTY_LICENSES.txt'),
    `Rust release: 1.88.0 (6b00bc388 2025-06-23)\n${(
      await Promise.all(
        ['Cargo.lock', 'Cargo.toml'].map(
          async (name) =>
            `${name} SHA-256: ${artifacts.sha256(await readFile(join(root, 'native', name)))}\n`,
        ),
      )
    ).join('')}`,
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

it.each(['Cargo.lock', 'Cargo.toml'])('rejects notices for stale %s inputs', async (name) => {
  await writeFile(
    join(root, 'native', name),
    `${await readFile(join(root, 'native', name), 'utf8')}\n`,
  );
  await expect(artifacts.verifyTarget(target, await artifacts.sourceDigest())).rejects.toThrow(
    `notices are stale for ${name}`,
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
