import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-artifacts-'));
  directories.push(directory);
  const root = new URL('../', import.meta.url);
  for (const name of [
    'package.json',
    'native/Cargo.toml',
    'native/Cargo.lock',
    'scripts/build-native.mjs',
    'scripts/native-artifacts.mjs',
  ]) {
    const destination = path.join(directory, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(new URL(name, root), destination);
  }
  fs.cpSync(new URL('native/src', root), path.join(directory, 'native/src'), { recursive: true });
  const setup = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {chmodSync,mkdirSync,writeFileSync} from 'node:fs';
    import {targets,sourceHash,sha256,version} from './scripts/native-artifacts.mjs';
    for(const [key,target] of Object.entries(targets)) {
      const dir='native/bin/'+key; mkdirSync(dir,{recursive:true});
      const binary=Buffer.from(key);writeFileSync(dir+'/structured-return-native',binary);
      chmodSync(dir+'/structured-return-native',0o755);
      writeFileSync(dir+'/build.json',JSON.stringify({target,version,sourceHash:sourceHash(),sha256:sha256(binary),rust:'1.88.0'}));
    }
  `,
    ],
    { cwd: directory, encoding: 'utf8' },
  );
  expect(setup.status, setup.stderr).toBe(0);
  return directory;
}
function verify(directory: string) {
  return spawnSync(process.execPath, ['scripts/native-artifacts.mjs'], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, PATH: '/no-cargo' },
  });
}
it('requires all four source-matched artifacts without Cargo at prepack', () => {
  const directory = fixture();
  expect(verify(directory).status).toBe(0);
  fs.rmSync(path.join(directory, 'native/bin/linux-arm64-musl'), { recursive: true });
  expect(verify(directory).status).not.toBe(0);
});
it('rejects a mode-only change to a non-executable artifact', () => {
  const directory = fixture();
  expect(verify(directory).status).toBe(0);
  fs.chmodSync(path.join(directory, 'native/bin/darwin-x64/structured-return-native'), 0o644);
  const result = verify(directory);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('Native artifact is not executable: darwin-x64');
});
it.each([false, true])('build with source mutation=%s only installs stable inputs', (mutate) => {
  const directory = fixture();
  const key = `${process.platform}-${process.arch}${process.platform === 'linux' ? '-musl' : ''}`;
  const installed = path.join(directory, 'native/bin', key);
  const previousBinary = fs.readFileSync(path.join(installed, 'structured-return-native'));
  const previousMetadata = fs.readFileSync(path.join(installed, 'build.json'));
  const source = fs.readFileSync(path.join(directory, 'native/src/main.rs'));
  const cargo = path.join(directory, 'fake-cargo/cargo');
  fs.mkdirSync(path.dirname(cargo));
  fs.writeFileSync(
    cargo,
    `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const target = process.argv[process.argv.indexOf('--target') + 1];
const source = path.join(path.dirname(process.argv[process.argv.indexOf('--manifest-path') + 1]), 'src/main.rs');
const output = path.join(process.env.CARGO_TARGET_DIR, target, 'release/structured-return-native');
fs.mkdirSync(path.dirname(output), {recursive: true});
fs.copyFileSync(source, output);
if (${mutate}) fs.appendFileSync(source, '\\n// changed during compilation\\n');
`,
    { mode: 0o755 },
  );
  const result = spawnSync(process.execPath, ['scripts/build-native.mjs'], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, PATH: path.dirname(cargo) },
  });
  if (mutate) {
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Native sources changed during build');
    expect(fs.readFileSync(path.join(installed, 'structured-return-native'))).toEqual(
      previousBinary,
    );
    expect(fs.readFileSync(path.join(installed, 'build.json'))).toEqual(previousMetadata);
    expect(verify(directory).status).not.toBe(0);
  } else {
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(installed, 'structured-return-native'))).toEqual(source);
    expect(fs.statSync(path.join(installed, 'structured-return-native')).mode & 0o111).not.toBe(0);
    expect(verify(directory).status).toBe(0);
  }
});
it.each(['source', 'binary', 'version', 'target'])(
  'refuses %s drift in a complete artifact set',
  (kind) => {
    const directory = fixture();
    const native = path.join(directory, 'native/bin/darwin-x64');
    if (kind === 'source')
      fs.appendFileSync(path.join(directory, 'native/src/main.rs'), '\n// changed\n');
    else if (kind === 'binary')
      fs.appendFileSync(path.join(native, 'structured-return-native'), 'tampered');
    else {
      const metadata = JSON.parse(fs.readFileSync(path.join(native, 'build.json'), 'utf8'));
      metadata[kind] = 'wrong';
      fs.writeFileSync(path.join(native, 'build.json'), JSON.stringify(metadata));
    }
    const result = verify(directory);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Stale or mismatched native artifact');
  },
);
it('build rejects a removed Cargo lockfile release marker before invoking Cargo', () => {
  const directory = fixture();
  const lock = path.join(directory, 'native/Cargo.lock');
  fs.writeFileSync(lock, fs.readFileSync(lock, 'utf8').replace(' # x-release-please-version', ''));
  const result = spawnSync(process.execPath, ['scripts/build-native.mjs'], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, PATH: '/no-cargo' },
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('x-release-please-version marker');
});
it('build rejects Cargo/npm version drift before invoking Cargo', () => {
  const directory = fixture();
  const metadata = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  metadata.version = '99.0.0';
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify(metadata));
  const result = spawnSync(process.execPath, ['scripts/build-native.mjs'], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, PATH: '/no-cargo' },
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain('must match package.json');
});
