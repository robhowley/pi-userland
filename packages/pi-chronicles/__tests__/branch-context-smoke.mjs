import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
import console from 'node:console';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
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
  const dir = await mkdtemp(join(tmpdir(), 'chronicles-navigation-'));
  const original = join(dir, 'original.jsonl'),
    fork = join(dir, 'fork.jsonl');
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
    session('two', original),
    entry('A', null, 'first'),
    entry('B', 'A', 'second'),
    entry('C', 'B', 'fork point'),
    entry('D', 'C', 'original path'),
    entry('F', 'C', 'new-session branch'),
    entry('G', 'F', 'fork conclusion'),
  ];
  await writeFile(original, lines(base));
  await writeFile(fork, lines(newBranch));
  const client = new Client(join(dir, 'index'));
  try {
    let sync = await client.request('sync', { paths: [original, fork] });
    assert.equal(sync.added, 15);
    const marker = (
      await client.request('search', { query: '"fork point"', filters: { sessionId: 'one' } })
    ).hits.find((x) => x.entryId === 'C');
    assert.ok(marker);
    // The archive must be sufficient even if original session files disappear.
    await rm(original);
    await rm(fork);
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
