import process from 'node:process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  hostTarget,
  nativeTargets,
  packageRoot,
  releaseTargets,
  sourceDigest,
  verifyTarget,
} from './native-package.mjs';

const args = process.argv.slice(2);
const targets =
  args.length === 1 && args[0] === '--release'
    ? releaseTargets
    : args.length === 0
      ? [hostTarget()]
      : [];
if (targets.length === 0 || targets.some((target) => !target)) {
  throw new Error('Usage: node scripts/verify-native.mjs [--release]');
}
if (args.includes('--release')) {
  const actual = (await readdir(join(packageRoot, 'native/bin'))).sort();
  const expected = releaseTargets.map((target) => nativeTargets[target].directory).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Release requires exactly ${expected.join(', ')}, found ${actual.join(', ')}.`);
  }
}
const digest = await sourceDigest();
for (const target of targets) {
  process.stdout.write(`Verified ${await verifyTarget(target, digest)}\n`);
}
