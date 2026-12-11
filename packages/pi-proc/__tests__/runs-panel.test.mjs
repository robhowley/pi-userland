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
const { CombinedAutocompleteProvider, compositeTuiLine, visibleWidth } = await import(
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
  let command;
  registerRunsCommand(
    {
      registerCommand(name, options) {
        command = { name, ...options };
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
    command,
    open: (args = 'ls') => command.handler(args, ctx),
    shutdown: () => handlers.session_shutdown(),
    view(width = 78) {
      const lines = host.panel.render(width);
      const height = Math.max(1, host.ui.terminal.rows - 2);
      assert.ok(lines.length <= height);
      for (const line of lines) assert.equal(visibleWidth(line), width);
      return lines.map((line) => stripVTControlCharacters(line).trimEnd()).join('\n');
    },
  };
}

const tick = () => vi.advanceTimersByTimeAsync(0);
const advance = () => vi.advanceTimersByTimeAsync(1000);

test('Pi completes the ls and ps arguments for /proc', async () => {
  const { command } = harness(vi.fn());
  const provider = new CombinedAutocompleteProvider([command], process.cwd());
  const options = { signal: new AbortController().signal };
  for (const [input, expected] of [
    ['/proc ', ['ls', 'ps']],
    ['/proc l', ['ls']],
    ['/proc p', ['ps']],
    ['/proc ps', ['ps']],
  ]) {
    const suggestions = await provider.getSuggestions([input], 0, input.length, options);
    assert.deepEqual(
      suggestions?.items.map(({ value }) => value),
      expected,
    );
    for (const item of suggestions.items) {
      const completed = provider.applyCompletion(
        [input],
        0,
        input.length,
        item,
        suggestions.prefix,
      );
      assert.deepEqual(completed.lines, [`/proc ${item.value}`]);
    }
  }
  for (const input of ['/proc x', '/proc ls ', '/proc ps ']) {
    assert.equal(await provider.getSuggestions([input], 0, input.length, options), null);
  }
});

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
  const [top, title, header, headings, first, second, third, , , footer, bottom] = lines;
  assert.equal(lines.length, 11);
  assert.equal(h.host.options.width, 78);
  assert.deepEqual({ ...h.host.options.margin }, { top: 1, left: 1, bottom: 1, right: 1 });
  assert.equal(top, theme.fg('border', `╭${'─'.repeat(76)}╮`));
  assert.equal(bottom, theme.fg('border', `╰${'─'.repeat(76)}╯`));
  assert.ok(title.includes(theme.style('Pi process ledger', { fg: 'accent', bold: true })));
  const pending = theme.getBgAnsi('toolPendingBg');
  assert.equal(
    lines.find((line) => line.includes(pending)),
    header,
  );
  assert.ok(
    header.includes(`${pending}  ${theme.style('Current session', { fg: 'muted', bold: true })}`),
  );
  assert.doesNotMatch(header, /\x1b\[36m/);
  assert.match(stripVTControlCharacters(header), /^│ {4}Current session +3 running {4}│$/);
  assert.match(stripVTControlCharacters(headings), /^│ {7}Agent +Run ID +│$/);
  assert.ok(headings.includes(theme.getFgAnsi('dim')));
  assert.doesNotMatch(h.view(), /This conversation/);
  assert.ok(footer.includes(theme.fg('dim', 'Esc close')));
  assert.match(stripVTControlCharacters(first), /^│ {4}◷  verifier +01234567 +│$/);
  assert.ok(first.includes(theme.fg('text', 'verifier')));
  assert.ok(first.includes(theme.fg('muted', '01234567')));
  assert.match(stripVTControlCharacters(second), /^│ +◷  0123456789\d*… {3}11234567 +│$/);
  assert.match(stripVTControlCharacters(third), /^│ +◷  長+… {3,4}21234567 +│$/);

  const transcript = '\x1b[41m\x1b[32m' + 'x'.repeat(80);
  for (const [i, line] of lines.entries()) {
    assert.equal(visibleWidth(line), 78);
    const composed = compositeTuiLine(transcript, line, 1, 78, 80);
    assert.equal(stripVTControlCharacters(composed), `x${stripVTControlCharacters(line)}x`);
    if (i < 2 || i > 7) {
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
    assert.match(before, /^\x1b\[41m\x1b\[32mx\x1b\[0m/);
    assert.match(after, /\x1b\[0m\x1b\]8;;\x07\x1b\[32;41mx$/);
    assert.doesNotMatch(surface, /\x1b\[(?:0?m|4[0-9](?:;[\d;]+)?m)/);
  }
  h.host.panel.handleInput('\x1b');
  await open;
});

test('agent and ancestry widths align IDs and durations across pages and resizes', async () => {
  const rows = [
    { agent: 'scout-luna', durationMs: 65_999 },
    { agent: 'worker-normal', status: 'running', mode: 'detached' },
    { agent: 'verifier', status: 'unknown', depth: 1 },
    { agent: 'second-opinion', status: 'failed', exitCode: 31, durationMs: 0, depth: 2 },
    { agent: '長'.repeat(9), status: 'finished', durationMs: 6_005_000, depth: 6 },
  ].map((run, i) => ({ ...root, ...run, runId: `${i}1234567${root.runId.slice(8)}` }));
  const durations = ['01:05', '-', '-', '00:00', '100:05'];
  const h = harness(vi.fn().mockResolvedValue({ rows, partial: false }));
  const open = h.open();
  await tick();
  const { panel } = h.host;

  function columns(view, indexes) {
    return indexes.map((i) => {
      const id = rows[i].runId.slice(0, 8);
      const line = view.split('\n').find((line) => line.includes(id));
      assert.ok(line, `Missing ${id}: ${view}`);
      const idStart = line.indexOf(id);
      const durationStart = line.indexOf(durations[i], idStart + id.length);
      assert.ok(durationStart > idStart, `Missing ${durations[i]}: ${line}`);
      return [visibleWidth(line.slice(0, idStart)), visibleWidth(line.slice(0, durationStart))];
    });
  }

  for (const width of [78, 60]) {
    h.host.ui.terminal.rows = 14;
    const full = h.view(width);
    const headings = full.split('\n').find((line) => line.includes('Run ID'));
    assert.ok(headings);
    assert.match(headings, /^│ +Agent +Run ID +Duration +│$/);
    assert.doesNotMatch(full, /\b(?:Status|Finished|Running|Failed|Unknown)\b/);
    assert.match(full, /11234567 +- +detached/);
    assert.match(full, /31234567 +00:00 +exit 31/);
    const headingColumns = ['Agent', 'Run ID', 'Duration'].map((label) =>
      visibleWidth(headings.slice(0, headings.indexOf(label))),
    );
    const firstRun = full.split('\n').find((line) => line.includes('scout-luna'));
    assert.ok(firstRun);
    assert.equal(
      headingColumns[0],
      visibleWidth(firstRun.slice(0, firstRun.indexOf('scout-luna'))),
    );
    for (const position of columns(full, [0, 1, 2, 3, 4])) {
      assert.deepEqual(position, headingColumns.slice(1));
    }

    h.host.ui.terminal.rows = 10;
    const top = h.view(width);
    assert.doesNotMatch(top, /41234567|Run ID/);
    assert.match(top, /✓  scout-luna +01234567/);
    assert.match(top, /◷  worker-normal +11234567/);
    assert.match(top, /\? {4}↳ verifier/);
    panel.handleInput('\x1b[6~'); // PageDown
    const bottom = h.view(width);
    assert.doesNotMatch(bottom, /01234567/);
    assert.match(bottom, /✕ {6}↳ second-opini/);
    assert.match(bottom, width === 78 ? /✓ {14}↳ 長{9} +41234567/ : /✓ {14}↳ 長+… +41234567/);
    const [first, ...rest] = [...columns(top, [0, 1, 2]), ...columns(bottom, [2, 3, 4])];
    for (const position of rest) assert.deepEqual(position, first);
    panel.handleInput('\x1b[5~'); // PageUp
  }
  h.host.ui.terminal.rows = 14;
  const narrow = h.view(36);
  assert.doesNotMatch(narrow, /Duration|01:05|00:00|100:05|detached|exit 31/);
  assert.match(narrow, /scout-luna +01234567/);
  assert.match(narrow, /↳ second-opinion +31234567/);
  panel.handleInput('\x1b');
  await open;
});

const finishedRows = (count) =>
  Array.from({ length: count }, (_, i) => ({
    ...root,
    runId: i.toString(16).padStart(8, '0') + root.runId.slice(8),
  }));
const visibleRuns = (view) => [...view.matchAll(/✓ +Director +([0-9a-f]{8})/g)].map(([, id]) => id);
const shortIds = (rows) => rows.map((row) => row.runId.slice(0, 8));

test('ps keeps running rows and their ancestors, refreshes them, and leaves history to ls', async () => {
  const branch = [
    {},
    { agent: 'Completed sibling', depth: 1, durationMs: 80_000 },
    { agent: 'Intermediate', status: 'unknown', depth: 1 },
    { agent: 'Worker', status: 'running', depth: 2 },
    { agent: 'Unknown sibling', status: 'unknown', depth: 2 },
    { agent: 'Live root', status: 'running' },
    { agent: 'Completed child', depth: 1 },
    { agent: 'Archived root' },
  ];
  const rows = finishedRows(37).map((row, i) => ({ ...row, ...branch[i] }));
  const after = rows.map((row) => (row.agent === 'Worker' ? { ...row, status: 'finished' } : row));
  const readTree = vi
    .fn()
    .mockResolvedValueOnce({ rows, partial: false })
    .mockResolvedValue({ rows: after, partial: false });
  const h = harness(readTree);
  h.host.ui.terminal.rows = 40;
  const live = h.open(' ps ');
  await tick();
  const panel = h.host.panel;
  const first = h.view();
  assert.match(first, /Current session +2 running · 1 finished · 1 unknown/);
  assert.match(
    first,
    /✓  Director +00000000 +│\n│ +\? {4}↳ Intermediate +00000002 +│\n│ +◷ {6}↳ Worker +00000003 +│\n│ +◷  Live root +00000005 +│/,
  );
  assert.doesNotMatch(first, /sibling|Completed child|Archived root|Duration|scroll/);

  await advance();
  assert.equal(h.host.panel, panel);
  const refreshed = h.view();
  assert.match(refreshed, /Current session +1 running +│/);
  assert.match(refreshed, /◷  Live root +00000005/);
  assert.doesNotMatch(refreshed, /Director|Intermediate|Worker/);
  panel.handleInput('\x1b');
  await live;

  const history = h.open();
  await tick();
  const full = h.view();
  assert.match(full, /Current session +1 running · 34 finished · 2 unknown/);
  assert.match(full, /Completed sibling +00000001 +01:20/);
  assert.match(full, /Unknown sibling +00000004/);
  assert.match(full, /Completed child +00000006/);
  assert.match(full, /Archived root +00000007/);
  h.host.panel.handleInput('\x1b');
  await history;
  assert.deepEqual(readTree.mock.calls, [[conversation], [conversation], [conversation]]);
});

test.each([false, true])('ps reports no running runs (partial: %s)', async (partial) => {
  const rows = [root, { ...root, runId: 'bbbbbbbb' + root.runId.slice(8), status: 'unknown' }];
  const h = harness(vi.fn().mockResolvedValue({ rows, partial }));
  const open = h.open('ps');
  await tick();
  assert.match(h.view(), /No running runs/);
  assert.equal(h.view().includes('Partial results'), partial);
  assert.doesNotMatch(h.view(), /Director|1 unknown|1 finished|Run ID/);
  h.host.panel.handleInput('\x1b');
  await open;
});

test('sixteen runs and headings fit at 80×24 without adding blank rows on tall screens', async () => {
  const rows = finishedRows(16);
  const h = harness(vi.fn().mockResolvedValue({ rows, partial: false }));
  const open = h.open();
  await tick();
  for (const [height, expected] of [
    [23, 15],
    [24, 16],
    [60, 16],
  ]) {
    h.host.ui.terminal.rows = height;
    const view = h.view();
    assert.match(
      view,
      /Pi process ledger +│\n│ +Current session +16 finished +│\n│ +Agent +Run ID +│/,
    );
    assert.deepEqual(visibleRuns(view), shortIds(rows.slice(0, expected)));
    assert.equal(view.split('\n').length, expected + (height > 24 ? 8 : 6));
  }
  h.host.panel.handleInput('\x1b');
  await open;
});

test.each([
  [32, false],
  [33, true],
])(
  '80×%i fits 24 actual runs and pages through overflow (partial: %s)',
  async (height, partial) => {
    const rows = finishedRows(51);
    const h = harness(vi.fn().mockResolvedValue({ rows, partial }));
    const open = h.open();
    await tick();
    const { panel, ui } = h.host;
    ui.terminal.rows = height;
    const first = h.view();
    assert.match(
      first,
      partial
        ? /Pi process ledger +│\n│ +Current session +51 finished +│\n│ +Partial results +│\n│ +Agent +Run ID +│/
        : /Pi process ledger +│\n│ +Current session +51 finished +│\n│ +Agent +Run ID +│/,
    );
    assert.equal([...first.matchAll(/Partial results/g)].length, Number(partial));
    const [, title, session, following] = panel.render(78);
    const graphite = theme.getBgAnsi('toolPendingBg');
    assert.ok(!title.includes(graphite));
    assert.ok(session.includes(graphite));
    assert.ok(following.includes(graphite));
    if (partial) assert.ok(following.includes(theme.fg('warning', 'Partial results')));
    assert.equal(first.split('\n').length, height - 2);
    assert.deepEqual(visibleRuns(first), shortIds(rows.slice(0, 24)));
    panel.handleInput('\x1b[6~'); // PageDown advances by 24 runs, not panel height.
    assert.deepEqual(visibleRuns(h.view()), shortIds(rows.slice(24, 48)));
    panel.handleInput('\x1b[6~');
    assert.deepEqual(visibleRuns(h.view()), shortIds(rows.slice(-24)));
    panel.handleInput('\x1b[5~'); // PageUp uses the same run budget from the clamped offset.
    assert.deepEqual(visibleRuns(h.view()), shortIds(rows.slice(3, 27)));
    ui.terminal.rows = 80;
    assert.deepEqual(visibleRuns(h.view()), shortIds(rows.slice(3, 27)));
    panel.handleInput('\x1b[5~');
    assert.deepEqual(visibleRuns(h.view()), shortIds(rows.slice(0, 24)));
    if (partial) {
      assert.match(h.view(12), /^Pi process …\nCurrent ses…\nPartial\nresults\n 51 finished\n/);
    }
    panel.handleInput('\x1b');
    await open;
  },
);

test('a tall, skinny viewport can page wrapped counts without spending the run budget on them', async () => {
  const statuses = ['running', 'failed', 'finished', 'unknown'];
  const rows = finishedRows(51).map((row, i) => ({
    ...row,
    status: statuses[i % statuses.length],
  }));
  const h = harness(vi.fn().mockResolvedValue({ rows, partial: false }));
  h.host.ui.terminal.rows = 40;
  h.host.ui.terminal.columns = 3;
  const open = h.open();
  await tick();
  const marks = (view) => view.split('\n').filter((line) => /^[◷✕✓?]$/.test(line));
  const first = h.view(1);
  assert.equal(first.split('\n').length, 38);
  assert.equal(marks(first).length, 0);
  h.host.panel.handleInput('\x1b[6~');
  const next = h.view(1);
  assert.ok(next.split('\n').length > 24);
  assert.equal(marks(next).length, 24);
  h.host.panel.handleInput('\x1b[6~');
  assert.equal(marks(h.view(1)).length, 24);
  h.host.panel.handleInput('\x1b[6~');
  const last = marks(h.view(1));
  assert.equal(last.length, 24);
  assert.equal(last.at(-1), '✓');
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
  ui.terminal.rows = 40;
  assert.match(h.view(78), /Agent +Run ID +│/);
  assert.doesNotMatch(h.view(16), /Run ID/);
  ui.terminal.rows = 4;
  assert.doesNotMatch(h.view(78), /Run ID/);
  const visited = [];
  for (let i = 0; i < 12; i++) {
    const view = h.view(32);
    assert.doesNotMatch(view, /[╭╮╰╯│]/);
    const [row, footer] = view.split('\n');
    assert.match(footer, /Esc.*↑↓/);
    if (/Current session|\b1 (running|failed|finished|unknown)/.test(row)) {
      assert.ok(panel.render(32)[0].includes(theme.getBgAnsi('toolPendingBg')));
    }
    visited.push(row.trim());
    panel.handleInput('\x1b[B');
  }
  assert.match(visited.join(' '), /Current session 1 running · 1 failed · 1 finished · 1 unknown/);
  assert.match(visited.at(-1), /\? +Director +31234567$/);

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
  assert.match(h.view(), /^│ +Current session +1 finished +│$/m);
  assert.doesNotMatch(h.view(), /scroll/);
  await advance();
  assert.equal(h.host.panel, panel);
  assert.match(
    h.view(),
    /Current session +1 running · 1 failed · 2 finished · 15 unknown +│\n│ +Partial results +│/,
  );
  assert.match(
    h.view(),
    /\n│ +✓  Director +aaaaaaaa +│\n│ +◷ {4}↳ Implementer +bbbbbbbb +detached +│\n│ +✕ {6}↳ Reviewer +cccccccc +exit 31 +│\n│ +✓  anon +eeeeeeee +│/,
  );
  const [, , , , finished, running, failed] = panel.render(78);
  assert.ok(finished.includes(theme.fg('success', '✓')));
  assert.ok(running.includes('\x1b[34m◷\x1b[39m'));
  assert.ok(failed.includes(theme.fg('error', '✕')));
  assert.match(h.view(35), /↳ Implementer +bbbbbbbb/);
  assert.match(h.view(15), /^◷  ↳ … bbbbbbbb$/m);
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
  assert.match(h.view(), /^ +\? +↳ 長+… +ddd00014$/m);
  h.host.ui.terminal.rows = 28;
  const resized = h.view().split('\n');
  assert.equal(resized.length, 26);
  assert.match(resized[4], /Agent +Run ID +│/);
  assert.match(resized[5], /aaaaaaaa/);
  assert.match(resized.at(-3), /ddd00014/);
  assert.doesNotMatch(resized.at(-2), /scroll/);
  await advance();
  assert.match(h.view(), /✓ +Director +aaaaaaaa/);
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
  assert.doesNotMatch(h.view(), /Director|Partial results|Older launches|Run ID/);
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
  assert.match(h.view(), /Current session +│\n│ +Reading runs…/);
  await tick();
  assert.match(h.view(), /Pi process ledger +│\n│ +Current session +│\n│ +Partial results +│/);
  assert.doesNotMatch(h.view(), /No tracked launches|Unknown|Reading runs|Run ID/);
  await advance();
  assert.match(h.view(), /\?  Director +aaaaaaaa +│/);
  assert.ok(h.host.panel.render(78).some((line) => line.includes(theme.fg('toolOutput', '?'))));
  assert.doesNotMatch(h.view(), /Partial results|No tracked launches/);
  h.host.panel.handleInput('\x1b');
  await open;
});

test.each(['', '   ', root.runId, 'LS', 'ls anything', 'ps anything'])(
  'rejects /proc arguments %j without reading storage',
  async (args) => {
    const readTree = vi.fn();
    const h = harness(readTree);
    const open = h.open(args);
    await advance();
    assert.match(h.view(), /^╭─+╮\n│ +Usage: \/proc ls \| \/proc ps +│\n│ +Esc close +│\n╰─+╯$/);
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
