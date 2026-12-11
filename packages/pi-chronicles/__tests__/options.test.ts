import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../extensions/chronicles/daemon-client.js';
import chronicles from '../extensions/chronicles/index.js';
import {
  loadMemoryConfig,
  resolveBundleSelection,
} from '../extensions/chronicles/memory/config.js';
import { historyEnabled } from '../extensions/chronicles/options.js';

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

  it('does not prepare memory or contact the daemon at startup or on disabled commands', async () => {
    await settings('project', { ...off, memory: { bundles: 'not loaded while off' } });
    const request = vi.spyOn(DaemonClient.prototype, 'request').mockResolvedValue({});
    const handlers = new Map<string, (event: unknown, ctx: ExtensionCommandContext) => unknown>();
    const registerCommand = vi.fn<ExtensionAPI['registerCommand']>();
    const ctx = {
      cwd: project,
      isProjectTrusted: () => true,
      sessionManager: { getSessionFile: vi.fn(() => join(project, 'session.jsonl')) },
      ui: { notify: vi.fn() },
    } as unknown as ExtensionCommandContext;
    chronicles({
      on: (event: string, handler: (event: unknown, ctx: ExtensionCommandContext) => unknown) =>
        handlers.set(event, handler),
      registerTool: vi.fn(),
      registerCommand,
    } as unknown as ExtensionAPI);
    const command = registerCommand.mock.calls[0]![1];
    try {
      await handlers.get('session_start')!({ reason: 'startup' }, ctx);
      await handlers.get('message_end')!({}, ctx);
      expect(ctx.ui.notify).not.toHaveBeenCalled();
      await command.handler('init', ctx);
      await command.handler('refresh', ctx);
      await command.handler('sync', ctx);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        'pi-chronicles: Curated knowledge disabled.',
        'warning',
      );
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        'pi-chronicles: History indexing disabled.',
        'warning',
      );
      expect(ctx.sessionManager.getSessionFile).not.toHaveBeenCalled();
      await expect(stat(join(agent, 'chronicles'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await handlers.get('session_shutdown')!({ reason: 'quit' }, ctx);
    }
    expect(request).not.toHaveBeenCalled();
  });
});
