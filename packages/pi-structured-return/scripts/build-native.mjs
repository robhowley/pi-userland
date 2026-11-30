import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { host, root, sha256, sourceHash, targets, version } from './native-artifacts.mjs';

const key = process.argv[2] ?? host;
const target = targets[key];
if (!target) throw new Error(`Unsupported native target: ${key}. Windows is not supported.`);
const manifest = path.join(root, 'native/Cargo.toml');
const lock = readFileSync(path.join(root, 'native/Cargo.lock'), 'utf8');
if (
  !readFileSync(manifest, 'utf8').includes(`version = "${version}"`) ||
  !lock.includes(
    `name = "pi-structured-return-native"\nversion = "${version}" # x-release-please-version`,
  )
) {
  throw new Error(
    "Cargo.toml/Cargo.lock must match package.json before building. Preserve the native package version's x-release-please-version marker in Cargo.lock after dependency updates.",
  );
}
const expectedSource = sourceHash();
const build = spawnSync(
  'cargo',
  ['+1.88.0', 'build', '--release', '--locked', '--target', target, '--manifest-path', manifest],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      CARGO_TARGET_DIR: path.join(root, 'native/target'),
      ...(key.startsWith('darwin-')
        ? { MACOSX_DEPLOYMENT_TARGET: '11.0' }
        : {
            [`CARGO_TARGET_${target.toUpperCase().replaceAll('-', '_')}_LINKER`]: 'musl-gcc',
          }),
      CARGO_ENCODED_RUSTFLAGS: [
        `--remap-path-prefix=${homedir()}=/builder`,
        `--remap-path-prefix=${root}=/structured-return`,
      ].join('\x1f'),
    },
  },
);
if (build.error || build.status !== 0) {
  throw new Error(
    `Native build failed. Use Rust 1.88.0 with target ${target}. ${build.error?.message ?? ''}`,
  );
}
if (sourceHash() !== expectedSource) {
  throw new Error('Native sources changed during build. Retry with unchanged sources.');
}
const directory = path.join(root, 'native/bin', key);
mkdirSync(directory, { recursive: true });
const destination = path.join(directory, 'structured-return-native');
copyFileSync(
  path.join(root, 'native/target', target, 'release/structured-return-native'),
  destination,
);
chmodSync(destination, 0o755);
writeFileSync(
  path.join(directory, 'build.json'),
  JSON.stringify(
    {
      target,
      version,
      sourceHash: expectedSource,
      sha256: sha256(readFileSync(destination)),
      rust: '1.88.0',
    },
    null,
    2,
  ) + '\n',
);
console.log(`Built native helper: ${key}`);
