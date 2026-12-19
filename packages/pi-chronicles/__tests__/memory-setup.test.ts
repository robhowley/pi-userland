import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MemoryConfig } from '../extensions/chronicles/memory/config.js';
import { ensureMemorySetup } from '../extensions/chronicles/memory/setup.js';

let directory: string;
let config: MemoryConfig;
let guidance: string;
let personal: string;
let index: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'chronicles-setup-'));
  guidance = join(directory, 'memory', 'guidance.md');
  personal = join(directory, 'memory', 'personal');
  index = join(personal, 'index.md');
  config = {
    enabled: true,
    readOnly: false,
    guidanceFile: guidance,
    defaultGuidanceFile: guidance,
    bundles: [{ name: 'personal', path: personal, description: '', readOnly: false }],
    groups: [],
  };
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

it('creates the defaults concurrently and repairs only missing files', async () => {
  const starter = await readFile(new URL('../defaults/guidance.md', import.meta.url), 'utf8');
  await Promise.all([ensureMemorySetup(config), ensureMemorySetup(config)]);
  const navigation = await readFile(index, 'utf8');
  expect(navigation).toContain('# Personal memory');
  const generated = await readFile(guidance, 'utf8');
  expect(generated).toBe(starter);
  expect(generated).toContain('# Memory site rules');
  expect(generated).toMatch(/bundle.*categories/);
  expect(Buffer.byteLength(generated)).toBeLessThan(512);
  expect(generated).not.toMatch(/memory_(search|read|write)|^## /m);

  await writeFile(guidance, '# My guidance\n');
  await writeFile(index, '# My navigation\n');
  await ensureMemorySetup(config);
  expect(await readFile(guidance, 'utf8')).toBe('# My guidance\n');
  expect(await readFile(index, 'utf8')).toBe('# My navigation\n');

  await rm(index);
  await ensureMemorySetup(config);
  expect(await readFile(index, 'utf8')).toBe(navigation);
  expect(await readFile(guidance, 'utf8')).toBe('# My guidance\n');

  await writeFile(index, '# My navigation\n');
  await rm(guidance);
  await ensureMemorySetup(config);
  expect(await readFile(guidance, 'utf8')).toBe(starter);
  expect(await readFile(index, 'utf8')).toBe('# My navigation\n');
});

it('preserves occupied symlinks, diagnoses a dangling guidance link, and retries', async () => {
  const target = join(directory, 'target.md');
  await mkdir(personal, { recursive: true });
  await symlink(target, guidance);
  await symlink(target, index);
  for (let i = 0; i < 2; i++) {
    await expect(ensureMemorySetup(config)).rejects.toThrow(/cannot read guidance.*ENOENT/);
    await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  }
  await writeFile(target, '# Linked guidance\n');
  await ensureMemorySetup(config);
  expect(await readFile(target, 'utf8')).toBe('# Linked guidance\n');
  expect((await lstat(guidance)).isSymbolicLink()).toBe(true);
  expect((await lstat(index)).isSymbolicLink()).toBe(true);
  await rm(target);
  await rm(guidance);
  await ensureMemorySetup(config);
  expect((await lstat(index)).isSymbolicLink()).toBe(true);
  await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps guidance diagnostics for directories and custom locations', async () => {
  await mkdir(guidance, { recursive: true });
  await expect(ensureMemorySetup(config)).rejects.toThrow(/cannot read guidance.*regular Markdown/);
  await rm(guidance, { recursive: true });
  const custom = { ...config, guidanceFile: join(directory, 'custom.md') };
  await expect(ensureMemorySetup(custom)).rejects.toThrow(/cannot read guidance.*ENOENT/);
  await expect(stat(custom.guidanceFile)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(custom.guidanceFile, '# Custom\n');
  await ensureMemorySetup(custom);
  await expect(stat(guidance)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(custom.guidanceFile, 'utf8')).toBe('# Custom\n');
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'checks guidance readability again on warm setup',
  async () => {
    await ensureMemorySetup(config);
    await chmod(guidance, 0);
    await expect(ensureMemorySetup(config)).rejects.toThrow(/cannot read guidance.*EACCES/);
    await chmod(guidance, 0o600);
    await ensureMemorySetup(config);
  },
);

it('reports a blocked navigation probe and retries when repaired', async () => {
  await ensureMemorySetup({ ...config, enabled: false });
  await expect(stat(guidance)).rejects.toMatchObject({ code: 'ENOENT' });
  await ensureMemorySetup({ ...config, readOnly: true });
  expect((await stat(guidance)).isFile()).toBe(true);
  await expect(stat(index)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(personal, 'Not a directory');
  await expect(ensureMemorySetup(config)).rejects.toMatchObject({ code: 'ENOTDIR' });
  await rm(personal);
  await ensureMemorySetup(config);
  expect((await stat(index)).isFile()).toBe(true);
});
