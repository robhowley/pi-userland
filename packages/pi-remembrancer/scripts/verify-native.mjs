import assert from 'node:assert/strict';
import { verifyNotices } from './native-licenses.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const packageDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const bundledPlatforms = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];

export function sourceDigest(directory = packageDirectory) {
  const files = [
    'native/session-reader/Cargo.toml',
    'native/session-reader/Cargo.lock',
    'native/session-reader/build.rs',
    'native/licenses/napi-rs-LICENSE',
    'scripts/build-native.mjs',
    'scripts/verify-native.mjs',
    'scripts/native-licenses.mjs',
  ];
  function visit(relative) {
    for (const entry of readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      const name = `${relative}/${entry.name}`;
      if (entry.isDirectory()) visit(name);
      else if (entry.isFile()) files.push(name);
      else throw new Error(`Unexpected non-regular native source: ${name}`);
    }
  }
  visit('native/session-reader/src');
  const hash = createHash('sha256');
  for (const name of files.sort()) {
    const bytes = readFileSync(path.join(directory, name));
    hash.update(`${name}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return hash.digest('hex');
}

export function verifyNative(platforms, directory = packageDirectory) {
  const licensesSha256 = verifyNotices(directory);
  const source = sourceDigest(directory);
  for (const platform of platforms) {
    const manifest = JSON.parse(
      readFileSync(path.join(directory, 'native', platform, 'build.json'), 'utf8'),
    );
    assert.equal(manifest.schemaVersion, 1, 'Unknown native build manifest');
    assert.equal(manifest.napiVersion, 9, 'Unexpected Node-API version');
    const entry = manifest.builds[platform];
    assert.ok(entry, `Missing ${platform} native build; run npm run build:native`);
    assert.equal(entry.file, `native/${platform}/session-reader.node`);
    assert.equal(entry.licensesSha256, licensesSha256, `${platform} license provenance mismatch`);
    assert.equal(
      entry.sourceSha256,
      source,
      `${platform} binary is stale; rebuild after source or recipe edits`,
    );
    const binary = readFileSync(path.join(directory, entry.file));
    assert.equal(
      createHash('sha256').update(binary).digest('hex'),
      entry.sha256,
      `${platform} native binary does not match its build manifest`,
    );
  }

  const host = `${process.platform}-${process.arch}`;
  if (platforms.includes(host)) {
    const require = createRequire(import.meta.url);
    const addon = require(path.join(directory, 'native', host, 'session-reader.node'));
    assert.equal(typeof addon.readSession, 'function', 'Missing native readSession export');
    const temporary = mkdtempSync(path.join(tmpdir(), 'remembrancer-native-smoke-'));
    try {
      const file = path.join(temporary, 'session.jsonl');
      writeFileSync(
        file,
        '{"type":"session","id":"native-build-smoke","cwd":"/tmp"}\n' +
          '{"type":"message","id":"one","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"hello"}]}}\n',
      );
      const result = JSON.parse(
        addon.readSession(
          JSON.stringify({
            file,
            resolvedFile: file,
            limits: {
              recordBytes: 32 * 1024 * 1024,
              sourceBytes: 8 * 1024 * 1024,
              sourceTextBytes: 4 * 1024 * 1024,
              sourceEntries: 20000,
              sourceBranches: 512,
              sourceBranchEntries: 100000,
            },
          }),
        ),
      );
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.tree.sessionId, 'native-build-smoke');
      assert.equal(result.tree.entries.length, 1);
      assert.equal(result.tree.entries[0][0], 'one');
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  console.log(
    `Verified native reader: ${platforms.join(', ')}${platforms.includes(host) ? ' (host smoke passed)' : ''}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.slice(2).some((arg) => arg !== '--all'))
      throw new Error('Usage: node scripts/verify-native.mjs [--all]');
    verifyNative(
      process.argv.includes('--all') && process.env.REMEMBRANCER_PACK_HOST_ONLY !== '1'
        ? bundledPlatforms
        : [`${process.platform}-${process.arch}`],
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
