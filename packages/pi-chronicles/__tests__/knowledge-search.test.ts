import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openPersistentWriter } from 'okf-search-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MemoryBundle } from '../extensions/chronicles/memory/config.js';
import { MemorySearch } from '../extensions/chronicles/memory/search.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, open: vi.fn(original.open) };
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
