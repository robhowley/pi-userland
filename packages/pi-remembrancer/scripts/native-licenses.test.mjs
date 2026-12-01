import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import {
  checkToolchain,
  crateNotices,
  generateNotices,
  lockedCrates,
  noticeFiles,
  rustCommit,
  verifyNotices,
} from './native-licenses.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
function fixture(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'remembrancer-licenses-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('toolchain release and commit must both match, including explicit-target builds', () => {
  const version = `release: 1.94.0\ncommit-hash: ${rustCommit}\n`;
  checkToolchain(version);
  assert.throws(() => checkToolchain(version.replace('1.94.0', '1.100.1')), /require Rust/);
  assert.throws(() => checkToolchain(version.replace(rustCommit, 'wrong')), /commit/);
  const build = readFileSync(new URL('./build-native.mjs', import.meta.url), 'utf8');
  assert.ok(build.indexOf('checkToolchain(version)') < build.indexOf('if (!target)'));
});

test('shared CI builds retain both native compiler pins with Remembrancer as default', () => {
  const workflow = readFileSync(
    new URL('../../../.github/workflows/ci.yml', import.meta.url),
    'utf8',
  );
  for (const name of ['package-checks', 'package-tests']) {
    const job = workflow.match(
      new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:|$(?![\\s\\S]))`, 'm'),
    )?.[1];
    assert.ok(job, `Missing job ${name}`);
    assert.match(job, /rust-toolchain@1\.88\.0\n\s+with:\n\s+targets: x86_64-unknown-linux-musl/);
    assert.match(job, /rust-toolchain@1\.94\.0\n\s+with:\n\s+components: rust-docs/);
    assert.ok(job.indexOf('rust-toolchain@1.94.0') > job.indexOf('rust-toolchain@1.88.0'));
    assert.ok(
      job.indexOf('rust-toolchain@1.94.0') <
        job.indexOf("pnpm -r --filter './packages/*' --if-present build"),
    );
  }
});

test('notice mapping retains recursive, extra Unicode, copyright and custom license files', (t) => {
  const directory = fixture(t);
  mkdirSync(path.join(directory, 'nested'));
  for (const file of [
    'LICENSE-MIT',
    'LICENSE-UNICODE',
    'COPYRIGHT',
    'NOTICE',
    'nested/COPYING',
    'terms.txt',
  ])
    writeFileSync(path.join(directory, file), `exact ${file}\n`);
  const notices = crateNotices({
    name: 'example',
    version: '1',
    manifest_path: path.join(directory, 'Cargo.toml'),
    license_file: 'terms.txt',
  });
  assert.equal(notices.length, 6);
  for (const { file, text } of notices) assert.equal(text, `exact ${file}\n`);
});

test('missing, empty and unknown-version license coverage fails closed', (t) => {
  const directory = fixture(t);
  const crate = {
    name: 'napi',
    version: 'unknown',
    manifest_path: path.join(directory, 'Cargo.toml'),
  };
  assert.throws(() => crateNotices(crate), /Missing license/);
  writeFileSync(path.join(directory, 'LICENSE'), '');
  assert.throws(() => crateNotices(crate), /Missing license/);
});

test('napi repository license fallback is limited to the exact published VCS commit', (t) => {
  const directory = fixture(t);
  const crate = {
    name: 'napi-sys',
    version: '3.4.1',
    manifest_path: path.join(directory, 'Cargo.toml'),
  };
  writeFileSync(
    path.join(directory, '.cargo_vcs_info.json'),
    JSON.stringify({ git: { sha1: 'wrong' } }),
  );
  assert.throws(() => crateNotices(crate), /source commit/);
  writeFileSync(
    path.join(directory, '.cargo_vcs_info.json'),
    JSON.stringify({ git: { sha1: 'd9cb526c15e63ba30e06b4d169068c9854180595' } }),
  );
  assert.match(crateNotices(crate)[0].text, /Copyright \(c\) 2018 GitHub/);
});

test('metadata must cover every locked dependency, not only the host target', (t) => {
  const directory = fixture(t);
  mkdirSync(path.join(directory, 'native/session-reader'), { recursive: true });
  cpSync(
    path.join(root, 'native/session-reader/Cargo.lock'),
    path.join(directory, 'native/session-reader/Cargo.lock'),
  );
  assert.equal(
    lockedCrates(readFileSync(path.join(directory, 'native/session-reader/Cargo.lock'), 'utf8'))
      .length,
    46,
  );
  assert.throws(
    () =>
      generateNotices(
        directory,
        { packages: [] },
        '',
        `release: 1.94.0\ncommit-hash: ${rustCommit}`,
      ),
    /entire lockfile/,
  );
});

test('generator rejects a standard-library report from a different toolchain', (t) => {
  const directory = fixture(t);
  mkdirSync(path.join(directory, 'native/session-reader'), { recursive: true });
  mkdirSync(path.join(directory, 'share/doc/rust'), { recursive: true });
  writeFileSync(
    path.join(directory, 'native/session-reader/Cargo.lock'),
    `[[package]]\nname = "sample"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${'a'.repeat(64)}"\n`,
  );
  writeFileSync(path.join(directory, 'LICENSE'), 'MIT text');
  writeFileSync(path.join(directory, 'share/doc/rust/COPYRIGHT-library.html'), 'other release');
  const packages = [
    {
      name: 'sample',
      version: '1.0.0',
      source: 'registry',
      manifest_path: path.join(directory, 'Cargo.toml'),
    },
  ];
  assert.throws(
    () =>
      generateNotices(
        directory,
        { packages },
        directory,
        `release: 1.94.0\ncommit-hash: ${rustCommit}`,
      ),
    /Unexpected standard library report/,
  );
});

test('generated build output verifies without Rust/cache and covers sha2-asm and Unicode', (t) => {
  const directory = fixture(t);
  mkdirSync(path.join(directory, 'native/session-reader'), { recursive: true });
  for (const file of [...noticeFiles, 'session-reader/Cargo.lock'])
    cpSync(path.join(root, 'native', file), path.join(directory, 'native', file));
  verifyNotices(directory);
  const text = readFileSync(path.join(directory, 'native/THIRD_PARTY_LICENSES.txt'), 'utf8');
  for (const { name, version } of lockedCrates(
    readFileSync(path.join(directory, 'native/session-reader/Cargo.lock'), 'utf8'),
  ))
    assert.ok(text.includes(`\n${name} ${version}\n`));
  assert.match(text, /LICENSE-UNICODE/);
  assert.match(text, /sha2-asm 0.6.4/);
  assert.match(text, /2020 Emmanuel Gil Peyrot/);
  assert.match(text, /2014 Project Nayuki/);
  assert.match(text, /public domain by Jeffrey Walton/);
  assert.match(
    readFileSync(path.join(directory, 'native/RUST_LIBRARY_LICENSES.html'), 'utf8'),
    /Unicode-3.0.txt/,
  );
  const file = path.join(directory, 'native/licenses.json');
  const original = readFileSync(file, 'utf8');
  const provenance = JSON.parse(original);
  provenance.rustCommit = 'wrong';
  writeFileSync(file, JSON.stringify(provenance));
  assert.throws(() => verifyNotices(directory));
  provenance.rustCommit = rustCommit;
  provenance.crates.pop();
  writeFileSync(file, JSON.stringify(provenance));
  assert.throws(() => verifyNotices(directory), /coverage/);
  writeFileSync(file, original);
  writeFileSync(
    path.join(directory, 'native/THIRD_PARTY_LICENSES.txt'),
    'not empty, but incomplete',
  );
  assert.throws(() => verifyNotices(directory), /digest/);
});
