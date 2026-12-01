import process from 'node:process';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  binaryName,
  hostTarget,
  nativeTargets,
  noticeMetadata,
  packageRoot,
  packageVersion,
  sha256,
  sourceDigest,
  validateBinary,
} from './native-package.mjs';

const args = process.argv.slice(2);
const zig = args.includes('--zig');
const targetArgs = args.filter((value) => value !== '--zig');
const target =
  targetArgs.length === 0
    ? hostTarget()
    : targetArgs.length === 2 && targetArgs[0] === '--target'
      ? targetArgs[1]
      : null;
if (!target || !Object.hasOwn(nativeTargets, target)) {
  throw new Error(
    'Usage: node scripts/build-native.mjs [--zig] [--target <supported Rust target>]',
  );
}
const version = await packageVersion();
const sourceBeforeBuild = await sourceDigest();
const notices = await noticeMetadata();
const rustc = execFileSync(process.env.RUSTC || 'rustc', ['--version'], { encoding: 'utf8' })
  .trim()
  .replace(/^rustc /, '');
const buildEnv = { ...process.env };
if (target.endsWith('-apple-darwin')) buildEnv.MACOSX_DEPLOYMENT_TARGET = '13.0';
const built = spawnSync(
  'cargo',
  [
    zig ? 'zigbuild' : 'build',
    '--manifest-path',
    join(packageRoot, 'native', 'Cargo.toml'),
    '--locked',
    '--release',
    '--target',
    target,
    '--bin',
    binaryName,
  ],
  { cwd: packageRoot, env: buildEnv, stdio: 'inherit', shell: false },
);
if (built.error)
  throw new Error(
    'Cargo is required to build the coordinator. Install Rust, then rerun pnpm build:native.',
    { cause: built.error },
  );
if (built.status !== 0) process.exit(built.status ?? 1);
if ((await sourceDigest()) !== sourceBeforeBuild) {
  throw new Error('Native sources changed during the build. Rerun pnpm build:native.');
}
const targetDirectory = process.env.CARGO_TARGET_DIR
  ? resolve(packageRoot, process.env.CARGO_TARGET_DIR)
  : join(packageRoot, 'native', 'target');
const executable = join(targetDirectory, target, 'release', binaryName);
const bytes = await readFile(executable);
validateBinary(bytes, target);
const output = join(packageRoot, 'native', 'bin', nativeTargets[target].directory);
await mkdir(output, { recursive: true });
await copyFile(executable, join(output, binaryName));
await chmod(join(output, binaryName), 0o755);
await writeFile(
  join(output, 'metadata.json'),
  `${JSON.stringify(
    {
      target,
      packageVersion: version,
      sha256: sha256(bytes),
      sourceDigest: sourceBeforeBuild,
      noticesSha256: notices.noticesSha256,
      rustc,
      ...(target.endsWith('-apple-darwin')
        ? { macosDeploymentTarget: buildEnv.MACOSX_DEPLOYMENT_TARGET }
        : {}),
    },
    null,
    2,
  )}\n`,
);
process.stdout.write(`Built ${nativeTargets[target].directory}/${binaryName}\n`);
