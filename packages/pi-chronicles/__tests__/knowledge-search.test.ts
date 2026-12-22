import { hash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { watch, type FSWatcher } from 'node:fs';
import {
  cp,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createPersistentIndex,
  openPersistentReader,
  openPersistentWriter,
  validateOkfDocument,
} from 'okf-search-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MemoryBundle, MemoryConfig } from '../extensions/chronicles/memory/config.js';
import { readKnowledge } from '../extensions/chronicles/memory/read.js';
import { MemorySearch } from '../extensions/chronicles/memory/search.js';
import { writeMemory } from '../extensions/chronicles/memory/write.js';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, watch: vi.fn(fs.watch) };
});
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open), readdir: vi.fn(fs.readdir), realpath: vi.fn(fs.realpath) };
});
vi.mock('okf-search-native', async (original) => {
  const native = await original<typeof import('okf-search-native')>();
  return {
    ...native,
    createPersistentIndex: vi.fn(native.createPersistentIndex),
    openPersistentReader: vi.fn(native.openPersistentReader),
    openPersistentWriter: vi.fn(native.openPersistentWriter),
    validateOkfDocument: vi.fn(native.validateOkfDocument),
  };
});

let directory: string;
let indexRoot: string;
let search: MemorySearch;
let unblock: (() => void) | undefined;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'chronicles-published-search-'));
  indexRoot = join(directory, 'index');
  search = new MemorySearch(indexRoot);
});
afterEach(async () => {
  unblock?.();
  unblock = undefined;
  await search.close();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await rm(directory, { recursive: true, force: true });
});

const markdown = (term: string, entry?: string) =>
  `---\ntype: decision\n${entry ? `sources:\n  - resource: pi-chronicles://entry/session/${entry}\n` : ''}---\n# ${term}\n${term}\n`;
const bundle = (name: string, path = join(directory, name)): MemoryBundle => ({
  name,
  path,
  description: '',
  readOnly: false,
});
const file = (source: MemoryBundle, path = 'note.md') => join(source.path, path);
const config = (bundles: MemoryBundle[]): MemoryConfig => ({
  enabled: true,
  readOnly: false,
  guidanceFile: join(directory, 'guidance.md'),
  defaultGuidanceFile: join(directory, 'guidance.md'),
  bundles,
  groups: [],
});
const indexFor = (bundles: MemoryBundle[]) =>
  join(
    indexRoot,
    'okf-single-v1',
    hash('sha256', JSON.stringify(bundles.map(({ name, path }) => [name, path]).sort()), 'hex'),
  );
function watched() {
  type Emit = (event: 'change' | 'rename', filename: string | null) => void;
  const listeners = new Map<unknown, Emit>();
  vi.mocked(watch).mockImplementation(((filename: unknown, _options: unknown, callback: Emit) => {
    listeners.set(filename, callback);
    const watcher = Object.assign(new EventEmitter(), {
      close() {
        watcher.emit('close');
      },
    });
    return watcher as unknown as FSWatcher;
  }) as typeof watch);
  return (name: string | null, event: 'change' | 'rename' = 'rename', root?: string) => {
    const emit = root === undefined ? listeners.values().next().value : listeners.get(root);
    emit!(event, name);
  };
}

// Healthy subscriptions with no spontaneous test events.
const withoutWatch = watched;

const degraded = markdown('degradedneedle').replace(
  'type: decision',
  'type: decision\nstatus: bogus!',
);

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function blockWalk() {
  const entered = latch();
  const gate = latch();
  unblock = gate.resolve;
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(readdir).mockImplementation((async (...args: Parameters<typeof readdir>) => {
    entered.resolve();
    await gate.promise;
    return fs.readdir(...args);
  }) as typeof readdir);
  return { entered: entered.promise, release: gate.resolve };
}

async function seed(source: MemoryBundle, body: string, path = 'note.md'): Promise<void> {
  await mkdir(source.path, { recursive: true });
  await writeFile(file(source, path), body);
}

it('automatically builds a versioned corpus, ignoring legacy roots, and opens it after restart', async () => {
  withoutWatch();
  const source = bundle('source');
  const legacy = join(indexRoot, 'okf-live', 'frozen-selection');
  await mkdir(join(indexRoot, 'okf-live'), { recursive: true });
  const old = await createPersistentIndex(legacy);
  await old.applyBatch([
    { type: 'upsert', input: { path: 'bundle-0/note.md', markdown: markdown('legacyneedle') } },
  ]);
  await old.close();
  const lookup = await openPersistentReader(legacy);
  const inventory = lookup.listInventory({ limit: 10 });
  await lookup.close();

  await seed(source, `\uFEFF${markdown('actualneedle', 'old')}`);
  expect(await search.search('actualneedle', [source])).toMatchObject({
    hits: [],
    partial: true,
    freshness: 'unready',
  });
  expect(await search.refresh([source])).toMatchObject({ partial: false });
  expect((await search.search('actualneedle', [source])).hits[0]).toMatchObject({
    file: file(source),
    path: 'note.md',
    conformance: 'strict',
    historyCitations: [{ entryId: 'old' }],
  });
  expect((await search.search('legacyneedle', [source])).hits).toEqual([]);
  const reader = await openPersistentReader(indexFor([source]));
  try {
    expect(reader.lookup('bundle-0/note')?.fingerprint).toBe(
      `sha256:${hash('sha256', markdown('actualneedle', 'old'), 'hex')}`,
    );
  } finally {
    await reader.close();
  }
  await search.close();
  search = new MemorySearch(indexRoot);
  expect(await search.search('actualneedle', [source])).toMatchObject({
    freshness: 'lagging',
    metadataPending: true,
    hits: [{ path: 'note.md' }],
  });
  expect(await search.refresh([source])).toMatchObject({ partial: false });
  expect((await search.search('actualneedle', [source])).hits).toHaveLength(1);
  const unchanged = await openPersistentReader(legacy);
  try {
    expect(unchanged.listInventory({ limit: 10 })).toEqual(inventory);
  } finally {
    await unchanged.close();
  }
});

it('serves the committed scoped reader while the restart walk and publication are blocked', async () => {
  withoutWatch();
  const parent = bundle('parent');
  const nested = bundle('nested', file(parent, 'nested'));
  const registered = [parent, nested];
  const query = (term: string, selected = nested) =>
    search.search(term, [selected], { limit: 1 }, undefined, registered);
  for (let i = 0; i < 12; i++) await seed(parent, markdown('sharedneedle'), `${i}.md`);
  await seed(nested, markdown('sharedneedle', 'old'));
  await seed(nested, markdown('deletedneedle'), 'deleted.md');
  await seed(nested, degraded, 'warning.md');
  await search.refresh(registered);
  await search.close();

  await seed(nested, markdown('newneedle', 'new'));
  await rm(file(nested, 'deleted.md'));
  await rm(file(nested, 'warning.md'));
  await seed(nested, degraded, 'new-warning.md');
  const walk = await blockWalk();
  const publishEntered = latch();
  const publish = latch();
  unblock = () => {
    walk.release();
    publish.resolve();
  };
  vi.mocked(openPersistentWriter).mockClear();
  search = new MemorySearch(indexRoot);
  const catchup = search.refresh(registered);
  await walk.entered;
  const pending = await query('sharedneedle');
  expect(pending).toMatchObject({
    freshness: 'lagging',
    metadataPending: true,
    partial: true,
    warnings: expect.arrayContaining([expect.stringContaining('diagnostics are pending')]),
    hits: [{ bundle: 'nested', path: 'note.md', file: file(nested) }],
  });
  expect(pending.hits[0]).not.toHaveProperty('historyCitations');
  expect(pending.warnings).not.toEqual(
    expect.arrayContaining([expect.stringContaining('warning.md')]),
  );
  expect(await readKnowledge(config(registered), pending.hits[0]!)).toMatchObject({
    bundle: nested.name,
    path: 'note.md',
    content: expect.stringContaining('newneedle'),
  });
  expect((await query('sharedneedle', parent)).hits[0]?.bundle).toBe('parent');
  expect((await query('deletedneedle', parent)).hits).toEqual([]);
  expect((await query('deletedneedle')).hits).toHaveLength(1);
  expect((await query('newneedle')).hits).toEqual([]);
  expect(vi.mocked(openPersistentWriter)).not.toHaveBeenCalled();
  expect(await search.search('sharedneedle', [parent])).toMatchObject({
    freshness: 'unready',
    hits: [],
  });

  const native = await vi.importActual<typeof import('okf-search-native')>('okf-search-native');
  vi.mocked(openPersistentReader).mockImplementationOnce(async (path) => {
    publishEntered.resolve();
    await publish.promise;
    return native.openPersistentReader(path);
  });
  walk.release();
  await publishEntered.promise;
  // The batch has committed, but its new reader and metadata have not been published.
  expect(await query('sharedneedle')).toEqual(pending);
  expect((await query('newneedle')).hits).toEqual([]);
  publish.resolve();
  const warnings = [expect.stringContaining('/new-warning.md: degraded metadata')];
  expect(await catchup).toEqual({ partial: true, warnings });
  const updated = await query('newneedle');
  expect(updated).toMatchObject({
    warnings,
    hits: [{ historyCitations: [{ entryId: 'new' }] }],
  });
  expect(updated.freshness).toBeUndefined();
  expect(updated.metadataPending).toBeUndefined();
  expect((await query('deletedneedle')).hits).toEqual([]);
  expect((await query('sharedneedle')).hits).toEqual([]);
});

it.each(['missing', 'interrupted', 'unpublished batch'] as const)(
  'does not serve a %s initial publication, then recovers',
  async (initial) => {
    withoutWatch();
    const source = bundle('source');
    const missing = bundle('zzz');
    const registered = [source, missing];
    await seed(source, markdown('initialneedle'));
    if (initial !== 'missing') {
      // A native target can exist before Chronicles publishes a complete view.
      await mkdir(indexFor(registered), { recursive: true });
      const writer = await createPersistentIndex(indexFor(registered));
      if (initial === 'unpublished batch')
        await writer.applyBatch([
          {
            type: 'upsert',
            input: { path: 'bundle-0/note.md', markdown: markdown('initialneedle') },
          },
        ]);
      await writer.close();
    }
    expect(await search.refresh(registered)).toMatchObject({
      partial: true,
      freshness: 'unready',
      warnings: [
        expect.stringContaining('not ready'),
        expect.stringContaining('cannot read bundle'),
      ],
    });
    expect(
      (await search.search('initialneedle', [source], undefined, undefined, registered)).hits,
    ).toEqual([]);
    await mkdir(missing.path);
    expect(await search.refresh(registered)).toEqual({ partial: false, warnings: [] });
    expect(
      (await search.search('initialneedle', [source], undefined, undefined, registered)).hits,
    ).toHaveLength(1);
  },
);

it('serves a published empty corpus during restart even when the catch-up writer is blocked', async () => {
  withoutWatch();
  const source = bundle('empty');
  await mkdir(source.path);
  expect(await search.refresh([source])).toEqual({ partial: false, warnings: [] });
  await search.close();
  await seed(source, markdown('firstneedle'));

  const { openPersistentWriter: reopen } =
    await vi.importActual<typeof import('okf-search-native')>('okf-search-native');
  const entered = latch();
  const writer = latch();
  unblock = writer.resolve;
  vi.mocked(openPersistentWriter).mockImplementationOnce(async (path) => {
    entered.resolve();
    await writer.promise;
    return reopen(path);
  });
  search = new MemorySearch(indexRoot);
  const catchup = search.refresh([source]);
  await entered.promise;
  expect(await search.search('firstneedle', [source])).toMatchObject({
    hits: [],
    freshness: 'lagging',
    metadataPending: true,
  });
  writer.resolve();
  expect(await catchup).toEqual({ partial: false, warnings: [] });
  expect((await search.search('firstneedle', [source])).hits).toHaveLength(1);
});

it.each(['foreign copy', 'replaced directory', 'retargeted alias', 'invalid CURRENT'] as const)(
  'does not reopen a committed index with a %s',
  async (fault) => {
    withoutWatch();
    const physical = bundle('physical');
    let source = physical;
    await seed(physical, markdown('foreignneedle'));
    if (fault === 'retargeted alias') {
      source = bundle('alias');
      await symlink(physical.path, source.path);
    }
    expect(await search.refresh([source])).toEqual({ partial: false, warnings: [] });
    await search.close();
    const previous = indexFor([source]);
    if (fault === 'foreign copy') {
      source = bundle('foreign');
      await cp(previous, indexFor([source]), { recursive: true });
    } else if (fault === 'replaced directory') {
      await rename(physical.path, `${physical.path}-retired`);
    } else if (fault === 'retargeted alias') {
      const target = bundle('replacement');
      await mkdir(target.path);
      await rm(source.path);
      await symlink(target.path, source.path);
    } else {
      await writeFile(join(previous, 'CURRENT'), 'invalid target');
    }
    await seed(source, markdown('localneedle'));
    const walk = await blockWalk();
    search = new MemorySearch(indexRoot);
    const catchup = search.refresh([source]);
    await walk.entered;
    expect(await search.search('foreignneedle', [source])).toMatchObject({
      freshness: 'unready',
      hits: [],
    });
    walk.release();
    if (fault === 'invalid CURRENT') {
      expect(await catchup).toMatchObject({ freshness: 'unready' });
    } else {
      expect(await catchup).toEqual({ partial: false, warnings: [] });
      expect((await search.search('foreignneedle', [source])).hits).toEqual([]);
      expect((await search.search('localneedle', [source])).hits).toHaveLength(1);
      await search.close();
      search = new MemorySearch(indexRoot);
      expect(await search.search('localneedle', [source])).toMatchObject({
        hits: [{ file: file(source) }],
      });
    }
  },
);

it('invalidates the old binding before committing for replacement roots', async () => {
  withoutWatch();
  const source = bundle('source');
  const archived = `${source.path}-archived`;
  await seed(source, markdown('originalroot'));
  await search.refresh([source]);
  await rename(source.path, archived);
  await seed(source, markdown('replacementroot'));
  const native = await vi.importActual<typeof import('okf-search-native')>('okf-search-native');
  vi.mocked(openPersistentReader)
    .mockImplementationOnce(native.openPersistentReader) // inventory
    .mockRejectedValueOnce(new Error('publication interrupted'));
  expect(await search.refresh([source])).toMatchObject({ freshness: 'unready' });
  const committed = await native.openPersistentReader(indexFor([source]));
  try {
    expect(committed.search('replacementroot')).toHaveLength(1);
  } finally {
    await committed.close();
  }
  await search.close();
  await rm(source.path, { recursive: true });
  await rename(archived, source.path);
  const walk = await blockWalk();
  search = new MemorySearch(indexRoot);
  const catchup = search.refresh([source]);
  await walk.entered;
  expect(await search.search('replacementroot', [source])).toMatchObject({
    freshness: 'unready',
    hits: [],
  });
  walk.release();
  expect(await catchup).toEqual({ partial: false, warnings: [] });
  expect((await search.search('originalroot', [source])).hits).toHaveLength(1);
});

it('publishes exact writes and deletions while unrelated restart metadata is still pending', async () => {
  withoutWatch();
  const source = bundle('source');
  await seed(source, markdown('oldnote', 'old'));
  await seed(source, markdown('oldnote', 'unrelated'), 'unrelated.md');
  await seed(source, markdown('deletenote'), 'delete.md');
  await search.refresh([source]);
  await search.close();
  const walk = await blockWalk();
  search = new MemorySearch(indexRoot);
  const catchup = search.refresh([source]);
  await walk.entered;
  const settings = config([source]);
  const args = { bundle: source.name, path: 'note.md' };
  expect(
    await writeMemory(settings, { ...args, markdown: markdown('newnote', 'new') }),
  ).toMatchObject({ changed: true });
  expect(await search.changed([source], source, args.path)).toEqual({
    partial: false,
    warnings: [],
  });
  expect(await search.search('newnote', [source])).toMatchObject({
    metadataPending: true,
    hits: [{ path: args.path, historyCitations: [{ entryId: 'new' }] }],
  });
  const unrelated = await search.search('oldnote', [source]);
  expect(unrelated.hits).toEqual([expect.objectContaining({ path: 'unrelated.md' })]);
  expect(unrelated.hits[0]).not.toHaveProperty('historyCitations');
  await writeMemory(settings, { ...args, path: 'delete.md', action: 'delete' });
  expect(await search.changed([source], source, 'delete.md')).toEqual({
    partial: false,
    warnings: [],
  });
  expect((await search.search('deletenote', [source])).hits).toEqual([]);
  walk.release();
  await catchup;
  expect(await search.refresh([source])).toEqual({ partial: false, warnings: [] });
  expect(await search.search('oldnote', [source])).toMatchObject({
    partial: false,
    hits: [{ path: 'unrelated.md', historyCitations: [{ entryId: 'unrelated' }] }],
  });
});

it('shares one selection-independent index, filters before top 1, and does no warm query I/O', async () => {
  withoutWatch();
  const a = bundle('a');
  const b = bundle('b');
  await seed(a, markdown('rankingneedle'));
  await seed(b, '---\ntype: decision\n---\n# uncommon\nrankingneedle\n');
  for (let i = 0; i < 12; i++) await seed(a, markdown('rankingneedle'), `${i}.md`);
  expect(await search.refresh([a, b])).toEqual({ partial: false, warnings: [] });
  const io = [
    open,
    readdir,
    realpath,
    createPersistentIndex,
    openPersistentWriter,
    openPersistentReader,
    validateOkfDocument,
  ].map((fn) => vi.mocked(fn).mock.calls.length);
  const query = (selected: MemoryBundle[]) =>
    search.search('rankingneedle', selected, { limit: 1 }, undefined, [b, a]);
  expect((await query([a])).hits[0]?.bundle).toBe('a');
  expect((await query([a, b])).hits[0]?.bundle).toBe('a');
  expect((await query([b])).hits[0]?.bundle).toBe('b');
  expect((await query([])).hits).toEqual([]);
  expect(
    [
      open,
      readdir,
      realpath,
      createPersistentIndex,
      openPersistentWriter,
      openPersistentReader,
      validateOkfDocument,
    ].map((fn) => vi.mocked(fn).mock.calls.length),
  ).toEqual(io);
  expect(await readdir(join(indexRoot, 'okf-single-v1'))).toHaveLength(1);
});

it('isolates nested ownership, registration removals, and the same name at a different root', async () => {
  withoutWatch();
  const parent = bundle('parent');
  const child = bundle('child', join(parent.path, 'nested'));
  const other = bundle('parent', join(directory, 'other-root'));
  await seed(parent, markdown('parentneedle'));
  await seed(child, markdown('childneedle'));
  await seed(other, markdown('otherneedle'));
  await search.refresh([parent, child]);
  expect(
    await search.search('childneedle', [parent], undefined, undefined, [child, parent]),
  ).toMatchObject({ hits: [], partial: false });
  expect(
    (await search.search('childneedle', [child], undefined, undefined, [parent, child])).hits[0]
      ?.bundle,
  ).toBe('child');
  expect((await search.search('childneedle', [parent])).freshness).toBe('unready');
  await search.refresh([parent]);
  await search.refresh([other]);
  expect((await search.search('childneedle', [parent])).hits[0]?.bundle).toBe('parent');
  expect((await search.search('otherneedle', [other])).hits[0]?.file).toBe(file(other));
  expect((await search.search('childneedle', [other])).hits).toEqual([]);
  expect(
    (await search.search('childneedle', [parent], undefined, undefined, [child, parent])).hits,
  ).toEqual([]);
  await expect(
    search.search('childneedle', [child], undefined, undefined, [parent]),
  ).rejects.toThrow('not registered');
  expect(await readdir(join(indexRoot, 'okf-single-v1'))).toHaveLength(3);
});

it('publishes real guarded writes, edits, and deletes with only exact-path ingestion', async () => {
  withoutWatch();
  const source = bundle('source');
  const other = bundle('aaa');
  await mkdir(other.path);
  await mkdir(source.path);
  const settings = config([source, other]);
  await search.refresh(settings.bundles);
  const args = { bundle: source.name, path: 'deep/new/note.md' };
  const query = (term: string) =>
    search.search(term, [source], undefined, undefined, settings.bundles);
  const enumerations = vi.mocked(readdir).mock.calls.length;
  const notify = async () =>
    expect(await search.changed(settings.bundles, source, args.path)).toMatchObject({
      partial: false,
    });
  expect(
    await writeMemory(settings, { ...args, markdown: markdown('exactold', 'old') }),
  ).toMatchObject({ changed: true });
  await notify();
  expect((await query('exactold')).hits[0]?.historyCitations?.[0]?.entryId).toBe('old');
  expect(
    await writeMemory(settings, { ...args, markdown: markdown('exactold', 'old') }),
  ).toMatchObject({ changed: false });
  expect(
    await writeMemory(settings, { ...args, markdown: markdown('exactnew', 'new') }),
  ).toMatchObject({ changed: true });
  await notify();
  await notify(); // Delayed notification must not replay previous Markdown.
  expect((await query('exactnew')).hits[0]?.historyCitations?.[0]?.entryId).toBe('new');
  expect((await query('exactold')).hits).toEqual([]);
  expect(await writeMemory(settings, { ...args, action: 'delete' })).toMatchObject({
    changed: true,
  });
  await notify();
  expect((await query('exactnew')).hits).toEqual([]);
  expect(vi.mocked(readdir).mock.calls.length).toBe(enumerations);
});

it('uses the on-disk spelling in the exact write, section guard, and alias deletion', async ({
  skip,
}) => {
  withoutWatch();
  const source = bundle('source');
  const nfd = 'e\u0301.md';
  const nfc = '\u00e9.md';
  await seed(source, markdown('aliasold'), nfd);
  const [stored] = await readdir(source.path);
  const alias = stored === nfc ? nfd : nfc;
  await realpath(file(source, alias)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') skip();
    throw error;
  });
  const args = { bundle: source.name, path: alias };
  await search.refresh([source]);
  const limit = 65530 - Buffer.byteLength(`bundle-0/${stored!.slice(0, -3)}#`);
  await expect(
    writeMemory(config([source]), { ...args, markdown: markdown('x'.repeat(limit + 1)) }),
  ).rejects.toThrow('No file was changed');
  expect((await search.search('aliasold', [source])).hits).toHaveLength(1);
  await writeMemory(config([source]), { ...args, markdown: markdown('aliasnew') });
  expect(await search.changed([source], source, alias)).toEqual({ partial: false, warnings: [] });
  expect((await search.search('aliasnew', [source])).hits).toEqual([
    expect.objectContaining({ path: stored }),
  ]);
  expect((await search.search('aliasold', [source])).hits).toEqual([]);
  await writeMemory(config([source]), { ...args, action: 'delete' });
  expect(await search.changed([source], source, alias)).toEqual({ partial: false, warnings: [] });
  expect((await search.search('aliasnew', [source])).hits).toEqual([]);
});

it('does not treat inaccessible or unauthorized change paths as deletion', async () => {
  withoutWatch();
  const parent = bundle('parent');
  const child = bundle('child', join(parent.path, 'nested'));
  const registered = [parent, child];
  await seed(parent, markdown('savedneedle'));
  await seed(child, markdown('ownedneedle'));
  await search.refresh(registered);
  expect(() => search.changed(registered, bundle('parent', child.path), 'note.md')).toThrow(
    'not registered',
  );
  expect(() => search.changed(registered, parent, '../note.md')).toThrow(
    'Invalid memory change path',
  );
  expect(await search.changed(registered, parent, 'nested/note.md')).toMatchObject({
    partial: true,
    warnings: [expect.stringContaining('does not belong')],
  });
  await rename(file(parent), file(parent, 'old.md'));
  await symlink(file(child), file(parent));
  expect(await search.changed(registered, parent, 'note.md')).toMatchObject({
    partial: true,
    warnings: [expect.stringContaining('symbolic link')],
  });
  expect(
    await search.search('savedneedle', [parent], undefined, undefined, registered),
  ).toMatchObject({
    freshness: 'lagging',
    hits: [expect.objectContaining({ file: file(parent) })],
  });
});

it.each(['RPC', 'watch'] as const)(
  'keeps the previous view while an older scan is blocked; %s exact ingestion fences it',
  async (notification) => {
    const event = watched();
    const a = bundle('a');
    const b = bundle('b');
    const registered = [a, b];
    await seed(a, markdown('previousneedle', 'old'));
    await seed(b, degraded);
    const healthy = await search.refresh(registered);
    expect(healthy.warnings).toEqual([expect.stringContaining('degraded metadata')]);
    const entered = latch();
    const gate = latch();
    unblock = () => gate.resolve();
    const { readdir: original } =
      await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const blockedRoot = await realpath(b.path);
    vi.mocked(readdir).mockImplementation((async (...args: Parameters<typeof readdir>) => {
      if (args[0] === blockedRoot) {
        entered.resolve();
        await gate.promise;
      }
      return original(...args);
    }) as typeof readdir);
    const scan = search.refresh(registered);
    await entered.promise;
    await writeFile(file(a), markdown('exactneedle', 'new'));
    await writeFile(file(b), markdown('newb'));
    const read = (term: string) => search.search(term, registered);
    expect(await read('previousneedle')).toMatchObject({
      warnings: healthy.warnings,
      hits: [{ historyCitations: [{ entryId: 'old' }] }],
    });
    if (notification === 'RPC') {
      expect(await search.changed(registered, a, 'note.md')).toMatchObject({ partial: false });
    } else {
      event('note.md', 'rename', await realpath(a.path));
      expect(await read('previousneedle')).toMatchObject({ freshness: 'lagging' });
    }
    await vi.waitFor(async () =>
      expect(await read('exactneedle')).toMatchObject({
        warnings: healthy.warnings,
        hits: [{ historyCitations: [{ entryId: 'new' }] }],
      }),
    );
    unblock();
    expect(await scan).toMatchObject({
      freshness: 'lagging',
      warnings: ['Memory index has pending source changes.', ...healthy.warnings],
    });
    expect((await read('previousneedle')).hits).toEqual([]);
    expect((await read('exactneedle')).hits).toHaveLength(1);
    expect((await search.refresh(registered)).warnings).toEqual([]);
  },
);

it('runs an explicit refresh after a walk that had already listed the source', async () => {
  withoutWatch();
  const source = bundle('source');
  await seed(source, markdown('previousneedle'));
  await search.refresh([source]);

  const listed = latch();
  const gate = latch();
  unblock = gate.resolve;
  const { readdir: original } =
    await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(readdir).mockImplementationOnce((async (...args: Parameters<typeof readdir>) => {
    const entries = await original(...args);
    listed.resolve();
    await gate.promise;
    return entries;
  }) as typeof readdir);
  const older = search.refresh([source]);
  await listed.promise;
  await seed(source, markdown('addedneedle'), 'added.md');
  // The watcher has not delivered the edit, so a shared revision cannot prove a shared walk.
  const requested = search.refresh([source]);
  const alsoRequested = search.refresh([source]);
  gate.resolve();
  await older;
  await expect(requested).resolves.toEqual({ partial: false, warnings: [] });
  await expect(alsoRequested).resolves.toEqual({ partial: false, warnings: [] });
  expect(await search.search('addedneedle', [source])).toMatchObject({
    hits: [{ path: 'added.md' }],
  });
  expect(vi.mocked(readdir)).toHaveBeenCalledTimes(3);
});

it('retains a previous complete view when reconciliation is incomplete, then converges', async () => {
  withoutWatch();
  const source = bundle('source');
  const second = bundle('zzz');
  const registered = [source, second];
  await seed(source, markdown('retainedneedle', 'retained'));
  await seed(second, markdown('otherneedle'));
  await search.refresh(registered);
  await rm(file(source));
  await rm(second.path, { recursive: true });
  expect(await search.refresh(registered)).toMatchObject({ freshness: 'lagging', partial: true });
  expect(await search.search('retainedneedle', registered)).toMatchObject({
    freshness: 'lagging',
    hits: [{ historyCitations: [{ entryId: 'retained' }] }],
  });
  const reader = await openPersistentReader(indexFor(registered));
  try {
    expect(reader.listInventory({ limit: 10 }).entries).toHaveLength(2);
  } finally {
    await reader.close();
  }
  await mkdir(second.path);
  expect(await search.refresh(registered)).toMatchObject({ partial: false });
  expect((await search.search('retainedneedle', registered)).hits).toEqual([]);
});

async function writerRefreshFault() {
  const { createPersistentIndex: create, openPersistentWriter: reopen } =
    await vi.importActual<typeof import('okf-search-native')>('okf-search-native');
  let inject = false;
  vi.mocked(createPersistentIndex).mockImplementationOnce(async (path) => {
    const writer = await create(path);
    const apply = writer.applyBatch.bind(writer);
    vi.spyOn(writer, 'applyBatch').mockImplementation(async (ops) => {
      const committed = await apply(ops);
      if (!inject) return committed;
      inject = false;
      return { ...committed, refreshError: 'native writer refresh failed' };
    });
    return writer;
  });
  return {
    inject: () => {
      inject = true;
    },
    reopen,
  };
}

it.each(['exact', 'full'] as const)(
  'keeps the %s commit visible while its writer cannot reopen',
  async (mode) => {
    withoutWatch();
    const source = bundle('source');
    const { inject, reopen } = await writerRefreshFault();
    await seed(source, markdown('coherentneedle', 'old'));
    expect(await search.refresh([source])).toEqual({ partial: false, warnings: [] });
    await writeFile(file(source), markdown('coherentneedle', 'committed'));
    inject();
    const openWriter = vi.mocked(openPersistentWriter);
    openWriter.mockRejectedValue(new Error('writer reopen blocked'));
    const update = () =>
      mode === 'exact' ? search.changed([source], source, 'note.md') : search.refresh([source]);
    const query = () => search.search('coherentneedle', [source]);
    const warning = expect.stringMatching(
      /^OKF committed, writer needs reopen: .*writer reopen blocked/u,
    );

    expect(await update()).toEqual({ partial: true, warnings: [warning] });
    expect(openWriter).toHaveBeenCalledWith(indexFor([source]));
    expect(await query()).toMatchObject({
      partial: true,
      warnings: [warning],
      hits: [{ historyCitations: [{ entryId: 'committed' }] }],
    });
    expect((await query()).freshness).toBeUndefined();
    // An unchanged source is still committed, even when a second repair attempt fails.
    expect(await update()).toEqual({ partial: true, warnings: [warning] });

    openWriter.mockImplementation(reopen);
    expect(await update()).toEqual({ partial: false, warnings: [] });
    expect(await query()).toMatchObject({
      partial: false,
      warnings: [],
      hits: [{ historyCitations: [{ entryId: 'committed' }] }],
    });

    await writeFile(file(source), markdown('coherentneedle', 'later'));
    expect(await update()).toEqual({ partial: false, warnings: [] });
    expect(await query()).toMatchObject({ hits: [{ historyCitations: [{ entryId: 'later' }] }] });
  },
);

it.each(['RPC', 'watcher'] as const)(
  'does not report source lag during a %s exact writer reopen unless another change is waiting',
  async (mode) => {
    const event = watched();
    const source = bundle('source');
    const { inject, reopen } = await writerRefreshFault();
    await seed(source, markdown('coherentneedle', 'old'));
    await seed(source, markdown('beforequeued'), 'queued.md');
    expect(await search.refresh([source])).toEqual({ partial: false, warnings: [] });

    const entered = latch();
    const gate = latch();
    unblock = gate.resolve;
    vi.mocked(openPersistentWriter).mockImplementationOnce(async (path) => {
      entered.resolve();
      await gate.promise;
      return reopen(path);
    });
    const notify = (path: string) =>
      mode === 'RPC' ? search.changed([source], source, path) : event(path);
    const query = (q: string) => search.search(q, [source]);
    await writeFile(file(source), markdown('coherentneedle', 'committed'));
    inject();
    const first = notify('note.md');
    await entered.promise;
    const published = await query('coherentneedle');
    expect(published).toMatchObject({
      partial: true,
      warnings: ['OKF committed, writer needs reopen: native writer refresh failed'],
      hits: [{ historyCitations: [{ entryId: 'committed' }] }],
    });
    expect(published.freshness).toBeUndefined();

    await writeFile(file(source, 'queued.md'), markdown('afterqueued'));
    const second = notify('queued.md');
    expect(await query('afterqueued')).toMatchObject({ freshness: 'lagging', hits: [] });
    expect((await query('beforequeued')).hits).toHaveLength(1);
    gate.resolve();
    if (mode === 'RPC') {
      expect(await first).toEqual({ partial: false, warnings: [] });
      expect(await second).toEqual({ partial: false, warnings: [] });
    }
    await vi.waitFor(
      async () =>
        expect(await query('afterqueued')).toMatchObject({
          partial: false,
          warnings: [],
          hits: [{ path: 'queued.md' }],
        }),
      { timeout: 5000 },
    );
    expect((await query('beforequeued')).hits).toEqual([]);
  },
);

it('does not attach new provenance when a committed write cannot open its reader', async () => {
  withoutWatch();
  const source = bundle('source');
  await seed(source, markdown('coherentneedle', 'old'));
  await search.refresh([source]);
  await writeFile(file(source), markdown('coherentneedle', 'new'));
  vi.mocked(openPersistentReader).mockRejectedValueOnce(new Error('reader open failed'));
  expect(await search.changed([source], source, 'note.md')).toMatchObject({
    partial: true,
    freshness: 'lagging',
  });
  expect(await search.search('coherentneedle', [source])).toMatchObject({
    freshness: 'lagging',
    hits: [{ historyCitations: [{ entryId: 'old' }] }],
  });
  expect(await search.refresh([source])).toMatchObject({ partial: false });
  expect(await search.search('coherentneedle', [source])).toMatchObject({
    hits: [{ historyCitations: [{ entryId: 'new' }] }],
  });
});

it.each(['', 'nested/'])('real watcher ingests edits without a walk (%j)', async (prefix) => {
  const source = bundle('source');
  const note = `${prefix}note.md`;
  const moved = `${prefix}moved.md`;
  const sibling = `${prefix}sibling.md`;
  if (prefix) await mkdir(file(source, prefix), { recursive: true });
  await seed(source, markdown('oldsibling'), sibling);
  await search.refresh([source]);
  await vi.waitFor(async () =>
    expect((await search.search('oldsibling', [source])).partial).toBe(false),
  );
  const walked = vi.mocked(readdir).mock.calls.length;
  const opened = vi.mocked(open).mock.calls.length;
  const save = (term: string) =>
    writeMemory(config([source]), {
      bundle: source.name,
      path: note,
      markdown: markdown(term, 'new'),
    });
  expect(await save('watchold')).toMatchObject({ changed: true });
  await vi.waitFor(async () =>
    expect((await search.search('watchold', [source])).hits).toHaveLength(1),
  );
  expect(await save('watchnew')).toMatchObject({ changed: true });
  // Deliberately omit knowledge_changed. Only the watcher can publish the tool's rename.
  await vi.waitFor(
    async () =>
      expect(await search.search('watchnew', [source])).toMatchObject({
        partial: false,
        hits: [{ path: note, historyCitations: [{ entryId: 'new' }] }],
      }),
    { timeout: 5000 },
  );
  await rename(file(source, note), file(source, moved));
  await vi.waitFor(
    async () =>
      expect(await search.search('watchnew', [source])).toMatchObject({
        partial: false,
        hits: [{ path: moved }],
      }),
    { timeout: 5000 },
  );
  await rm(file(source, moved));
  await vi.waitFor(
    async () =>
      expect(await search.search('watchnew', [source])).toMatchObject({
        partial: false,
        hits: [],
      }),
    { timeout: 5000 },
  );
  expect(vi.mocked(readdir).mock.calls.slice(walked)).toEqual([]);
  const corpusReads = vi
    .mocked(open)
    .mock.calls.slice(opened)
    .map(([path]) => String(path))
    .filter((path) => path.startsWith(`${source.path}/`) && path.endsWith('.md'));
  expect(corpusReads).toContain(file(source, note));
  expect(corpusReads).not.toContain(file(source, sibling));
});

it('reports pending named events, then publishes exact diagnostics in walk order', async () => {
  const event = watched();
  const source = bundle('source');
  await seed(source, degraded, 'z.md');
  await seed(source, degraded, 'a.md');
  await seed(source, markdown('badpath'), 'invalid\\path.md');
  await mkdir(file(source, 'a'));
  await search.refresh([source]);
  const term = 'degradedneedle';
  const query = () => search.search(term, [source]);
  expect((await query()).warnings).toEqual([
    expect.stringContaining('/a.md: degraded metadata'),
    expect.stringContaining('/invalid\\path.md: skipped: invalid knowledge path'),
    expect.stringContaining('/z.md: degraded metadata'),
  ]);
  await seed(source, degraded, 'a/sub.md');
  event('a/sub.md');
  expect(await query()).toMatchObject({
    freshness: 'lagging',
    hits: [expect.anything(), expect.anything()],
  });
  await vi.waitFor(
    async () =>
      expect((await query()).warnings).toEqual([
        expect.stringContaining('/a/sub.md: degraded metadata'),
        expect.stringContaining('/a.md: degraded metadata'),
        expect.stringContaining('/invalid\\path.md: skipped: invalid knowledge path'),
        expect.stringContaining('/z.md: degraded metadata'),
      ]),
    { timeout: 5_000 },
  );
  expect((await query()).freshness).toBeUndefined();
  await rm(file(source, 'a/sub.md'));
  event('a/sub.md');
  await vi.waitFor(async () => expect((await query()).warnings).toHaveLength(3), {
    timeout: 5_000,
  });
}, 15_000);

it('reconciles from source after a watch burst exceeds the exact-path buffer', async () => {
  const event = watched();
  const source = bundle('source');
  await seed(source, markdown('overflowold'));
  await search.refresh([source]);
  const walked = vi.mocked(readdir).mock.calls.length;
  // The changed file's own event is missing. A bounded overflow must recover anyway.
  await writeFile(file(source), markdown('overflownew'));
  for (let i = 0; i < 129; i++) event(`change-${i}.md`);
  expect(await search.search('overflowold', [source])).toMatchObject({
    freshness: 'lagging',
    hits: [{ path: 'note.md' }],
  });
  await vi.waitFor(
    async () =>
      expect(await search.search('overflownew', [source])).toMatchObject({
        partial: false,
        hits: [{ path: 'note.md' }],
      }),
    { timeout: 5_000 },
  );
  expect(vi.mocked(readdir).mock.calls.length).toBeGreaterThan(walked);
}, 10_000);

it('reports lag when a root cannot be watched, and recovers when a later scan re-arms it', async () => {
  vi.mocked(watch).mockImplementation(() => {
    throw new Error('watch unavailable');
  });
  const source = bundle('source');
  await seed(source, markdown('unwatchedneedle'));
  expect(await search.refresh([source])).toMatchObject({
    freshness: 'lagging',
    warnings: [expect.stringContaining('watcher unavailable')],
  });
  expect(await search.search('unwatchedneedle', [source])).toMatchObject({
    freshness: 'lagging',
    hits: [{ path: 'note.md' }],
  });
  watched();
  expect(await search.refresh([source])).toEqual({ partial: false, warnings: [] });
});

it('reconciles external edits, renames, deletes and new directories via filesystem events', async () => {
  const source = bundle('source');
  await seed(source, markdown('externalold', 'old'));
  await search.refresh([source]);
  const info = await stat(file(source));
  await writeFile(file(source), markdown('externalnew', 'new'));
  await utimes(file(source), info.atime, info.mtime);
  await mkdir(file(source, 'newdir'));
  await rename(file(source), file(source, 'newdir/renamed.md'));
  await writeFile(file(source, 'created.md'), markdown('createdneedle'));
  await vi.waitFor(
    async () => {
      expect(await search.search('externalnew', [source])).toMatchObject({
        partial: false,
        hits: [{ file: file(source, 'newdir/renamed.md'), historyCitations: [{ entryId: 'new' }] }],
      });
      expect((await search.search('externalold', [source])).hits).toEqual([]);
      expect((await search.search('createdneedle', [source])).hits).toHaveLength(1);
    },
    { timeout: 5_000 },
  );
  await rm(file(source, 'newdir/renamed.md'));
  await vi.waitFor(
    async () =>
      expect(await search.search('externalnew', [source])).toMatchObject({
        partial: false,
        hits: [],
      }),
    { timeout: 5_000 },
  );
});

it('periodically reconciles missed changes and stops on shutdown', async () => {
  withoutWatch();
  await search.close();
  search = new MemorySearch(indexRoot, 100);
  const source = bundle('source');
  await seed(source, markdown('missedold'));
  await search.refresh([source]);
  await writeFile(file(source), markdown('missednew'));
  await vi.waitFor(async () =>
    expect((await search.search('missednew', [source])).hits).toHaveLength(1),
  );
  await search.close();
  await expect(search.search('missednew', [source])).rejects.toThrow('shut down');
});

it('snapshots selected diagnostics and excludes oversized native IDs without losing good hits', async () => {
  withoutWatch();
  const a = bundle('a');
  const b = bundle('b');
  const registered = [a, b];
  await seed(a, markdown('goodneedle'));
  await seed(a, markdown('x'.repeat(65531)), 'oversized.md');
  await seed(b, degraded);
  await search.refresh(registered);
  const query = (selected: MemoryBundle[]) =>
    search.search('goodneedle', selected, undefined, undefined, registered);
  expect(await query([a])).toMatchObject({
    hits: [{ bundle: 'a' }],
    partial: true,
    completeWithExclusions: true,
    warnings: [expect.stringContaining('sectionId')],
  });
  expect(await query([b])).toMatchObject({
    hits: [],
    partial: true,
    warnings: [expect.stringContaining('degraded metadata')],
  });
  expect((await query(registered)).completeWithExclusions).toBeUndefined();
});
