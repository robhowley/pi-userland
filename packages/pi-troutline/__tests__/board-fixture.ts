import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, vi } from 'vitest';
import troutline from '../extensions/troutline/index.ts';
import { setup } from './harness.mjs';

// Tests in a file run serially. Vitest isolates this binding between files.
export let harness: Awaited<ReturnType<typeof setup>>;

export async function setupBoard(script?: string, tmpdir?: string) {
  harness = await setup(script, tmpdir);
}

// The real terminal smoke also loads the installed SDK without this fixture.
vi.mock('@earendil-works/pi-coding-agent', () => ({ VERSION: '1.10.0' }));

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await harness?.cleanup();
});

export const cliScript = fileURLToPath(new URL('../server/cli.mjs', import.meta.url));

export function openFrom(cwd: string, env: NodeJS.ProcessEnv = {}, name?: string) {
  const args = [cliScript, 'open'];
  if (name !== undefined) args.push(name);
  const cli = harness.launch(process.execPath, args, env, cwd);
  let stdout = '';
  cli.child.stdout!.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk;
  });
  return { ...cli, stdout: () => stdout };
}

export function extension(
  getSettings?: () => unknown,
  overrides: NodeJS.ProcessEnv = {},
  cwd = harness.cwd,
) {
  for (const [key, value] of Object.entries({ ...harness.env, ...overrides }))
    vi.stubEnv(key, value);
  vi.stubEnv('PI_TROUTLINE_SCRIPT', overrides['PI_TROUTLINE_SCRIPT']);
  vi.stubGlobal('fetch', harness.fetchBoard);
  const registerCommand = vi.fn<ExtensionAPI['registerCommand']>();
  const on = vi.fn();
  const sendUserMessage = vi.fn();
  const abort = vi.fn();
  const isIdle = vi.fn(() => true);
  const hasPendingMessages = vi.fn(() => false);
  const getThinkingLevel = vi.fn(() => 'off');
  const getModel = vi.fn<() => { provider: string; id: string; baseUrl?: string } | undefined>();
  const getContextUsage = vi.fn<ExtensionCommandContext['getContextUsage']>();
  const setThinkingLevel = vi.fn();
  const setSessionName = vi.fn();
  const find = vi.fn();
  const setModel = vi.fn();
  const compact = vi.fn<ExtensionCommandContext['compact']>();
  troutline({
    registerCommand,
    on,
    sendUserMessage,
    setSessionName,
    setThinkingLevel,
    getThinkingLevel,
    setModel,
    getSettings,
  } as unknown as ExtensionAPI);
  expect(registerCommand.mock.calls.map(([name]) => name)).toEqual(['troutline']);
  const handler = registerCommand.mock.calls[0]![1].handler;
  const ui = { notify: vi.fn(), setStatus: vi.fn() };
  const ctx = {
    cwd,
    mode: 'tui',
    ui,
    isIdle,
    abort,
    compact,
    getContextUsage,
    modelRegistry: { find },
    get model() {
      return getModel();
    },
    hasPendingMessages,
  } as unknown as ExtensionCommandContext;
  const emit = (event: string, payload?: unknown) =>
    on.mock.calls.find(([name]) => name === event)![1](payload, ctx);
  return {
    command: (args: string) => handler(args, ctx),
    ui,
    emit,
    sendUserMessage,
    abort,
    isIdle,
    hasPendingMessages,
    compact,
    find,
    setModel,
    setSessionName,
    setThinkingLevel,
    getThinkingLevel,
    getModel,
    getContextUsage,
  };
}

export const lan = '192.0.2.25';

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

export async function expectNoBonjour() {
  await expect(fs.stat(harness.env.TEST_BONJOUR_LOG)).rejects.toMatchObject({ code: 'ENOENT' });
}
