import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { registerRunsCommand } from '../extensions/proc/runs-panel.ts';

const hostPackage = pathToFileURL(
  realpathSync(
    new URL('../node_modules/@earendil-works/pi-coding-agent/package.json', import.meta.url),
  ),
);
const { InteractiveMode } = await import(
  new URL('./dist/modes/interactive/interactive-mode.js', hostPackage)
);
const { initTheme } = await import(new URL('./dist/modes/interactive/theme/theme.js', hostPackage));
const { visibleWidth } = await import(createRequire(hostPackage).resolve('@earendil-works/pi-tui'));
initTheme('dark', false);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const root = {
  runId: 'aaaaaaaa-0000-0000-0000-000000000000',
  agent: 'Director',
  mode: 'async',
  status: 'finished',
};
const empty = { root, rows: [], partial: false, trackingAvailable: true };

function harness(readTree) {
  const host = {
    editor: { getText: () => '' },
    ui: {
      terminal: { rows: 10 },
      requestRender: vi.fn(),
      showOverlay(panel) {
        host.panel = panel;
      },
      hideOverlay() {
        host.panel = undefined;
      },
    },
  };
  const handlers = {};
  registerRunsCommand(
    {
      registerCommand(name, command) {
        handlers[name] = command.handler;
      },
      on(event, handler) {
        handlers[event] = handler;
      },
    },
    readTree,
  );
  const ctx = {
    mode: 'tui',
    ui: {
      custom: (...args) => InteractiveMode.prototype.showExtensionCustom.call(host, ...args),
    },
  };
  return {
    host,
    ctx,
    open: (runId = root.runId) => handlers.runs(runId, ctx),
    shutdown: () => handlers.session_shutdown(),
    view(width = 76) {
      const lines = host.panel.render(width);
      assert.ok(lines.length <= host.ui.terminal.rows);
      assert.ok(lines.every((line) => visibleWidth(line) <= width));
      return lines.map((line) => stripVTControlCharacters(line).trimEnd()).join('\n');
    },
  };
}

const tick = () => vi.advanceTimersByTimeAsync(0);
const advance = () => vi.advanceTimersByTimeAsync(1000);

test('the host keeps one panel open while statuses change, and all rows can be reached with scroll keys', async () => {
  const worker = {
    runId: 'bbbbbbbb-0000-0000-0000-000000000000',
    agent: 'Implementer',
    depth: 0,
    status: 'running',
    mode: 'detached',
  };
  const grandchild = {
    runId: 'cccccccc-0000-0000-0000-000000000000',
    agent: 'Reviewer',
    depth: 1,
    status: 'failed',
    exitCode: 31,
    mode: 'sync',
  };
  const readTree = vi
    .fn()
    .mockResolvedValueOnce(empty)
    .mockResolvedValue({
      ...empty,
      partial: true,
      rows: [
        worker,
        grandchild,
        ...Array.from({ length: 15 }, (_, i) => ({
          runId: `ddd${String(i).padStart(5, '0')}-0000-0000-0000-000000000000`,
          agent: '長'.repeat(80),
          depth: 20,
          status: 'unknown',
          mode: 'async',
        })),
      ],
    });
  const h = harness(readTree);
  const open = h.open();
  await tick();
  const panel = h.host.panel;
  assert.match(h.view(), /Director aaaaaaaa · Finished\n +No tracked descendants/);
  await advance();
  assert.equal(h.host.panel, panel);
  assert.match(h.view(), /Workers: 1 running · 1 failed · 15 unknown\n +Partial results/);
  assert.match(
    h.view(),
    /↳ Implementer bbbbbbbb · Running · detached\n {3}↳ Reviewer cccccccc · Failed · exit 31/,
  );
  assert.match(h.view(35), /bbbbbbbb · Running/);
  h.view(8);
  h.host.ui.terminal.rows = 4;
  h.view();
  for (let i = 0; i < 25; i++) panel.handleInput('\x1b[6~'); // PageDown
  assert.match(h.view(), /ddd00014 · Unknown/);
  panel.handleInput('\x1b');
  await open;
  assert.equal(h.host.panel, undefined);
  await advance();
  assert.deepEqual(readTree.mock.calls, [[root.runId], [root.runId]]);
});

test('a reopened panel waits for the previous read, then reads fresh without repainting the old panel', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const readTree = vi
    .fn()
    .mockReturnValueOnce(promise)
    .mockResolvedValue({ ...empty, trackingAvailable: false });
  const h = harness(readTree);
  const first = h.open();
  await tick();
  await advance();
  h.host.panel.handleInput('\x1b');
  await first;
  const second = h.open();
  await tick();
  await advance();
  assert.equal(readTree.mock.calls.length, 1);
  resolve(empty);
  await tick();
  assert.equal(h.host.ui.requestRender.mock.calls.length, 1);
  assert.equal(readTree.mock.calls.length, 2);
  assert.match(h.view(), /Descendant tracking unavailable/);
  assert.doesNotMatch(h.view(), /No tracked descendants/);
  h.shutdown();
  await second;
  await advance();
  assert.equal(readTree.mock.calls.length, 2);
});

test('unconfirmed and missing lookups are distinct', async () => {
  const readTree = vi
    .fn()
    .mockRejectedValueOnce(new Error('store inaccessible'))
    .mockResolvedValue({
      rows: [],
      partial: false,
      trackingAvailable: false,
    });
  const h = harness(readTree);
  const open = h.open();
  await tick();
  assert.match(h.view(), /Run aaaaaaaa · unavailable\n +Partial results/);
  await advance();
  assert.match(h.view(), /Run aaaaaaaa · not found/);
  assert.doesNotMatch(h.view(), /Partial results|No tracked descendants/);
  h.host.panel.handleInput('\x1b');
  await open;
});

test('usage errors stay in the panel, and non-TUI calls do nothing', async () => {
  const readTree = vi.fn();
  const h = harness(readTree);
  h.ctx.mode = 'rpc';
  await h.open();
  assert.equal(h.host.panel, undefined);
  h.ctx.mode = 'tui';
  const open = h.open('');
  await tick();
  assert.match(h.view(), /Usage: \/runs <run-id>/);
  h.host.panel.handleInput('\x1b');
  await open;
  assert.equal(readTree.mock.calls.length, 0);
});

test('a host failure during mounting cannot leave the read loop behind', async () => {
  const readTree = vi.fn();
  const h = harness(readTree);
  h.host.ui.showOverlay = () => {
    throw new Error('cannot mount overlay');
  };
  await assert.rejects(h.open(), /cannot mount overlay/);
  await advance();
  assert.equal(readTree.mock.calls.length, 0);
});
