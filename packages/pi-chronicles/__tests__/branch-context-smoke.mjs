import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readHistoricalContext } from '../dist/extensions/chronicles/memory/history-navigation.js';
const executable = process.platform === 'win32' ? 'pi-chronicles.exe' : 'pi-chronicles';
const bin =
  process.env['PI_CHRONICLES_TEST_BIN'] ??
  fileURLToPath(
    new URL(`../native/bin/${process.platform}-${process.arch}/${executable}`, import.meta.url),
  );
function session(id, parentSession) {
  return {
    type: 'session',
    version: 3,
    id,
    cwd: '/repo',
    timestamp: '2026-12-09T00:00:00Z',
    ...(parentSession ? { parentSession } : {}),
  };
}
function entry(id, parentId, text) {
  return {
    type: 'message',
    id,
    parentId,
    timestamp: '2026-12-09T00:00:01Z',
    message: { role: id === 'A' ? 'user' : 'assistant', content: [{ type: 'text', text }] },
  };
}
const lines = (xs) => xs.map((x) => JSON.stringify(x)).join('\n') + '\n';
const legacyRows = (count) =>
  Array.from({ length: count }, (_, i) => ({
    type: 'message',
    message: { role: 'user', content: `chain message ${i}` },
  }));
const chain = (count) =>
  Array.from({ length: count }, (_, i) =>
    entry(`row-${i}`, i === 0 ? null : `row-${i - 1}`, `chain message ${i}`),
  );
class Client {
  constructor(index) {
    this.p = spawn(bin, ['--index-dir', index]);
    this.seq = 0;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.p.stderr.on('data', (b) => (this.stderr += b));
    this.p.stdout.on('data', (b) => {
      this.buffer += b;
      for (;;) {
        const pos = this.buffer.indexOf('\n');
        if (pos < 0) break;
        const line = this.buffer.slice(0, pos);
        this.buffer = this.buffer.slice(pos + 1);
        let x = JSON.parse(line);
        const item = this.pending.get(x.id);
        this.pending.delete(x.id);
        if (!item) throw Error('unrecognized id');
        if (x.ok) item.resolve(x.result);
        else
          item.reject(Object.assign(new Error(JSON.stringify(x.error)), { code: x.error?.code }));
      }
    });
  }
  request(op, args = {}) {
    return new Promise((resolve, reject) => {
      let id = String(++this.seq);
      this.pending.set(id, { resolve, reject });
      this.p.stdin.write(JSON.stringify({ id, op, ...args }) + '\n');
    });
  }
  close() {
    this.p.stdin.end();
    this.p.kill();
  }
}
test('historical navigation follows ancestry, original path, and linked fork without source JSONL', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'chronicles-navigation-')));
  const src = join(dir, 'sources');
  await mkdir(src);
  const original = join(src, 'original.jsonl'),
    fork = join(src, 'fork.jsonl'),
    unrelated = join(src, 'unrelated.jsonl');
  const base = [
    session('one'),
    entry('A', null, 'first'),
    entry('B', 'A', 'second'),
    entry('C', 'B', 'fork point'),
    entry('D', 'C', 'original path'),
    entry('E', 'D', 'original conclusion ' + 'x'.repeat(4000)),
    entry('H', 'C', 'in-session alternative'),
    entry('I', 'H', 'alternate conclusion'),
  ];
  const newBranch = [
    session('two', `${src}/./original.jsonl`),
    entry('A', null, 'first'),
    entry('B', 'A', 'second'),
    entry('C', 'B', 'fork point'),
    entry('D', 'C', 'original path'),
    entry('F', 'C', 'new-session branch'),
    entry('G', 'F', 'fork conclusion'),
  ];
  await writeFile(original, lines(base));
  await writeFile(fork, lines(newBranch));
  await writeFile(
    unrelated,
    lines([
      session('three', join(dir, 'elsewhere', 'original.jsonl')),
      ...base.slice(1, 4),
      entry('J', 'C', 'unrelated copy'),
    ]),
  );
  const client = new Client(join(dir, 'index'));
  try {
    let sync = await client.request('sync', { paths: [original, fork, unrelated] });
    assert.equal(sync.added, 20);
    const marker = (
      await client.request('search', { query: '"fork point"', filters: { sessionId: 'one' } })
    ).hits.find((x) => x.entryId === 'C');
    assert.ok(marker);
    // Even the parent directory is gone. The archived path, not a live
    // realpath, is sufficient to resolve the dot component in parentSession.
    await rm(src, { recursive: true });
    const request = (op, args) => client.request(op, args);
    const context = await readHistoricalContext(request, {
      sourceId: marker.sourceId,
      entryId: 'C',
      before: 2,
      after: 5,
    });
    const exact = await readHistoricalContext(request, { sourceId: marker.sourceId, entryId: 'C' });
    assert.equal(exact.context, undefined, 'an exact read must keep its original response');
    assert.ok(exact.raw.includes('fork point'));
    const entries = context.context.entries;
    assert.deepEqual(
      entries.map((x) => x.entryId),
      ['A', 'B', 'C', 'D', 'E'],
    );
    assert.equal(context.context.anchorIndex, 2);
    assert.equal(context.context.afterReturned, 2);
    assert.equal(context.context.hasMoreAfter, false);
    assert.ok(entries[4].nextRawOffset > 0, 'oversized neighboring messages must be paginated');
    const fullLast = await readHistoricalContext(request, {
      sourceId: marker.sourceId,
      entryId: 'E',
      rawLimit: 8192,
    });
    assert.equal(fullLast.nextRawOffset, undefined);
    assert.ok(fullLast.raw.includes('original conclusion'));
    const alternatives = entries[2].branches;
    assert.equal(
      alternatives.some((x) => x.kind === 'in-session' && x.entryId === 'H'),
      true,
      JSON.stringify(alternatives),
    );
    assert.equal(
      alternatives.some((x) => x.kind === 'forked-session' && x.entryId === 'F'),
      true,
      JSON.stringify(alternatives),
    );
    assert.equal(
      alternatives.some((x) => x.kind === 'forked-session' && x.entryId === 'D'),
      false,
      'copied entries must not appear as separate-session forks',
    );
    assert.equal(
      alternatives.some((x) => x.entryId === 'J'),
      false,
      'a same-named path and copied anchor do not prove folder identity',
    );
    const firstPage = await readHistoricalContext(request, {
      sourceId: marker.sourceId,
      entryId: 'C',
      after: 1,
    });
    assert.deepEqual(
      firstPage.context.entries.map((x) => x.entryId),
      ['C', 'D'],
    );
    assert.equal(firstPage.context.anchorIndex, 0);
    assert.equal(firstPage.context.hasMoreBefore, true);
    assert.equal(firstPage.context.hasMoreAfter, true);
    const nextPage = await readHistoricalContext(request, {
      sourceId: firstPage.context.next.sourceId,
      entryId: firstPage.context.next.entryId,
      after: 1,
    });
    assert.deepEqual(
      nextPage.context.entries.map((x) => x.entryId),
      ['D', 'E'],
    );
    const metadataOnly = await readHistoricalContext(request, {
      sourceId: marker.sourceId,
      entryId: 'C',
      before: 0,
      after: 0,
    });
    assert.equal(metadataOnly.context.entries.length, 1);
    assert.equal(
      metadataOnly.context.entries[0].branches.some((x) => x.entryId === 'F'),
      true,
    );
    const header = await readHistoricalContext(request, {
      sourceId: marker.sourceId,
      entryId: '@header',
      after: 2,
    });
    assert.deepEqual(
      header.context.entries.map((x) => x.entryId),
      ['@header', 'A', 'B'],
    );
    const cross = alternatives.find((x) => x.entryId === 'F');
    const follow = await readHistoricalContext(request, {
      sourceId: cross.sourceId,
      entryId: cross.entryId,
      before: 3,
      after: 2,
    });
    assert.deepEqual(
      follow.context.entries.map((x) => x.entryId),
      ['A', 'B', 'C', 'F', 'G'],
    );
    const local = await readHistoricalContext(request, {
      sourceId: marker.sourceId,
      entryId: 'H',
      before: 1,
      after: 2,
    });
    assert.deepEqual(
      local.context.entries.map((x) => x.entryId),
      ['C', 'H', 'I'],
    );
    assert.equal(
      local.context.entries[0].branches.some((x) => x.entryId === 'D' && x.kind === 'in-session'),
      true,
    );
    console.log('PASS: history branch navigation real native mmap archive');
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('fork navigation uses archived identity after alias retargeting and removal', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'chronicles-fork-alias-')));
  const originalDir = join(dir, 'original');
  const impostorDir = join(dir, 'impostor');
  const alias = join(dir, 'alias');
  const original = join(originalDir, 'parent.jsonl');
  const impostor = join(impostorDir, 'parent.jsonl');
  const fork = join(dir, 'fork.jsonl');
  const late = join(dir, 'late.jsonl');
  const aliasedParent = join(alias, 'parent.jsonl');
  const client = new Client(join(dir, 'index'));
  try {
    await Promise.all([mkdir(originalDir), mkdir(impostorDir)]);
    await symlink(originalDir, alias, 'dir');
    await Promise.all([
      writeFile(original, lines([session('original'), entry('A', null, 'genuine anchor')])),
      writeFile(impostor, lines([session('impostor'), entry('A', null, 'unrelated anchor')])),
      writeFile(
        fork,
        lines([
          session('fork', aliasedParent),
          entry('A', null, 'copied anchor'),
          entry('F', 'A', 'verified new branch'),
        ]),
      ),
    ]);
    await client.request('sync', { paths: [original, impostor, fork] });
    const sourceFor = async (sessionId) =>
      (await client.request('search', { query: '', filters: { sessionId }, limit: 1 })).hits[0]
        .sourceId;
    const originalId = await sourceFor('original');
    const impostorId = await sourceFor('impostor');
    const forkId = await sourceFor('fork');
    const showForks = async (sourceId) =>
      (
        await readHistoricalContext((op, args) => client.request(op, args), {
          sourceId,
          entryId: 'A',
          after: 0,
        })
      ).context.entries[0].branches;
    const expected = [
      { sourceId: forkId, entryId: 'F', kind: 'forked-session', sessionId: 'fork' },
    ];
    await rm(alias);
    await symlink(impostorDir, alias, 'dir');
    assert.deepEqual(await showForks(originalId), expected);
    assert.deepEqual(await showForks(impostorId), []);
    await rm(alias);
    await writeFile(
      late,
      lines([
        session('late', aliasedParent),
        entry('A', null, 'copied anchor'),
        entry('G', 'A', 'unverified branch'),
      ]),
    );
    await client.request('sync', { paths: [late] });
    await Promise.all([
      rm(originalDir, { recursive: true }),
      rm(impostorDir, { recursive: true }),
      rm(fork),
      rm(late),
    ]);
    assert.deepEqual(await showForks(originalId), expected);
    assert.deepEqual(await showForks(impostorId), []);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('legacy fork navigation ignores retargeted aliases and keeps unambiguous archived paths', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'chronicles-legacy-alias-')));
  const index = join(dir, 'index');
  const originalDir = join(dir, 'original');
  const unrelatedDir = join(dir, 'unrelated');
  const alias = join(dir, 'alias');
  const original = join(originalDir, 'parent.jsonl');
  const unrelated = join(unrelatedDir, 'parent.jsonl');
  const ambiguous = join(dir, 'ambiguous.jsonl');
  const direct = join(dir, 'direct.jsonl');
  const paths = [original, unrelated, ambiguous, direct];
  const writer = process.env['PI_CHRONICLES_TEST_ARCHIVE_WRITER_BIN'];
  let client;
  try {
    await Promise.all([mkdir(originalDir), mkdir(unrelatedDir)]);
    await symlink(originalDir, alias, 'dir');
    const anchor = entry('A', null, 'copied anchor');
    await Promise.all([
      writeFile(original, lines([session('original'), anchor])),
      writeFile(unrelated, lines([session('unrelated'), anchor])),
      writeFile(
        ambiguous,
        lines([
          session('ambiguous', join(alias, 'parent.jsonl')),
          anchor,
          entry('F', 'A', 'alias fork'),
        ]),
      ),
      writeFile(
        direct,
        lines([
          session('direct', `${originalDir}/./parent.jsonl`),
          anchor,
          entry('G', 'A', 'direct fork'),
        ]),
      ),
    ]);
    if (writer) {
      const old = spawnSync(writer, ['--index-dir', index], {
        input: lines([{ id: 1, op: 'sync', paths }]),
        encoding: 'utf8',
      });
      assert.equal(old.status, 0, old.stderr);
      const response = JSON.parse(old.stdout);
      assert.equal(response.ok, true);
      assert.equal(response.result.added, 10);
    } else {
      // Exercise the same missing-ID case in CI without a pinned-base binary.
      await rm(alias);
      client = new Client(index);
      assert.equal((await client.request('sync', { paths })).added, 10);
    }
    client ??= new Client(index);
    const request = (op, args) => client.request(op, args);
    const sourceFor = async (sessionId) =>
      (await request('search', { query: '', filters: { sessionId }, limit: 1 })).hits[0].sourceId;
    const readHeader = async (sessionId) =>
      (
        await request('read', {
          sourceId: await sourceFor(sessionId),
          entryId: '@header',
          rawLimit: 1,
        })
      ).entry;
    assert.equal((await readHeader('ambiguous')).parentSourceId, undefined);
    if (writer) assert.equal((await readHeader('direct')).parentSourceId, undefined);
    await Promise.all(paths.map((path) => rm(path)));
    await rm(alias, { force: true });
    await symlink(unrelatedDir, alias, 'dir');
    assert.equal(await realpath(alias), unrelatedDir);
    const branchesFor = async (sessionId) =>
      (
        await readHistoricalContext(request, {
          sourceId: await sourceFor(sessionId),
          entryId: 'A',
          after: 0,
        })
      ).context.entries[0].branches;
    assert.deepEqual(await branchesFor('original'), [
      {
        sourceId: await sourceFor('direct'),
        entryId: 'G',
        kind: 'forked-session',
        sessionId: 'direct',
      },
    ]);
    assert.deepEqual(await branchesFor('unrelated'), []);
  } finally {
    client?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('header discovers a late reset or explicitly marks the root list as bounded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-roots-'));
  const client = new Client(join(dir, 'index'));
  try {
    for (const [count, bounded] of [
      [300, false],
      [1100, true],
    ]) {
      const file = join(dir, `roots-${count}.jsonl`);
      await writeFile(
        file,
        lines([session(`roots-${count}`), ...chain(count), entry('reset', null, 'late reset')]),
      );
      const synced = await client.request('sync', { paths: [file] });
      assert.equal(synced.added, count + 2);
      const [{ sourceId }] = (
        await client.request('search', {
          query: '"late reset"',
          filters: { sessionId: `roots-${count}` },
        })
      ).hits;
      await rm(file);
      const result = await readHistoricalContext((op, args) => client.request(op, args), {
        sourceId,
        entryId: '@header',
        after: 1,
      });
      const [header, first] = result.context.entries;
      assert.equal(first.entryId, 'row-0');
      if (bounded) {
        assert.equal(header.branchesTruncated, true);
        assert.ok(
          result.context.warnings.some((warning) => warning.includes('@header was bounded')),
        );
      } else {
        assert.ok(header.branches.some((branch) => branch.entryId === 'reset'));
        assert.equal(header.branchesTruncated, undefined);
      }
    }
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('legacy v1 follows a non-adjacent direct child beyond ranked paging and caps branch references', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-late-legacy-'));
  const index = join(dir, 'index');
  const file = join(dir, 'legacy-long.jsonl');
  const other = join(dir, 'other.jsonl');
  let client;
  try {
    const header = { ...session('legacy-long'), version: 1 };
    const rows = legacyRows(1100);
    // An explicit reset makes the next physical line unrelated to the first
    // message. The first real child is after the old 1050-record scan limit.
    rows[1].parentId = null;
    const branches = Array.from({ length: 14 }, (_, i) =>
      entry(`branch-${i}`, '@line:2', 'alternative'),
    );
    await writeFile(
      file,
      lines([
        header,
        ...rows,
        entry('different-parent', '@line:20', 'not a direct child'),
        entry('far-child', '@line:2', 'late explicit child'),
        ...branches,
      ]),
    );
    await writeFile(
      other,
      lines([
        { ...header, id: 'other' },
        rows[0],
        entry('other-child', '@line:2', 'different source'),
      ]),
    );
    const sync = { paths: [other, file] };
    const writer = process.env['PI_CHRONICLES_TEST_ARCHIVE_WRITER_BIN'];
    if (writer) {
      const old = spawnSync(writer, ['--index-dir', index], {
        input: lines([{ id: 1, op: 'sync', ...sync }]),
        encoding: 'utf8',
      });
      assert.equal(old.status, 0, old.stderr);
      assert.equal(JSON.parse(old.stdout).ok, true);
    }
    client = new Client(index);
    const request = (op, args) => client.request(op, args);
    if (!writer) await request('sync', sync);
    const [{ sourceId }] = (await request('search', { query: '"chain message 1098"' })).hits;
    await rm(file);
    await rm(other);

    const first = { sourceId, entryId: '@line:2' };
    const children = await request('read', {
      sourceId,
      entryId: { childrenOf: first.entryId, limit: 2 },
    });
    assert.deepEqual(
      children.children.map((child) => child.entryId),
      ['far-child', 'branch-0'],
    );
    assert.equal(children.children[0].line, 1103);
    assert.equal(children.childrenTruncated, true);
    assert.equal(children.raw, undefined);
    await assert.rejects(request('read', { sourceId, entryId: { childrenOf: 'missing' } }), {
      code: 'NOT_FOUND',
    });
    const context = (await readHistoricalContext(request, { ...first, after: 1 })).context;
    assert.deepEqual(
      context.entries.map((e) => e.entryId),
      ['@line:2', 'far-child'],
    );
    assert.ok(context.entries[1].raw.includes('late explicit child'));
    assert.equal(context.hasMoreAfter, false);
    assert.equal(context.entries[0].branchesTruncated, true);
    assert.deepEqual(
      context.entries[0].branches.map((branch) => branch.entryId),
      branches.slice(0, 12).map((branch) => branch.id),
    );

    const implicit = (
      await readHistoricalContext(request, { sourceId, entryId: '@line:1100', after: 1 })
    ).context;
    assert.deepEqual(
      implicit.entries.map((e) => e.entryId),
      ['@line:1100', '@line:1101'],
    );
    assert.equal(implicit.hasMoreAfter, false);
    assert.equal(implicit.entries[1].branchesTruncated, undefined);
  } finally {
    client?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('bounded legacy metadata lookup still verifies adjacent links and does not claim absence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-bounded-legacy-'));
  const file = join(dir, 'legacy-long.jsonl');
  const client = new Client(join(dir, 'index'));
  try {
    const rows = legacyRows(4100);
    rows[1].parentId = null;
    const header = { ...session('legacy-bounded'), version: 1 };
    await writeFile(
      file,
      lines([header, ...rows, entry('far-child', '@line:2', 'past the metadata cap')]),
    );
    const request = (op, args) => client.request(op, args);
    await request('sync', { paths: [file] });
    const [{ sourceId }] = (await request('search', { query: '"chain message 4098"' })).hits;
    await rm(file);
    const followed = (
      await readHistoricalContext(request, { sourceId, entryId: '@line:4100', after: 1 })
    ).context;
    assert.deepEqual(
      followed.entries.map((e) => e.entryId),
      ['@line:4100', '@line:4101'],
    );
    const far = await request('read', { sourceId, entryId: 'far-child' });
    assert.equal(far.entry.parentId, '@line:2');
    const uncertain = (
      await readHistoricalContext(request, { sourceId, entryId: '@line:2', after: 1 })
    ).context;
    assert.equal(uncertain.afterReturned, 0);
    assert.equal(uncertain.hasMoreAfter, null);
    assert.equal(uncertain.entries[0].branchesTruncated, true);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('legacy v1 synthetic parent links can be navigated after source removal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-legacy-nav-'));
  const file = join(dir, 'legacy-v1.jsonl');
  const fixture = new URL('./fixtures/legacy-v1.jsonl', import.meta.url);
  const { readFile } = await import('node:fs/promises');
  await writeFile(file, await readFile(fixture));
  const client = new Client(join(dir, 'index'));
  try {
    await client.request('sync', { paths: [file] });
    const hit = (await client.request('search', { query: 'zzchroniclelegacyv1user' })).hits[0];
    assert.ok(hit);
    await rm(file);
    const around = await readHistoricalContext((op, args) => client.request(op, args), {
      sourceId: hit.sourceId,
      entryId: hit.entryId,
      before: 1,
      after: 2,
    });
    assert.deepEqual(
      around.context.entries.map((x) => x.entryId),
      ['@line:2', '@line:3', '@line:4', '@line:5'],
    );
    const start = await readHistoricalContext((op, args) => client.request(op, args), {
      sourceId: hit.sourceId,
      entryId: '@header',
      after: 2,
    });
    assert.deepEqual(
      start.context.entries.map((x) => x.entryId),
      ['@header', '@line:2', '@line:3'],
    );
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
