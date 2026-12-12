import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import { spawn, spawnSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, realpath, writeFile, rm, symlink } from 'node:fs/promises';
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

test('verified forks omit reparented copies and copies outside the local sibling cap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-fork-copy-'));
  const original = join(dir, 'original.jsonl');
  const clone = join(dir, 'clone.jsonl');
  const client = new Client(join(dir, 'index'));
  try {
    const anchor = entry('A', null, 'anchor');
    const copied = entry('B', 'label', 'message after a label');
    const crowded = entry('P', null, 'another anchor');
    const siblings = Array.from({ length: 151 }, (_, i) =>
      entry(`sibling-${i}`, 'P', 'matching sibling'),
    );
    const outsideCap = siblings[20];
    await writeFile(
      original,
      lines([
        session('original'),
        anchor,
        { type: 'label', id: 'label', parentId: 'A', targetId: 'A', label: 'original label' },
        copied,
        crowded,
        ...siblings,
      ]),
    );
    await writeFile(
      clone,
      lines([
        session('clone', original),
        anchor,
        { ...copied, parentId: 'A' },
        entry('F', 'A', 'new child'),
        crowded,
        outsideCap,
        // Keep the copied sibling in the ranked window, but outside the local
        // source-ordered selection. The larger segment wins these score ties.
        ...chain(160),
      ]),
    );
    const {
      sources: [parent, fork],
    } = await client.request('sync', { paths: [original, clone] });
    await Promise.all([rm(original), rm(clone)]);
    const reads = [];
    const request = async (op, args) => {
      if (op === 'read' && args.rawLimit === 1) reads.push([args.sourceId, args.entryId]);
      return client.request(op, args);
    };
    const nav = (entryId, requestFn = request) =>
      readHistoricalContext(requestFn, { sourceId: parent.sourceId, entryId, after: 0 });
    const { context } = await nav('A');
    assert.deepEqual(
      context.entries[0].branches.map((b) => [b.kind, b.entryId]),
      [
        ['in-session', 'label'],
        ['forked-session', 'F'],
      ],
    );
    assert.deepEqual(reads[0], [fork.sourceId, '@header']);
    assert.ok(reads.some(([sourceId, id]) => sourceId === parent.sourceId && id === 'B'));

    reads.length = 0;
    const local = await client.request('read', {
      sourceId: parent.sourceId,
      entryId: { childrenOf: 'P', limit: 13 },
    });
    assert.equal(local.childrenTruncated, true);
    assert.ok(!local.children.some((e) => e.entryId === outsideCap.id));
    const bounded = await nav('P');
    assert.equal(bounded.context.entries[0].branchesTruncated, true);
    // Visible local branches fill the display cap, so check that the copy was
    // looked up in the original instead of being treated as a new fork.
    assert.deepEqual(reads, [
      [fork.sourceId, '@header'],
      [parent.sourceId, outsideCap.id],
    ]);

    const unavailable = Object.assign(new Error('archive unavailable'), { code: 'UNAVAILABLE' });
    await assert.rejects(
      nav('A', (op, args) => {
        if (op === 'read' && args.sourceId === parent.sourceId && args.entryId === 'B')
          throw unavailable;
        return client.request(op, args);
      }),
      unavailable,
    );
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
      const [firstRoot, ...rest] = chain(count);
      // The original root lands in an older segment than the other entries.
      await writeFile(file, lines([session(`roots-${count}`), firstRoot]));
      const firstSync = await client.request('sync', { paths: [file] });
      const { sourceId } = firstSync.sources[0];
      if (bounded) rest[100] = entry('early-reset', '@header', 'reset inside the prefix');
      await appendFile(file, lines([...rest, entry('reset', null, 'late reset')]));
      const synced = await client.request('sync', { paths: [file] });
      assert.equal(synced.added, count);
      await rm(file);
      const input = { sourceId, entryId: '@header', after: 1 };
      const request = (op, args) => client.request(op, args);
      const result = await readHistoricalContext(request, input);
      const skewed = await readHistoricalContext((op, args) => {
        if (op === 'read' && args.entryId?.roots === true) {
          throw Object.assign(new Error('INVALID_ARGUMENT: childrenOf must be a string'), {
            code: 'INVALID_ARGUMENT',
          });
        }
        return request(op, args);
      }, input);
      assert.deepEqual(skewed, result);
      const rejected = Object.assign(new Error('INVALID_ARGUMENT: invalid selector'), {
        code: 'INVALID_ARGUMENT',
      });
      await assert.rejects(
        readHistoricalContext((op, args) => {
          if (op === 'read' && args.entryId?.roots === true) throw rejected;
          return request(op, args);
        }, input),
        rejected,
      );
      const [header, first] = result.context.entries;
      assert.equal(first.entryId, 'row-0');
      if (bounded) {
        assert.deepEqual(
          header.branches.map((branch) => branch.entryId),
          ['early-reset'],
        );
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

test('a truncated ranked sibling search still follows the first source line', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-sibling-order-'));
  const file = join(dir, 'siblings.jsonl');
  const client = new Client(join(dir, 'index'));
  try {
    const request = (op, args) => client.request(op, args);
    const siblings = Array.from({ length: 151 }, (_, i) => entry(`child-${i}`, 'A', 'same text'));
    await writeFile(file, lines([session('siblings'), entry('A', null, 'anchor'), siblings[0]]));
    const {
      sources: [{ sourceId }],
    } = await request('sync', { paths: [file] });
    await appendFile(file, lines(siblings.slice(1)));
    assert.equal((await request('sync', { paths: [file] })).added, 150);
    await rm(file);

    const { context } = await readHistoricalContext(request, { sourceId, entryId: 'A', after: 1 });
    assert.deepEqual(
      context.entries.map((e) => [e.entryId, e.line]),
      [
        ['A', 2],
        ['child-0', 3],
      ],
    );
    assert.deepEqual(
      context.entries[0].branches.map((e) => e.entryId),
      siblings.slice(1, 13).map((e) => e.id),
    );
    assert.equal(context.entries[0].branchesTruncated, true);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('navigation matches whole parent IDs even when text search cannot represent them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-exact-parent-'));
  const client = new Client(join(dir, 'index'));
  try {
    const request = (op, args) => client.request(op, args);
    for (const [size, id] of [
      [256, 'X'.repeat(255) + 'A'],
      [257, 'X'.repeat(256) + 'B'],
      [8200, 'X'.repeat(8199) + 'C'],
      [3, '?!#'],
    ]) {
      const file = join(dir, `exact-${size}.jsonl`);
      const padding = size === 8200 ? chain(4100) : [];
      const arrays = Array.from({ length: 28 }, (_, i) =>
        entry(`array-${i}`, [id], 'not a stored link'),
      );
      await writeFile(
        file,
        lines([
          session(`exact-${size}`),
          entry(id, null, 'exact anchor'),
          ...arrays,
          entry('object', { id }, 'not a string'),
          entry('wrong-case', id.toLowerCase() + (size === 3 ? '!' : ''), 'not equal'),
          ...padding,
          entry('actual', id, 'only genuine child'),
        ]),
      );
      const {
        sources: [{ sourceId }],
      } = await request('sync', { paths: [file] });
      await rm(file);

      const result = await readHistoricalContext(request, { sourceId, entryId: id, after: 1 });
      assert.equal(result.entry.entryId, id);
      assert.deepEqual(
        result.context.entries.map((e) => e.entryId),
        [id, 'actual'],
      );
      assert.equal(result.context.entries[1].line, padding.length + arrays.length + 5);
      assert.equal(result.context.hasMoreAfter, false);
      assert.deepEqual(result.context.entries[0].branches, []);
      assert.equal(result.context.entries[0].branchesTruncated, size === 256 ? undefined : true);

      const exact = await request('read', { sourceId, entryId: { childrenOf: id, limit: 1 } });
      assert.deepEqual(
        exact.children.map((child) => child.entryId),
        ['actual'],
      );
      assert.equal(exact.childrenTruncated, false);
    }
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('searchable Unicode, quoted and multi-token IDs keep verified forks', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'chronicles-searchable-parent-')));
  const original = join(dir, 'original.jsonl');
  const fork = join(dir, 'fork.jsonl');
  const client = new Client(join(dir, 'index'));
  try {
    const ids = ['café42', 'café "with" \\ punctuation', `${'山'.repeat(100)} short token`];
    const rows = (prefix) =>
      ids.flatMap((id, i) => [entry(id, null, 'anchor'), entry(`${prefix}-${i}`, id, 'child')]);
    await writeFile(original, lines([session('original'), ...rows('local')]));
    await writeFile(fork, lines([session('fork', original), ...rows('fork')]));
    const request = (op, args) => client.request(op, args);
    const {
      sources: [local, linked],
    } = await request('sync', { paths: [original, fork] });
    await Promise.all([rm(original), rm(fork)]);
    for (const [i, entryId] of ids.entries()) {
      const { context } = await readHistoricalContext(request, {
        sourceId: local.sourceId,
        entryId,
        after: 1,
      });
      assert.deepEqual(
        context.entries.map((row) => row.entryId),
        [entryId, `local-${i}`],
      );
      assert.deepEqual(context.entries[0].branches, [
        {
          sourceId: linked.sourceId,
          entryId: `fork-${i}`,
          kind: 'forked-session',
          sessionId: 'fork',
        },
      ]);
      assert.equal(context.entries[0].branchesTruncated, undefined);
    }
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('exact selection does not page through an unbounded number of array decoys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-array-decoys-'));
  const client = new Client(join(dir, 'index'));
  try {
    const request = (op, args) => client.request(op, args);
    const file = join(dir, 'array-decoys.jsonl');
    const entryId = 'X'.repeat(257);
    const arrays = Array.from({ length: 8192 }, (_, i) =>
      entry(`array-${i}`, [entryId], 'not a link'),
    );
    await writeFile(
      file,
      lines([
        session('array-decoys'),
        entry(entryId, null, 'anchor'),
        ...arrays,
        entry('far', entryId, 'real link'),
      ]),
    );
    const {
      sources: [{ sourceId }],
    } = await request('sync', { paths: [file] });
    await rm(file);
    const exact = await request('read', { sourceId, entryId: 'far', rawLimit: 1 });
    assert.equal(exact.entry.parentId, entryId);
    const { children, childrenTruncated } = await request('read', {
      sourceId,
      entryId: { childrenOf: entryId },
    });
    assert.deepEqual(children, []);
    assert.equal(childrenTruncated, true);
    const { context } = await readHistoricalContext(request, { sourceId, entryId, after: 1 });
    assert.equal(context.afterReturned, 0);
    assert.equal(context.hasMoreAfter, null);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('legacy v1 follows explicit children beyond the metadata scan cap and caps branches', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-late-legacy-'));
  const index = join(dir, 'index');
  const file = join(dir, 'legacy-long.jsonl');
  const other = join(dir, 'other.jsonl');
  let client;
  try {
    const header = { ...session('legacy-long'), version: 1 };
    const rows = legacyRows(4300);
    // The reset is not a child, and the first real child is beyond the old cap.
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
    const [{ sourceId }] = (await request('search', { query: '"chain message 4298"' })).hits;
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
    assert.equal(children.children[0].line, 4303);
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
      await readHistoricalContext(request, { sourceId, entryId: '@line:4300', after: 1 })
    ).context;
    assert.deepEqual(
      implicit.entries.map((e) => e.entryId),
      ['@line:4300', '@line:4301'],
    );
    assert.equal(implicit.hasMoreAfter, false);
    assert.equal(implicit.entries[1].branchesTruncated, undefined);
  } finally {
    client?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('legacy v1 follows a deep window and still verifies links around archival irregularities', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-bounded-legacy-'));
  const file = join(dir, 'legacy-long.jsonl');
  const client = new Client(join(dir, 'index'));
  try {
    const rows = legacyRows(8300);
    rows[0] = { ...rows[0], id: 'duplicate' };
    rows[1].parentId = null;
    rows[4998].id = 'duplicate';
    rows[8199] = session('embedded');
    rows[8200] = { ...session('embedded-other'), parentId: null };
    const header = { ...session('legacy-long'), version: 1 };
    // A malformed line is a real archived row, and v1 still computes links for it.
    await writeFile(
      file,
      lines([header, ...rows, entry('late-explicit', '@line:8200', 'later alternative')]).replace(
        JSON.stringify(rows[6100]),
        'malformed',
      ),
    );
    const request = (op, args) => client.request(op, args);
    const {
      sources: [{ sourceId }],
    } = await request('sync', { paths: [file] });
    await rm(file);
    const followed = (
      await readHistoricalContext(request, {
        sourceId,
        entryId: '@line:6100',
        before: 20,
        after: 20,
      })
    ).context;
    assert.deepEqual(
      followed.entries.map((e) => e.line),
      Array.from({ length: 41 }, (_, i) => 6080 + i),
    );
    assert.equal(followed.entries[22].type, '_malformed');
    assert.deepEqual(followed.warnings, []);
    assert.equal(followed.hasMoreAfter, true);

    const { children, childrenTruncated } = await request('read', {
      sourceId,
      entryId: { childrenOf: '@line:8200' },
    });
    assert.deepEqual(
      children.map((e) => e.entryId),
      ['embedded', '@line:8203', 'late-explicit'],
    );
    assert.equal(childrenTruncated, false);

    const uncertain = (
      await readHistoricalContext(request, { sourceId, entryId: 'duplicate', after: 1 })
    ).context;
    assert.equal(uncertain.afterReturned, 0);
    assert.equal(uncertain.hasMoreAfter, null);
    assert.equal(uncertain.entries[0].branchesTruncated, true);
  } finally {
    client.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a bounded legacy prefix does not follow explicit links past unseen implicit links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-legacy-prefix-'));
  const client = new Client(join(dir, 'index'));
  try {
    const request = (op, args) => client.request(op, args);
    const entryId = 'legacy-parent';
    for (const mode of ['duplicate', 'embedded']) {
      const file = join(dir, `${mode}.jsonl`);
      const fillers = Array.from({ length: 4100 }, (_, i) =>
        mode === 'duplicate'
          ? entry(`reset-${i}`, null, 'reset')
          : { ...session(`embedded-${i}`), parentId: null },
      );
      await writeFile(
        file,
        lines([
          { ...session(mode), version: 1 },
          entry(entryId, null, 'anchor'),
          ...fillers,
          ...(mode === 'duplicate' ? [entry(entryId, null, 'duplicate ID')] : []),
          entry('implicit', undefined, 'earlier link'),
          entry('explicit', entryId, 'later link'),
        ]),
      );
      const {
        sources: [{ sourceId }],
      } = await request('sync', { paths: [file] });
      await rm(file);
      const early = await request('read', { sourceId, entryId: 'implicit', rawLimit: 1 });
      const late = await request('read', { sourceId, entryId: 'explicit', rawLimit: 1 });
      assert.equal(early.entry.parentId, entryId);
      assert.equal(early.entry.line + 1, late.entry.line);
      const { children, childrenTruncated } = await request('read', {
        sourceId,
        entryId: { childrenOf: entryId },
      });
      assert.deepEqual(children, []);
      assert.equal(childrenTruncated, true);
      const { context } = await readHistoricalContext(request, { sourceId, entryId, after: 1 });
      assert.equal(context.afterReturned, 0);
      assert.equal(context.hasMoreAfter, null);
    }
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
