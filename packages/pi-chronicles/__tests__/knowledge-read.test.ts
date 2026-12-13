import { mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { blockedMemoryWrite } from '../extensions/chronicles/memory/access.js';
import type { MemoryConfig } from '../extensions/chronicles/memory/config.js';
import { MAX_DOCUMENT_BYTES } from '../extensions/chronicles/memory/limits.js';
import { readKnowledge } from '../extensions/chronicles/memory/read.js';
import { writeMemory } from '../extensions/chronicles/memory/write.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, open: vi.fn(original.open), realpath: vi.fn(original.realpath) };
});

const input = { bundle: 'fixture', path: 'note.md', lineCount: 1 };
let root: string;
let note: string;
let config: MemoryConfig;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'chronicles-knowledge-read-'));
  note = join(root, input.path);
  config = {
    enabled: true,
    readOnly: false,
    guidanceFile: join(root, 'guidance.md'),
    defaultGuidanceFile: join(root, 'guidance.md'),
    bundles: [{ name: input.bundle, path: root, description: 'Fixture', readOnly: false }],
    groups: [],
  };
});

afterEach(async () => {
  vi.mocked(open).mockReset();
  vi.mocked(realpath).mockReset();
  await rm(root, { recursive: true, force: true });
});

async function reportSmallerSize(size: number, maxRead = Infinity) {
  const { open: openActual } =
    await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const observed = { bytesRead: 0, largestBuffer: 0, requestedThrough: 0 };
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const handle = await openActual(...args);
    const info = await handle.stat();
    info.size = size;
    const read = handle.read.bind(handle);
    return Object.assign(handle, {
      stat: async () => info,
      read: async (buffer: Buffer, offset: number, length: number, position: number | null) => {
        observed.largestBuffer = Math.max(observed.largestBuffer, buffer.length);
        observed.requestedThrough = Math.max(
          observed.requestedThrough,
          observed.bytesRead + length,
        );
        const result = await read(buffer, offset, Math.min(length, maxRead), position);
        observed.bytesRead += result.bytesRead;
        return result;
      },
    });
  });
  return observed;
}

it.each([
  ['on the first page', Buffer.from([0xff])],
  ['beyond the first page', Buffer.concat([Buffer.from('first\n'), Buffer.from([0xff])])],
])('rejects malformed UTF-8 %s before returning any page', async (_location, bytes) => {
  await writeFile(note, bytes);
  await expect(readKnowledge(config, input)).rejects.toMatchObject({
    code: 'ERR_ENCODING_INVALID_ENCODED_DATA',
  });
});

it.each(['read', 'overwrite', 'create'] as const)(
  'uses the resolved nested bundle owner for %s',
  async (action) => {
    const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const physicalRoot = await actualFs.realpath(root);
    const nested = join(physicalRoot, 'nested');
    const alternate = join(physicalRoot, 'alternate-spelling');
    await Promise.all([mkdir(nested), mkdir(alternate)]);
    config.bundles.push({ name: 'nested', path: nested, description: 'Nested', readOnly: true });
    const relativeNote = 'alternate-spelling/fixture.md';
    const requestedFile = join(physicalRoot, relativeNote);
    const ownedFile = join(nested, 'fixture.md');
    const original = '---\ntype: decision\n---\n# Existing fixture\n';
    if (action !== 'create') {
      await Promise.all([writeFile(ownedFile, original), writeFile(requestedFile, original)]);
    }
    // Simulate two spellings resolving to the same owner without relying on volume casing.
    vi.mocked(realpath).mockImplementation(async (path, options) => {
      if (path === alternate) return nested;
      if (path === requestedFile && action !== 'create') return ownedFile;
      return actualFs.realpath(path, options);
    });
    expect(await blockedMemoryWrite(config, requestedFile, physicalRoot)).toContain(
      'bundle "nested" is read-only',
    );
    const locator = { bundle: input.bundle, path: relativeNote };
    const result =
      action === 'read'
        ? readKnowledge(config, locator)
        : writeMemory(config, { ...locator, markdown: `${original}Edited.\n` });
    await expect.soft(result).rejects.toThrow('This path belongs to bundle "nested".');
    if (action === 'create') {
      await expect(readFile(requestedFile)).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      expect(await readFile(requestedFile, 'utf8')).toBe(original);
      expect(await readFile(ownedFile, 'utf8')).toBe(original);
    }
  },
);

it.each([
  ['read', 'file'],
  ['read', 'directory'],
  ['write', 'file'],
  ['write', 'directory'],
] as const)(
  'rejects %s through a descendant %s symlink before resolving the target',
  async (action, kind) => {
    const physicalRoot = await realpath(root);
    const nested = join(physicalRoot, 'nested');
    const ownedFile = join(nested, 'fixture.md');
    await mkdir(nested);
    config.bundles.push({ name: 'nested', path: nested, description: 'Nested', readOnly: true });
    const original = '---\ntype: decision\n---\n# Existing fixture\n';
    await writeFile(ownedFile, original);
    const alias = kind === 'file' ? 'alias.md' : 'alias';
    await symlink(
      kind === 'file' ? ownedFile : nested,
      join(physicalRoot, alias),
      kind === 'file' ? 'file' : 'dir',
    );
    const path = kind === 'file' ? alias : `${alias}/fixture.md`;
    const locator = { bundle: input.bundle, path };
    const realpaths = vi.mocked(realpath);
    realpaths.mockClear();
    const result =
      action === 'read'
        ? readKnowledge(config, locator)
        : writeMemory(config, { ...locator, markdown: `${original}Edited.\n` });
    await expect(result).rejects.toThrow(/descendant (?:symlink|symbolic link)/u);
    expect(await readFile(ownedFile, 'utf8')).toBe(original);
    const resolved = realpaths.mock.calls.map(([candidate]) => candidate);
    expect(resolved).not.toContain(join(physicalRoot, path));
    if (kind === 'directory') expect(resolved).not.toContain(join(physicalRoot, alias));
  },
);

it('accepts a file exactly at the byte limit', async () => {
  const bytes = Buffer.alloc(MAX_DOCUMENT_BYTES, 'a');
  bytes.write('first\n');
  await writeFile(note, bytes);
  await expect(readKnowledge(config, input)).resolves.toMatchObject({
    content: 'first\n',
    totalLines: 2,
    nextStartLine: 2,
    nextColumnOffset: 0,
  });
});

it('rejects a file already over the byte limit at stat', async () => {
  await writeFile(note, Buffer.alloc(MAX_DOCUMENT_BYTES + 1, 'a'));
  await expect(readKnowledge(config, input)).rejects.toThrow('exceeds 2 MiB');
});

it('stops at the oversize sentinel when descriptor stat underreports length', async () => {
  const bytes = Buffer.alloc(MAX_DOCUMENT_BYTES + 65_536, 'a');
  bytes.write('first\n');
  bytes[MAX_DOCUMENT_BYTES - 1] = 0xff;
  await writeFile(note, bytes);
  const observed = await reportSmallerSize(4095);
  await expect(readKnowledge(config, input)).rejects.toThrow('exceeds 2 MiB');
  expect(observed.bytesRead).toBe(MAX_DOCUMENT_BYTES + 1);
  expect(observed.requestedThrough).toBeLessThanOrEqual(MAX_DOCUMENT_BYTES + 1);
  expect(observed.largestBuffer).toBeLessThanOrEqual(MAX_DOCUMENT_BYTES + 1);
});

it('reads to EOF across positive short reads even when stat underreports length', async () => {
  const bytes = Buffer.from('a🦀b\uFFFD');
  await writeFile(note, bytes);
  const observed = await reportSmallerSize(4, 2);
  const page = await readKnowledge(config, input);
  expect(Buffer.from(page.content)).toEqual(bytes);
  expect(observed.largestBuffer).toBeLessThanOrEqual(4096);
  expect(page.nextStartLine).toBeNull();
  expect(page.nextColumnOffset).toBeNull();
});

it('reconstructs BOM, CRLF, and valid Unicode bytes across UTF-16 cursor boundaries', async () => {
  const bytes = Buffer.from(`\uFEFF${'a'.repeat(27_998)}🦀${'b'.repeat(27_997)}\r\n\uFFFD\r\n`);
  await writeFile(note, bytes);
  const chunks: Buffer[] = [];
  let page = await readKnowledge(config, input);
  for (const [nextStartLine, nextColumnOffset] of [
    [1, 27_999],
    [1, 55_999],
    [2, 0],
    [3, 0],
    [null, null],
  ] as const) {
    expect(page).toMatchObject({ totalLines: 3, nextStartLine, nextColumnOffset });
    chunks.push(Buffer.from(page.content));
    if (nextStartLine !== null) {
      page = await readKnowledge(config, {
        ...input,
        startLine: nextStartLine,
        columnOffset: nextColumnOffset,
      });
    }
  }
  expect(Buffer.concat(chunks)).toEqual(bytes);
  await expect(readKnowledge(config, { ...input, columnOffset: 28_000 })).rejects.toThrow(
    'character boundary',
  );
});
