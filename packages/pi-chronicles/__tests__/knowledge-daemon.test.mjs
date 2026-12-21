// pnpm --filter @robhowley/pi-chronicles build:service
// node --test --test-reporter=dot __tests__/knowledge-daemon.test.mjs
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { openPersistentReader } from 'okf-search-native';
import { DaemonClient, daemonSocket } from '../dist/extensions/chronicles/daemon-client.js';
import { verifyArtifacts } from '../scripts/native-artifacts.mjs';

const daemonScript = fileURLToPath(new URL('../scripts/daemon.mjs', import.meta.url));
const markdown = (term) => `---\ntype: decision\n---\n# ${term}\n${term}\n`;

test(
  'curated daemon reconciles edits and deletes, and reopens a populated index after a crash',
  { timeout: 30_000 },
  async (t) => {
    verifyArtifacts();
    const temp = await mkdtemp(join(tmpdir(), 'chronicles-curated-daemon-'));
    const indexDir = join(temp, 'index');
    const source = join(temp, 'notes');
    const bundles = [{ name: 'fixture', path: source }];
    const key = createHash('sha256')
      .update(JSON.stringify([['fixture', source]]))
      .digest('hex');
    const indexPath = join(indexDir, 'okf', 'okf-live', key);
    const client = new DaemonClient({ indexDir, autoStart: false, timeoutMs: 3000 });
    const search = (query) => client.request('knowledge_search', { bundles, query });
    const refresh = () => client.request('knowledge_refresh', { bundles });
    let stop;
    async function launch() {
      const env = { ...process.env };
      delete env.PI_CHRONICLES_BIN;
      const child = spawn(process.execPath, [daemonScript, '--index-dir', indexDir], {
        env,
        stdio: 'inherit',
      });
      const exited = once(child, 'exit');
      stop = async (signal) => {
        if (signal) child.kill(signal);
        await exited;
      };
      for (let i = 0; i < 100; i++) {
        try {
          assert.equal((await client.request('ping')).pid, child.pid);
          return child.pid;
        } catch (error) {
          if (!['ENOENT', 'ECONNREFUSED'].includes(error.code) || child.exitCode !== null)
            throw error;
          await delay(50);
        }
      }
      assert.fail('temporary daemon did not become ready');
    }
    try {
      await mkdir(source);
      const note = join(source, 'note.md');
      const removed = join(source, 'removed.md');
      await writeFile(note, markdown('velvetmango'));
      const time = 1_760_000_000;
      await utimes(note, time, time);
      await writeFile(removed, markdown('coralpanda'));
      const firstPid = await launch();
      assert.equal((await search('velvetmango')).hits.length, 1);
      // This process changes the source, not the daemon. Same metadata is not a cache hit.
      const before = await stat(note, { bigint: true });
      await writeFile(note, markdown('cobaltquill'));
      await utimes(note, time, time);
      const after = await stat(note, { bigint: true });
      assert.deepEqual(
        [after.ino, after.size, after.mtimeNs],
        [before.ino, before.size, before.mtimeNs],
      );
      assert.equal((await search('cobaltquill')).hits.length, 1);
      assert.equal((await search('velvetmango')).hits.length, 0);

      const moved = join(source, 'moved.md');
      await rename(note, moved);
      await writeFile(join(source, 'added.md'), markdown('amberjay'));
      assert.deepEqual(
        (await search('cobaltquill')).hits.map((hit) => hit.file),
        [moved],
      );
      assert.equal((await search('amberjay')).hits.length, 1);

      // A corrupt sibling gives a deterministic incomplete scan even with a privileged test user.
      const broken = join(source, 'broken.md');
      await writeFile(broken, Buffer.from([0xff]));
      await rm(removed);
      const incomplete = await refresh();
      assert.equal(incomplete.partial, true);
      assert.ok(incomplete.warnings.some((warning) => warning.includes('broken.md')));
      const reader = await openPersistentReader(indexPath);
      try {
        assert.ok(
          reader.lookup('bundle-0/removed'),
          'incomplete scan must not delete absent inventory',
        );
      } finally {
        await reader.close();
      }
      await rm(broken);
      const complete = await refresh();
      assert.equal(complete.partial, false);
      const committed = await openPersistentReader(indexPath);
      try {
        assert.equal(committed.lookup('bundle-0/removed'), null);
        assert.equal(committed.lookup('bundle-0/note'), null);
        assert.ok(committed.lookup('bundle-0/moved'));
      } finally {
        await committed.close();
      }

      await stop('SIGKILL');
      assert.notEqual(await launch(), firstPid);
      await rm(moved);
      await writeFile(broken, Buffer.from([0xff]));
      const reopened = await refresh();
      assert.equal(reopened.partial, true);
      const persisted = await openPersistentReader(indexPath);
      try {
        assert.equal(
          persisted.search('cobaltquill').length,
          1,
          'recovered daemon retains already committed inventory',
        );
        assert.equal(persisted.lookup('bundle-0/removed'), null);
      } finally {
        await persisted.close();
      }
      await t.test(
        'searches one of 101 registered bundles without crossing nested ownership',
        async () => {
          await rm(broken);
          const owned = join(source, 'one.md');
          const nested = join(source, 'nested');
          await mkdir(nested);
          await writeFile(owned, markdown('sunflowerquill'));
          await writeFile(join(nested, 'two.md'), markdown('sunflowerquill'));
          const registeredBundles = [
            ...bundles,
            { name: 'nested', path: nested },
            ...Array.from({ length: 99 }, (_, i) => ({
              name: `other-${i}`,
              path: join(temp, `other-${i}`),
            })),
          ];
          const result = await client.request('knowledge_search', {
            bundles,
            registeredBundles,
            query: 'sunflowerquill',
          });
          assert.equal(result.partial, false);
          assert.deepEqual(
            result.hits.map((hit) => hit.file),
            [owned],
          );
          await assert.rejects(
            client.request('knowledge_search', {
              bundles: registeredBundles,
              query: 'sunflowerquill',
            }),
            /Invalid memory bundle list/,
          );
        },
      );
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
