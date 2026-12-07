import { spawnSync } from 'node:child_process';
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

let root: string;
let artifacts: typeof import('../scripts/native-package.mjs');
let digest: string;
const target = 'aarch64-apple-darwin';
let binary: string;
let metadata: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'junction-package-contract-')));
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
      sha256: artifacts.sha256(bytes),
      macosDeploymentTarget: '13.0',
    }),
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it.each(['default', 'relative', 'absolute'])(
  'packages the fresh Cargo output with a %s target directory despite Cargo config',
  async (kind) => {
    const suppliedTargetDirectory =
      kind === 'default'
        ? undefined
        : kind === 'relative'
          ? 'custom-target'
          : join(root, 'absolute-target');
    const targetDirectory = suppliedTargetDirectory
      ? resolve(root, suppliedTargetDirectory)
      : join(root, 'native/target');
    const executable = join(targetDirectory, target, 'release', artifacts.binaryName);
    const oldBytes = await readFile(binary);
    const previousBinary = join(root, 'previous-binary');
    await link(binary, previousBinary);
    const newBytes = Buffer.concat([oldBytes, Buffer.from('fresh build')]);
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(executable, oldBytes);
    await writeFile(join(root, 'fresh-binary'), newBytes);
    await mkdir(join(root, '.cargo'));
    await writeFile(
      join(root, '.cargo/config.toml'),
      `[build]\ntarget-dir = ${JSON.stringify(join(root, 'config-target'))}\n`,
    );
    const cargo = join(root, 'fake-cargo/cargo');
    await mkdir(dirname(cargo));
    await writeFile(
      cargo,
      `#!${process.execPath}
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const configuredDirectory = JSON.parse(readFileSync('.cargo/config.toml', 'utf8').split('target-dir = ')[1]);
const directory = process.env.CARGO_TARGET_DIR || configuredDirectory;
writeFileSync('cargo-target-dir', process.env.CARGO_TARGET_DIR || '');
const target = process.argv[process.argv.indexOf('--target') + 1];
const output = join(directory, target, 'release', 'pi-junction-coordinator');
mkdirSync(dirname(output), { recursive: true });
copyFileSync('fresh-binary', output);
`,
      { mode: 0o755 },
    );
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: dirname(cargo) };
    delete env['CARGO_TARGET_DIR'];
    if (suppliedTargetDirectory) env['CARGO_TARGET_DIR'] = suppliedTargetDirectory;
    const result = spawnSync(
      process.execPath,
      [join(root, 'scripts/build-native.mjs'), '--target', target],
      { cwd: tmpdir(), env, encoding: 'utf8' },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(await readFile(binary)).toEqual(newBytes);
    // Existing users of the old inode must retain its bytes and code signature.
    expect(await readFile(previousBinary)).toEqual(oldBytes);
    expect((await readdir(dirname(binary))).sort()).toEqual([
      'metadata.json',
      artifacts.binaryName,
    ]);
    expect(await readFile(join(root, 'cargo-target-dir'), 'utf8')).toBe(targetDirectory);
    expect(JSON.parse(await readFile(metadata, 'utf8'))).toMatchObject({
      sha256: artifacts.sha256(newBytes),
      sourceDigest: digest,
    });
    await expect(artifacts.verifyTarget(target, await artifacts.sourceDigest())).resolves.toBe(
      'darwin-arm64',
    );
  },
);

it('verifies matching architecture, executable permission, package version and source checksum', async () => {
  await expect(artifacts.verifyTarget(target, digest)).resolves.toBe('darwin-arm64');
});

it.each(['sha256', 'sourceDigest', 'packageVersion', 'target', 'macosDeploymentTarget'])(
  'rejects mismatched %s metadata',
  async (field) => {
    const value = JSON.parse(await readFile(metadata, 'utf8'));
    value[field] = 'mismatched';
    await writeFile(metadata, JSON.stringify(value));
    await expect(artifacts.verifyTarget(target, digest)).rejects.toThrow('stale');
  },
);

it.each(['Cargo.lock', 'Cargo.toml'])(
  'still invalidates binary metadata after %s changes',
  async (name) => {
    const path = join(root, 'native', name);
    await writeFile(path, `${await readFile(path, 'utf8')}\n`);
    await expect(artifacts.verifyTarget(target, await artifacts.sourceDigest())).rejects.toThrow(
      'stale',
    );
  },
);

it('requires rebuilt binaries after a release-please version bump', async () => {
  for (const name of ['package.json', 'native/Cargo.toml', 'native/Cargo.lock']) {
    const path = join(root, name);
    await writeFile(path, (await readFile(path, 'utf8')).replace('1.2.3', '1.3.0'));
  }
  await expect(artifacts.packageVersion()).resolves.toBe('1.3.0');
  await expect(artifacts.verifyTarget(target, await artifacts.sourceDigest())).rejects.toThrow(
    'stale',
  );
});

it('rejects non-executable binaries', async () => {
  await chmod(binary, 0o644);
  await expect(artifacts.verifyTarget(target, digest)).rejects.toThrow('not executable');
});

it.each(['scripts/build-native.mjs', 'native/src/main.rs'])(
  'invalidates binaries after %s changes',
  async (name) => {
    const path = join(root, name);
    await writeFile(path, `${await readFile(path, 'utf8')}\n// changed input\n`);
    const changedDigest = await artifacts.sourceDigest();
    expect(changedDigest).not.toBe(digest);
    await expect(artifacts.verifyTarget(target, changedDigest)).rejects.toThrow('stale');
  },
);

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
