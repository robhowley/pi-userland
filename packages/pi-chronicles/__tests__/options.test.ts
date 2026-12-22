import { readFileSync, renameSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionToolContext,
} from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChroniclesRuntime, runtimeOptions } from '../extensions/chronicles/capture.js';
import { DaemonClient } from '../extensions/chronicles/daemon-client.js';
import chronicles, { type SearchInput } from '../extensions/chronicles/index.js';
import {
  loadMemoryConfig,
  resolveBundleSelection,
} from '../extensions/chronicles/memory/config.js';
import { historyEnabled } from '../extensions/chronicles/options.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

let directory: string;
let agent: string;
let project: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'chronicles-settings-'));
  agent = join(directory, 'agent');
  project = join(directory, 'project');
  await mkdir(agent);
  await mkdir(join(project, '.pi'), { recursive: true });
  vi.stubEnv('PI_CODING_AGENT_DIR', agent);
  vi.stubEnv('PI_CHRONICLES_DIR', join(directory, 'index'));
  vi.stubEnv('PI_CHRONICLES_SESSION_ROOTS', '');
});

afterEach(async () => {
  vi.mocked(readFileSync).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function settings(scope: 'global' | 'project', options: object) {
  const base = scope === 'global' ? agent : join(project, '.pi');
  await writeFile(join(base, 'settings.json'), JSON.stringify({ 'pi-chronicles': options }));
}

function expectEnabled(history: boolean, memory: boolean, trusted = true) {
  expect(historyEnabled(project, trusted)).toBe(history);
  expect(loadMemoryConfig(project, trusted).enabled).toBe(memory);
}

function hooks() {
  const handlers = new Map<string, (event: unknown, ctx: ExtensionCommandContext) => unknown>();
  const registerCommand = vi.fn<ExtensionAPI['registerCommand']>();
  const registerTool = vi.fn<ExtensionAPI['registerTool']>();
  const file = vi.fn<() => string | undefined>(() => join(project, 'session.jsonl'));
  const notify = vi.fn();
  const isProjectTrusted = vi.fn(() => true);
  const ctx = {
    cwd: project,
    isProjectTrusted,
    sessionManager: { getSessionFile: file },
    ui: { notify },
  } as unknown as ExtensionCommandContext & ExtensionToolContext;
  chronicles({
    on: (event: string, fn: (event: unknown, ctx: ExtensionCommandContext) => unknown) =>
      handlers.set(event, fn),
    registerCommand,
    registerTool,
    getActiveTools: () => ['memory_search', 'memory_write'],
  } as unknown as ExtensionAPI);
  const tool = registerTool.mock.calls.find(([t]) => t.name === 'memory_search')![0];
  return {
    file,
    notify,
    isProjectTrusted,
    fire: (event: string, input: unknown = {}) => handlers.get(event)!(input, ctx),
    write: () =>
      registerTool.mock.calls
        .find(([t]) => t.name === 'memory_write')![0]
        .execute(
          'test',
          { bundle: 'personal', path: 'note.md', markdown: '---\ntype: note\n---\n# Note\n' },
          undefined,
          undefined,
          ctx,
        ),
    beforeAgentStart: () =>
      handlers.get('before_agent_start')!({ systemPrompt: 'Test prompt' }, ctx) as Promise<{
        systemPrompt: string;
      }>,
    command: (action: string) => registerCommand.mock.calls[0]![1].handler(action, ctx),
    search: (
      source: SearchInput['source'] = 'history',
      signal?: AbortSignal,
      page?: SearchInput['page'],
    ) =>
      tool.execute(
        'test',
        { source, query: 'test', ...(page && { page }) },
        signal,
        undefined,
        ctx,
      ),
  };
}

describe('Chronicles archive settings', () => {
  it.each([
    ['defaults', undefined, undefined, undefined, '.pi/chronicles', []],
    [
      'profile',
      { indexDir: './index', history: { sessionRoots: ['./extra'] } },
      '',
      undefined,
      'agent/index',
      ['agent/extra'],
    ],
    [
      'repeated separators after ~ stay under home',
      { indexDir: '~//archive', history: { sessionRoots: ['~///extra/'] } },
      undefined,
      undefined,
      'archive',
      ['extra'],
    ],
    [
      'empty profile list',
      { history: { sessionRoots: [] } },
      undefined,
      undefined,
      '.pi/chronicles',
      [],
    ],
    [
      'empty environment list',
      { history: { sessionRoots: ['./extra'] } },
      '~/override',
      '',
      'override',
      [],
    ],
    [
      'environment paths',
      { indexDir: './index', history: { sessionRoots: ['./extra'] } },
      '~/override',
      `${delimiter}relative${delimiter}~/extra${delimiter}relative${delimiter}`,
      'override',
      [resolve('relative'), 'extra'],
    ],
  ] as const)('%s', async (_name, profile, envIndex, envRoots, index, roots) => {
    vi.stubEnv('HOME', directory);
    vi.stubEnv('PI_CHRONICLES_DIR', envIndex);
    vi.stubEnv('PI_CHRONICLES_SESSION_ROOTS', envRoots);
    if (profile) await settings('global', profile);
    expect(runtimeOptions()).toEqual({
      indexDir: join(directory, index),
      sessionRoots: [join(agent, 'sessions'), ...roots.map((path) => resolve(directory, path))],
    });
  });

  it.each([
    ['blank index', { indexDir: '  ' }, 'indexDir must be a nonempty string'],
    ['not a path list', { history: { sessionRoots: 'extra' } }, 'sessionRoots must be an array'],
    [
      'empty root',
      { history: { sessionRoots: ['extra', ''] } },
      'sessionRoots[1] must be a nonempty string',
    ],
    [
      'control character',
      { indexDir: 'index\u0000' },
      'indexDir must not contain control characters',
    ],
    [
      'unsupported tilde',
      { history: { sessionRoots: ['~someone/logs'] } },
      'sessionRoots[0] must use ~/',
    ],
    ['malformed file', undefined, 'Could not load archive paths'],
    ['unreadable file', {}, 'synthetic EACCES'],
  ] as const)(
    'rejects %s without opening an archive or writing notes',
    async (name, profile, reason) => {
      const request = vi.spyOn(DaemonClient.prototype, 'request').mockResolvedValue({});
      if (profile) await settings('global', profile);
      else await writeFile(join(agent, 'settings.json'), '{');
      if (name === 'unreadable file') {
        const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
        vi.mocked(readFileSync).mockImplementation((...args) => {
          if (args[0] === join(agent, 'settings.json')) throw new Error('synthetic EACCES');
          return fs.readFileSync(...args);
        });
      }
      const ext = hooks();
      try {
        await ext.fire('session_start');
        await ext.command('sync');
        await ext.command('refresh');
        await expect(ext.search('knowledge')).rejects.toThrow(reason);
        await expect(ext.write()).rejects.toThrow(reason);
        expect(ext.notify).toHaveBeenCalledWith(expect.stringContaining(reason), 'warning');
        const path = join(agent, 'chronicles', 'memory', 'personal', 'note.md');
        await expect(
          ext.fire('tool_call', { toolName: 'write', input: { path } }),
        ).resolves.toMatchObject({ block: true });
        await expect(stat(join(agent, 'chronicles'))).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await ext.fire('session_shutdown');
      }
      expect(ext.file).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    },
  );
});

describe('Chronicles enable settings', () => {
  const on = { enabled: true };
  const off = { enabled: false };

  it('enables both components and the default personal bundle without any settings', () => {
    expectEnabled(true, true);
    expect(loadMemoryConfig(project, true).bundles).toMatchObject([{ name: 'personal' }]);
  });

  it.each([
    ['explicitly enables both', { ...on, history: on, memory: on }, {}, true, true],
    ['disables history alone', { history: off }, {}, false, true],
    ['disables memory alone', { memory: off }, {}, true, false],
    [
      'lets the project enable history and disable memory',
      { history: off, memory: on },
      { history: on, memory: off },
      true,
      false,
    ],
    [
      'lets the project disable history and enable memory',
      { history: on, memory: off },
      { history: off, memory: on },
      false,
      true,
    ],
    [
      'disables both at the project root even with explicit component opt-ins',
      {},
      { ...off, history: on, memory: on },
      false,
      false,
    ],
    [
      'disables both at the global root despite a project root opt-in',
      { ...off, history: on, memory: on },
      on,
      false,
      false,
    ],
    [
      'allows only memory to opt back in under a disabled global root',
      off,
      { history: on, memory: on },
      false,
      true,
    ],
  ] as const)('%s', async (_name, global, local, history, memory) => {
    await settings('global', global);
    await settings('project', local);
    expectEnabled(history, memory);
  });

  it('ignores both valid and invalid enable settings in untrusted projects', async () => {
    await settings('global', { history: off });
    await settings('project', { ...off, history: on });
    expectEnabled(false, true, false);
    await settings('project', { disabled: true, memory: { enabled: 'false' } });
    expectEnabled(false, true, false);
  });

  it.each([
    [{ enabled: null }, 'pi-chronicles.enabled'],
    [{ history: { enabled: 'false' } }, 'pi-chronicles.history.enabled'],
    [{ memory: { enabled: 0 } }, 'pi-chronicles.memory.enabled'],
  ])('rejects non-boolean settings (%j)', async (options, path) => {
    await settings('project', options);
    const error = `trusted project settings: ${path} must be true or false.`;
    expect(() => historyEnabled(project, true)).toThrow(error);
    expect(() => loadMemoryConfig(project, true)).toThrow(error);
  });

  it.each([
    [{ disabled: true }, 'pi-chronicles'],
    [{ history: { disabled: true } }, 'pi-chronicles.history'],
    [{ memory: { disabled: false } }, 'pi-chronicles.memory'],
  ])('rejects obsolete keys even when the root is off (%j)', async (options, path) => {
    for (const scope of ['global', 'project'] as const) {
      await settings('global', off);
      await settings('project', off);
      await settings(scope, { ...off, ...options });
      const error = `${path}.disabled is obsolete. Use ${path}.enabled with the opposite boolean value.`;
      expect(() => historyEnabled(project, true)).toThrow(error);
      expect(() => loadMemoryConfig(project, true)).toThrow(error);
    }
  });

  it('keeps trusted project bundle overrides, removals, path bases and read-only rules', async () => {
    await settings('global', {
      memory: {
        ...on,
        readOnly: true,
        bundles: {
          shared: { path: './shared', description: 'Global shared notes' },
          archive: { path: './archive', description: 'Global archive' },
        },
      },
    });
    await settings('project', {
      memory: {
        ...on,
        readOnly: false,
        guidanceFile: './guidance.md',
        bundles: {
          personal: false,
          shared: { path: './shared', description: 'Project shared notes', readOnly: true },
          combined: { description: 'All notes', bundles: ['archive', 'shared'] },
        },
      },
    });
    const config = loadMemoryConfig(project, true);
    expect(config).toMatchObject({
      enabled: true,
      readOnly: false,
      guidanceFile: join(project, 'guidance.md'),
    });
    const bundles = [
      {
        name: 'archive',
        path: join(agent, 'archive'),
        description: 'Global archive',
        readOnly: false,
      },
      {
        name: 'shared',
        path: join(project, 'shared'),
        description: 'Project shared notes',
        readOnly: true,
      },
    ];
    expect(config.bundles).toEqual(bundles);
    expect(resolveBundleSelection(config, ['combined'])).toEqual(bundles);
    expect(loadMemoryConfig(project, false)).toMatchObject({
      readOnly: true,
      bundles: [
        { name: 'archive', readOnly: true },
        { name: 'personal', readOnly: true },
        { name: 'shared', path: join(agent, 'shared'), readOnly: true },
      ],
    });
  });

  it.each([
    ['{', 'could not read'],
    ['', 'could not read'],
    [
      '{"pi-chronicles":{"history":{"disabled":false}}}',
      'history.disabled is obsolete. Use pi-chronicles.history.enabled',
    ],
    ['{"pi-chronicles":{"history":{"enabled":"false"}}}', 'history.enabled must be true or false'],
  ])(
    'rejects bad settings through startup, event hints and tools (%s)',
    async (content, reason) => {
      const request = vi.spyOn(DaemonClient.prototype, 'request').mockResolvedValue({});
      await writeFile(join(project, '.pi', 'settings.json'), content);
      const ext = hooks();
      try {
        await ext.fire('session_start');
        await ext.fire('message_end');
        expect(ext.notify).toHaveBeenCalledWith(expect.stringContaining(reason), 'warning');
        await expect(ext.search()).rejects.toThrow(reason);
        expect(ext.file).not.toHaveBeenCalled();
        await expect(stat(join(agent, 'chronicles'))).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await ext.fire('session_shutdown');
      }
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each(['history', 'all'] as const)(
    'searches %s with invalid curated-only settings without weakening knowledge checks',
    async (source) => {
      await settings('project', { memory: { readOnly: 'typo' } });
      const request = vi.spyOn(DaemonClient.prototype, 'request').mockResolvedValue({
        hits: [{ sourceId: 'fixture', entryId: 'one', snippet: 'synthetic evidence' }],
        total: 1,
      });
      const ext = hooks();
      ext.file.mockReturnValue(undefined);
      try {
        const block = (await ext.search(source)).content[0]!;
        if (block.type !== 'text') throw new Error('expected search text');
        const result = JSON.parse(block.text.split('\n')[1]!);
        expect(result.history.sessions).toMatchObject([{ sourceId: 'fixture' }]);
        expect(result.knowledge).toBeUndefined();
        expect(result).not.toHaveProperty('currentSessionSyncPending');
        const noLiveFile =
          'No persisted session file; searching the archive without automatic reconciliation.';
        expect(result.partial).toEqual(
          source === 'history'
            ? [noLiveFile]
            : [expect.stringMatching(/^knowledge search failed: .*memory\.readOnly/), noLiveFile],
        );
        await expect(ext.search('knowledge')).rejects.toThrow('memory.readOnly');
        await settings('project', { history: off, memory: { readOnly: 'typo' } });
        await expect(ext.search('history')).rejects.toThrow('Historical indexing is disabled');
        await expect(ext.search('all')).rejects.toThrow('memory.readOnly');
        await expect(stat(join(agent, 'chronicles'))).rejects.toMatchObject({ code: 'ENOENT' });
        expect(request.mock.calls.map(([op]) => op)).toEqual(['search']);
      } finally {
        await ext.fire('session_shutdown');
      }
    },
  );

  it.each(['flush', 'first search RPC'] as const)(
    'rejects invalid curated config when history fails at %s',
    async (stage) => {
      await settings('project', { memory: { readOnly: 'typo' } });
      const failure = new Error(`synthetic ${stage} failure`);
      const request = vi.spyOn(DaemonClient.prototype, 'request').mockRejectedValue(failure);
      if (stage === 'flush')
        vi.spyOn(ChroniclesRuntime.prototype, 'flush').mockRejectedValue(failure);
      const ext = hooks();
      ext.file.mockReturnValue(undefined);
      try {
        await expect(ext.search('all')).rejects.toThrow('memory.readOnly');
        expect(request.mock.calls.map(([op]) => op)).toEqual(stage === 'flush' ? [] : ['search']);
      } finally {
        await ext.fire('session_shutdown');
      }
    },
  );

  it.each(['empty result', 'later page failure'] as const)(
    'returns history despite invalid curated config with %s',
    async (outcome) => {
      await settings('project', { memory: { readOnly: 'typo' } });
      const hasHits = outcome === 'later page failure';
      const hits = hasHits
        ? Array.from({ length: 20 }, (_, i) => ({ sourceId: 'fixture', entryId: `entry-${i}` }))
        : [];
      const request = vi
        .spyOn(DaemonClient.prototype, 'request')
        .mockRejectedValue(new Error('synthetic later page failure'))
        .mockResolvedValueOnce({ hits, total: hasHits ? 21 : 0 });
      const ext = hooks();
      ext.file.mockReturnValue(undefined);
      try {
        const block = (await ext.search('all')).content[0]!;
        if (block.type !== 'text') throw new Error('expected search text');
        const result = JSON.parse(block.text.split('\n')[1]!);
        expect(result.knowledge).toBeUndefined();
        expect(result.history).toMatchObject({
          sessions: hasHits ? [expect.objectContaining({ sourceId: 'fixture' })] : [],
          totalMatches: hasHits ? 21 : 0,
          scannedMatches: hits.length,
        });
        expect(result.partial).toEqual([
          expect.stringMatching(/^knowledge search failed: .*memory\.readOnly/),
          expect.stringContaining('No persisted session file'),
          ...(hasHits ? ['history search incomplete: synthetic later page failure'] : []),
        ]);
        expect(request.mock.calls.map(([op, args]) => `${op}:${args?.['offset']}`)).toEqual(
          hasHits ? ['search:0', 'search:20'] : ['search:0'],
        );
      } finally {
        await ext.fire('session_shutdown');
      }
    },
  );

  it('preserves the abort reason when search fails with invalid curated config', async () => {
    await settings('project', { memory: { readOnly: 'typo' } });
    const controller = new AbortController();
    const reason = new Error('cancelled during history search');
    const request = vi.spyOn(DaemonClient.prototype, 'request').mockImplementation(async () => {
      controller.abort(reason);
      throw new Error('synthetic RPC failure');
    });
    const ext = hooks();
    ext.file.mockReturnValue(undefined);
    try {
      await expect(ext.search('all', controller.signal)).rejects.toBe(reason);
      expect(request).toHaveBeenCalledWith('search', expect.anything(), controller.signal);
    } finally {
      await ext.fire('session_shutdown');
    }
  });

  it.each(['session_start', 'before_agent_start', 'memory_search'])(
    '%s uses one settings snapshot, then observes the next settings and trust',
    async (action) => {
      await settings('global', { history: off, memory: on });
      await settings('project', { history: on, memory: on });
      const replacement = join(project, '.pi', 'replacement.json');
      const projectSettings = join(project, '.pi', 'settings.json');
      await writeFile(replacement, JSON.stringify({ 'pi-chronicles': off }));
      const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
      let replaced = false;
      vi.mocked(readFileSync).mockImplementation((...args) => {
        const result = fs.readFileSync(...args);
        if (args[0] === projectSettings && !replaced) {
          renameSync(replacement, projectSettings);
          replaced = true;
        }
        return result;
      });
      vi.spyOn(DaemonClient.prototype, 'request').mockResolvedValue({
        hits: [],
        bundles: [],
        warnings: [],
        partial: false,
      });
      const ext = hooks();
      ext.file.mockReturnValue(undefined);
      const memory = join(agent, 'chronicles', 'memory');
      const guidance = join(memory, 'guidance.md');
      const run = async (enabled: boolean, history: boolean) => {
        if (action === 'before_agent_start') {
          const { systemPrompt } = await ext.beforeAgentStart();
          expect(systemPrompt.includes('Session history is disabled.')).toBe(!history);
          expect(systemPrompt.includes('No curated bundles are available.')).toBe(!enabled);
        } else {
          ext.file.mockClear();
          if (action === 'session_start') await ext.fire(action);
          else if (enabled) await ext.search('knowledge');
          else await expect(ext.search('knowledge')).rejects.toThrow('Curated memory is disabled.');
          expect(ext.file).toHaveBeenCalledTimes(history ? 1 : 0);
        }
        if (enabled && action !== 'memory_search')
          expect((await stat(guidance)).isFile()).toBe(true);
        else await expect(stat(guidance)).rejects.toMatchObject({ code: 'ENOENT' });
      };
      try {
        await run(true, true);
        expect(replaced).toBe(true);
        await rm(memory, { recursive: true, force: true });
        await run(false, false); // The next action sees the replacement.
        ext.isProjectTrusted.mockReturnValue(false);
        await run(true, false); // The now untrusted project cannot disable global memory.
        expect(ext.notify).not.toHaveBeenCalled();
      } finally {
        await ext.fire('session_shutdown');
      }
    },
  );

  it.each(['off', 'unreadable'])(
    'revokes capture on an idle timer (%s), then restarts only on a valid hint',
    async (mode) => {
      vi.useFakeTimers();
      const request = vi
        .spyOn(DaemonClient.prototype, 'request')
        .mockImplementation(async (op) =>
          op === 'sync' ? { sources: [{ status: 'unchanged' }] } : { scanned: 1 },
        );
      await settings('global', { memory: off });
      const ext = hooks();
      try {
        ext.file.mockReturnValueOnce(undefined);
        await ext.fire('session_start');
        expect(request).not.toHaveBeenCalled();
        await ext.fire('message_end');
        await vi.advanceTimersByTimeAsync(350);
        expect(request.mock.calls.map(([op]) => op)).toEqual(['scan_history', 'sync']);
        const policy = { agentDir: agent, cwd: project, projectTrusted: true };
        expect(request.mock.calls[0]?.[1]).toEqual({
          roots: [join(agent, 'sessions'), project],
          force: false,
          historyPolicy: policy,
        });
        expect(request.mock.calls[1]?.[1]).toEqual({
          paths: [join(project, 'session.jsonl')],
          historyPolicy: policy,
        });
        if (mode === 'off') await settings('project', { history: off });
        else await mkdir(join(project, '.pi', 'settings.json'));
        request.mockClear();
        await vi.advanceTimersByTimeAsync(125_000);
        expect(request).not.toHaveBeenCalled();
        await ext.fire('agent_end'); // Still off/invalid, including active hint paths.
        expect(request).not.toHaveBeenCalled();
        if (mode === 'unreadable')
          await rm(join(project, '.pi', 'settings.json'), { recursive: true });
        await settings('project', { history: on });
        await ext.fire('message_end');
        await vi.advanceTimersByTimeAsync(60_350);
        expect(request.mock.calls.filter(([op]) => op === 'scan_history')).toHaveLength(2);
        expect(request.mock.calls.some(([op]) => op === 'sync')).toBe(true);
        request.mockClear();
        await settings('project', { history: off });
      } finally {
        await ext.fire('session_shutdown');
        vi.useRealTimers();
      }
      expect(request).not.toHaveBeenCalled(); // No final flush after an unobserved opt-out.
    },
  );

  it.each(['message_end', 'session_start', 'memory_search'])(
    '%s cancels pending local work on invalid settings and never flushes it on shutdown',
    async (action) => {
      vi.useFakeTimers();
      await settings('global', { memory: off });
      const signals: AbortSignal[] = [];
      const request = vi
        .spyOn(DaemonClient.prototype, 'request')
        .mockImplementation(async (_op, _args, signal) => {
          if (!signal) throw new Error('missing cancellation signal');
          signals.push(signal);
          return new Promise((_done, reject) =>
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
          );
        });
      const ext = hooks();
      try {
        await ext.fire('session_start');
        await vi.advanceTimersByTimeAsync(350);
        expect(request.mock.calls.map(([op]) => op)).toEqual(['scan_history', 'sync']);
        await settings('project', { history: { disabled: false } });
        if (action === 'memory_search')
          await expect(ext.search()).rejects.toThrow('history.disabled');
        else await ext.fire(action);
        expect(signals.every((signal) => signal.aborted)).toBe(true);
        if (action !== 'memory_search')
          expect(ext.notify).toHaveBeenCalledWith(
            expect.stringContaining('history.disabled is obsolete'),
            'warning',
          );
      } finally {
        await ext.fire('session_shutdown');
        vi.useRealTimers();
      }
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it('searches committed history while backfill runs and retains a scan failure across successful live flushes', async () => {
    await settings('global', { memory: off });
    let fail!: (error: Error) => void;
    const pending = new Promise<never>((_done, reject) => {
      fail = reject;
    });
    let scanFailed = true;
    const request = vi.spyOn(DaemonClient.prototype, 'request').mockImplementation(async (op) => {
      if (op === 'scan_history') return scanFailed ? pending : { scanned: 1 };
      if (op === 'sync') return { sources: [{ status: 'unchanged' }] };
      return { hits: [], total: 0 };
    });
    const ext = hooks();
    const partial = async () => {
      const block = (await ext.search()).content[0]!;
      if (block.type !== 'text') throw new Error('expected search text');
      const result = JSON.parse(block.text.split('\n')[1]!);
      expect(result).not.toHaveProperty('currentSessionSyncPending');
      return result.partial as string[];
    };
    try {
      expect((await partial()).join(' ')).toContain('backfill is running');
      expect(request.mock.calls.map(([op]) => op)).toEqual(['scan_history', 'search']);
      fail(new Error('synthetic scan failure'));
      await vi.waitFor(() =>
        expect(ext.notify).toHaveBeenCalledWith(
          expect.stringContaining('synthetic scan failure'),
          'warning',
        ),
      );
      expect((await partial()).join(' ')).toContain('synthetic scan failure');
      expect(request.mock.calls.some(([op]) => op === 'sync')).toBe(true);
      await ext.command('status');
      expect(ext.notify).toHaveBeenCalledWith(
        expect.stringContaining('synthetic scan failure'),
        'info',
      );
      scanFailed = false;
      await ext.command('sync');
      expect(await partial()).toEqual([]);
    } finally {
      await ext.fire('session_shutdown');
    }
  });

  it.each(['deferred', 'rewrite_pending', 'missing', 'error'])(
    'search discloses %s and still queries committed records',
    async (status) => {
      await settings('global', { memory: off });
      vi.spyOn(DaemonClient.prototype, 'request').mockImplementation(async (op) =>
        op === 'sync'
          ? { sources: [{ status, error: 'fixture read error' }] }
          : { scanned: 1, hits: [], total: 0 },
      );
      const ext = hooks();
      try {
        await ext.command('sync'); // includes a completed scan; now search observes the live-file result
        const block = (await ext.search()).content[0]!;
        if (block.type !== 'text') throw new Error('expected search text');
        const data = JSON.parse(block.text.split('\n')[1]!);
        expect(data.partial).toEqual([
          expect.stringContaining(
            status === 'error' ? 'Cannot index current session: fixture read error' : status,
          ),
        ]);
        expect(data).not.toHaveProperty('currentSessionSyncPending');
        expect(data.history.totalMatches).toBe(0);
      } finally {
        await ext.fire('session_shutdown');
      }
    },
  );

  it.each([
    ['legacy history', 'history', undefined],
    ['legacy mixed', 'all', undefined],
    ['structured history', 'all', { mode: 'history' }],
    ['structured session', 'history', { mode: 'session', sourceId: 'fixture' }],
  ] as const)(
    '%s search reports a busy writer as freshness metadata only',
    async (_name, source, page) => {
      const indexDir = join(directory, 'index');
      await mkdir(indexDir);
      await writeFile(join(indexDir, 'meta.json'), '{}');
      vi.useFakeTimers();
      let release!: () => void;
      const busy = new Promise<void>((done) => {
        release = done;
      });
      let startSync!: () => void;
      const syncStarted = new Promise<void>((done) => {
        startSync = done;
      });
      vi.spyOn(DaemonClient.prototype, 'request').mockImplementation(async (op) => {
        if (op === 'sync') {
          startSync();
          await busy;
          return { sources: [{ status: 'unchanged' }] };
        }
        if (op === 'scan_history') return { scanned: 1 };
        if (op === 'status') return { indexDir };
        if (op === 'knowledge_register') return {};
        if (op === 'knowledge_search')
          return { hits: [], bundles: [], warnings: [], partial: false };
        if (op === 'search') return { hits: [{ sourceId: 'fixture', entryId: 'one' }], total: 1 };
        throw new Error(`Unexpected ${op}`);
      });
      const ext = hooks();
      const search = async () => {
        const block = (await ext.search(source, undefined, page)).content[0]!;
        if (block.type !== 'text') throw new Error('expected search text');
        return JSON.parse(block.text.split('\n')[1]!);
      };
      try {
        await ext.fire('session_start');
        await vi.advanceTimersByTimeAsync(0); // Finish the startup scan before holding live sync.
        const pending = search();
        await syncStarted;
        await vi.advanceTimersByTimeAsync(100);
        const result = await pending;
        expect(result).toMatchObject({ partial: [], currentSessionSyncPending: true });
        if (page?.mode === 'session')
          expect(result.matchingEntries).toMatchObject([{ entryId: 'one' }]);
        else expect(result.history.sessions).toMatchObject([{ sourceId: 'fixture' }]);
        if (page) expect(result.page).toEqual({ mode: page.mode, status: 'done' });

        release();
        const fresh = await search();
        expect(fresh).not.toHaveProperty('currentSessionSyncPending');
        expect(result).toEqual({ ...fresh, currentSessionSyncPending: true });
      } finally {
        release();
        await ext.fire('session_shutdown');
        vi.useRealTimers();
      }
    },
  );

  it('reports missing roots, deferred files and the current-file result on forced sync and status', async () => {
    await settings('global', { memory: off });
    vi.spyOn(DaemonClient.prototype, 'request').mockImplementation(async (op, args) =>
      op === 'sync'
        ? { sources: [{ status: 'missing' }] }
        : op === 'scan_history' && args?.['force']
          ? { deferred: 2, missingRoots: ['missing-root'], scanned: 4 }
          : {},
    );
    const ext = hooks();
    try {
      await ext.command('sync');
      expect(ext.notify).toHaveBeenCalledWith(
        expect.stringMatching(
          /sync incomplete:.*\n.*missing.*\n.*2 deferred files; missing roots: missing-root/s,
        ),
        'warning',
      );
      await ext.command('status');
      expect(ext.notify).toHaveBeenCalledWith(
        expect.stringContaining('missing roots: missing-root'),
        'info',
      );
    } finally {
      await ext.fire('session_shutdown');
    }
  });

  it('does not prepare memory or contact the daemon at startup or on disabled commands', async () => {
    await settings('project', { ...off, memory: { bundles: 'not loaded while off' } });
    const request = vi.spyOn(DaemonClient.prototype, 'request').mockResolvedValue({});
    const ext = hooks();
    try {
      await ext.fire('session_start');
      await ext.fire('message_end');
      expect(ext.notify).not.toHaveBeenCalled();
      await ext.command('init');
      await ext.command('refresh');
      await ext.command('sync');
      expect(ext.notify).toHaveBeenCalledWith(
        'pi-chronicles: Curated knowledge disabled.',
        'warning',
      );
      expect(ext.notify).toHaveBeenCalledWith(
        'pi-chronicles: History indexing disabled.',
        'warning',
      );
      expect(ext.file).not.toHaveBeenCalled();
      await expect(stat(join(agent, 'chronicles'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await ext.fire('session_shutdown');
    }
    expect(request).not.toHaveBeenCalled();
  });
});
