// Run with: npm run test:daemon
// Integration test: real bundled Rust history binary + installed OKF addon.
// No special test-only API is used. Requires macOS/Linux and a built helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { URL } from 'node:url';
import { setTimeout } from 'node:timers';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonClient } from '../dist/extensions/chronicles/daemon-client.js';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
const binary =
  process.env['PI_CHRONICLES_TEST_BIN'] ??
  join(packageDir, 'native', 'bin', `${process.platform}-${process.arch}`, 'pi-chronicles');

test(
  'one owner across Pi clients, recovery, live curated writer, original evidence',
  {
    skip:
      !existsSync(binary) || process.platform === 'win32'
        ? 'Platform native helper unavailable'
        : false,
    timeout: 60_000,
  },
  async () => {
    const temp = await mkdtemp(join(tmpdir(), 'chronicles-daemon-e2e-'));
    const indexDir = join(temp, 'index');
    await mkdir(indexDir);
    // Deliberately omit PI_CHRONICLES_BIN: the compiled standalone daemon
    // must find the native binary in the installed package without overrides.
    const options = { indexDir, daemonScript: join(packageDir, 'scripts', 'daemon.mjs') };
    const first = new DaemonClient(options),
      second = new DaemonClient(options);
    try {
      const [owner1, owner2] = await Promise.all([first.request('ping'), second.request('ping')]);
      assert.equal(owner1.pid, owner2.pid, 'two clients must attach to the same service');
      const source = join(temp, 'actual-pi-session.jsonl');
      const entries = [
        {
          type: 'session',
          id: 'e2e-session',
          timestamp: '2026-12-09T00:00:00Z',
          cwd: temp,
          version: 3,
        },
        {
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-12-09T00:00:01Z',
          message: { role: 'user', content: 'velvetmango 🦀 shared memory test' },
        },
      ];
      await writeFile(source, entries.map((v) => JSON.stringify(v)).join('\n') + '\n');
      await first.request('sync', { paths: [source] });
      const before = await second.request('search', { query: 'velvetmango', limit: 5 });
      assert.equal(before.total, 1, 'second client must see writer commits');
      const historical = before.hits[0];
      const original = await second.request('read', {
        sourceId: historical.sourceId,
        entryId: historical.entryId,
      });
      assert.match(original.raw, /velvetmango/);
      const cli = spawnSync(
        process.execPath,
        [join(packageDir, 'scripts', 'cli.mjs'), 'daemon', 'status', '--index-dir', indexDir],
        { encoding: 'utf8', timeout: 5000 },
      );
      assert.equal(cli.status, 0, cli.stderr);
      assert.equal(JSON.parse(cli.stdout).pid, owner1.pid);

      process.kill(owner1.pid, 'SIGKILL');
      const recovered = await second.request('ping');
      assert.notEqual(recovered.pid, owner1.pid, 'new owner must take over after crash');
      const after = await first.request('search', { query: 'velvetmango', limit: 5 });
      assert.equal(after.total, 1, 'committed history survives a killed daemon');
      const knowledgeDir = join(temp, 'okf');
      await mkdir(knowledgeDir);
      const bundled = [
        { name: 'personal', description: 'Personal memory', path: knowledgeDir, readOnly: false },
      ];
      const resource = `pi-chronicles://entry/${historical.sourceId}/${historical.entryId}`;
      await writeFile(
        join(knowledgeDir, 'lesson.md'),
        `---\ntype: lesson\nsources:\n  - resource: "${resource}"\n---\n# Velvetmango 🦀\nThe prior investigation found a velvetmango issue.\n`,
      );
      const indexed = await first.request('knowledge_search', {
        query: 'velvetmango',
        bundles: bundled,
        registeredBundles: bundled,
        options: { limit: 5 },
      });
      assert.equal(indexed.hits.length, 1, JSON.stringify(indexed.warnings));
      assert.equal(indexed.hits[0].historyCitations[0].sourceId, historical.sourceId);
      const key = createHash('sha256')
        .update(JSON.stringify(bundled.map((b) => [b.name, resolve(b.path)])))
        .digest('hex');
      const path = join(indexDir, 'okf', 'okf-live', key);
      const addon = await import('okf-search-native');
      await assert.rejects(
        addon.openPersistentWriter(path),
        (error) => error.code === 'ERR_OKF_CACHE_BUSY',
        'daemon must retain the single OKF writer',
      );
      const third = new DaemonClient(options);
      const read = await third.request('knowledge_search', {
        query: 'velvetmango',
        bundles: bundled,
        registeredBundles: bundled,
        options: { limit: 5 },
      });
      assert.equal(read.hits.length, 1, 'a new client shares the curated view');
      await third.close();
      await second.request('shutdown');
      // The owner releases native writer locks when it closes. Use a retry to
      // accommodate asynchronous socket shutdown after the ACK.
      let reopened;
      for (let i = 0; i < 30; i++) {
        try {
          reopened = await addon.openPersistentWriter(path);
          break;
        } catch (e) {
          if (e.code !== 'ERR_OKF_CACHE_BUSY') throw e;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      assert.ok(reopened, 'graceful shutdown must release OKF writer ownership');
      await reopened.close();
    } finally {
      const cleanup = new DaemonClient({ ...options, autoStart: false });
      await cleanup.request('shutdown').catch(() => undefined);
      await Promise.all([cleanup.close(), first.close(), second.close()]);
      await rm(temp, { recursive: true, force: true });
    }
  },
);
