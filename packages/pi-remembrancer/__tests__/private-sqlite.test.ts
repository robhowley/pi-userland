import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { openPrivateSqlite } from '../extensions/remembrancer/private-sqlite.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'private-sqlite-'));
  dirs.push(dir);
  return dir;
}

// Observe real filesystem calls in a fresh process without replacing SQLite.
function run(path: string, script: string) {
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import fs from 'node:fs';
       import { syncBuiltinESMExports } from 'node:module';
       import assert from 'node:assert/strict';
       import { openPrivateSqlite } from ${JSON.stringify(new URL('../extensions/remembrancer/private-sqlite.mjs', import.meta.url).href)};
       const path = process.argv[1];
       ${script}`,
      path,
    ],
    { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } },
  );
  // Fixture-only errors, no user files or database paths are passed to the child.
  expect(result.status, result.stderr).toBe(0);
}

it.each(['index.sqlite', 'index.sqlite.lock', 'index.sqlite.worker-lock'])(
  'skips chmod on an exact0600 %s without changing inode, contents or ctime',
  (name) => {
    const path = join(directory(), name);
    const db = openPrivateSqlite(path);
    db.exec("CREATE TABLE evidence (value TEXT); INSERT INTO evidence VALUES ('kept')");
    db.close();
    const before = statSync(path, { bigint: true });
    const contents = readFileSync(path);
    run(
      path,
      `fs.chmodSync = () => { throw new Error('redundant chmod'); };
       syncBuiltinESMExports();
       // Make a ctime mutation observable even on coarser timestamp filesystems.
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
       const db = openPrivateSqlite(path);
       assert.equal(db.prepare('SELECT value FROM evidence').get().value, 'kept');
       db.close();`,
    );
    const after = statSync(path, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.ctimeNs).toBe(before.ctimeNs);
    expect(readFileSync(path)).toEqual(contents);
  },
);

it.each([0o644, 0o1600, 0o2600, 0o4600, 0o7600])('repairs mode %s to exact0600', (mode) => {
  const path = join(directory(), 'index.sqlite');
  openPrivateSqlite(path).close();
  chmodSync(path, mode);
  expect(statSync(path).mode & 0o7777).toBe(mode);
  run(
    path,
    `const chmod = fs.chmodSync;
       let calls = 0;
       fs.chmodSync = (...args) => { calls++; return chmod(...args); };
       syncBuiltinESMExports();
       openPrivateSqlite(path).close();
       assert.equal(calls, 1);`,
  );
  expect(statSync(path).mode & 0o7777).toBe(0o600);
});

it.each([0o600, 0o644])("preserves another connection's POSIX lock with mode %s", (mode) => {
  const path = join(directory(), 'index.sqlite.lock');
  const owner = openPrivateSqlite(path);
  const probe = () =>
    run(
      path,
      `const { DatabaseSync } = await import('node:sqlite');
       const db = new DatabaseSync(path);
       assert.throws(() => db.exec('BEGIN IMMEDIATE'), error => error.errcode === 5);
       db.close();`,
    );
  try {
    owner.exec('BEGIN IMMEDIATE');
    chmodSync(path, mode);
    probe();
    openPrivateSqlite(path).close();
    probe();
    expect(statSync(path).mode & 0o7777).toBe(0o600);
  } finally {
    owner.close();
  }
});

it('creates private files and leaves memory databases independent of filesystem operations', () => {
  const path = join(directory(), 'new.sqlite');
  openPrivateSqlite(path).close();
  expect(statSync(path).mode & 0o7777).toBe(0o600);
  run(
    path,
    `for (const name of ['openSync', 'closeSync', 'statSync', 'chmodSync']) {
       fs[name] = () => { throw new Error('unexpected filesystem call'); };
     }
     syncBuiltinESMExports();
     const db = openPrivateSqlite(':memory:');
     db.exec('CREATE TABLE evidence (value TEXT)');
     db.close();`,
  );
});

it('propagates creation, stat and chmod failures', () => {
  const path = join(directory(), 'index.sqlite');
  expect(() => openPrivateSqlite(join(path, 'missing.sqlite'))).toThrow(
    expect.objectContaining({ code: 'ENOENT' }),
  );
  openPrivateSqlite(path).close();
  for (const operation of ['statSync', 'chmodSync']) {
    chmodSync(path, 0o644);
    run(
      path,
      `const failure = new Error('filesystem failure');
       fs[${JSON.stringify(operation)}] = () => { throw failure; };
       syncBuiltinESMExports();
       assert.throws(() => openPrivateSqlite(path), error => error === failure);`,
    );
  }
});
