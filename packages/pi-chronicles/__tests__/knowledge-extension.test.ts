import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type { TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChroniclesRuntime } from '../extensions/chronicles/capture.js';
import { DaemonClient } from '../extensions/chronicles/daemon-client.js';
import chronicles, { type ReadInput, type ReadParameters } from '../extensions/chronicles/index.js';
import { loadMemoryConfig } from '../extensions/chronicles/memory/config.js';
import type { writeParameters } from '../extensions/chronicles/memory/parameters.js';
import type { readKnowledge } from '../extensions/chronicles/memory/read.js';
import { RemoteMemorySearch } from '../extensions/chronicles/memory/remote.js';
import { ensureMemorySetup } from '../extensions/chronicles/memory/setup.js';
import { writeMemory } from '../extensions/chronicles/memory/write.js';

const markdown = '---\ntype: decision\n---\n# Work\nUse smaller tests.\n';
let temp: string;
let agent: string;
let project: string;
let personal: string;

async function settings(options: object) {
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ 'pi-chronicles': options }));
}

function registerChronicles() {
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const registerTool = vi.fn<ExtensionAPI['registerTool']>();
  const registerCommand = vi.fn<ExtensionAPI['registerCommand']>();
  const notify = vi.fn();
  const ctx = {
    cwd: project,
    isProjectTrusted: () => true,
    ui: { notify },
  } as unknown as ExtensionToolContext & ExtensionCommandContext;
  chronicles({
    on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
      handlers.set(event, handler),
    registerTool,
    registerCommand,
    getActiveTools: () => ['memory_write'],
  } as unknown as ExtensionAPI);
  return {
    ctx,
    notify,
    tool: <T extends TSchema>(name: string) =>
      registerTool.mock.calls.find(
        ([definition]) => definition.name === name,
      )![0] as ToolDefinition<T>,
    hook: (toolName: string, path: string) =>
      handlers.get('tool_call')!({ toolName, input: { path } }, ctx),
    refresh: () => registerCommand.mock.calls[0]![1].handler('refresh', ctx),
  };
}

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'chronicles-knowledge-'));
  agent = join(temp, 'agent');
  project = join(temp, 'project');
  personal = join(agent, 'chronicles', 'memory', 'personal');
  await Promise.all([mkdir(agent), mkdir(project)]);
  vi.stubEnv('PI_CODING_AGENT_DIR', agent);
  vi.stubEnv('PI_CHRONICLES_DIR', join(temp, 'index'));
  vi.stubEnv('PI_CHRONICLES_SESSION_ROOTS', '');
  await settings({ history: { enabled: false } });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(temp, { recursive: true, force: true });
});

it.skipIf(process.platform === 'win32')(
  'creates private default nodes without widening or tightening existing modes',
  async () => {
    const beforeUmask = process.umask(0);
    const mode = async (path: string) => (await stat(path)).mode & 0o7777;
    try {
      await settings({
        history: { enabled: false },
        memory: { bundles: { shared: { path: '../shared', description: 'Shared' } } },
      });
      const config = loadMemoryConfig(project, true);
      await ensureMemorySetup(config);
      const note = { bundle: 'personal', path: 'nested/deeper/note.md', markdown };
      await writeMemory(config, note);
      for (const directory of [
        join(agent, 'chronicles'),
        join(agent, 'chronicles', 'memory'),
        personal,
        join(personal, 'nested'),
        join(personal, 'nested/deeper'),
      ]) {
        expect(await mode(directory)).toBe(0o700);
      }
      for (const file of [
        config.guidanceFile,
        join(personal, 'index.md'),
        join(personal, note.path),
      ]) {
        expect(await mode(file)).toBe(0o600);
      }
      await chmod(personal, 0o750);
      await chmod(config.guidanceFile, 0o640);
      await chmod(join(personal, 'index.md'), 0o644);
      await chmod(join(personal, note.path), 0o640);
      await ensureMemorySetup(config);
      await writeMemory(config, { ...note, markdown: `${markdown}Edited.\n` });
      expect(await mode(personal)).toBe(0o750);
      expect(await mode(config.guidanceFile)).toBe(0o640);
      expect(await mode(join(personal, 'index.md'))).toBe(0o644);
      expect(await mode(join(personal, note.path))).toBe(0o640);

      const sharedNote = { ...note, bundle: 'shared' };
      const sharedFile = join(temp, 'shared', note.path);
      await writeMemory(config, sharedNote);
      expect(await mode(join(temp, 'shared', 'nested'))).toBe(0o777);
      expect(await mode(sharedFile)).toBe(0o666);
      await chmod(sharedFile, 0o664);
      process.umask(0o077);
      await writeMemory(config, { ...sharedNote, markdown: `${markdown}Edited.\n` });
      expect(await mode(sharedFile)).toBe(0o664);
    } finally {
      process.umask(beforeUmask);
    }
  },
);

it('executes the registered write tool and guards generic writes and edits', async () => {
  await settings({
    history: { enabled: false },
    memory: {
      bundles: {
        nested: { path: `${personal}/nested`, description: 'Separate bundle' },
        archive: { path: '../archive', description: 'Archive', readOnly: true },
      },
    },
  });
  const request = vi
    .spyOn(DaemonClient.prototype, 'request')
    .mockResolvedValue({ partial: true, warnings: ['skipped sample.md'] });
  const { ctx, tool, hook } = registerChronicles();
  const write = tool<typeof writeParameters>('memory_write');
  const execute = (args: Parameters<typeof write.execute>[1]) =>
    write.execute('fixture', args, undefined, undefined, ctx);
  const note = { bundle: 'personal', path: 'note.md', markdown };
  const file = join(personal, note.path);
  expect((await execute(note)).details).toMatchObject({
    changed: true,
    conformance: 'strict',
    indexWarning: 'OKF file saved; index reconciliation incomplete: skipped sample.md',
  });
  expect(await readFile(file, 'utf8')).toBe(markdown);
  await expect(execute({ ...note, markdown: '# Invalid replacement' })).rejects.toThrow(
    'strict OKF validation',
  );
  expect(await readFile(file, 'utf8')).toBe(markdown);
  await expect(execute({ ...note, bundle: 'archive' })).rejects.toThrow('read-only');
  await expect(execute({ ...note, path: 'nested/note.md' })).rejects.toThrow(
    'belongs to bundle "nested"',
  );
  await expect(stat(join(personal, 'nested'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]?.[0]).toBe('knowledge_refresh');

  for (const toolName of ['write', 'edit']) {
    expect(await hook(toolName, file)).toMatchObject({
      block: true,
      reason: expect.stringContaining('Use memory_write'),
    });
    expect(await hook(toolName, join(temp, 'archive', 'index.md'))).toMatchObject({
      block: true,
      reason: expect.stringContaining('read-only'),
    });
    expect(await hook(toolName, join(project, 'notes.md'))).toBeUndefined();
  }
  const deletion = { bundle: 'personal', path: note.path, action: 'delete' as const };
  expect((await execute(deletion)).details).toMatchObject({
    action: 'delete',
    changed: true,
    indexWarning: 'OKF file deleted; index reconciliation incomplete: skipped sample.md',
  });
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await execute(deletion)).details).toMatchObject({ action: 'delete', changed: false });
  expect(request).toHaveBeenCalledTimes(2);

  request.mockRejectedValueOnce(new Error('daemon unreachable'));
  expect((await execute(note)).details).toMatchObject({
    changed: true,
    indexWarning: 'OKF file saved; index reconciliation pending: daemon unreachable',
  });
  expect(await readFile(file, 'utf8')).toBe(markdown);
});

it('still rejects obsolete options while identifying only targets protected by write guards', async () => {
  await settings({
    history: { disabled: true },
    memory: {
      bundles: {
        archive: { path: '../archive', description: 'Archive', readOnly: true },
      },
    },
  });
  await mkdir(join(temp, 'archive'));
  await symlink(join(temp, 'archive'), join(project, 'alias'), 'dir');
  const request = vi
    .spyOn(DaemonClient.prototype, 'request')
    .mockRejectedValue(new Error('unexpected RPC'));
  const { ctx, tool, hook } = registerChronicles();
  for (const toolName of ['write', 'edit']) {
    expect(await hook(toolName, 'real-work.md')).toBeUndefined();
    expect(await hook(toolName, join(agent, 'settings.json'))).toBeUndefined();
    expect(await hook(toolName, join(personal, 'index.md'))).toBeUndefined();
    expect(await hook(toolName, join(personal, 'future/note.md'))).toMatchObject({
      block: true,
      reason: expect.stringMatching(/history\.disabled is obsolete.*Use memory_write/),
    });
    expect(await hook(toolName, 'alias/index.md')).toMatchObject({
      block: true,
      reason: expect.stringMatching(/history\.disabled is obsolete.*read-only/),
    });
  }
  await expect(
    tool<typeof writeParameters>('memory_write').execute(
      'fixture',
      { bundle: 'personal', path: 'note.md', markdown },
      undefined,
      undefined,
      ctx,
    ),
  ).rejects.toThrow('history.disabled is obsolete');
  const { refresh, notify } = registerChronicles();
  await refresh();
  expect(notify.mock.calls).toEqual([
    [expect.stringContaining('history.disabled is obsolete'), 'warning'],
  ]);
  expect(request).not.toHaveBeenCalled();
});

it('reads oversized lines through the registered tool without losing newlines or splitting Unicode', async () => {
  const config = loadMemoryConfig(project, true);
  await ensureMemorySetup(config);
  const path = 'oversized.md';
  const original = `${'a'.repeat(27_999)}🦀${'b'.repeat(27_998)}\nshort\r\nlast\n`;
  await writeFile(join(personal, path), original);
  const { ctx, tool } = registerChronicles();
  const read = tool<typeof ReadParameters>('memory_read');
  const execute = async (args: ReadInput) => {
    expect(Value.Check(read.parameters, args)).toBe(true);
    const result = await read.execute('fixture', args, undefined, undefined, ctx);
    const text = result.content[0];
    if (text?.type !== 'text') throw new Error('Expected a text page');
    return JSON.parse(text.text.split('\n')[1]!) as Awaited<ReturnType<typeof readKnowledge>>;
  };
  const input = { source: 'knowledge', bundle: 'personal', path, lineCount: 1 } as const;
  let page = await execute(input);
  expect(page).toMatchObject({
    columnOffset: 0,
    endLine: 1,
    nextStartLine: 1,
    nextColumnOffset: 27_999,
  });
  const chunks = [page.content];
  for (let i = 0; i < 6 && page.nextStartLine !== null; i++) {
    page = await execute({
      ...input,
      startLine: page.nextStartLine,
      columnOffset: page.nextColumnOffset!,
    });
    expect(page.content.length).toBeLessThanOrEqual(28_000);
    chunks.push(page.content);
  }
  expect(chunks[1]).toMatch(/^🦀/u);
  expect(chunks[2]).toBe('\n');
  expect(chunks.join('')).toBe(original);
  expect(page.nextStartLine).toBeNull();
  expect(page.nextColumnOffset).toBeNull();
  await expect(execute({ ...input, columnOffset: 28_000 })).rejects.toThrow('character boundary');
});

it('announces completed refreshes and warns on partial or failed reconciliation', async () => {
  const request = vi
    .spyOn(DaemonClient.prototype, 'request')
    .mockResolvedValueOnce({ partial: true, warnings: ['skipped sample.md'] })
    .mockResolvedValueOnce({ partial: false, warnings: [] })
    .mockRejectedValueOnce(new Error('daemon unreachable'));
  const { refresh, notify } = registerChronicles();
  await refresh();
  expect(notify.mock.calls).toEqual([
    ['Curated Markdown reconciliation incomplete: skipped sample.md', 'warning'],
  ]);
  notify.mockClear();
  await refresh();
  expect(notify.mock.calls).toEqual([
    ['Curated Markdown reconciled with the shared mmap index.', 'info'],
  ]);
  notify.mockClear();
  await refresh();
  expect(notify.mock.calls).toEqual([['pi-chronicles: daemon unreachable', 'warning']]);
  expect(request.mock.calls.map(([operation]) => operation)).toEqual(
    Array(3).fill('knowledge_refresh'),
  );
});

it('returns partial refresh and warnings from IPC without treating them as failure', async () => {
  const runtime = new ChroniclesRuntime({ indexDir: join(temp, 'index'), sessionRoots: [] });
  const outcome = { hits: [], partial: true, warnings: ['could not read note'] };
  const request = vi.spyOn(runtime, 'request').mockResolvedValue(outcome);
  const bundles = loadMemoryConfig(project, true).bundles;
  const signal = new AbortController().signal;
  await expect(new RemoteMemorySearch(runtime).refresh(bundles, signal)).resolves.toMatchObject({
    partial: true,
    warnings: outcome.warnings,
  });
  expect(request).toHaveBeenCalledWith(
    'knowledge_refresh',
    { bundles, registeredBundles: bundles },
    signal,
  );
});
