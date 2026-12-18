import fs from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';
import { boardStoreId } from '../server/board-location.mjs';
import { requestWatch } from '../server/watch-control.mjs';
import { cliScript, fixture, harness, state } from './board-fixture.ts';
import { boardScript, waitFor } from './harness.mjs';

export const watchDir = () => harness.env.PI_TROUTLINE_DIR;

export const watchHealth = () =>
  harness.request('/api/health') as Promise<{
    troutlineHostStop: string;
    troutlineStoreId: string;
  }>;

export const watchOwner = (stop = false) =>
  requestWatch(watchDir(), harness.port, boardStoreId(watchDir()), stop);

export async function watchSourceCopy() {
  const dir = path.join(harness.root, 'server');
  await fs.cp(path.dirname(boardScript), dir, { recursive: true });
  const copiedBoard = path.join(dir, 'board.mjs');
  const original = await fs.readFile(copiedBoard, 'utf8');
  async function replace(name: string, contents: string) {
    const file = path.join(dir, name);
    await fs.writeFile(`${file}.save`, contents);
    await fs.rename(`${file}.save`, file);
  }
  return {
    dir,
    replace,
    title: (title: string) =>
      replace('board.mjs', original.replace('<title>troutline', `<title>${title}`)),
    async start(options: NodeJS.ProcessEnv = {}, args = ['--hot-reload']) {
      await harness.releasePort();
      const proc = harness.launch(process.execPath, [path.join(dir, 'cli.mjs'), ...args], {
        ...options,
        TEST_BOARD_SCRIPT: copiedBoard,
      });
      proc.child.stdout.resume();
      await waitFor(async () => {
        if (proc.child.exitCode !== null) throw new Error(`Watch exited: ${proc.stderr()}`);
        return watchHealth().catch(() => undefined);
      }, 'watched board HTTP health');
      return proc;
    },
  };
}

export async function expectNewWatchBoard(
  old: Awaited<ReturnType<typeof watchHealth>>,
  title: string,
) {
  const next = await waitFor(async () => {
    const health = await watchHealth().catch(() => undefined);
    return health && health.troutlineHostStop !== old.troutlineHostStop && health;
  }, 'replacement board');
  expect(next.troutlineStoreId).toBe(old.troutlineStoreId);
  const html = await harness.fetchBoard(`${harness.url}/`);
  expect(await html.text()).toContain(`<title>${title}</title>`);
}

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

export async function openFixture(mode = 'ready') {
  const gate = path.join(harness.root, 'open-gate');
  await fs.writeFile(gate, mode);
  return {
    PI_TROUTLINE_HOST_CLI: fixture,
    TEST_RPC_GATE: gate,
    TEST_RPC_STARTS: path.join(harness.root, 'open-starts'),
    TEST_RPC_WIRE: path.join(harness.root, 'open-wire'),
  };
}

export function waitForOnline(channel: string) {
  return waitFor(async () => (await state(channel))?.online, `#${channel} worker ready`);
}
