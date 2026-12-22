import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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
import chronicles, {
  type ReadInput,
  type ReadParameters,
  type SearchParameters,
} from '../extensions/chronicles/index.js';
import { loadMemoryConfig } from '../extensions/chronicles/memory/config.js';
import type { writeParameters } from '../extensions/chronicles/memory/parameters.js';
import type { readKnowledge } from '../extensions/chronicles/memory/read.js';
import { RemoteMemorySearch } from '../extensions/chronicles/memory/remote.js';
import { ensureMemorySetup } from '../extensions/chronicles/memory/setup.js';
import { writeMemory } from '../extensions/chronicles/memory/write.js';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: vi.fn(fs.readFileSync),
    readdirSync: vi.fn(fs.readdirSync),
    writeFileSync: vi.fn(fs.writeFileSync),
  };
});
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    access: vi.fn(fs.access),
    lstat: vi.fn(fs.lstat),
    mkdir: vi.fn(fs.mkdir),
    open: vi.fn(fs.open),
    readdir: vi.fn(fs.readdir),
    readFile: vi.fn(fs.readFile),
    stat: vi.fn(fs.stat),
    writeFile: vi.fn(fs.writeFile),
  };
});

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
    sessionStart: () => handlers.get('session_start')!({ reason: 'startup' }, ctx),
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

it('schedules current knowledge at startup without waiting for the daemon', async () => {
  const { sessionStart, notify } = registerChronicles();
  let acknowledge!: () => void;
  const pending = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  const request = vi.spyOn(DaemonClient.prototype, 'request').mockReturnValue(pending);
  try {
    await sessionStart();
    expect(request.mock.calls).toEqual([
      [
        'knowledge_register',
        { registeredBundles: loadMemoryConfig(project, true).bundles },
        undefined,
      ],
    ]);
    expect(notify).not.toHaveBeenCalled();
  } finally {
    acknowledge();
  }
});

it('searches directly before startup and warmed searches do no corpus or setup I/O', async () => {
  const ready = { hits: [], bundles: ['personal'], warnings: [], partial: false };
  const warning = 'The first complete knowledge index is not ready.';
  const request = vi
    .spyOn(DaemonClient.prototype, 'request')
    .mockResolvedValueOnce({ ...ready, warnings: [warning], partial: true })
    .mockResolvedValue(ready);
  const { ctx, tool } = registerChronicles(allMemoryTools);
  const search = tool<typeof SearchParameters>('memory_search');
  const args = { source: 'knowledge', query: 'needle' } as const;
  const run = () => search.execute('fixture', args, undefined, undefined, ctx);
  const bundles = loadMemoryConfig(project, true).bundles;
  const readsAndWrites = [
    access,
    lstat,
    open,
    stat,
    readdir,
    readFile,
    mkdir,
    writeFile,
    readdirSync,
    writeFileSync,
  ];
  for (const fn of [...readsAndWrites, readFileSync]) vi.mocked(fn).mockClear();

  expect((await run()).content[0]).toMatchObject({ text: expect.stringContaining(warning) });
  expect((await run()).content[0]).toMatchObject({
    text: expect.stringContaining('"partial":false'),
  });
  expect(request.mock.calls).toEqual(
    Array(2).fill([
      'knowledge_search',
      {
        query: args.query,
        bundles,
        registeredBundles: bundles,
        options: expect.objectContaining({ limit: 5 }),
      },
      undefined,
    ]),
  );
  for (const fn of readsAndWrites) expect(fn).not.toHaveBeenCalled();
  expect(vi.mocked(readFileSync).mock.calls.map(([path]) => path)).toEqual(
    Array(2).fill(join(agent, 'settings.json')),
  );
  expect(existsSync(join(agent, 'chronicles'))).toBe(false);
});

it('uses live project trust and each profile registry for direct searches', async () => {
  const profileSettings = (path: string) => ({
    history: { enabled: false },
    memory: {
      bundles: { personal: false, shared: { path, description: 'Shared' } },
    },
  });
  const a = join(temp, 'a');
  const b = join(temp, 'b');
  const nested = join(a, 'nested');
  await settings(profileSettings(a));
  const projectDir = join(project, CONFIG_DIR_NAME);
  await mkdir(projectDir);
  await writeFile(
    join(projectDir, 'settings.json'),
    JSON.stringify({
      'pi-chronicles': { memory: { bundles: { nested: { path: nested, description: 'Nested' } } } },
    }),
  );
  const request = vi
    .spyOn(DaemonClient.prototype, 'request')
    .mockResolvedValue({ hits: [], bundles: [], warnings: [], partial: false });
  const first = registerChronicles(allMemoryTools);
  const trust = vi.spyOn(first.ctx, 'isProjectTrusted').mockReturnValue(true);
  const search = ({ ctx, tool }: typeof first) =>
    tool<typeof SearchParameters>('memory_search').execute(
      'fixture',
      { source: 'knowledge', query: 'needle', bundles: ['shared'] },
      undefined,
      undefined,
      ctx,
    );
  await search(first);
  trust.mockReturnValue(false);
  await search(first);
  const secondAgent = join(temp, 'agent-b');
  await mkdir(secondAgent);
  await writeFile(
    join(secondAgent, 'settings.json'),
    JSON.stringify({ 'pi-chronicles': profileSettings(b) }),
  );
  vi.stubEnv('PI_CODING_AGENT_DIR', secondAgent);
  const second = registerChronicles(allMemoryTools);
  vi.spyOn(second.ctx, 'isProjectTrusted').mockReturnValue(false);
  await search(second);
  vi.stubEnv('PI_CODING_AGENT_DIR', agent);
  trust.mockReturnValue(true);
  await search(first);
  const shared = (path: string) => ({
    name: 'shared',
    path,
    description: 'Shared',
    readOnly: false,
  });
  const firstRegistry = [
    { name: 'nested', path: nested, description: 'Nested', readOnly: false },
    shared(a),
  ];
  expect(
    request.mock.calls.map(([op, args]) => [op, args?.['bundles'], args?.['registeredBundles']]),
  ).toEqual([
    ['knowledge_search', [shared(a)], firstRegistry],
    ['knowledge_search', [shared(a)], [shared(a)]],
    ['knowledge_search', [shared(b)], [shared(b)]],
    ['knowledge_search', [shared(a)], firstRegistry],
  ]);
});

it('offers recall without encouraging writes when memory_read and bash are active', async () => {
  const { beforeAgentStart } = registerChronicles(['memory_read', 'bash']);
  const prompt = (await beforeAgentStart())!.systemPrompt;
  expect(prompt).toContain('chronicles-memory skill');
  expect(prompt).toContain('Session history is disabled.');
  expect(prompt).toContain('Curated memory writes are unavailable.');
  expect(prompt).toContain('Do not bypass write guards for searchable memory notes.');
  expect(prompt).toContain(join(agent, 'chronicles', 'memory', 'guidance.md'));
  expect(prompt).not.toMatch(/memory_search|memory_write/);
});

it('points at the skill and custom site rules without injecting either workflow or local prose', async () => {
  const guidance = join(agent, 'local-rules.md');
  const rules = '# Site rules\nUse the decisions category for all project decisions.\n';
  await writeFile(guidance, rules);
  await settings({ history: { enabled: true }, memory: { guidanceFile: './local-rules.md' } });
  const start = vi.spyOn(ChroniclesRuntime.prototype, 'start').mockImplementation(() => {});
  const { beforeAgentStart, notify } = registerChronicles(allMemoryTools);
  const prompt = (await beforeAgentStart())!.systemPrompt;
  expect(prompt.startsWith(`${incomingPrompt}\n\n`)).toBe(true);
  expect(prompt).toContain('chronicles-memory skill');
  expect(prompt).toContain(`site rules at ${JSON.stringify(guidance)}`);
  expect(prompt).not.toMatch(/## Recall|## Save|## Cite|## Correct|routine activity|known locator/);
  expect(prompt).not.toMatch(/disabled|unavailable|Curated bundles:/i);
  expect(prompt).not.toContain(rules.trim());
  expect(await readFile(guidance, 'utf8')).toBe(rules);
  await expect(stat(join(agent, 'chronicles', 'memory', 'guidance.md'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  expect(await readFile(join(personal, 'index.md'), 'utf8')).toContain('# Personal memory');
  expect(start).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

it.each([true, false])(
  'skips site rules and offers the skill only if history is enabled (%s) with curated notes disabled',
  async (enabled) => {
    await settings({ history: { enabled }, memory: { enabled: false } });
    const { beforeAgentStart } = registerChronicles(allMemoryTools);
    const prompt = (await beforeAgentStart())!.systemPrompt;
    expect(prompt.includes('chronicles-memory skill')).toBe(enabled);
    expect(prompt).toContain('No curated bundles are available.');
    expect(prompt).toContain('Curated memory writes are unavailable.');
    expect(prompt).not.toMatch(/site rules|guidance\.md/);
    await expect(stat(join(agent, 'chronicles'))).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it.each([
  [{ readOnly: true }, true],
  [
    {
      bundles: {
        personal: false,
        archive: { path: '../archive', readOnly: true, description: 'Archive' },
      },
    },
    true,
  ],
  [{ bundles: { personal: false } }, false],
])(
  'reports unavailable writes without suggesting them for memory=%j',
  async (memory, hasBundles) => {
    await settings({ history: { enabled: false }, memory });
    const { beforeAgentStart } = registerChronicles(allMemoryTools);
    const prompt = (await beforeAgentStart())!.systemPrompt;
    expect(prompt.includes('No curated bundles are available.')).toBe(!hasBundles);
    expect(prompt.includes('chronicles-memory skill')).toBe(hasBundles);
    expect(prompt.includes('site rules at')).toBe(hasBundles);
    expect(prompt).toContain('Curated memory writes are unavailable.');
    expect(prompt).not.toMatch(/memory_write|\bpersonal\b/i);
    await expect(stat(join(personal, 'index.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('offers the skill for write-only use with a custom bundle', async () => {
  await settings({
    history: { enabled: false },
    memory: { bundles: { personal: { path: '../custom', description: 'Custom' } } },
  });
  const { beforeAgentStart } = registerChronicles(['memory_write']);
  const prompt = (await beforeAgentStart())!.systemPrompt;
  expect(prompt).toContain('chronicles-memory skill');
  expect(prompt).not.toMatch(/\bpersonal\b|memory_search|memory_read|writes are unavailable/);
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
  expect(large).toContain('chronicles-memory skill');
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
  const note = { bundle: 'personal', path: 'note.md', markdown };
  const file = join(personal, note.path);
  const contentsAtNotification: (string | null)[] = [];
  const request = vi.spyOn(DaemonClient.prototype, 'request').mockImplementation(async () => {
    contentsAtNotification.push(
      await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }),
    );
    return { partial: true, warnings: ['skipped sample.md'] };
  });
  const { ctx, tool, hook } = registerChronicles();
  const write = tool<typeof writeParameters>('memory_write');
  const execute = (args: Parameters<typeof write.execute>[1]) =>
    write.execute('fixture', args, undefined, undefined, ctx);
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
  const registeredBundles = loadMemoryConfig(project, true).bundles;
  const bundle = registeredBundles.find(({ name }) => name === note.bundle)!;
  const notification = [
    'knowledge_changed',
    { registeredBundles, bundle, path: note.path },
    undefined,
  ];
  expect(request.mock.calls).toEqual([notification]);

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
  expect(request.mock.calls).toEqual([notification, notification]);
  expect(contentsAtNotification).toEqual([markdown, null]);

  request.mockRejectedValueOnce(new Error('daemon unreachable'));
  expect((await execute(note)).details).toMatchObject({
    changed: true,
    indexWarning: 'OKF file saved; index reconciliation pending: daemon unreachable',
  });
  expect(await readFile(file, 'utf8')).toBe(markdown);
});

const daemonBuilt =
  existsSync(new URL('../dist/extensions/chronicles/service/server.js', import.meta.url)) &&
  existsSync(
    new URL(`../native/bin/${process.platform}-${process.arch}/pi-chronicles`, import.meta.url),
  );

it.runIf(daemonBuilt)(
  'shows explicit refreshes of external edits in ordinary and paged tools through a fresh daemon',
  async () => {
    const { ctx, refresh, tool } = registerChronicles(allMemoryTools);
    const write = tool<typeof writeParameters>('memory_write');
    const search = tool<typeof SearchParameters>('memory_search');
    const save = {
      bundle: 'personal',
      path: 'note.md',
      markdown: `${markdown}staletangerine sharedneedle\n`,
    };
    const execute = (args: typeof save) =>
      write.execute('fixture', args, undefined, undefined, ctx);
    const query = async (args: Parameters<typeof search.execute>[1]) => {
      const result = await search.execute('fixture', args, undefined, undefined, ctx);
      const content = result.content[0];
      if (content?.type !== 'text') throw new Error('Expected a text result');
      return JSON.parse(content.text.split('\n')[1]!);
    };
    const client = new DaemonClient({ indexDir: join(temp, 'index'), autoStart: false });
    const note = join(personal, save.path);
    const broken = join(personal, 'broken.md');
    const args = { query: 'sharedneedle', source: 'knowledge', limit: 1 } as const;
    const paged = (cursor?: string) =>
      query({ ...args, page: { mode: 'knowledge', ...(cursor ? { cursor } : {}) } });
    const tooLong = `\uFEFF---\ntype: decision\n---\n# ${'x'.repeat(65517)}\nsharedneedle\n`;
    const exclusion = expect.stringMatching(/^personal\/note\.md: skipped:.*sectionId/u);
    const cap = 'personal/healthy-a.md: additional history citations omitted (limit 64).';
    const sources = Array.from(
      { length: 65 },
      (_, i) => `  - resource: 'pi-chronicles://entry/fixture/entry-${i}'`,
    );
    try {
      // Exercise explicit reconciliation without spontaneous watch events. The search and
      // daemon suites separately drive queued changes and automatic watch publication.
      const preload = join(temp, 'explicit-refresh.mjs');
      await writeFile(
        preload,
        `import fs from 'node:fs';
         import { EventEmitter } from 'node:events';
         import { syncBuiltinESMExports } from 'node:module';
         fs.watch = () => Object.assign(new EventEmitter(), { close() {} });
         syncBuiltinESMExports();`,
      );
      vi.stubEnv(
        'NODE_OPTIONS',
        `${process.env['NODE_OPTIONS'] ?? ''} --import=${pathToFileURL(preload).href}`.trim(),
      );
      await mkdir(personal, { recursive: true });
      await refresh(); // Start with a fully published empty view.
      expect((await execute(save)).details).toMatchObject({ changed: true, conformance: 'strict' });
      expect(await client.request('ping')).toHaveProperty('pid');
      const { hits } = (await query(args)).knowledge;
      expect(hits).toMatchObject([{ bundle: 'personal', path: 'note.md' }]);
      const read = tool<typeof ReadParameters>('memory_read');
      const page = await read.execute(
        'fixture',
        {
          source: 'knowledge',
          bundle: hits[0].bundle,
          path: hits[0].path,
        },
        undefined,
        undefined,
        ctx,
      );
      const original = page.content[0];
      if (original?.type !== 'text') throw new Error('Expected a text result');
      expect(JSON.parse(original.text.split('\n')[1]!).content).toBe(save.markdown);
      await expect(execute({ ...save, markdown: tooLong })).rejects.toThrow('No file was changed.');
      expect(await readFile(note, 'utf8')).toBe(save.markdown);
      await writeFile(note, tooLong);
      await writeFile(
        join(personal, 'healthy-a.md'),
        `${markdown.replace('type: decision\n', `type: decision\nsources:\n${sources.join('\n')}\n`)}sharedneedle\n`,
      );
      await writeFile(join(personal, 'healthy-b.md'), `${markdown}sharedneedle\n`);
      await refresh();
      const ordinary = await query(args);
      expect(ordinary.knowledge).toMatchObject({
        hits: [{ path: expect.stringMatching(/^healthy-/u) }],
        warnings: expect.arrayContaining([exclusion]),
        partial: true,
      });
      expect((await query({ ...args, query: 'staletangerine' })).knowledge.hits).toEqual([]);
      const first = await paged();
      expect(first.knowledge).toMatchObject({
        hits: [{ path: expect.stringMatching(/^healthy-/u) }],
        warnings: [exclusion, cap],
        partial: true,
      });
      expect(first.page.status).toBe('more');
      await writeFile(broken, Buffer.from([0xff]));
      await refresh();
      expect((await query(args)).knowledge).toMatchObject({
        hits: [{ path: expect.stringMatching(/^healthy-/u) }],
        warnings: expect.arrayContaining([expect.stringContaining('broken.md'), exclusion]),
        freshness: 'lagging',
      });
      const retry = await paged(first.page.cursor);
      expect(retry.knowledge).toMatchObject({
        hits: [],
        warnings: [expect.stringContaining('broken.md'), exclusion, cap],
        freshness: 'lagging',
      });
      expect(retry.page).toEqual({ mode: 'knowledge', status: 'retry' });
      await rm(broken);
      await refresh();
      const second = await paged(first.page.cursor);
      expect(second.page.status).toBe('done');
      expect([first.knowledge.hits[0].path, second.knowledge.hits[0].path].sort()).toEqual([
        'healthy-a.md',
        'healthy-b.md',
      ]);
      await writeFile(
        note,
        tooLong.replace('type: decision\n', 'type: decision\nstatus: bogus!\n'),
      );
      await refresh();
      const metadata = expect.stringMatching(/^personal\/note\.md: degraded metadata:/u);
      const degraded = (await query(args)).knowledge;
      expect(degraded.hits).toMatchObject([{ path: expect.stringMatching(/^healthy-/u) }]);
      expect(degraded.warnings.slice(0, 2)).toEqual([metadata, exclusion]);
      const completed = await paged();
      expect(completed).toMatchObject({
        knowledge: {
          hits: [{ path: expect.stringMatching(/^healthy-/u) }],
          warnings: [metadata, exclusion, cap],
        },
        page: { status: 'more' },
      });
      const unrelated = join(personal, 'unrelated.md');
      for (const [text, diagnostic] of [
        [
          markdown.replace('type: decision\n', 'type: decision\nstatus: bogus!\n'),
          'degraded metadata',
        ],
        ['---\ntitle: No type\n---\n# Unrelated\n', 'skipped'],
      ] as const) {
        await writeFile(unrelated, text);
        await refresh();
        expect(await paged(completed.page.cursor)).toMatchObject({
          knowledge: {
            hits: [],
            warnings: [
              metadata,
              expect.stringContaining(`unrelated.md: ${diagnostic}:`),
              exclusion,
              cap,
            ],
          },
          page: { status: 'retry' },
        });
      }
      await rm(unrelated);
      await refresh();
      expect((await paged(completed.page.cursor)).page.status).toBe('done');

      await writeFile(note, `${markdown}correctedtangerine\n`);
      await refresh();
      expect((await query({ ...args, query: 'correctedtangerine' })).knowledge).toMatchObject({
        hits: [{ path: 'note.md' }],
        warnings: [],
        partial: false,
      });
    } finally {
      await client.request('shutdown').catch(() => undefined);
      await client.close();
    }
  },
  30_000,
);

it.runIf(daemonBuilt)(
  'keeps aliased source bytes and admits the exact discovered boundary through a fresh daemon',
  async ({ skip }) => {
    const stored = 'e\u0301';
    const nfc = '\u00e9';
    const parent = join(personal, stored);
    await mkdir(parent, { recursive: true });
    const discovery = (await readdir(personal))[0]!;
    const alias = discovery === nfc ? stored : nfc;
    try {
      await stat(join(personal, alias));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return skip();
      throw error;
    }
    const { ctx, refresh, tool } = registerChronicles(allMemoryTools);
    const write = tool<typeof writeParameters>('memory_write');
    const save = (path: string, text: string) =>
      write.execute(
        'fixture',
        {
          bundle: 'personal',
          path,
          markdown: text,
        },
        undefined,
        undefined,
        ctx,
      );
    const boundary = (leaf: string, extra: number) => {
      const length = 65530 - Buffer.byteLength(`bundle-0/${discovery}/${leaf}#`) + extra;
      return `---\ntype: decision\n---\naliasneedle\n\n# ${'x'.repeat(length)}\n`;
    };
    const client = new DaemonClient({ indexDir: join(temp, 'index'), autoStart: false });
    try {
      await refresh();
      const path = `${alias}/note.md`;
      const note = join(parent, 'note.md');
      expect((await save(path, markdown)).details).toMatchObject({ path, changed: true });
      expect(await client.request('ping')).toHaveProperty('pid');
      await expect(save(path, boundary('note', 1))).rejects.toThrow('No file was changed.');
      expect(await readFile(note, 'utf8')).toBe(markdown);
      await expect(save(`${alias}/fresh.md`, boundary('fresh', 1))).rejects.toThrow(
        'No file was changed.',
      );
      await expect(stat(join(parent, 'fresh.md'))).rejects.toMatchObject({ code: 'ENOENT' });
      const admitted = await save(path, boundary('note', 0));
      expect(admitted.details).toMatchObject({ path, changed: true });
      expect(admitted.details).not.toHaveProperty('indexWarning');
      const search = tool<typeof SearchParameters>('memory_search');
      const lookup = async () => {
        const result = await search.execute(
          'fixture',
          { source: 'knowledge', query: 'aliasneedle' },
          undefined,
          undefined,
          ctx,
        );
        const text = result.content[0];
        if (text?.type !== 'text') throw new Error('Expected a text result');
        return JSON.parse(text.text.split('\n')[1]!).knowledge;
      };
      expect(await lookup()).toMatchObject({ hits: [{ path: `${discovery}/note.md` }] });
      await vi.waitFor(async () =>
        expect(await lookup()).toMatchObject({
          hits: [{ path: `${discovery}/note.md` }],
          warnings: [],
          partial: false,
        }),
      );
    } finally {
      await client.request('shutdown').catch(() => undefined);
      await client.close();
    }
  },
  30_000,
);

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
