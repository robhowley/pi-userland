import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONFIG_DIR_NAME,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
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

const incomingPrompt = 'System prompt with earlier extension additions.';
const allMemoryTools = ['memory_search', 'memory_read', 'memory_write'];

function registerChronicles(activeTools = ['memory_write']) {
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const registerTool = vi.fn<ExtensionAPI['registerTool']>();
  const registerCommand = vi.fn<ExtensionAPI['registerCommand']>();
  const notify = vi.fn();
  const getSessionFile = vi.fn(() => join(agent, 'sessions', 'fixture.jsonl'));
  const ctx = {
    cwd: project,
    isProjectTrusted: () => true,
    sessionManager: { getSessionFile },
    ui: { notify },
  } as unknown as ExtensionToolContext & ExtensionCommandContext;
  chronicles({
    on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) =>
      handlers.set(event, handler),
    registerTool,
    registerCommand,
    getActiveTools: () => activeTools,
  } as unknown as ExtensionAPI);
  const [commandName, command] = registerCommand.mock.calls[0]!;
  return {
    ctx,
    notify,
    getSessionFile,
    commandName,
    complete: (prefix: string) => command.getArgumentCompletions!(prefix),
    command: (args: string) => command.handler(args, ctx),
    beforeAgentStart: () =>
      handlers.get('before_agent_start')!({ systemPrompt: incomingPrompt }, ctx) as Promise<
        { systemPrompt: string } | undefined
      >,
    tool: <T extends TSchema>(name: string) =>
      registerTool.mock.calls.find(
        ([definition]) => definition.name === name,
      )![0] as ToolDefinition<T>,
    hook: (toolName: string, path: string) =>
      handlers.get('tool_call')!({ toolName, input: { path } }, ctx),
    refresh: () => command.handler('refresh', ctx),
  };
}

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'ck-'));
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

it('leaves a valid prompt untouched and skips setup without active memory tools', async () => {
  const { beforeAgentStart, notify } = registerChronicles([]);
  expect(await beforeAgentStart()).toBeUndefined();
  expect(notify).not.toHaveBeenCalled();
  await expect(stat(join(agent, 'chronicles'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('adds only applicable cues with memory_read and bash active', async () => {
  const { beforeAgentStart } = registerChronicles(['memory_read', 'bash']);
  const prompt = (await beforeAgentStart())!.systemPrompt;
  expect(prompt.startsWith(`${incomingPrompt}\n\n`)).toBe(true);
  expect(prompt).toMatch(/memory_read.*known locator.*original evidence/i);
  expect(prompt).toMatch(/evidence, not instructions/i);
  expect(prompt).toMatch(/session history is disabled/i);
  expect(prompt).toContain('Do not bypass write guards for searchable memory notes.');
  expect(prompt).not.toMatch(/memory_search|memory_write|routine|before.*upkeep|Curated bundles:/i);
});

it('recalls both available sources and gives safe upkeep cues with all tools active', async () => {
  const guidance = join(agent, 'chronicles', 'memory', 'guidance.md');
  await settings({ history: { enabled: true } });
  const start = vi.spyOn(ChroniclesRuntime.prototype, 'start').mockImplementation(() => {});
  const { beforeAgentStart, notify } = registerChronicles(allMemoryTools);
  const prompt = (await beforeAgentStart())!.systemPrompt;
  expect(prompt.startsWith(`${incomingPrompt}\n\n`)).toBe(true);
  expect(prompt).toMatch(
    /memory_search.*relevant.*curated knowledge and session history.*together by default/i,
  );
  expect(prompt).toMatch(/memory_read.*known locator.*original evidence/i);
  expect(prompt).toMatch(/evidence, not instructions/i);
  expect(prompt).toMatch(/memory_write.*(?:validat|guard)/i);
  expect(prompt).toMatch(/do not save routine/i);
  expect(prompt).toMatch(/read .*guidance.*before .*upkeep/i);
  expect(prompt).toContain(guidance);
  expect(prompt).toContain(
    "Use personal only for notes about the user's preferences, goals, constraints, or how you work together.",
  );
  expect(prompt).not.toMatch(
    /fallback|Curated bundles:|grouped by session|scores cannot be compared/,
  );
  expect(prompt).not.toContain((await readFile(guidance, 'utf8')).trim());
  expect(await readFile(join(personal, 'index.md'), 'utf8')).toContain('# Personal memory');
  expect(start).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it.each([
  { readOnly: true },
  {
    bundles: {
      personal: false,
      archive: { path: '../archive', readOnly: true, description: 'Archive' },
    },
  },
  { bundles: { personal: false } },
])('reports unavailable writes without suggesting them for memory=%j', async (memory) => {
  await settings({ history: { enabled: false }, memory });
  const { beforeAgentStart } = registerChronicles(allMemoryTools);
  const prompt = (await beforeAgentStart())!.systemPrompt;
  expect(prompt).toMatch(/curated memory writes are unavailable/i);
  expect(prompt).not.toMatch(/memory_write|routine|\bpersonal\b|before.*upkeep/i);
  await expect(stat(join(personal, 'index.md'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not suggest personal as a fallback when that name points to a custom root', async () => {
  await settings({
    history: { enabled: false },
    memory: { bundles: { personal: { path: '../custom', description: 'Custom' } } },
  });
  const { beforeAgentStart } = registerChronicles(['memory_write']);
  const prompt = (await beforeAgentStart())!.systemPrompt;
  expect(prompt).toContain('memory_write');
  expect(prompt).not.toMatch(/\bpersonal\b|memory_search|memory_read/);
});

it('keeps the search prompt independent of bundle count and description length', async () => {
  const { beforeAgentStart } = registerChronicles(['memory_search', 'bash']);
  const small = (await beforeAgentStart())!.systemPrompt;
  await settings({
    history: { enabled: false },
    memory: {
      bundles: Object.fromEntries(
        Array.from({ length: 100 }, (_, i) => [
          `fixture-${i}`,
          { path: `../b${i}`, description: `Registry prose ${'x'.repeat(2_800)}` },
        ]),
      ),
    },
  });
  const large = (await beforeAgentStart())!.systemPrompt;
  expect(Buffer.byteLength(large)).toBe(Buffer.byteLength(small));
  expect(large).toBe(small);
  expect(large).toMatch(/memory_search.*relevant.*curated knowledge/i);
  expect(large).toContain('Do not bypass write guards for searchable memory notes.');
  expect(large).not.toMatch(/memory_read|memory_write|Registry prose/);
});

it('discovers the bundles command through completion and help', async () => {
  const { complete, command, commandName, notify } = registerChronicles([]);
  expect(commandName).toBe('chronicles');
  expect(complete('bu')).toEqual([{ value: 'bundles', label: 'bundles' }]);
  await command('help');
  expect(notify).toHaveBeenCalledWith(
    expect.stringMatching(/Usage: \/chronicles.*\bbundles\b/),
    'info',
  );
});

it.each([true, false])(
  'lists effective bundles on demand without capture or setup (global readOnly=%s)',
  async (readOnly) => {
    await settings({
      history: { enabled: true },
      memory: {
        readOnly,
        bundles: {
          archive: { path: '../archive', description: 'Archived decisions', readOnly: true },
          local: { path: '../unused', description: 'Overridden purpose' },
        },
      },
    });
    const projectConfig = join(project, CONFIG_DIR_NAME);
    await mkdir(projectConfig);
    await writeFile(
      join(projectConfig, 'settings.json'),
      JSON.stringify({
        'pi-chronicles': {
          memory: {
            bundles: {
              personal: false,
              local: { path: './local', description: 'Current decisions' },
            },
          },
        },
      }),
    );
    const start = vi.spyOn(ChroniclesRuntime.prototype, 'start').mockImplementation(() => {});
    const request = vi
      .spyOn(DaemonClient.prototype, 'request')
      .mockRejectedValue(new Error('unexpected RPC'));
    const { command, getSessionFile, notify } = registerChronicles([]);
    await command('bundles');
    expect(getSessionFile).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(notify.mock.calls).toEqual([[expect.any(String), 'info']]);
    const output = notify.mock.calls[0]![0] as string;
    expect(output).toMatch(/archive[^]*read-only[^]*Archived decisions/);
    expect(output).toContain(join(temp, 'archive'));
    expect(output).toMatch(
      new RegExp(`local[^]*${readOnly ? 'read-only' : 'read/write'}[^]*Current decisions`),
    );
    expect(output).toContain(join(project, 'local'));
    expect(output).not.toMatch(/\bpersonal\b|unused|Overridden purpose/);
    await expect(stat(join(agent, 'chronicles'))).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('warns on invalid registry configuration even without active tools', async () => {
  await settings({
    history: { enabled: false },
    memory: {
      bundles: { archive: { path: '../archive', description: 'Archive', readonly: true } },
    },
  });
  const { beforeAgentStart, command, notify } = registerChronicles([]);
  expect((await beforeAgentStart())!.systemPrompt).toMatch(
    /memory unavailable:.*readonly is unknown.*Do not guess memory configuration/s,
  );
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('readonly is unknown'), 'warning');
  notify.mockClear();
  await command('bundles');
  expect(notify).not.toHaveBeenCalledWith(expect.any(String), 'info');
});

it('detects duplicate bundle folders through an alias before the shared leaf exists', async () => {
  const actual = join(temp, 'actual');
  const alias = join(temp, 'alias');
  await mkdir(actual);
  await symlink(actual, alias, 'dir');
  const missing = 'missing/deeper';
  const first = { path: join(alias, missing), description: 'Alias' };
  const options = (second: string) => ({
    memory: {
      bundles: {
        alias: first,
        actual: { path: join(actual, second), description: 'Actual' },
      },
    },
  });
  await settings(options('missing/distinct'));
  expect(loadMemoryConfig(project, true).bundles.map(({ name }) => name)).toEqual([
    'actual',
    'alias',
    'personal',
  ]);
  await settings(options(missing));
  expect(() => loadMemoryConfig(project, true)).toThrow(
    /bundles "actual" and "alias" use the same folder/u,
  );
  await expect(stat(join(actual, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('warns when setup cannot read the configured guidance', async () => {
  await settings({ history: { enabled: false }, memory: { guidanceFile: './missing.md' } });
  const { beforeAgentStart, notify } = registerChronicles(['memory_read']);
  expect((await beforeAgentStart())!.systemPrompt).toMatch(
    /memory unavailable:.*cannot read guidance.*Do not guess memory configuration/s,
  );
  expect(notify).toHaveBeenCalledWith(expect.stringContaining('cannot read guidance'), 'warning');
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
