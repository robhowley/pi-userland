// node scripts/build-service.mjs && node --test --test-reporter=dot __tests__/knowledge-daemon.test.mjs
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { hash } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { createPersistentIndex, openPersistentReader } from 'okf-search-native';
import { DaemonClient, daemonSocket } from '../dist/extensions/chronicles/daemon-client.js';
import { verifyArtifacts } from '../scripts/native-artifacts.mjs';

const daemonScript = fileURLToPath(new URL('../scripts/daemon.mjs', import.meta.url));
const markdown = (term) => `---\ntype: decision\n---\n# ${term}\n${term}\n`;

async function waitFor(probe) {
  for (let i = 0; i < 100; i++) {
    const result = await probe();
    if (result) return result;
    await delay(30);
  }
  assert.fail('background publication did not converge');
}

async function fileHashes(directory) {
  const rows = [];
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    rows.push([file, hash('sha256', await readFile(file), 'hex')]);
  }
  return rows.sort();
}

test(
  'daemon cuts over automatically, ingests exact changes and watches external edits',
  { timeout: 35_000 },
  async () => {
    verifyArtifacts();
    const temp = await mkdtemp(join(tmpdir(), 'chronicles-curated-daemon-'));
    const indexDir = join(temp, 'index');
    const fixture = { name: 'fixture', path: join(temp, 'notes') };
    const bundles = [fixture];
    const legacy = join(indexDir, 'okf', 'okf-live', 'previous-selection');
    const key = hash('sha256', JSON.stringify([[fixture.name, fixture.path]]), 'hex');
    const indexPath = join(indexDir, 'okf', 'okf-single-v1', key);
    const client = new DaemonClient({ indexDir, autoStart: false, timeoutMs: 5000 });
    const search = (query, selected = bundles, registeredBundles = bundles, options) =>
      client.request('knowledge_search', { bundles: selected, registeredBundles, query, options });
    const refresh = () =>
      client.request('knowledge_refresh', { bundles, registeredBundles: bundles });
    const changed = (path) =>
      client.request('knowledge_changed', { registeredBundles: bundles, bundle: fixture, path });
    let stop;
    async function launch(...nodeArgs) {
      const env = { ...process.env };
      delete env.PI_CHRONICLES_BIN;
      const child = spawn(process.execPath, [...nodeArgs, daemonScript, '--index-dir', indexDir], {
        env,
        stdio: 'inherit',
      });
      const exited = once(child, 'exit');
      stop = async (signal) => {
        if (signal) child.kill(signal);
        await exited;
      };
      await waitFor(async () => {
        try {
          assert.equal((await client.request('ping')).pid, child.pid);
          return true;
        } catch (error) {
          if (!['ENOENT', 'ECONNREFUSED'].includes(error.code) || child.exitCode !== null)
            throw error;
          return false;
        }
      });
      return child.pid;
    }
    try {
      await mkdir(join(indexDir, 'okf', 'okf-live'), { recursive: true });
      const old = await createPersistentIndex(legacy);
      await old.applyBatch([
        { type: 'upsert', input: { path: 'bundle-0/old.md', markdown: markdown('legacyonly') } },
      ]);
      await old.close();
      const originalLegacy = await fileHashes(legacy);
      await mkdir(fixture.path);
      const note = join(fixture.path, 'note.md');
      const removed = join(fixture.path, 'removed.md');
      const broken = join(fixture.path, 'broken.md');
      await writeFile(note, markdown('velvetmango'));
      await writeFile(removed, markdown('coralpanda'));
      await writeFile(broken, Buffer.from([0xff]));
      const firstPid = await launch();
      const firstSearch = await search('velvetmango');
      assert.equal(firstSearch.freshness, 'unready');
      assert.equal(firstSearch.partial, true);
      assert.deepEqual(firstSearch.hits, []);
      const incompleteInitial = await refresh();
      assert.equal(incompleteInitial.freshness, 'unready');
      assert.ok(incompleteInitial.warnings.some((warning) => warning.includes('broken.md')));
      await stop('SIGKILL');
      await rm(broken);
      assert.notEqual(await launch(), firstPid);
      assert.deepEqual(await client.request('knowledge_register', { registeredBundles: bundles }), {
        registered: true,
      });
      await waitFor(async () => (await search('velvetmango')).hits.length === 1);
      assert.equal((await search('legacyonly')).hits.length, 0);

      // Exact change notification joins the latest bytes, not an action or supplied Markdown.
      await writeFile(note, markdown('exactwriter'));
      assert.deepEqual(await changed('note.md'), { partial: false, warnings: [] });
      assert.equal((await search('exactwriter')).hits.length, 1);
      assert.equal((await search('velvetmango')).hits.length, 0);
      const exact = join(fixture.path, 'exact.md');
      await writeFile(exact, markdown('exactcreate'));
      assert.equal((await changed('exact.md')).partial, false);
      assert.equal((await search('exactcreate')).hits.length, 1);
      await rm(exact);
      assert.equal((await changed('exact.md')).partial, false);
      assert.equal((await search('exactcreate')).hits.length, 0);

      // Same inode, size, and mtime. The source has changed nonetheless.
      const time = 1_760_000_000;
      await utimes(note, time, time);
      const before = await stat(note, { bigint: true });
      await writeFile(note, markdown('cobaltquill'));
      await utimes(note, time, time);
      const after = await stat(note, { bigint: true });
      assert.deepEqual(
        [after.ino, after.size, after.mtimeNs],
        [before.ino, before.size, before.mtimeNs],
      );
      const moved = join(fixture.path, 'moved.md');
      await rename(note, moved);
      await writeFile(join(fixture.path, 'added.md'), markdown('amberjay'));
      await waitFor(async () => {
        const found = await search('cobaltquill');
        return !found.partial && found.hits[0]?.file === moved;
      });
      assert.equal((await search('amberjay')).hits.length, 1);

      await writeFile(broken, Buffer.from([0xff]));
      await rm(removed);
      const incomplete = await refresh();
      assert.equal(incomplete.freshness, 'lagging');
      assert.equal(incomplete.partial, true);
      assert.ok(incomplete.warnings.some((warning) => warning.includes('broken.md')));
      assert.equal((await search('coralpanda')).hits[0]?.file, removed);
      const prior = await openPersistentReader(indexPath);
      try {
        assert.ok(prior.lookup('bundle-0/removed'));
      } finally {
        await prior.close();
      }
      await rm(broken);
      await waitFor(async () => !(await refresh()).partial);
      const committed = await openPersistentReader(indexPath);
      try {
        assert.equal(committed.lookup('bundle-0/removed'), null);
        assert.equal(committed.lookup('bundle-0/note'), null);
        assert.ok(committed.lookup('bundle-0/moved'));
      } finally {
        await committed.close();
      }

      await stop('SIGKILL');
      const edited = markdown('postrestart').replace(
        'type: decision',
        'type: decision\nsources:\n  - resource: pi-chronicles://entry/session/restarted',
      );
      await writeFile(moved, edited);
      await rm(join(fixture.path, 'added.md'));
      const preload = join(temp, 'block-walk.mjs');
      const released = join(temp, 'allow-walk');
      await writeFile(
        preload,
        `
        import { existsSync, realpathSync } from 'node:fs';
        import fs from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        const source = realpathSync(${JSON.stringify(fixture.path)});
        const readdir = fs.readdir;
        fs.readdir = (path, ...args) => {
          if (path === source && !existsSync(${JSON.stringify(released)}))
            throw new Error('restart source walk blocked');
          return readdir(path, ...args);
        };
        syncBuiltinESMExports();
      `,
      );
      await launch(`--import=${preload}`);
      const pending = await refresh();
      assert.equal(pending.freshness, 'lagging');
      assert.ok(
        pending.warnings.some((warning) => warning.includes('restart source walk blocked')),
      );
      const restarted = await search('cobaltquill');
      assert.equal(restarted.freshness, 'lagging');
      assert.equal(restarted.metadataPending, true);
      assert.equal(restarted.hits[0]?.file, moved);
      assert.equal(restarted.hits[0]?.path, 'moved.md');
      assert.equal(Object.hasOwn(restarted.hits[0], 'historyCitations'), false);
      assert.equal((await search('amberjay')).hits.length, 1);
      assert.equal((await search('postrestart')).hits.length, 0);
      await writeFile(released, '');
      await waitFor(async () => !(await refresh()).partial);
      const updated = await search('postrestart');
      assert.equal(updated.hits[0]?.historyCitations[0]?.entryId, 'restarted');
      assert.equal(updated.metadataPending, undefined);
      assert.equal((await search('cobaltquill')).hits.length, 0);
      assert.equal((await search('amberjay')).hits.length, 0);

      const nested = { name: 'nested', path: join(fixture.path, 'nested') };
      const other = Array.from({ length: 99 }, (_, i) => ({
        name: `other-${i}`,
        path: join(temp, `other-${i}`),
      }));
      const registeredBundles = [fixture, nested, ...other];
      await Promise.all([nested, ...other].map(({ path }) => mkdir(path)));
      await writeFile(join(nested.path, 'note.md'), markdown('nestedneedle'));
      await waitFor(
        async () => !(await search('nestedneedle', [fixture], registeredBundles)).partial,
      );
      assert.deepEqual((await search('nestedneedle', [fixture], registeredBundles)).hits, []);
      assert.equal(
        (await search('nestedneedle', [nested], registeredBundles, { limit: 1 })).hits[0]?.bundle,
        'nested',
      );
      await waitFor(async () => (await search('nestedneedle')).hits[0]?.bundle === 'fixture');
      assert.deepEqual((await readdir(join(indexDir, 'okf', 'okf-single-v1'))).sort().length, 2);
      await assert.rejects(
        search('nestedneedle', registeredBundles, registeredBundles),
        /Invalid memory bundle list/,
      );
      assert.deepEqual(await fileHashes(legacy), originalLegacy);
      await client.request('shutdown');
      await stop();
    } finally {
      await stop?.('SIGKILL');
      await client.close();
      await rm(daemonSocket(indexDir), { force: true });
      await rm(temp, { recursive: true, force: true });
    }
  },
);
