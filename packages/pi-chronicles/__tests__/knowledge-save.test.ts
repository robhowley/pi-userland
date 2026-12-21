import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DaemonClient } from '../extensions/chronicles/daemon-client.js';
import chronicles from '../extensions/chronicles/index.js';
import type { MemoryBundle } from '../extensions/chronicles/memory/config.js';
import type { writeParameters } from '../extensions/chronicles/memory/parameters.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    open: vi.fn(original.open),
    realpath: vi.fn(original.realpath),
    rename: vi.fn(original.rename),
  };
});

const note = (term: string) => `---\ntype: decision\n---\n# ${term}\n${term}\n`;
const previous = note('amber');
const edited = note('cedar');
const save = { bundle: 'personal', path: 'note.md', markdown: previous };
let directory: string;
let agent: string;
let project: string;
let personal: string;
let archive: string;
let nested: string;
let file: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'chronicles-knowledge-save-'));
  agent = join(directory, 'agent');
  project = join(directory, 'project');
  personal = join(agent, 'chronicles', 'memory', 'personal');
  archive = join(directory, 'archive');
  nested = join(personal, 'nested');
  file = join(personal, save.path);
  await Promise.all([mkdir(project), mkdir(archive), mkdir(nested, { recursive: true })]);
  vi.stubEnv('PI_CODING_AGENT_DIR', agent);
  vi.stubEnv('PI_CHRONICLES_DIR', join(directory, 'unused-daemon'));
  vi.stubEnv('PI_CHRONICLES_SESSION_ROOTS', '');
  await writeFile(
    join(agent, 'settings.json'),
    JSON.stringify({
      'pi-chronicles': {
        history: { enabled: false },
        memory: {
          bundles: {
            archive: { path: archive, description: 'Archive', readOnly: true },
            nested: { path: nested, description: 'Nested' },
          },
        },
      },
    }),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

function registerSaveTool() {
  const request = vi
    .spyOn(DaemonClient.prototype, 'request')
    .mockImplementation(async (op, args) => {
      expect(op).toBe('knowledge_changed');
      const bundles = args?.['registeredBundles'] as MemoryBundle[];
      expect(bundles.map(({ name, path }) => [name, path])).toEqual([
        ['archive', archive],
        ['nested', nested],
        ['personal', personal],
      ]);
      expect(args).toEqual({ registeredBundles: bundles, bundle: bundles[2], path: save.path });
      return { partial: false, warnings: [] };
    });
  const registerTool = vi.fn<ExtensionAPI['registerTool']>();
  chronicles({
    on() {},
    registerTool,
    registerCommand() {},
    getActiveTools: () => ['memory_write'],
  } as unknown as ExtensionAPI);
  const tool = registerTool.mock.calls.find(
    ([definition]) => definition.name === 'memory_write',
  )![0] as ToolDefinition<typeof writeParameters>;
  const ctx = { cwd: project, isProjectTrusted: () => true } as ExtensionToolContext;
  const execute = (args: Parameters<typeof tool.execute>[1], signal?: AbortSignal) =>
    tool.execute('fixture', args, signal, undefined, ctx);
  return { execute, request };
}

const version = () => lstat(file, { bigint: true });

it('rejects a strictly valid but unindexable replacement before publication or notification', async () => {
  const { execute, request } = registerSaveTool();
  await execute(save);
  const before = await version();
  request.mockClear();
  vi.mocked(rename).mockClear();
  // At bundle-2/note, one byte over native's 65530-byte section identity limit.
  const tooLong = `\uFEFF${note('x'.repeat(65517))}`;
  await expect(execute({ ...save, markdown: tooLong })).rejects.toThrow(
    /personal\/note\.md.*sectionId.*No file was changed/u,
  );
  expect(await readFile(file, 'utf8')).toBe(previous);
  expect((await version()).ino).toBe(before.ino);
  expect(rename).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it('surfaces filesystem errors while resolving the exact save identity', async () => {
  const { execute, request } = registerSaveTool();
  await execute(save);
  request.mockClear();
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const failure = Object.assign(new Error('synthetic path resolution failure'), { code: 'EIO' });
  const target = await fs.realpath(file);
  vi.mocked(realpath).mockImplementation(async (...args) => {
    if (args[0] === target) throw failure;
    return fs.realpath(...args);
  });
  try {
    await expect(execute({ ...save, markdown: edited })).rejects.toBe(failure);
    expect(await readFile(file, 'utf8')).toBe(previous);
    expect(request).not.toHaveBeenCalled();
  } finally {
    vi.mocked(realpath).mockImplementation(fs.realpath);
  }
});

it('skips publication and notification on three strictly valid, byte-identical saves', async () => {
  const { execute, request } = registerSaveTool();
  const details = {
    action: 'save',
    bundle: 'personal',
    path: save.path,
    file,
    bytes: Buffer.byteLength(previous),
    conformance: 'strict',
  };
  expect((await execute(save)).details).toEqual({ ...details, changed: true });
  await chmod(file, 0o640);
  expect(request).toHaveBeenCalledTimes(1);
  request.mockClear();
  vi.mocked(rename).mockClear();

  const initial = await version();
  let last = initial;
  let replacements = 0;
  for (let retry = 0; retry < 3; retry++) {
    const result = await execute(save);
    const current = await version();
    replacements += Number(current.ino !== last.ino);
    last = current;
    expect.soft(result.details).toEqual({ ...details, changed: false });
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(result.details) }]);
  }
  const identical = {
    replacements,
    renames: vi.mocked(rename).mock.calls.length,
    notifications: request.mock.calls.length,
  };
  console.info('Identical saves:', identical);
  expect.soft(identical).toEqual({ replacements: 0, renames: 0, notifications: 0 });
  expect.soft(last.mtimeNs).toBe(initial.mtimeNs);
  expect.soft(last.ctimeNs).toBe(initial.ctimeNs);
  expect(await readFile(file, 'utf8')).toBe(previous);

  expect(Buffer.byteLength(edited)).toBe(details.bytes);
  request.mockClear();
  vi.mocked(rename).mockClear();
  expect((await execute({ ...save, markdown: edited })).details).toEqual({
    ...details,
    changed: true,
  });
  const current = await version();
  expect(current.ino).not.toBe(last.ino);
  expect(current.mode & 0o7777n).toBe(0o640n);
  expect(await readFile(file, 'utf8')).toBe(edited);
  expect(rename).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(['replacement root', 'new nested owner', 'retargeted alias'] as const)(
  'keeps the save but skips notification if the registry changes to a %s',
  async (change) => {
    const { execute, request } = registerSaveTool();
    const alias = join(directory, 'alias');
    const replacement = join(directory, 'replacement');
    const parent = join(personal, 'new');
    const path = 'new/note.md';
    const register = async (root: string, newOwner?: string) =>
      writeFile(
        join(agent, 'settings.json'),
        JSON.stringify({
          'pi-chronicles': {
            history: { enabled: false },
            memory: {
              bundles: {
                personal: { path: root, description: 'Personal' },
                ...(newOwner && { nested: { path: newOwner, description: 'New owner' } }),
              },
            },
          },
        }),
      );
    await mkdir(replacement);
    if (change === 'retargeted alias') {
      await symlink(personal, alias, 'dir');
      await register(alias);
    } else {
      await register(personal);
    }
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(rename).mockImplementationOnce(async (...args) => {
      await fs.rename(...args);
      if (change === 'replacement root') await register(replacement);
      else if (change === 'new nested owner') await register(personal, parent);
      else {
        await rm(alias);
        await symlink(replacement, alias, 'dir');
      }
    });
    expect((await execute({ ...save, path })).details).toMatchObject({
      changed: true,
      indexWarning: expect.stringMatching(
        /OKF file saved; index reconciliation pending: .*registration changed/u,
      ),
    });
    expect(await readFile(join(parent, 'note.md'), 'utf8')).toBe(previous);
    expect(request).not.toHaveBeenCalled();
  },
);

it('still rejects identical bytes that fail strict validation or target guards', async () => {
  const { execute, request } = registerSaveTool();
  await writeFile(file, previous);
  const invalid = '---\ntype: decision\nstatus: bogus!\n---\n# Degraded\n';
  await writeFile(join(personal, 'invalid.md'), invalid);
  await writeFile(join(nested, save.path), previous);
  await writeFile(join(archive, save.path), previous);
  await symlink(file, join(personal, 'alias.md'));
  await expect(execute({ ...save, path: 'invalid.md', markdown: invalid })).rejects.toThrow(
    'strict OKF validation',
  );
  await expect(execute({ ...save, path: 'nested/note.md' })).rejects.toThrow(
    'belongs to bundle "nested"',
  );
  await expect(execute({ ...save, bundle: 'archive' })).rejects.toThrow('read-only');
  await expect(execute({ ...save, path: 'alias.md' })).rejects.toThrow('descendant symbolic link');
  await expect(execute(save, AbortSignal.abort(new Error('fixture abort')))).rejects.toThrow(
    'fixture abort',
  );
  expect(rename).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it.each(['in-place', 'replacing'] as const)(
  'rejects a same-mode %s edit after bytes have been read',
  async (edit) => {
    const { execute, request } = registerSaveTool();
    await writeFile(file, previous);
    const time = 1_760_000_000;
    await utimes(file, time, time);
    const initial = await version();
    let external: Awaited<ReturnType<typeof version>> | undefined;
    let flags: unknown;
    const realFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const target = await realFs.realpath(file);
    vi.mocked(open).mockImplementation(async (...args) => {
      const handle = await realFs.open(...args);
      if (args[0] !== target || request.mock.calls.length) return handle;
      flags = args[1];
      const read = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementationOnce(async (...parameters) => {
        const result = await read(...parameters);
        if (edit === 'replacing') {
          const temporary = join(personal, '.external');
          await writeFile(temporary, edited);
          await chmod(temporary, Number(initial.mode & 0o7777n));
          await realFs.rename(temporary, file);
        } else {
          await writeFile(file, edited);
        }
        // Keep the read paused if the filesystem assigns both writes the same ctime tick.
        await vi.waitFor(async () => {
          await utimes(file, time, time);
          external = await version();
          expect(external.ctimeNs).not.toBe(initial.ctimeNs);
        });
        return result;
      });
      return handle;
    });
    try {
      await expect(execute(save)).rejects.toThrow(/changed during save.*retry/i);
    } finally {
      vi.mocked(open).mockImplementation(realFs.open);
    }
    expect(flags).toEqual(expect.any(Number));
    expect(Number(flags) & (constants.O_NOFOLLOW | constants.O_NONBLOCK)).toBe(
      constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    expect(external).toBeDefined();
    const current = await version();
    expect(current.ino === initial.ino).toBe(edit === 'in-place');
    expect(current.ino).toBe(external!.ino);
    expect(current.mode).toBe(initial.mode);
    expect(current.size).toBe(initial.size);
    expect(current.mtimeNs).toBe(initial.mtimeNs);
    expect(current.ctimeNs).toBe(external!.ctimeNs);
    expect(await readFile(file, 'utf8')).toBe(edited);
    expect(rename).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  },
);

it('does not publish different bytes over an edit after comparison', async () => {
  const { execute, request } = registerSaveTool();
  await writeFile(file, previous);
  await utimes(file, 1_760_000_000, 1_760_000_000);
  const concurrent = note('birch');
  const { open: realOpen } =
    await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(open).mockImplementation(async (...args) => {
    const handle = await realOpen(...args);
    if (typeof args[0] === 'string' && args[0].includes('/.okf-memory-')) {
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
        await sync();
        await writeFile(file, concurrent);
      });
    }
    return handle;
  });
  try {
    await expect(execute({ ...save, markdown: edited })).rejects.toThrow(
      /changed during save.*retry/i,
    );
  } finally {
    vi.mocked(open).mockImplementation(realOpen);
  }
  expect(await readFile(file, 'utf8')).toBe(concurrent);
  expect((await readdir(personal)).sort()).toEqual(['nested', 'note.md']);
  expect(rename).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'can replace a stable unreadable regular file without changing its mode',
  async () => {
    const { execute, request } = registerSaveTool();
    await writeFile(file, previous);
    await chmod(file, 0o200);
    await expect(readFile(file)).rejects.toMatchObject({ code: 'EACCES' });
    const initial = await version();
    expect((await execute({ ...save, markdown: edited })).details).toMatchObject({ changed: true });
    const current = await version();
    expect(current.ino).not.toBe(initial.ino);
    expect(current.mode & 0o7777n).toBe(0o200n);
    expect(request).toHaveBeenCalledTimes(1);
    await chmod(file, 0o600);
    expect(await readFile(file, 'utf8')).toBe(edited);
  },
);
