import { Buffer } from 'node:buffer';
import process from 'node:process';
import { createHash } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
export const binaryName = 'pi-junction-coordinator';
export const nativeTargets = {
  'aarch64-apple-darwin': { directory: 'darwin-arm64', format: 'macho', machine: 0x0100000c },
  'x86_64-apple-darwin': { directory: 'darwin-x64', format: 'macho', machine: 0x01000007 },
  'aarch64-unknown-linux-gnu': { directory: 'linux-arm64', format: 'elf', machine: 183 },
  'x86_64-unknown-linux-gnu': { directory: 'linux-x64', format: 'elf', machine: 62 },
};

export const releaseTargets = ['aarch64-apple-darwin', 'x86_64-apple-darwin'];

export async function packageVersion() {
  const version = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')).version;
  const manifest = await readFile(join(packageRoot, 'native/Cargo.toml'), 'utf8');
  const lock = await readFile(join(packageRoot, 'native/Cargo.lock'), 'utf8');
  if (
    !manifest.includes(`version = "${version}"`) ||
    !lock.includes(`name = "${binaryName}"\nversion = "${version}"`)
  ) {
    throw new Error('npm, Cargo.toml and Cargo.lock versions must agree.');
  }
  return version;
}

export function hostTarget() {
  const directory = `${process.platform}-${process.arch}`;
  return Object.keys(nativeTargets).find((key) => nativeTargets[key].directory === directory);
}

export function validateBinary(bytes, target) {
  const expected = nativeTargets[target];
  if (!expected) throw new Error(`Unsupported Rust target: ${target}`);
  const valid =
    expected.format === 'macho'
      ? bytes.length >= 32 &&
        bytes.readUInt32LE(0) === 0xfeedfacf &&
        bytes.readUInt32LE(4) === expected.machine
      : bytes.length >= 64 &&
        bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) &&
        bytes[4] === 2 &&
        bytes[5] === 1 &&
        bytes.readUInt16LE(18) === expected.machine;
  if (!valid) throw new Error(`Binary is not a ${expected.directory} executable`);
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function inventoryDigest(lock) {
  // Cargo-generated lockfiles use one-line strings for these identity fields.
  // Reject unsupported forms rather than silently dropping an external component.
  const packages = lock.split(/^\[\[package\]\]\s*$/m).slice(1);
  if (!packages.length) throw new Error('Cargo.lock has no package inventory.');
  const entries = packages.flatMap((block) => {
    const field = (key) => {
      const lines = block.split('\n').filter((line) => line.startsWith(`${key} =`));
      if (!lines.length) return undefined;
      const match = lines[0].match(new RegExp(`^${key} = ("[^"\\\\]*")(?:\\s+#.*)?$`));
      if (lines.length !== 1 || !match) {
        throw new Error(`Unsupported Cargo.lock ${key} field.`);
      }
      return JSON.parse(match[1]);
    };
    const name = field('name');
    const version = field('version');
    const source = field('source');
    if (!name || !version) throw new Error('Cargo.lock package has no identity.');
    if (!source) {
      if (name !== binaryName) throw new Error(`Unreviewed local dependency: ${name}`);
      return [];
    }
    const checksum = field('checksum');
    if (
      source !== 'registry+https://github.com/rust-lang/crates.io-index' ||
      !/^[a-f0-9]{64}$/.test(checksum ?? '')
    ) {
      throw new Error(`Unreviewed dependency source or checksum: ${name}`);
    }
    return [`${name}\t${version}\t${source}\t${checksum}\n`];
  });
  return sha256(entries.sort().join(''));
}

export async function noticeMetadata() {
  const bytes = await readFile(join(packageRoot, 'THIRD_PARTY_LICENSES.txt'));
  const text = bytes.toString('utf8');
  const rustc = text.match(/^Rust release: (.+)$/m)?.[1];
  if (!rustc) throw new Error('Native notices have no Rust compiler provenance.');
  const digest = inventoryDigest(await readFile(join(packageRoot, 'native/Cargo.lock'), 'utf8'));
  if (!text.includes(`Locked third-party inventory SHA-256: ${digest}\n`)) {
    throw new Error(
      'Native notices are stale for locked third-party inventory. Regenerate attribution.',
    );
  }
  return { rustc, noticesSha256: sha256(bytes) };
}

export async function sourceDigest() {
  const paths = ['Cargo.toml', 'Cargo.lock'];
  const walk = async (directory) => {
    for (const entry of await readdir(join(packageRoot, 'native', directory), {
      withFileTypes: true,
    })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) paths.push(path);
    }
  };
  await walk('src');
  const hash = createHash('sha256');
  for (const path of paths.sort()) {
    hash.update(path);
    hash.update('\0');
    hash.update(await readFile(join(packageRoot, 'native', path)));
    hash.update('\0');
  }
  for (const script of ['build-native.mjs', 'native-package.mjs', 'verify-native.mjs']) {
    hash.update(script).update(await readFile(join(packageRoot, 'scripts', script)));
  }
  return hash.digest('hex');
}

export async function verifyTarget(target, expectedSourceDigest) {
  const selected = nativeTargets[target];
  if (!selected) throw new Error(`Unsupported Rust target: ${target}`);
  const directory = join(packageRoot, 'native', 'bin', selected.directory);
  const file = join(directory, binaryName);
  const version = await packageVersion();
  const [bytes, info, metadataText, notices] = await Promise.all([
    readFile(file),
    stat(file),
    readFile(join(directory, 'metadata.json'), 'utf8'),
    noticeMetadata(),
  ]);
  validateBinary(bytes, target);
  if ((info.mode & 0o111) === 0) throw new Error(`Binary is not executable: ${file}`);
  const metadata = JSON.parse(metadataText);
  if (
    metadata.target !== target ||
    metadata.sha256 !== sha256(bytes) ||
    metadata.sourceDigest !== expectedSourceDigest ||
    metadata.packageVersion !== version ||
    metadata.rustc !== notices.rustc ||
    metadata.noticesSha256 !== notices.noticesSha256 ||
    (target.endsWith('-apple-darwin') && metadata.macosDeploymentTarget !== '13.0')
  ) {
    throw new Error(`Native binary is stale or has an invalid checksum: ${selected.directory}`);
  }
  return selected.directory;
}
