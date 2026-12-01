import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const rustRelease = '1.94.0';
export const rustCommit = '4a4ef493e3a1488c6e321570238084b38948f6db';
// COPYRIGHT-library.html shipped by rust-docs for the pinned release.
export const rustLibrarySha256 = 'af70aaabed1b73e872f14f9130db37e09f3f4d73a5f7c598b9173697a5d2729f';
const rustLicenseTextsSha256 = 'b065d773d4516737687427122a1f363a39b8e5d3dd1326dd9154aa966365ff1d';
export const noticeFiles = [
  'THIRD_PARTY_LICENSES.txt',
  'RUST_LIBRARY_LICENSES.html',
  'licenses.json',
];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function checkToolchain(version) {
  assert.equal(
    /^release: (.+)$/m.exec(version)?.[1],
    rustRelease,
    'Native builds require Rust 1.94.0',
  );
  assert.equal(
    /^commit-hash: (.+)$/m.exec(version)?.[1],
    rustCommit,
    'Unexpected Rust toolchain commit',
  );
}

export function lockedCrates(lock) {
  return lock
    .split('[[package]]')
    .slice(1)
    .filter((entry) => /^source = /m.test(entry))
    .map((entry) => {
      const field = (name) => new RegExp(`^${name} = "([^"]+)"`, 'm').exec(entry)?.[1];
      assert.equal(
        field('source'),
        'registry+https://github.com/rust-lang/crates.io-index',
        'Unsupported crate source',
      );
      assert.match(field('checksum') || '', /^[a-f0-9]{64}$/);
      return { name: field('name'), version: field('version'), checksum: field('checksum') };
    })
    .sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
}

// These five crate archives omit the repository-level LICENSE. Keep its exact
// upstream text locally, with a version and VCS-commit allowlist (no network fallback).
const napiVersions = {
  napi: '3.16.3',
  'napi-build': '2.7.0',
  'napi-derive': '3.7.2',
  'napi-derive-backend': '8.0.0',
  'napi-sys': '3.4.1',
};
export function crateNotices(crate) {
  const directory = path.dirname(crate.manifest_path);
  const files = [];
  function visit(relative = '') {
    for (const entry of readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      const name = path.join(relative, entry.name);
      if (entry.isDirectory()) visit(name);
      else if (
        entry.isFile() &&
        /^(licen[cs]e|copyright|notice|copying|unlicense)([._-]|$)/i.test(entry.name)
      )
        files.push(name);
    }
  }
  visit();
  if (crate.license_file && !files.includes(crate.license_file)) files.push(crate.license_file);
  const notices = files
    .sort()
    .map((file) => ({ file, text: readFileSync(path.join(directory, file), 'utf8') }));
  // Assembly implementations carry additional authors' permission notices in
  // their leading comments, not in the crate-level LICENSE.
  if (crate.name === 'sha2-asm') {
    for (const file of readdirSync(path.join(directory, 'src'))
      .filter((file) => file.endsWith('.S'))
      .sort()) {
      const header = /^\/\*[\s\S]*?\*\//.exec(
        readFileSync(path.join(directory, 'src', file), 'utf8'),
      )?.[0];
      assert.ok(header, `Missing assembly attribution: ${file}`);
      notices.push({ file: `src/${file}`, text: header });
    }
  }
  if (!notices.length && napiVersions[crate.name] === crate.version) {
    const vcs = JSON.parse(readFileSync(path.join(directory, '.cargo_vcs_info.json'), 'utf8'));
    const commit =
      crate.name === 'napi-sys'
        ? 'd9cb526c15e63ba30e06b4d169068c9854180595'
        : '7c3a64925749715400e29d51c36395a9d4ed3783';
    assert.equal(vcs.git.sha1, commit, 'Unexpected napi source commit');
    notices.push({
      file: `https://github.com/napi-rs/napi-rs/blob/${commit}/LICENSE`,
      text: readFileSync(new URL('../native/licenses/napi-rs-LICENSE', import.meta.url), 'utf8'),
    });
  }
  assert.ok(
    notices.length && notices.every((notice) => notice.text.trim()),
    `Missing license text for ${crate.name}@${crate.version}`,
  );
  return notices;
}

export function generateNotices(directory, metadata, sysroot, version) {
  checkToolchain(version);
  const native = path.join(directory, 'native');
  const lock = readFileSync(path.join(native, 'session-reader/Cargo.lock'));
  const crates = lockedCrates(lock.toString());
  const external = metadata.packages.filter((crate) => crate.source);
  assert.deepEqual(
    external.map((crate) => `${crate.name}@${crate.version}`).sort(),
    crates.map((crate) => `${crate.name}@${crate.version}`).sort(),
    'Cargo metadata does not cover the entire lockfile',
  );
  const thirdParty = crates
    .map((locked) => {
      const crate = external.find(
        (crate) => crate.name === locked.name && crate.version === locked.version,
      );
      return (
        `========================================================================\n${crate.name} ${crate.version}\nDeclared license: ${crate.license}\nSource: ${crate.repository}\n\n` +
        crateNotices(crate)
          .map(({ file, text }) => `--- ${file} ---\n${text}\n`)
          .join('\n')
      );
    })
    .join('\n');
  const standardLibrary = readFileSync(path.join(sysroot, 'share/doc/rust/COPYRIGHT-library.html'));
  assert.equal(
    sha256(standardLibrary),
    rustLibrarySha256,
    'Unexpected standard library report; install rust-docs for Rust 1.94.0',
  );
  // The report's in-tree entries name licenses without reproducing their terms.
  // Include every accompanying toolchain license, without choosing alternatives.
  const licenseDirectory = path.join(sysroot, 'share/doc/rust/licenses');
  const escape = (text) =>
    text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const licenseHash = createHash('sha256');
  const terms = readdirSync(licenseDirectory)
    .sort()
    .map((file) => {
      const bytes = readFileSync(path.join(licenseDirectory, file));
      licenseHash.update(`${file}\0`);
      licenseHash.update(bytes);
      return `<h2>${escape(file)}</h2><pre>${escape(bytes.toString())}</pre>`;
    })
    .join('\n');
  assert.equal(
    licenseHash.digest('hex'),
    rustLicenseTextsSha256,
    'Incomplete or unexpected Rust license texts',
  );
  assert.ok(terms.includes('Unicode-3.0.txt'), 'Missing Rust Unicode terms');
  const rustNotices = standardLibrary
    .toString()
    .replace('</body>', `<h1>Accompanying Rust license texts</h1>\n${terms}\n</body>`);
  const reports = {
    'THIRD_PARTY_LICENSES.txt': Buffer.from(thirdParty),
    'RUST_LIBRARY_LICENSES.html': Buffer.from(rustNotices),
  };
  for (const [file, bytes] of Object.entries(reports))
    writeFileSync(path.join(native, file), bytes);
  const provenance = {
    schemaVersion: 1,
    rustRelease,
    rustCommit,
    rustReportSha256: rustLibrarySha256,
    lockSha256: sha256(lock),
    crates,
    reports: Object.fromEntries(
      Object.entries(reports).map(([file, bytes]) => [file, sha256(bytes)]),
    ),
  };
  writeFileSync(path.join(native, 'licenses.json'), `${JSON.stringify(provenance, null, 2)}\n`);
  return sha256(readFileSync(path.join(native, 'licenses.json')));
}

// Publication verifies transported build output without needing Rust or its cache.
export function verifyNotices(directory) {
  const native = path.join(directory, 'native');
  const bytes = readFileSync(path.join(native, 'licenses.json'));
  const provenance = JSON.parse(bytes);
  assert.equal(provenance.schemaVersion, 1);
  assert.equal(provenance.rustRelease, rustRelease);
  assert.equal(provenance.rustCommit, rustCommit);
  assert.equal(provenance.rustReportSha256, rustLibrarySha256);
  const lock = readFileSync(path.join(native, 'session-reader/Cargo.lock'));
  assert.equal(provenance.lockSha256, sha256(lock), 'License lockfile digest mismatch');
  assert.deepEqual(
    provenance.crates,
    lockedCrates(lock.toString()),
    'License crate coverage mismatch',
  );
  for (const file of noticeFiles.slice(0, 2)) {
    assert.equal(
      sha256(readFileSync(path.join(native, file))),
      provenance.reports[file],
      `License report digest mismatch: ${file}`,
    );
  }
  return sha256(bytes);
}
