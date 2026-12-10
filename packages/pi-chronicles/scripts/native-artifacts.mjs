import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const host = `${process.platform}-${process.arch}`;
export const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
export const targets = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
  'win32-x64': 'x86_64-pc-windows-msvc',
};
export const binaryName = (key = host) =>
  key.startsWith('win32-') ? 'pi-chronicles.exe' : 'pi-chronicles';
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export function sourceHash() {
  const hash = createHash('sha256');
  const add = (file) => hash.update(path.relative(root, file)).update(readFileSync(file));
  const visit = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      if (statSync(file).isDirectory()) visit(file);
      else add(file);
    }
  };
  visit(path.join(root, 'native/src'));
  for (const file of [
    'native/Cargo.toml',
    'native/Cargo.lock',
    'scripts/build-native.mjs',
    'scripts/native-artifacts.mjs',
  ]) {
    add(path.join(root, file));
  }
  return hash.digest('hex');
}

export function verifyArtifacts(keys = [host]) {
  const digest = sourceHash();
  for (const key of keys) {
    if (!targets[key]) throw new Error(`Unsupported build target ${key}`);
    const directory = path.join(root, 'native/bin', key);
    const executable = path.join(directory, binaryName(key));
    if (!existsSync(executable) || !existsSync(path.join(directory, 'build.json'))) {
      throw new Error(`Missing ${key} native helper. Run npm run build:native on that platform.`);
    }
    const metadata = JSON.parse(readFileSync(path.join(directory, 'build.json'), 'utf8'));
    if (
      metadata.version !== version ||
      metadata.target !== targets[key] ||
      metadata.sourceHash !== digest ||
      metadata.sha256 !== sha256(readFileSync(executable))
    ) {
      throw new Error(`Stale or mismatched ${key} native helper. Rebuild before packaging.`);
    }
    if (!key.startsWith('win32-') && (statSync(executable).mode & 0o111) === 0) {
      throw new Error(`Native helper is not executable: ${key}`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const keys = process.argv.includes('--all')
    ? Object.keys(targets)
    : process.argv.includes('--present')
      ? readdirSync(path.join(root, 'native/bin')).filter((key) => targets[key])
      : [host];
  if (keys.length === 0) throw new Error('No native artifacts were supplied.');
  verifyArtifacts(keys);
  console.log(`Verified native helper source, version, and binary hashes: ${keys.join(', ')}`);
}
