import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createPersistentIndex,
  openPersistentReader,
  openPersistentWriter,
  type OkfSearchOptions,
  validateOkfDocument,
} from 'okf-search-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MemoryBundle, MemoryConfig } from '../extensions/chronicles/memory/config.js';
import { readKnowledge } from '../extensions/chronicles/memory/read.js';
import { MemorySearch } from '../extensions/chronicles/memory/search.js';
import { writeMemory } from '../extensions/chronicles/memory/write.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, open: vi.fn(original.open) };
});

vi.mock('okf-search-native', async (importOriginal) => {
  const original = await importOriginal<typeof import('okf-search-native')>();
  return {
    ...original,
    createPersistentIndex: vi.fn(original.createPersistentIndex),
    openPersistentReader: vi.fn(original.openPersistentReader),
    validateOkfDocument: vi.fn(original.validateOkfDocument),
  };
});

let directory: string;
let indexRoot: string;
let search: MemorySearch;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'chronicles-knowledge-search-'));
  indexRoot = join(directory, 'index');
  search = new MemorySearch(indexRoot);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await search.close();
  await rm(directory, { recursive: true, force: true });
});

const markdown = (term: string) => `---\ntype: decision\n---\n# ${term}\n${term}\n`;
const bundle = (name: string): MemoryBundle => ({
  name,
  description: name,
  path: join(directory, name),
  readOnly: false,
});
const note = (source: MemoryBundle) => join(source.path, 'note.md');
const configFor = (source: MemoryBundle): MemoryConfig => ({
  enabled: true,
  readOnly: false,
  guidanceFile: join(directory, 'guidance.md'),
  defaultGuidanceFile: join(directory, 'guidance.md'),
  bundles: [source],
  groups: [],
});
function indexFor(source: MemoryBundle): string {
  const key = createHash('sha256')
    .update(JSON.stringify([[source.name, source.path]]))
    .digest('hex');
  return join(indexRoot, 'okf-live', key);
}

it('round trips an imported BOM note with strict conformance and the BOM-free index fingerprint', async () => {
  const source = bundle('source');
  await mkdir(source.path);
  const text = markdown('bomneedle');
  const original = `\uFEFF${text}`;
  await writeFile(note(source), original);
  const result = await search.search('bomneedle', [source]);
  expect(result).toMatchObject({
    hits: [{ path: 'note.md', conformance: 'strict' }],
    warnings: [],
  });
  const reader = await openPersistentReader(indexFor(source));
  try {
    expect(reader.listInventory({ limit: 1 }).entries).toMatchObject([
      { fingerprint: `sha256:${createHash('sha256').update(text).digest('hex')}` },
    ]);
  } finally {
    await reader.close();
  }
  const config = configFor(source);
  const { bundle: name, path } = result.hits[0]!;
  const { content } = await readKnowledge(config, { bundle: name, path });
  expect(content).toBe(original);
  const save = { bundle: name, path, markdown: content };
  await expect(writeMemory(config, save)).resolves.toMatchObject({
    changed: false,
    conformance: 'strict',
  });
  const edited = `${content}One more line.\r\n`;
  await expect(writeMemory(config, { ...save, markdown: edited })).resolves.toMatchObject({
    changed: true,
    bytes: Buffer.byteLength(edited),
    conformance: 'strict',
  });
  expect(await readFile(note(source))).toEqual(Buffer.from(edited));
  await expect(writeMemory(config, { ...save, markdown: `\uFEFF${content}` })).rejects.toThrow(
    'strict OKF validation',
  );
});

it.skipIf(process.platform === 'win32')(
  'warns on an unsupported imported locator and returns a readable sibling',
  async () => {
    const source = bundle('source');
    await mkdir(source.path);
    const text = markdown('portableneedle');
    const unsupported = 'imported\\guide.md';
    await writeFile(join(source.path, unsupported), text);
    await writeFile(join(source.path, 'readable sibling.md'), text);
    const config = configFor(source);
    await expect(readKnowledge(config, { bundle: source.name, path: unsupported })).rejects.toThrow(
      'Invalid knowledge path',
    );
    const result = await search.search('portableneedle', [source]);
    expect(result.hits.map((hit) => hit.path)).toEqual(['readable sibling.md']);
    expect(result.partial).toBe(true);
    expect(result.warnings).toEqual([expect.stringContaining(unsupported)]);
    const { bundle: name, path } = result.hits[0]!;
    await expect(readKnowledge(config, { bundle: name, path })).resolves.toMatchObject({
      content: text,
    });
  },
);

it('backfills ranked matches on incomplete scans without consuming retained stale inventory', async () => {
  const source = bundle('source');
  await mkdir(source.path);
  const visible = Array.from({ length: 11 }, (_, i) => `visible-${String(i).padStart(2, '0')}.md`);
  const citations = Array.from(
    { length: 65 },
    (_, i) => `  - resource: 'pi-chronicles://entry/fixture/entry-${i}'`,
  );
  const contents = '---\ntype: decision\n---\n# Study\nOne occurrence of velvetmango here.\n';
  await Promise.all(
    visible.map((name, i) =>
      writeFile(
        join(source.path, name),
        i === 1
          ? contents.replace(
              'type: decision\n',
              `type: decision\nsources:\n${citations.join('\n')}\n`,
            )
          : contents,
      ),
    ),
  );
  await writeFile(join(source.path, 'best.md'), markdown('velvetmango velvetmango velvetmango'));
  await writeFile(join(source.path, 'nonmatching.md'), markdown('unrelated'));
  const query = (options?: OkfSearchOptions) => search.search('velvetmango', [source], options);
  const initial = await query({ limit: 20, fields: ['title', 'body'], match: 'all' });
  expect(initial.hits.map((hit) => hit.path)).toEqual(['best.md', ...visible]);
  await Promise.all(['best.md', 'nonmatching.md'].map((name) => rm(join(source.path, name))));
  const corrupt = join(source.path, 'invalid-utf8.md');
  await writeFile(corrupt, Buffer.from([0xff]));
  const reader = await openPersistentReader(indexFor(source));
  try {
    const one = await query({ limit: 1, fields: ['title', 'body'], match: 'all' });
    const ten = await query();
    expect.soft(one.hits).toEqual(initial.hits.slice(1, 2));
    expect.soft(ten.hits.map((hit) => hit.path)).toEqual(visible.slice(0, 10));
    expect(one.partial).toBe(true);
    expect(one.warnings).toEqual([
      expect.stringContaining('invalid-utf8.md'),
      expect.stringContaining('bundle-0/best.md no longer maps'),
    ]);
    expect((await query({ limit: 0 })).hits).toEqual([]);
    await expect(query({ limit: 0, fields: [] })).rejects.toThrow('fields');
    await expect(query({ limit: -1 })).rejects.toThrow('options.limit');
    await expect(query({ limit: null as unknown as number })).rejects.toThrow('options.limit');
    expect(reader.lookup('bundle-0/best')).not.toBeNull();
    expect(reader.lookup('bundle-0/nonmatching')).not.toBeNull();
    await rm(corrupt);
    expect((await query({ limit: 1 })).warnings).toEqual([]);
    await reader.refresh();
    expect(reader.lookup('bundle-0/best')).toBeNull();
    expect(reader.lookup('bundle-0/nonmatching')).toBeNull();
  } finally {
    await reader.close();
  }
});

it('caps extra native hits on incomplete scans with many retained stale documents', async () => {
  const source = bundle('source');
  await mkdir(source.path);
  const stale = ['00-stale.md', ...Array.from({ length: 24 }, (_, i) => `stale-${i}.md`)];
  await Promise.all(
    stale.map((name) => writeFile(join(source.path, name), markdown('capfill capmiss'))),
  );
  await writeFile(join(source.path, '01-near.md'), markdown('capfill filler'));
  await writeFile(join(source.path, 'zz-deep.md'), markdown('capmiss filler'));

  const { openPersistentReader: openReader } =
    await vi.importActual<typeof import('okf-search-native')>('okf-search-native');
  const opened = vi.mocked(openPersistentReader);
  opened.mockImplementationOnce(async (path) => {
    const reader = await openReader(path);
    vi.spyOn(reader, 'search');
    return reader;
  });
  const query = (term: string, limit: number) =>
    search.search(term, [source], { limit, fields: ['body'] });
  const fullNear = await query('capfill', 26);
  const fullDeep = await query('capmiss', 26);
  expect(fullNear.hits.slice(0, 2).map((hit) => hit.path)).toEqual(['00-stale.md', '01-near.md']);
  expect(fullDeep.hits).toHaveLength(26);
  expect(fullDeep.hits[25]?.path).toBe('zz-deep.md');
  const reader: Awaited<ReturnType<typeof openPersistentReader>> =
    await opened.mock.results[0]!.value;
  const nativeSearch = vi.mocked(reader.search);
  const inventory = reader.listInventory({ limit: 100 }).entries;
  expect(inventory).toHaveLength(27);
  nativeSearch.mockClear();

  await Promise.all(stale.map((name) => rm(join(source.path, name))));
  await writeFile(join(source.path, 'invalid-utf8.md'), Buffer.from([0xff]));
  const near = await query('capfill', 1);
  const deep = await query('capmiss', 1);
  const retained = reader.listInventory({ limit: 100 }).entries;
  console.info('Bounded stale backfill:', {
    nativeLimits: nativeSearch.mock.calls.map(([, options]) => options?.limit),
    retainedDocuments: retained.length,
    retainedStale: stale.length,
    nearHits: near.hits.length,
    deepHits: deep.hits.length,
    deepPartial: deep.partial,
    deepWarnings: deep.warnings.length,
  });
  expect.soft(nativeSearch.mock.calls).toEqual([
    ['capfill', { limit: 21, fields: ['body'] }],
    ['capmiss', { limit: 21, fields: ['body'] }],
  ]);
  expect(near.hits).toEqual(fullNear.hits.slice(1, 2));
  expect.soft(deep.hits).toEqual([]);
  expect(deep.partial).toBe(true);
  expect(deep.warnings).toEqual(
    expect.arrayContaining([
      expect.stringContaining('invalid-utf8.md'),
      expect.stringContaining('bundle-0/00-stale.md no longer maps'),
    ]),
  );
  expect(retained).toEqual(inventory);
});

it('reuses separate views when only effective nested exclusions differ', async () => {
  const source = bundle('source');
  const nested = { ...bundle('nested'), path: join(source.path, 'child') };
  const pruned = ['child/deeper', '.hidden/deeper', 'node_modules/deeper'].map((path) => ({
    ...bundle(path),
    path: join(source.path, path),
  }));
  for (const folder of [nested, ...pruned]) {
    await mkdir(folder.path, { recursive: true });
    await writeFile(note(folder), markdown('scopeneedle'));
  }
  await writeFile(note(source), markdown('scopeneedle'));
  const { createPersistentIndex: create } =
    await vi.importActual<typeof import('okf-search-native')>('okf-search-native');
  const observeBatches = async (path: string) => {
    const writer = await create(path);
    vi.spyOn(writer, 'applyBatch');
    return writer;
  };
  const created = vi.mocked(createPersistentIndex);
  created.mockImplementationOnce(observeBatches).mockImplementationOnce(observeBatches);
  const query = (...registered: MemoryBundle[]) =>
    search.search('scopeneedle', [source], undefined, undefined, [source, ...registered]);
  const all = await query();
  expect(all.hits.map((hit) => hit.path).sort()).toEqual([
    'child/deeper/note.md',
    'child/note.md',
    'note.md',
  ]);
  const withoutNested = await query(nested);
  expect(withoutNested.hits.map((hit) => hit.path)).toEqual(['note.md']);
  const unrestricted = indexFor(source);
  const live = join(indexRoot, 'okf-live');
  const dirs = (await readdir(live)).sort();
  expect(dirs).toHaveLength(2);
  const restricted = dirs.map((key) => join(live, key)).find((path) => path !== unrestricted)!;
  expect(created.mock.calls).toEqual([[unrestricted], [restricted]]);
  const fullWriter = await created.mock.results[0]!.value;
  const restrictedWriter = await created.mock.results[1]!.value;
  expect(fullWriter.applyBatch).toHaveBeenCalledTimes(1);
  expect(restrictedWriter.applyBatch).toHaveBeenCalledTimes(1);

  const unrelated = bundle('unrelated');
  for (let i = 0; i < 2; i++) {
    expect(await query(unrelated, ...pruned.slice(1))).toEqual(all);
    expect(await query(...pruned, unrelated, nested)).toEqual(withoutNested);
  }
  expect((await readdir(live)).sort()).toEqual(dirs);
  expect(created).toHaveBeenCalledTimes(2);
  expect(fullWriter.applyBatch).toHaveBeenCalledTimes(1);
  expect(restrictedWriter.applyBatch).toHaveBeenCalledTimes(1);
});

it('warns for distinct citations omitted from a real note, not duplicate references', async () => {
  const source = bundle('source');
  await mkdir(source.path);
  const citations = Array.from(
    { length: 65 },
    (_, i) => `  - resource: 'pi-chronicles://entry/fixture/entry-${i}'`,
  );
  const render = (refs: string[]) =>
    `---\ntype: decision\nsources:\n${refs.join('\n')}\n---\n# Citationneedle\nCitationneedle\n`;
  await writeFile(note(source), render([...citations.slice(0, 64), citations[0]!]));
  const complete = await search.search('citationneedle', [source]);
  expect(complete.hits[0]?.historyCitations).toHaveLength(64);
  expect(complete.partial).toBe(false);
  expect(complete.warnings).toEqual([]);

  await writeFile(note(source), render(citations));
  const partial = await search.search('citationneedle', [source]);
  expect(partial.hits[0]?.historyCitations).toEqual(complete.hits[0]?.historyCitations);
  expect(partial.partial).toBe(true);
  expect(partial.warnings).toContain(
    'source/note.md: additional history citations omitted (limit 64).',
  );
});

it('queues the source scan and drains active operations before closing handles', async () => {
  const source = bundle('source');
  await mkdir(source.path);
  await writeFile(note(source), markdown('velvetmango'));
  expect((await search.search('velvetmango', [source])).hits).toHaveLength(1);
  let didRead!: () => void;
  let resume!: () => void;
  const oldRead = new Promise<void>((resolve) => {
    didRead = resolve;
  });
  const pause = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const { open: openOriginal } =
    await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const handle = await openOriginal(...args);
    const close = handle.close.bind(handle);
    vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
      didRead();
      await pause;
      await close();
    });
    return handle;
  });
  const first = search.search('velvetmango', [source]);
  let second: ReturnType<MemorySearch['search']> | undefined;
  let closing: Promise<void> | undefined;
  try {
    await oldRead;
    await writeFile(note(source), markdown('cobaltquartz'));
    second = search.search('cobaltquartz', [source]);
    expect(await Promise.race([second.then(() => 'out of order'), delay(75, 'queued')])).toBe(
      'queued',
    );
    await expect(openPersistentWriter(indexFor(source))).rejects.toMatchObject({
      code: 'ERR_OKF_CACHE_BUSY',
    });
    closing = search.close();
    expect(search.close()).toBe(closing);
    await expect(search.search('cobaltquartz', [source])).rejects.toThrow('shut down');
    await expect(openPersistentWriter(indexFor(source))).rejects.toMatchObject({
      code: 'ERR_OKF_CACHE_BUSY',
    });
  } finally {
    resume();
    await Promise.allSettled([first, second, closing]);
  }
  expect((await first).hits).toHaveLength(1);
  expect((await second)?.hits).toHaveLength(1);
  await (await openPersistentWriter(indexFor(source))).close();
});

it('evicts only the least recently used selection and can reopen its persisted index', async () => {
  const sources = Array.from({ length: 9 }, (_, index) => bundle(`bundle-${index}`));
  for (const source of sources) {
    await mkdir(source.path);
    await writeFile(note(source), markdown('cobaltquartz'));
  }
  for (const source of sources.slice(0, 8)) {
    expect((await search.search('cobaltquartz', [source])).hits).toHaveLength(1);
  }
  const [first, second, third] = [sources[0]!, sources[1]!, sources[2]!];
  expect((await search.search('cobaltquartz', [first])).hits).toHaveLength(1);
  await search.search('cobaltquartz', [sources[8]!]);
  await expect(openPersistentWriter(indexFor(first))).rejects.toMatchObject({
    code: 'ERR_OKF_CACHE_BUSY',
  });
  await (await openPersistentWriter(indexFor(second))).close();
  expect((await search.search('cobaltquartz', [second])).hits).toHaveLength(1);
  await (await openPersistentWriter(indexFor(third))).close();
});

it('rereads every source but validates only the one edited input on warm search', async () => {
  const source = bundle('source');
  await mkdir(source.path);
  const original = `---\ntype: decision\n---\n# Random walrus\n\n${'normal paragraph words. '.repeat(600)}\n`;
  const edited = original.replace('walrus', 'cobalt');
  const docBytes = Buffer.byteLength(original);
  expect(Buffer.byteLength(edited)).toBe(docBytes);
  const names = Array.from({ length: 32 }, (_, i) => `note-${String(i).padStart(2, '0')}.md`);
  await Promise.all(names.map((name) => writeFile(join(source.path, name), original)));
  const target = join(source.path, names[0]!);
  const time = 1_760_000_000;
  await utimes(target, time, time);

  const { createPersistentIndex: create } =
    await vi.importActual<typeof import('okf-search-native')>('okf-search-native');
  vi.mocked(createPersistentIndex).mockImplementationOnce(async (...args) => {
    const writer = await create(...args);
    vi.spyOn(writer, 'applyBatch');
    return writer;
  });
  const opens = vi.mocked(open);
  const { open: realOpen } =
    await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  let reads = 0;
  let bytes = 0;
  opens.mockImplementation(async (...args) => {
    const handle = await realOpen(...args);
    const read = handle.read.bind(handle);
    vi.spyOn(handle, 'read').mockImplementation(async (...parameters) => {
      const result = await read(...parameters);
      reads += 1;
      bytes += result.bytesRead;
      return result;
    });
    return handle;
  });
  try {
    const cold = await search.search('walrus', [source], { limit: 1 });
    expect(cold.hits).toHaveLength(1);
    expect(cold.partial).toBe(false);
    expect(validateOkfDocument).toHaveBeenCalledTimes(names.length);
    const writer = await vi.mocked(createPersistentIndex).mock.results[0]!.value;
    const batches = vi.mocked(writer.applyBatch);
    expect(batches).toHaveBeenCalledTimes(1);
    expect(batches.mock.calls[0]![0]).toHaveLength(names.length);
    const resetCounts = () => {
      opens.mockClear();
      reads = bytes = 0;
      batches.mockClear();
      vi.mocked(validateOkfDocument).mockClear();
    };
    const counts = () => ({
      opens: opens.mock.calls.length,
      reads,
      bytes,
      validations: vi.mocked(validateOkfDocument).mock.calls.length,
      batches: batches.mock.calls.length,
    });
    resetCounts();
    for (let i = 0; i < 3; i++) {
      expect(await search.search('walrus', [source], { limit: 1 })).toEqual(cold);
    }
    console.info('Three warm searches:', counts());
    expect
      .soft(counts())
      .toEqual({ opens: 96, reads: 192, bytes: 96 * docBytes, validations: 0, batches: 0 });

    const before = await stat(target, { bigint: true });
    await writeFile(target, edited);
    await utimes(target, time, time);
    const after = await stat(target, { bigint: true });
    expect(after).toMatchObject({ ino: before.ino, size: before.size, mtimeNs: before.mtimeNs });
    resetCounts();
    const changed = await search.search('cobalt', [source], { limit: 1 });
    expect(changed.hits.map((hit) => hit.path)).toEqual([names[0]]);
    expect(changed.partial).toBe(false);
    console.info('Same-size edit:', counts());
    expect
      .soft(counts())
      .toEqual({ opens: 32, reads: 64, bytes: 32 * docBytes, validations: 1, batches: 1 });
    const input = { path: `bundle-0/${names[0]}`, markdown: edited };
    expect(validateOkfDocument).toHaveBeenCalledWith(input);
    expect(batches.mock.calls).toEqual([[[{ type: 'upsert', input }]]]);
  } finally {
    opens.mockImplementation(realOpen);
  }
});

it('preserves native degraded and fatal warnings and keys preflight by the effective path', async () => {
  const source = bundle('source');
  const earlier = bundle('earlier');
  await Promise.all([mkdir(source.path), mkdir(earlier.path)]);
  const degraded = markdown('degradedmarker').replace(
    'type: decision',
    'type: decision\nstatus: bogus!',
  );
  const fatal = '---\nstatus: stable\n---\n# fatalmarker\n';
  await writeFile(join(source.path, 'degraded.md'), degraded);
  await writeFile(join(source.path, 'fatal.md'), fatal);
  const inspect = () => search.search('degradedmarker fatalmarker', [source]);
  const cold = await inspect();
  expect(cold).toMatchObject({
    partial: true,
    hits: [{ path: 'degraded.md', conformance: 'degraded' }],
    warnings: [
      expect.stringMatching(/^source\/degraded.md: degraded metadata: .+/u),
      expect.stringMatching(/^source\/fatal.md: skipped: .+/u),
    ],
  });
  const validate = vi.mocked(validateOkfDocument);
  validate.mockClear();
  expect(await inspect()).toEqual(cold);
  expect.soft(validate).not.toHaveBeenCalled();

  validate.mockClear();
  const repaired = degraded.replace('bogus!', 'stable');
  await writeFile(join(source.path, 'degraded.md'), repaired);
  expect(await inspect()).toMatchObject({
    partial: true,
    hits: [{ path: 'degraded.md', conformance: 'strict' }],
    warnings: [cold.warnings[1]],
  });
  expect.soft(validate.mock.calls.map(([input]) => input.path)).toEqual(['bundle-0/degraded.md']);

  validate.mockClear();
  expect((await search.search('degradedmarker', [source, earlier])).hits[0]?.bundle).toBe('source');
  expect(validate.mock.calls.map(([input]) => input.path)).toEqual([
    'bundle-1/degraded.md',
    'bundle-1/fatal.md',
  ]);
});

it.each([
  { bound: 'entry count', count: 129, bodyBytes: 15 },
  { bound: 'retained text', count: 3, bodyBytes: 750_000 },
])('evicts old preflights at the $bound bound', async ({ count, bodyBytes }) => {
  const source = bundle('source');
  await mkdir(source.path);
  const body = 'x'.repeat(bodyBytes); // Missing frontmatter: no need to build postings for this fixture.
  const files = Array.from({ length: count }, (_, i) =>
    join(source.path, `${String(i).padStart(3, '0')}.md`),
  );
  await Promise.all(files.map((file) => writeFile(file, body)));
  await search.search('x', [source]);
  expect(validateOkfDocument).toHaveBeenCalledTimes(count);
  // The newest input fits and is retained; the oldest input has been evicted.
  await Promise.all(files.slice(1, -1).map((file) => rm(file)));
  const validate = vi.mocked(validateOkfDocument);
  validate.mockClear();
  await search.search('x', [source]);
  expect(validate.mock.calls.map(([input]) => input.path)).toEqual(['bundle-0/000.md']);
});
