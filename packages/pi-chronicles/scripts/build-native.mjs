import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  binaryName,
  host,
  root,
  sha256,
  sourceHash,
  targets,
  version,
} from './native-artifacts.mjs';

const key = process.argv[2] ?? host;
const target = targets[key];
if (!target)
  throw new Error(`Unsupported platform ${key}. Supported: ${Object.keys(targets).join(', ')}`);
const sourceBefore = sourceHash();
const manifest = path.join(root, 'native/Cargo.toml');
if (!readFileSync(manifest, 'utf8').includes(`version = "${version}"`)) {
  throw new Error('The native crate version must match package.json.');
}
const args = ['build', '--release', '--locked', '--target', target, '--manifest-path', manifest];
const result = spawnSync('cargo', args, {
  stdio: 'inherit',
  env: { ...process.env, CARGO_TARGET_DIR: path.join(root, 'native/target') },
});
if (result.error || result.status !== 0) {
  throw new Error(
    `Native build failed. Install Rust stable and the ${target} toolchain/linker. ${result.error?.message ?? ''}`,
  );
}
if (sourceHash() !== sourceBefore)
  throw new Error('Native source changed during compilation; rebuild.');
const directory = path.join(root, 'native/bin', key);
mkdirSync(directory, { recursive: true });
const destination = path.join(directory, binaryName(key));
// macOS caches code signatures by inode; never overwrite an executable in place.
const temporary = mkdtempSync(path.join(directory, '.build-'));
try {
  const staged = path.join(temporary, binaryName(key));
  copyFileSync(path.join(root, 'native/target', target, 'release', binaryName(key)), staged);
  chmodSync(staged, 0o755);
  renameSync(staged, destination);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
const rust = spawnSync('rustc', ['--version'], { encoding: 'utf8' });
writeFileSync(
  path.join(directory, 'build.json'),
  JSON.stringify(
    {
      version,
      target,
      sourceHash: sourceBefore,
      sha256: sha256(readFileSync(destination)),
      rust: rust.stdout.trim(),
    },
    null,
    2,
  ) + '\n',
);
console.log(`Built ${key}: ${destination}`);
