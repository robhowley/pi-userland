import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createPersistentIndex,
  openPersistentWriter,
  validateOkfDocument,
} from 'okf-search-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MemoryBundle } from '../extensions/chronicles/memory/config.js';
import { MemorySearch } from '../extensions/chronicles/memory/search.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, open: vi.fn(original.open) };
});

vi.mock('okf-search-native', async (importOriginal) => {
  const original = await importOriginal<typeof import('okf-search-native')>();
  return {
    ...original,
    createPersistentIndex: vi.fn(original.createPersistentIndex),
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
function indexFor(source: MemoryBundle): string {
  const key = createHash('sha256')
    .update(JSON.stringify([[source.name, source.path]]))
    .digest('hex');
  return join(indexRoot, 'okf-live', key);
}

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
