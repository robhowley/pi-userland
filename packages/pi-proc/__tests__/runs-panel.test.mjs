import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
const { loadThemeFromPath, setThemeInstance, theme } = await import(
  new URL('./dist/modes/interactive/theme/theme.js', hostPackage)
);
const { compositeTuiLine, visibleWidth } = await import(
  createRequire(hostPackage).resolve('@earendil-works/pi-tui')
);
setThemeInstance(
  loadThemeFromPath(
    fileURLToPath(new URL('./dist/modes/interactive/theme/dark.json', hostPackage)),
    'truecolor',
  ),
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const root = {
  runId: 'aaaaaaaa-0000-0000-0000-000000000000',
  agent: 'Director',
  mode: 'async',
  status: 'finished',
  depth: 0,
};
const conversation = 'current-conversation';
const snapshot = { rows: [root], partial: false };

function harness(readTree) {
  const host = {
    editor: { getText: () => '' },
    ui: {
      terminal: { columns: 80, rows: 12 },
      requestRender: vi.fn(),
      showOverlay(panel, options) {
        host.panel = panel;
        host.options = options;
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
    sessionManager: { getSessionId: vi.fn(() => conversation) },
    ui: {
      custom: (...args) => InteractiveMode.prototype.showExtensionCustom.call(host, ...args),
    },
  };
  return {
    host,
    ctx,
    open: (args = 'ls') => handlers.proc(args, ctx),
    shutdown: () => handlers.session_shutdown(),
    view(width = 78) {
      const lines = host.panel.render(width);
      const height = Math.max(1, Math.min(18, host.ui.terminal.rows - 2));
      assert.ok(lines.length <= height);
      for (const line of lines) assert.equal(visibleWidth(line), width);
      return lines.map((line) => stripVTControlCharacters(line).trimEnd()).join('\n');
    },
  };
}

const tick = () => vi.advanceTimersByTimeAsync(0);
const advance = () => vi.advanceTimersByTimeAsync(1000);

test('the 80×14 ledger frames one inset, uninterrupted surface over the transcript', async () => {
  const rows = ['verifier', '0123456789'.repeat(12), `\x1b[41m${'長'.repeat(80)}\x1b[0m`].map(
    (agent, i) => ({
      ...root,
      runId: `${i}1234567-0000-0000-0000-000000000000`,
      agent,
      status: 'running',
    }),
  );
  const h = harness(vi.fn().mockResolvedValue({ rows, partial: false }));
  h.host.ui.terminal.rows = 14;
  const open = h.open();
  await tick();
  const lines = h.host.panel.render(78);
  const [top, title, header, , , first, second, third, , , footer, bottom] = lines;
  assert.equal(lines.length, 12);
  assert.equal(h.host.options.width, 78);
  assert.deepEqual({ ...h.host.options.margin }, { top: 1, left: 1, bottom: 1, right: 1 });
  assert.equal(top, theme.fg('border', `╭${'─'.repeat(76)}╮`));
  assert.equal(bottom, theme.fg('border', `╰${'─'.repeat(76)}╯`));
  assert.ok(title.includes(theme.style('Pi process ledger', { fg: 'accent', bold: true })));
  assert.ok(header.includes(theme.fg('muted', 'This conversation')));
  assert.match(stripVTControlCharacters(header), /^│ {2}This conversation +3 running {2}│$/);
  assert.ok(footer.includes(theme.fg('dim', 'Esc close')));
  assert.ok(first.includes(theme.fg('text', 'verifier   ')));
  assert.ok(first.includes(theme.fg('muted', '01234567')));
  assert.ok(first.includes(theme.fg('toolOutput', 'Running')));
  assert.match(
    stripVTControlCharacters(second),
    /^│ +◷  0123456789\d*… {3}11234567 {3}Running +│$/,
  );
  assert.match(stripVTControlCharacters(third), /^│ +◷  長+… {3}21234567 {3}Running +│$/);

  const pending = theme.getBgAnsi('toolPendingBg');
  const transcript = '\x1b[41m' + 'x'.repeat(80);
  for (const [i, line] of lines.entries()) {
    assert.equal(visibleWidth(line), 78);
    const composed = compositeTuiLine(transcript, line, 1, 78, 80);
    assert.equal(stripVTControlCharacters(composed), `x${stripVTControlCharacters(line)}x`);
    if (i < 4 || i > 8) {
      assert.ok(!composed.includes(pending));
      continue;
    }
    const segments = composed.split(pending);
    assert.equal(segments.length, 2);
    const [before, paint] = segments;
    const [surface, after] = paint.split('\x1b[49m');
    assert.equal(visibleWidth(before), 4);
    assert.equal(visibleWidth(surface), 72);
    assert.equal(visibleWidth(after), 4);
    assert.doesNotMatch(surface, /\x1b\[(?:0?m|4[0-9](?:;[\d;]+)?m)/);
  }
  h.host.panel.handleInput('\x1b');
  await open;
});

test('compact dimensions keep old keys, wrapped counts and the last run reachable', async () => {
  const rows = ['running', 'failed', 'finished', 'unknown'].map((status, i) => ({
    ...root,
    runId: `${i}1234567-0000-0000-0000-000000000000`,
    status,
  }));
  const h = harness(vi.fn().mockResolvedValue({ rows, partial: false }));
  const open = h.open();
  await tick();
  const { panel, options, ui } = h.host;
  ui.terminal.rows = 4;
  const visited = [];
  for (let i = 0; i < 12; i++) {
    const view = h.view(32);
    assert.doesNotMatch(view, /[╭╮╰╯│]/);
    const [row, footer] = view.split('\n');
    assert.match(footer, /Esc.*↑↓/);
    visited.push(row.trim());
    panel.handleInput('\x1b[B');
  }
  assert.match(visited.join(' '), /1 running · 1 failed · 1 finished · 1 unknown/);
  assert.match(visited.at(-1), /\? +Director +31234567 +Unknown/);

  ui.terminal.rows = 1;
  ui.terminal.columns = 1;
  assert.equal(options.margin.top, 0);
  assert.equal(options.margin.left, 0);
  assert.equal(h.view(1).length, 1);
  for (let i = 0; i < 100; i++) {
    panel.handleInput('\x1b[6~'); // PageDown through even the one-cell fallback.
    if (h.view(1) === '?') break;
  }
  assert.equal(h.view(1), '?');
  panel.handleInput('\x1b');
  await open;
});

test('the host keeps one panel open while statuses change, and all rows can be reached with scroll keys', async () => {
  const worker = {
    runId: 'bbbbbbbb-0000-0000-0000-000000000000',
    agent: 'Implementer',
    depth: 1,
    status: 'running',
    mode: 'detached',
  };
  const grandchild = {
    runId: 'cccccccc-0000-0000-0000-000000000000',
    agent: 'Reviewer',
    depth: 2,
    status: 'failed',
    exitCode: 31,
    mode: 'sync',
  };
  const readTree = vi
    .fn()
    .mockResolvedValueOnce(snapshot)
    .mockResolvedValueOnce({
      ...snapshot,
      partial: true,
      rows: [
        root,
        worker,
        grandchild,
        { ...root, runId: 'eeeeeeee-0000-0000-0000-000000000000', agent: undefined },
        ...Array.from({ length: 15 }, (_, i) => ({
          runId: `ddd${String(i).padStart(5, '0')}-0000-0000-0000-000000000000`,
          agent: `\x1b[41m${'長'.repeat(80)}\x1b[0m`,
          depth: 20,
          status: 'unknown',
          mode: 'async',
        })),
      ],
    })
    .mockResolvedValue(snapshot);
  const h = harness(readTree);
  const open = h.open(' \tls \t');
  await tick();
  const panel = h.host.panel;
  assert.match(h.view(), /^│ +This conversation +1 finished +│$/m);
  assert.doesNotMatch(h.view(), /scroll/);
  await advance();
  assert.equal(h.host.panel, panel);
  assert.match(h.view(), /1 running · 1 failed · 2 finished · 15 unknown +│\n│ +Partial results/);
  assert.match(
    h.view(),
    /\n│ +✓  Director +aaaaaaaa +Finished +│\n│ +◷ {4}↳ Implementer +bbbbbbbb +Running · detached +│\n│ +✕ {6}↳ Reviewer +cccccccc +Failed · exit 31 +│\n│ +✓  Run +eeeeeeee +Finished +│/,
  );
  const [, , , , finished, running, failed] = panel.render(78);
  assert.ok(finished.includes(theme.fg('success', '✓')));
  assert.ok(running.includes('\x1b[34m◷\x1b[39m'));
  assert.ok(running.includes(theme.fg('toolOutput', 'Running · detached')));
  assert.ok(failed.includes(theme.fg('error', '✕')));
  assert.ok(failed.includes(theme.fg('toolOutput', 'Failed · exit 31')));
  assert.match(h.view(35), /↳ bbbbbbbb Running/);
  assert.match(h.view(), /Esc close · ↑↓ scroll · PgUp\/PgDn/);
  for (const [key, firstId] of [
    ['\x1b[B', /bbbbbbbb/], // Down
    ['\x1b[6~', /ddd00001/], // PageDown
    ['\x1b[B', /ddd00002/], // Down
    ['\x1b[5~', /cccccccc/], // PageUp
    ['\x1b[A', /bbbbbbbb/], // Up
  ]) {
    panel.handleInput(key);
    const [, , , , firstRun] = h.view().split('\n');
    assert.match(firstRun, firstId);
  }
  h.host.ui.terminal.rows = 4;
  h.view();
  for (let i = 0; i < 25; i++) panel.handleInput('\x1b[6~'); // PageDown
  assert.match(h.view(), /^ +\? +↳ 長+… +ddd00014 +Unknown$/m);
  h.host.ui.terminal.rows = 28;
  const resized = h.view().split('\n');
  assert.equal(resized.length, 18);
  assert.match(resized[4], /ddd00003/);
  assert.match(resized.at(-3), /ddd00014/);
  await advance();
  assert.match(h.view(), /Director +aaaaaaaa +Finished/);
  assert.doesNotMatch(h.view(), /scroll|Partial results/);
  panel.handleInput('\x1b');
  await open;
  assert.equal(h.host.panel, undefined);
  await advance();
  assert.deepEqual(readTree.mock.calls, [[conversation], [conversation], [conversation]]);
});

test('a reopened panel waits for the previous read, then reads fresh without repainting the old panel', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const readTree = vi
    .fn()
    .mockReturnValueOnce(promise)
    .mockResolvedValue({ rows: [], partial: false });
  const h = harness(readTree);
  const first = h.open();
  await tick();
  await advance();
  h.host.panel.handleInput('\x1b');
  await first;
  h.ctx.sessionManager.getSessionId.mockReturnValue('new-conversation');
  const second = h.open();
  await tick();
  await advance();
  assert.deepEqual(readTree.mock.calls, [[conversation]]);
  resolve(snapshot);
  await tick();
  assert.equal(h.host.ui.requestRender.mock.calls.length, 1);
  assert.deepEqual(readTree.mock.calls, [[conversation], ['new-conversation']]);
  assert.match(h.view(), /No tracked launches for this conversation/);
  assert.doesNotMatch(h.view(), /Director|Partial results|Older launches/);
  h.shutdown();
  await second;
  await advance();
  assert.equal(readTree.mock.calls.length, 2);
});

test('incomplete discovery is distinct from unknown run status', async () => {
  const readTree = vi
    .fn()
    .mockRejectedValueOnce(new Error('store inaccessible'))
    .mockResolvedValue({ ...snapshot, rows: [{ ...root, status: 'unknown' }] });
  const h = harness(readTree);
  const open = h.open();
  await Promise.resolve();
  assert.match(h.view(), /Reading runs…/);
  await tick();
  assert.match(h.view(), /Pi process ledger[\s\S]+Partial results/);
  assert.doesNotMatch(h.view(), /No tracked launches|Unknown|Reading runs/);
  await advance();
  assert.match(h.view(), /\?  Director +aaaaaaaa +Unknown/);
  assert.ok(h.host.panel.render(78).some((line) => line.includes(theme.fg('toolOutput', '?'))));
  assert.doesNotMatch(h.view(), /Partial results|No tracked launches/);
  h.host.panel.handleInput('\x1b');
  await open;
});

test.each(['', '   ', root.runId, 'LS', 'ls anything'])(
  'rejects /proc arguments %j without reading storage',
  async (args) => {
    const readTree = vi.fn();
    const h = harness(readTree);
    const open = h.open(args);
    await advance();
    assert.match(h.view(), /^╭─+╮\n│ +Usage: \/proc ls +│\n│ +Esc close +│\n╰─+╯$/);
    h.host.panel.handleInput('\x1b');
    await open;
    assert.equal(readTree.mock.calls.length, 0);
    assert.equal(h.ctx.sessionManager.getSessionId.mock.calls.length, 0);
  },
);

test('non-TUI calls do nothing', async () => {
  const readTree = vi.fn();
  const h = harness(readTree);
  h.ctx.mode = 'rpc';
  await h.open();
  await advance();
  assert.equal(h.host.panel, undefined);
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
