import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const targets = {
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
  'linux-x64-musl': 'x86_64-unknown-linux-musl',
  'linux-arm64-musl': 'aarch64-unknown-linux-musl',
};
export const host = `${process.platform}-${process.arch}${process.platform === 'linux' ? '-musl' : ''}`;
export const version = JSON.parse(readFileSync(path.join(root, 'package.json'))).version;
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function sourceHash() {
  const hash = createHash('sha256');
  function visit(directory) {
    for (const name of readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      if (statSync(file).isDirectory()) visit(file);
      else hash.update(path.relative(root, file)).update(readFileSync(file));
    }
  }
  visit(path.join(root, 'native/src'));
  for (const name of [
    'native/Cargo.toml',
    'native/Cargo.lock',
    'scripts/build-native.mjs',
    'scripts/native-artifacts.mjs',
  ])
    hash.update(readFileSync(path.join(root, name)));
  return hash.digest('hex');
}
export function verifyArtifacts(keys = Object.keys(targets)) {
  if (!existsSync(path.join(root, 'native/bin'))) {
    throw new Error(
      'Native artifacts are missing. Assemble the four tested CI artifacts before publishing.',
    );
  }
  const actual = readdirSync(path.join(root, 'native/bin')).sort();
  if (JSON.stringify(actual) !== JSON.stringify([...keys].sort())) {
    throw new Error(`Expected native artifact set ${keys.join(', ')}, found ${actual.join(', ')}.`);
  }
  const expectedSource = sourceHash();
  for (const key of keys) {
    if (!targets[key]) throw new Error(`Unsupported native target: ${key}`);
    const directory = path.join(root, 'native/bin', key);
    const metadata = JSON.parse(readFileSync(path.join(directory, 'build.json')));
    const binaryPath = path.join(directory, 'structured-return-native');
    if ((statSync(binaryPath).mode & 0o111) === 0) {
      throw new Error(`Native artifact is not executable: ${key}`);
    }
    const binary = readFileSync(binaryPath);
    if (
      metadata.target !== targets[key] ||
      metadata.version !== version ||
      metadata.rust !== '1.88.0' ||
      metadata.sourceHash !== expectedSource ||
      metadata.sha256 !== sha256(binary)
    ) {
      throw new Error(`Stale or mismatched native artifact: ${key}`);
    }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyArtifacts(process.argv.includes('--host') ? [host] : undefined);
  console.log('Native artifact hashes, targets and versions verified.');
}
