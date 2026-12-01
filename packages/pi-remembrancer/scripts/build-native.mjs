import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { packageDirectory, sourceDigest, verifyNative } from './verify-native.mjs';

function run(command, args, capture = false, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: packageDirectory,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} ${args[0]} failed${capture ? `: ${result.stderr.trim()}` : ''}`);
  return result.stdout;
}

try {
  let target;
  let zigbuild = false;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--target' && args[i + 1]) target = args[++i];
    else if (args[i] === '--zigbuild') zigbuild = true;
    else throw new Error('Usage: npm run build:native -- [--target <Rust target>] [--zigbuild]');
  }
  const version = run(process.env.RUSTC || 'rustc', ['-vV'], true);
  assert.equal(
    /^release: (.+)$/m.exec(version)?.[1],
    '1.94.0',
    'Native builds require Rust 1.94.0',
  );
  assert.equal(
    /^commit-hash: (.+)$/m.exec(version)?.[1],
    '4a4ef493e3a1488c6e321570238084b38948f6db',
    'Unexpected Rust toolchain commit',
  );
  if (!target) {
    target = /^host: (.+)$/m.exec(version)?.[1];
    if (!target) throw new Error('Cannot determine the Rust host target');
  }
  const rustTarget = target.replace(/\.\d+\.\d+$/, '');
  const platform = {
    'aarch64-apple-darwin': 'darwin-arm64',
    'x86_64-apple-darwin': 'darwin-x64',
    'aarch64-unknown-linux-gnu': 'linux-arm64',
    'x86_64-unknown-linux-gnu': 'linux-x64',
  }[rustTarget];
  if (!platform) throw new Error(`Native release target is not supported: ${target}`);
  if (target !== rustTarget && !zigbuild)
    throw new Error('A glibc version suffix requires --zigbuild');

  const expectedSource = sourceDigest();
  const cargo = process.env.CARGO || 'cargo';
  const manifestPath = path.join(packageDirectory, 'native', 'session-reader', 'Cargo.toml');
  const metadata = JSON.parse(
    run(
      cargo,
      ['metadata', '--locked', '--format-version', '1', '--manifest-path', manifestPath],
      true,
    ),
  );
  const crate = metadata.packages.find((item) => item.manifest_path === manifestPath);
  const library = crate?.targets.find((item) => item.kind.includes('cdylib'));
  if (!library) throw new Error('No native cdylib target in Cargo.toml');
  const flags = process.env.CARGO_ENCODED_RUSTFLAGS
    ? process.env.CARGO_ENCODED_RUSTFLAGS.split('\u001f')
    : (process.env.RUSTFLAGS || '').split(/\s+/).filter(Boolean);
  // Keep the build machine's checkout/cache paths out of panic diagnostics.
  flags.push(`--remap-path-prefix=${packageDirectory}=pi-remembrancer`);
  flags.push(
    `--remap-path-prefix=${process.env.CARGO_HOME || path.join(homedir(), '.cargo')}=cargo`,
  );
  if (platform.startsWith('darwin-'))
    flags.push('-C', 'link-arg=-Wl,-install_name,@rpath/session-reader.node');
  const buildEnvironment = { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\u001f') };
  if (platform.startsWith('darwin-')) buildEnvironment.MACOSX_DEPLOYMENT_TARGET ||= '11.0';
  run(
    cargo,
    [
      zigbuild ? 'zigbuild' : 'build',
      '--locked',
      '--release',
      '--lib',
      '--manifest-path',
      manifestPath,
      '--target',
      target,
    ],
    false,
    buildEnvironment,
  );

  if (sourceDigest() !== expectedSource)
    throw new Error('Native sources changed during build; retry.');
  const extension = platform.startsWith('darwin-')
    ? 'dylib'
    : platform.startsWith('win32-')
      ? 'dll'
      : 'so';
  const built = path.join(
    metadata.target_directory,
    rustTarget,
    'release',
    `${platform.startsWith('win32-') ? '' : 'lib'}${library.name}.${extension}`,
  );
  const relative = `native/${platform}/session-reader.node`;
  const destination = path.join(packageDirectory, relative);
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(built, destination);
  const manifestFile = path.join(packageDirectory, 'native', platform, 'build.json');
  const manifest = existsSync(manifestFile)
    ? JSON.parse(readFileSync(manifestFile, 'utf8'))
    : { schemaVersion: 1, napiVersion: 9, builds: {} };
  manifest.builds[platform] = {
    file: relative,
    target,
    sha256: createHash('sha256').update(readFileSync(destination)).digest('hex'),
    sourceSha256: expectedSource,
  };
  manifest.builds = Object.fromEntries(
    Object.entries(manifest.builds).sort(([a], [b]) => a.localeCompare(b)),
  );
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  verifyNative([platform]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
