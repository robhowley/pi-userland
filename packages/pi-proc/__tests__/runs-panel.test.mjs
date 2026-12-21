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
const links = 'prompt  stdout  stderr';
const inlayBg = '\x1b[48;2;25;40;64m';
const runRange = /\b\d+–\d+ of \d+\b/;

function harness(readTree, runLinks = vi.fn(() => links), stopRun = vi.fn()) {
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
    runLinks,
    stopRun,
  );
  const ctx = {
    mode: 'tui',
    sessionManager: { getSessionId: vi.fn(() => conversation) },
    ui: {
      notify: vi.fn(),
      custom: (...args) => InteractiveMode.prototype.showExtensionCustom.call(host, ...args),
    },
  };
  return {
    host,
    ctx,
    command,
    stopRun,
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
  assert.deepEqual({ ...h.host.options.margin }, { top: 1, left: 1, bottom: 1, right: 1 });
  assert.equal(top, theme.fg('border', `╭${'─'.repeat(76)}╮`));
  assert.equal(bottom, theme.fg('border', `╰${'─'.repeat(76)}╯`));
  assert.ok(title.includes(theme.style('Pi process ledger', { fg: 'accent', bold: true })));
  assert.equal(
    lines.find((line) => line.includes(inlayBg)),
    header,
  );
  assert.ok(
    header.includes(`${inlayBg}  ${theme.style('Current session', { fg: 'muted', bold: true })}`),
  );
  assert.doesNotMatch(header, /\x1b\[36m/);
  assert.match(stripVTControlCharacters(header), /^│ {4}Current session +3 running {4}│$/);
  assert.match(stripVTControlCharacters(headings), /^│ {6}Agent +Run ID +│$/);
  assert.ok(headings.includes(theme.getFgAnsi('dim')));
  assert.doesNotMatch(h.view(), /This conversation/);
  assert.match(stripVTControlCharacters(footer), /Esc close · ↑↓ select · k stop/);
  assert.match(
    stripVTControlCharacters(first),
    /^│ {2}▸ ◷ verifier +01234567 prompt  stdout  stderr +│$/,
  );
  assert.ok(first.includes(theme.fg('text', 'verifier')));
  assert.ok(first.includes(theme.fg('muted', '01234567')));
  assert.ok(first.includes(theme.fg('muted', links)));
  assert.match(
    stripVTControlCharacters(second),
    /^│ +◷ 0123456789\d*… 11234567 prompt  stdout  stderr +│$/,
  );
  assert.match(
    stripVTControlCharacters(third),
    /^│ +◷ 長+… {1,2}21234567 prompt  stdout  stderr +│$/,
  );

  const transcript = '\x1b[41m\x1b[32m' + 'x'.repeat(80);
  for (const [i, line] of lines.entries()) {
    assert.equal(visibleWidth(line), 78);
    const composed = compositeTuiLine(transcript, line, 1, 78, 80);
    assert.equal(stripVTControlCharacters(composed), `x${stripVTControlCharacters(line)}x`);
    if (i < 2 || i > 7) {
      assert.ok(!composed.includes(inlayBg));
      continue;
    }
    const segments = composed.split(inlayBg);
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

test('the open ledger grows only enough to fit agent names, up to 100 columns', async () => {
  const agent = 'code-taste-review-correctness-lite';
  const snapshot = (agent) => ({
    rows: [{ ...root, agent, durationMs: 30_000, trackingUnconfirmed: true }],
    partial: false,
  });
  const readTree = vi
    .fn()
    .mockResolvedValueOnce(snapshot('verifier'))
    .mockResolvedValueOnce(snapshot(agent))
    .mockResolvedValueOnce(snapshot(agent.repeat(4)))
    .mockResolvedValue(snapshot('verifier'));
  const h = harness(readTree);
  const open = h.open();
  await tick();
  const { options } = h.host;
  assert.equal(options.width, 78);

  await advance();
  assert.match(h.view(78), /code-taste-review-\S+… +aaaaaaaa/);
  assert.equal(options.width, 90);
  assert.match(
    h.view(options.width),
    /code-taste-review-correctness-lite +aaaaaaaa +00:30 +prompt  stdout  stderr  !/,
  );

  await advance();
  assert.equal(options.width, 100);
  assert.match(h.view(options.width), /code-taste-review-\S+… +aaaaaaaa/);

  await advance();
  assert.equal(options.width, 78);
  h.host.panel.handleInput('\x1b');
  await open;
});

test('the affected run carries the tracking warning and only its page has the legend', async () => {
  const rows = [
    { runId: '38797b5b', durationMs: 90_000 },
    { runId: '0d8a0521', durationMs: 54_000, depth: 1 },
    { runId: 'beb9ef49', durationMs: 2000, depth: 1, status: 'failed', trackingUnconfirmed: true },
  ].map((row) => ({ ...root, agent: undefined, ...row }));
  const readTree = vi
    .fn()
    .mockResolvedValueOnce({ rows, partial: false })
    .mockResolvedValue({
      rows: rows.map((row) => ({ ...row, trackingUnconfirmed: undefined })),
      partial: false,
    });
  const h = harness(readTree);
  const open = h.open();
  await tick();
  const view = h.view();
  const legend = /! Child tracking unconfirmed/;
  assert.deepEqual(
    view
      .split('\n')
      .filter((line) => line.includes(links))
      .map((line) => line.slice(1).replace(/ +│$/, '')),
    [
      '  ▸ ✓ anon              38797b5b  01:30   prompt  stdout  stderr',
      '      ↳ ✓ anon          0d8a0521  00:54   prompt  stdout  stderr',
      '      ↳ ✕ anon          beb9ef49  00:02   prompt  stdout  stderr  !',
    ],
  );
  assert.match(view, /Esc close · ↑↓ select +! Child tracking unconfirmed +│$/m);
  assert.doesNotMatch(view, /Partial results/);
  h.host.ui.terminal.rows = 40;
  for (const width of [1, 2, 15, 35, 45, 64, 78]) {
    assert.equal([...h.view(width).matchAll(/! *│?$/gm)].length, 1);
  }

  h.host.ui.terminal.rows = 6;
  const panel = h.host.panel;
  assert.match(h.view(), /38797b5b/);
  assert.doesNotMatch(h.view(), legend);
  panel.handleInput('\x1b[6~');
  panel.handleInput('\x1b[6~');
  assert.match(h.view(), /beb9ef49 .* !/);
  assert.match(h.view(), legend);
  await advance();
  assert.match(h.view(), /↳ ✕ anon +beb9ef49/);
  assert.doesNotMatch(h.view(), /!/);
  panel.handleInput('\x1b');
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

  function assertColumns(view, indexes, idColumn, durationCenter) {
    for (const i of indexes) {
      const id = rows[i].runId.slice(0, 8);
      const line = view.split('\n').find((line) => line.includes(id));
      assert.ok(line, `Missing ${id}: ${view}`);
      const idStart = line.indexOf(id);
      const duration = durations[i];
      const durationStart = line.indexOf(duration, idStart + id.length);
      assert.ok(durationStart > idStart, `Missing ${duration}: ${line}`);
      assert.equal(visibleWidth(line.slice(0, idStart)), idColumn);
      const center = visibleWidth(line.slice(0, durationStart)) + visibleWidth(duration) / 2;
      assert.ok(Math.abs(center - durationCenter) <= 0.5, `Off-center ${duration}: ${line}`);
    }
  }

  for (const width of [78, 60]) {
    h.host.ui.terminal.rows = 14;
    const full = h.view(width);
    const headings = full.split('\n').find((line) => line.includes('Run ID'));
    assert.ok(headings);
    assert.match(headings, /^│ +Agent +Run ID +Duration +│$/);
    assert.doesNotMatch(full, /\b(?:Status|Finished|Running|Failed|Unknown)\b/);
    const fileColumn = width === 78 ? ` +${links}` : '';
    assert.match(full, new RegExp(`11234567 +-${fileColumn} +detached`));
    assert.match(full, new RegExp(`31234567 +00:00${fileColumn} +│$`, 'm'));
    assert.doesNotMatch(full, /\bexit \d+\b/);
    const headingColumn = (label) => visibleWidth(headings.slice(0, headings.indexOf(label)));
    const idStart = headingColumn('Run ID') - 1; // One blank cell on either side of Run ID.
    const durationCenter = headingColumn('Duration') + visibleWidth('Duration') / 2;
    const firstRun = full.split('\n').find((line) => line.includes('scout-luna'));
    assert.ok(firstRun);
    assert.equal(
      headingColumn('Agent'),
      visibleWidth(firstRun.slice(0, firstRun.indexOf('scout-luna'))),
    );
    assertColumns(full, [0, 1, 2, 3, 4], idStart, durationCenter);

    h.host.ui.terminal.rows = 10;
    const top = h.view(width);
    assert.doesNotMatch(top, /41234567|Run ID/);
    assert.match(top, /✓ scout-luna +01234567/);
    assert.match(top, /◷ worker-normal +11234567/);
    assert.match(top, /^[│ ] {6}↳ \? verifier/m);
    panel.handleInput('\x1b[6~'); // PageDown
    const bottom = h.view(width);
    assert.doesNotMatch(bottom, /01234567/);
    assert.match(bottom.replace('▸', ' '), /^[│ ] {8}↳ ✕ second-o/m);
    assert.match(bottom.replace('▸', ' '), /^[│ ](?: {14}| {16})↳ ✓ 長+… +41234567/m);
    assertColumns(top, [0, 1, 2], idStart, durationCenter);
    assertColumns(bottom, [2, 3, 4], idStart, durationCenter);
    panel.handleInput('\x1b[5~'); // PageUp
  }
  h.host.ui.terminal.rows = 14;
  const narrow = h.view(36);
  assert.doesNotMatch(narrow, /Duration|01:05|00:00|100:05|detached|prompt|stdout|stderr/);
  assert.match(narrow, /scout-luna +01234567/);
  assert.match(narrow, /^│ {6}↳ ✕ second-opinion +31234567/m);
  panel.handleInput('\x1b');
  await open;
});

test('the duration heading stays centered when a value widens its column', async () => {
  const rows = [{ ...root, durationMs: 60_000_005_000 }];
  const duration = '1000000:05';
  const h = harness(vi.fn().mockResolvedValue({ rows, partial: false }));
  const open = h.open();
  await tick();
  const view = h.view();
  const heading = view.split('\n').find((line) => line.includes('Duration'));
  const row = view.split('\n').find((line) => line.includes(duration));
  assert.ok(heading && row);
  assert.equal(
    visibleWidth(heading.slice(0, heading.indexOf('Duration'))) + visibleWidth('Duration') / 2,
    visibleWidth(row.slice(0, row.indexOf(duration))) + visibleWidth(duration) / 2,
  );
  h.host.panel.handleInput('\x1b');
  await open;
});

test('a failed row fits links, duration, and detached on an 80-column terminal', async () => {
  const rows = [
    root,
    {
      ...root,
      runId: 'bbbbbbbb' + root.runId.slice(8),
      agent: 'worker'.repeat(40),
      depth: 1,
      status: 'failed',
      durationMs: 60_000,
      exitCode: 255,
      mode: 'detached',
    },
  ];
  const h = harness(vi.fn().mockResolvedValue({ rows, partial: false }));
  const open = h.open();
  await tick();
  assert.match(
    h.view(),
    /↳ ✕ workerworke… bbbbbbbb +01:00 {2,3}prompt  stdout  stderr detached +│$/m,
  );
  h.host.panel.handleInput('\x1b');
  await open;
});

test('ls keeps the failure and tracking marks, and only shows resumed when it fits', async () => {
  const row = {
    ...root,
    mode: 'detached',
    status: 'failed',
    durationMs: 60_000,
    trackingUnconfirmed: true,
    resumeRequested: true,
  };
  const h = harness(vi.fn().mockResolvedValue({ rows: [row], partial: false }));
  const open = h.open();
  await tick();
  assert.match(h.view(100), /✕ .* ! resumed detached +│/);
  assert.match(h.view(), /✕ .* ! resumed +│/);
  assert.doesNotMatch(h.view(), /detached/);
  const narrow = h.view(50);
  assert.match(narrow, /✕ .*!/);
  assert.doesNotMatch(narrow, /resu|detached/);
  h.host.panel.handleInput('\x1b');
  await open;
});

const finishedRows = (count) =>
  Array.from({ length: count }, (_, i) => ({
    ...root,
    runId: i.toString(16).padStart(8, '0') + root.runId.slice(8),
  }));
const visibleRuns = (view) =>
  [...view.matchAll(/[✓◷] +Director +([0-9a-f]{8})/g)].map(([, id]) => id);
const shortIds = (rows) => rows.map((row) => row.runId.slice(0, 8));
const selectedRuns = (view) =>
  visibleRuns(
    view
      .split('\n')
      .filter((line) => line.includes('▸'))
      .join('\n'),
  );

test('ps keeps running rows and their ancestors, refreshes them, and leaves history to ls', async () => {
  const branch = [
    { status: 'stopped' },
    { agent: 'Completed sibling', depth: 1, durationMs: 80_000 },
    { agent: 'Intermediate', status: 'unknown', depth: 1, resumeRequested: true },
    {
      agent: 'Worker',
      status: 'running',
      depth: 2,
      resumeRequested: true,
      trackingUnconfirmed: true,
    },
    { agent: 'Unknown sibling', status: 'unknown', depth: 2 },
    { agent: 'Live root', status: 'running' },
    { agent: 'Completed child', depth: 1 },
    { agent: 'Archived root', status: 'stopped' },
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
  assert.match(first, /Current session +2 running · 1 stopped · 1 unknown/);
  assert.match(
    first,
    /■ Director +00000000 prompt  stdout  stderr stopped +│\n│ {6}↳ \? Intermediate +00000002 prompt  stdout  stderr +│\n│ {8}↳ ◷ Worker +00000003 prompt  stdout  stderr  ! +│\n│ {4}◷ Live root +00000005 prompt  stdout  stderr +│/,
  );
  assert.match(first, /! Child tracking unconfirmed/);
  assert.doesNotMatch(first, /sibling|Completed child|Archived root|Duration|scroll|resumed/);
  assert.doesNotMatch(first, runRange);

  h.host.ui.terminal.rows = 6;
  const firstAncestor = h.view();
  assert.match(firstAncestor, /Director +00000000/);
  assert.match(firstAncestor, /1–1 of 4$/);
  panel.handleInput('\x1b[6~'); // PageDown onto the next ancestor, not an omitted sibling.
  const secondAncestor = h.view();
  assert.match(secondAncestor, /Intermediate +00000002/);
  assert.match(secondAncestor, /2–2 of 4$/);

  await advance();
  assert.equal(h.host.panel, panel);
  const refreshed = h.view();
  assert.match(refreshed, /Current session +1 running$/m);
  assert.match(refreshed, /◷ Live root +00000005/);
  assert.doesNotMatch(refreshed, /Director|Intermediate|Worker/);
  assert.doesNotMatch(refreshed, runRange);
  panel.handleInput('\x1b');
  await live;

  h.host.ui.terminal.rows = 40;
  const history = h.open();
  await tick();
  const full = h.view(100);
  assert.match(full, /Current session +1 running · 32 finished · 2 stopped · 2 unknown/);
  assert.match(full, /Completed sibling +00000001 +01:20/);
  assert.match(full, /Unknown sibling +00000004/);
  assert.match(full, /Worker +00000003 .* ! resumed/);
  assert.match(full, /Completed child +00000006/);
  assert.match(full, /■ Archived root +00000007 .* stopped/);
  h.host.panel.handleInput('\x1b');
  await history;
  assert.deepEqual(readTree.mock.calls, [[conversation], [conversation], [conversation]]);
});

test.each([false, true])('ps ignores hidden history (partial: %s)', async (partial) => {
  const rows = [
    { ...root, agent: 'Director'.repeat(10), trackingUnconfirmed: true },
    { ...root, runId: 'bbbbbbbb' + root.runId.slice(8), status: 'unknown' },
  ];
  const h = harness(vi.fn().mockResolvedValue({ rows, partial }));
  const open = h.open('ps');
  await tick();
  assert.equal(h.host.options.width, 78);
  assert.match(h.view(), /No verified running runs/);
  assert.equal(h.view().includes('Partial results'), partial);
  assert.doesNotMatch(h.view(), /Director|1 unknown|1 finished|Run ID|!/);
  h.host.ui.terminal.rows = 4;
  assert.match(h.view(12), /Esc · ↑↓$/);
  assert.doesNotMatch(h.view(12), runRange);
  h.host.panel.handleInput('\x1b');
  await open;
});

test.each(['ls', 'ps'])('/proc %s keeps the 16-row floor', async (command) => {
  const empty =
    command === 'ps' ? /No verified running runs/ : /No tracked launches for this conversation/;
  for (const count of [0, 1, 15, 16, 17]) {
    const rows = finishedRows(count).map((row) => ({
      ...row,
      status: command === 'ps' ? 'running' : 'finished',
    }));
    const h = harness(vi.fn().mockResolvedValue({ rows, partial: false }));
    const { ui } = h.host;
    const open = h.open(command);
    await tick();
    const { panel } = h.host;
    for (const height of [24, 60]) {
      ui.terminal.rows = height;
      const view = h.view();
      const listStart = count ? 4 : 3;
      const listLength = height === 24 ? 16 : Math.max(16, count);
      const lines = view.split('\n');
      const list = lines.slice(listStart, listStart + listLength);
      const chrome = count ? (height === 24 ? 6 : 8) : 5;
      assert.equal(lines.length, listLength + chrome);
      assert.deepEqual(visibleRuns(view), shortIds(rows.slice(0, listLength)));
      if (!count) assert.match(list[0], empty);
      for (const blank of list.slice(Math.max(1, count))) assert.match(blank, /^│ +│$/);
      panel.handleInput('\x1b[6~'); // PageDown
      if (count <= listLength) {
        assert.doesNotMatch(view, runRange);
        assert.deepEqual(visibleRuns(h.view()), shortIds(rows));
        assert.deepEqual(selectedRuns(h.view()), shortIds(rows.slice(-1)));
        panel.handleInput('\x1b[5~'); // PageUp
      } else {
        assert.match(view, /1–16 of 17 +│$/m);
        const last = h.view();
        assert.deepEqual(visibleRuns(last), shortIds(rows.slice(1)));
        assert.match(last, /2–17 of 17 +│$/m);
        panel.handleInput('\x1b[5~'); // PageUp
      }
    }
    panel.handleInput('\x1b');
    await open;
  }
});

test('sixteen runs and headings fit at 80×24 but scroll on a shorter terminal', async () => {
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
    if (height === 23) assert.match(view, /1–15 of 16 {2}│$/m);
    else assert.doesNotMatch(view, runRange);
    assert.equal(view.split('\n').length, expected + (height > 24 ? 8 : 6));
  }
  h.host.panel.handleInput('\x1b');
  await open;
});

test.each([
  [24, false],
  [25, true],
])(
  '80×%i fits 16 actual runs and pages through overflow (partial: %s)',
  async (height, partial) => {
    const rows = finishedRows(35);
    const runLinks = vi.fn(() => links);
    const h = harness(vi.fn().mockResolvedValue({ rows, partial }), runLinks);
    const open = h.open();
    await tick();
    const { panel, ui } = h.host;
    ui.terminal.rows = height;
    assert.deepEqual(runLinks.mock.calls, []);
    const first = h.view();
    assert.deepEqual(
      runLinks.mock.calls.flat(),
      rows.slice(0, 16).map(({ runId }) => runId),
    );
    runLinks.mockClear();
    const narrow = h.view(40);
    assert.doesNotMatch(narrow, /prompt|stdout|stderr/);
    assert.match(narrow, /^│ Esc · ↑↓ · PgUp\/PgDn +1–16 of 35 │$/m);
    assert.deepEqual(runLinks.mock.calls, []);
    assert.match(
      first,
      partial
        ? /Pi process ledger +│\n│ +Current session +35 finished +│\n│ +Partial results +│\n│ +Agent +Run ID +│/
        : /Pi process ledger +│\n│ +Current session +35 finished +│\n│ +Agent +Run ID +│/,
    );
    assert.equal([...first.matchAll(/Partial results/g)].length, Number(partial));
    const [, title, session, following] = panel.render(78);
    assert.ok(!title.includes(inlayBg));
    assert.ok(session.includes(inlayBg));
    assert.ok(following.includes(inlayBg));
    if (partial) assert.ok(following.includes(theme.fg('warning', 'Partial results')));
    assert.equal(first.split('\n').length, height - 2);
    assert.match(first, /^│ {2}Esc close · ↑↓ select · PgUp\/PgDn +1–16 of 35 {2}│$/m);
    assert.deepEqual(visibleRuns(first), shortIds(rows.slice(0, 16)));
    const checkPage = (from, to) => {
      const view = h.view();
      assert.deepEqual(visibleRuns(view), shortIds(rows.slice(from - 1, to)));
      assert.match(view, new RegExp(`${from}–${to} of 35 {2}│$`, 'm'));
    };
    panel.handleInput('\x1b[6~'); // PageDown advances by 16 runs, not panel height.
    checkPage(17, 32);
    panel.handleInput('\x1b[6~');
    checkPage(20, 35);
    panel.handleInput('\x1b[5~'); // PageUp uses the same run budget from the clamped offset.
    checkPage(4, 19);
    ui.terminal.rows = 80;
    const expanded = h.view();
    assert.deepEqual(visibleRuns(expanded), shortIds(rows));
    assert.doesNotMatch(expanded, runRange);
    if (partial) {
      const cramped = h.view(12);
      assert.match(cramped, /^Pi process …\nCurrent ses…\nPartial\nresults\n 35 finished\n/);
      assert.match(cramped, /Esc · ↑↓$/);
      assert.doesNotMatch(cramped, runRange);

      ui.terminal.rows = 5;
      const shortView = h.view();
      assert.deepEqual(selectedRuns(shortView), shortIds(rows.slice(16, 17)));
      assert.match(shortView, /PgUp\/PgDn.*of 35$/);
      panel.handleInput('\x1b[6~');
      assert.deepEqual(selectedRuns(h.view()), shortIds(rows.slice(18, 19)));
    }
    panel.handleInput('\x1b');
    await open;
  },
);

test.each([
  ['ls', false, 28],
  ['ps', true, 27],
])('/proc %s grows and pages by visible runs', async (command, partial, capacity) => {
  const rows = finishedRows(65).map((row) => ({
    ...row,
    status: command === 'ps' ? 'running' : 'finished',
  }));
  const h = harness(vi.fn().mockResolvedValue({ rows, partial }));
  const { ui } = h.host;
  ui.terminal.rows = 61;
  const open = h.open(command);
  await tick();
  const { panel, options } = h.host;
  assert.equal(options.width, 78);
  assert.doesNotMatch(h.view(48), /prompt  stdout  stderr/);
  assert.match(h.view(49), /prompt  stdout  stderr/);

  const checkPage = (from, to, height = 36) => {
    const view = h.view();
    assert.equal(view.split('\n').length, height);
    assert.deepEqual(visibleRuns(view), shortIds(rows.slice(from - 1, to)));
    assert.match(view, new RegExp(`${from}–${to} of ${rows.length} +│$`, 'm'));
  };
  checkPage(1, capacity);
  panel.handleInput('\x1b[6~'); // PageDown
  checkPage(capacity + 1, 2 * capacity);
  panel.handleInput('\x1b[6~');
  checkPage(rows.length - capacity + 1, rows.length);
  panel.handleInput('\x1b[5~'); // PageUp from the clamped last page.
  const first = rows.length - 2 * capacity + 1;
  checkPage(first, rows.length - capacity);

  ui.terminal.rows = partial ? 25 : 24;
  checkPage(capacity - 14, capacity + 1, ui.terminal.rows - 2);
  assert.deepEqual(selectedRuns(h.view()), shortIds(rows.slice(capacity, capacity + 1)));
  panel.handleInput('\x1b[5~');
  checkPage(1, 16, ui.terminal.rows - 2);
  assert.deepEqual(selectedRuns(h.view()), shortIds(rows.slice(capacity - 16, capacity - 15)));
  panel.handleInput('\x1b');
  await open;
});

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
  const marks = (view) => view.split('\n').filter((line) => /^[▸◷✕✓?]$/.test(line));
  const first = h.view(1);
  assert.equal(first.split('\n').length, 38);
  assert.equal(marks(first).length, 0);
  h.host.panel.handleInput('\x1b[6~');
  const next = h.view(1);
  assert.ok(next.split('\n').length > 16);
  assert.equal(marks(next)[0], '▸');
  assert.ok(marks(next).length <= 16);
  for (let i = 0; i < 2; i++) {
    h.host.panel.handleInput('\x1b[6~');
    assert.equal(marks(h.view(1)).length, 16);
  }
  h.host.panel.handleInput('\x1b[6~');
  const last = marks(h.view(1));
  assert.equal(last.length, 16);
  assert.equal(last.at(-1), '▸');
  h.host.panel.handleInput('\x1b');
  await open;
});

test('compact dimensions keep the selection visible and the last run reachable', async () => {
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
  assert.doesNotMatch(h.view(15), /Run ID/);
  ui.terminal.rows = 4;
  assert.doesNotMatch(h.view(78), /Run ID/);
  const visited = [];
  for (let i = 0; i < 12; i++) {
    const view = h.view(32);
    assert.doesNotMatch(view, /[╭╮╰╯│]/);
    const [row, footer] = view.split('\n');
    assert.match(footer, /Esc.*↑↓/);
    assert.ok(panel.render(32)[0].includes(inlayBg));
    visited.push(row.trim());
    panel.handleInput('\x1b[B');
  }
  assert.deepEqual(
    visited.slice(0, 4).map((line) => line.slice(0, 2)),
    ['▸◷', '▸✕', '▸✓', '▸?'],
  );
  assert.match(visited.at(-1), /^▸\? +Director +31234567$/);

  ui.terminal.rows = 1;
  ui.terminal.columns = 1;
  assert.equal(options.margin.top, 0);
  assert.equal(options.margin.left, 0);
  assert.equal(h.view(1).length, 1);
  panel.handleInput('\x1b[6~');
  assert.equal(h.view(1), '▸');
  panel.handleInput('\x1b');
  await open;
});

test('the host keeps one panel open while statuses change and resizes preserve selection', async () => {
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
    /\n│ {2}▸ ✓ Director +aaaaaaaa prompt  stdout  stderr +│\n│ {6}↳ ◷ Implementer +bbbbbbbb prompt  stdout  stderr detached +│\n│ {8}↳ ✕ Reviewer +cccccccc prompt  stdout  stderr +│\n│ {4}✓ anon +eeeeeeee prompt  stdout  stderr +│/,
  );
  const [, , , , finished, running, failed] = panel.render(78);
  assert.ok(finished.includes(theme.fg('success', '✓')));
  assert.ok(running.includes('\x1b[34m◷\x1b[39m'));
  assert.ok(failed.includes(theme.fg('error', '✕')));
  assert.match(h.view(35), /↳ ◷ Implementer +bbbbbbbb/);
  assert.match(h.view(15), /^ ↳ ◷ … bbbbbbbb$/m);
  assert.match(h.view(), /Esc close · ↑↓ select · PgUp\/PgDn · k stop/);
  for (const [key, selectedId] of [
    ['\x1b[B', /bbbbbbbb/], // Down
    ['\x1b[6~', /ddd00001/], // PageDown
    ['\x1b[B', /ddd00002/], // Down
    ['\x1b[5~', /cccccccc/], // PageUp
    ['\x1b[A', /bbbbbbbb/], // Up
  ]) {
    panel.handleInput(key);
    const selected = h
      .view()
      .split('\n')
      .filter((line) => line.includes('▸'));
    assert.equal(selected.length, 1);
    assert.match(selected[0], selectedId);
  }
  h.host.ui.terminal.rows = 4;
  h.view();
  for (let i = 0; i < 25; i++) panel.handleInput('\x1b[6~'); // PageDown
  assert.match(h.view(), /^ +▸ +↳ \? 長+… +ddd00014 prompt  stdout  stderr$/m);
  h.host.ui.terminal.rows = 28;
  const resized = h.view().split('\n');
  assert.equal(resized.length, 25);
  assert.match(resized[4], /Agent +Run ID +│/);
  assert.match(resized[5], /eeeeeeee/);
  assert.match(resized[20], /ddd00014/);
  assert.match(resized.at(-2), /4–19 of 19 +│$/);
  await advance();
  assert.match(h.view(), /✓ +Director +aaaaaaaa/);
  assert.doesNotMatch(h.view(), /scroll|Partial results/);
  panel.handleInput('\x1b');
  await open;
  assert.equal(h.host.panel, undefined);
  await advance();
  assert.deepEqual(readTree.mock.calls, [[conversation], [conversation], [conversation]]);
});

test.each(['ls', 'ps'])(
  '/proc %s stops only the painted selection by full run ID',
  async (command) => {
    const rows = finishedRows(3).map((row) => ({ ...row, status: 'running' }));
    rows[1].runId = rows[0].runId.slice(0, -1) + '1'; // Displayed IDs alone are not unique.
    const pending = Promise.withResolvers();
    const stopRun = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ outcome: 'stopped' });
    const h = harness(vi.fn().mockResolvedValue({ rows, partial: false }), undefined, stopRun);
    const open = h.open(command);
    await tick();
    const { panel, ui } = h.host;
    panel.handleInput('k'); // A snapshot arrived, but hasn't been painted.
    h.view();
    panel.handleInput('\x1b[B');
    panel.handleInput('k'); // The newly selected row has not been painted yet either.
    assert.deepEqual(stopRun.mock.calls, []);
    const selected = h
      .view()
      .split('\n')
      .filter((line) => visibleRuns(line).length > 0);
    assert.deepEqual(
      selected.map((line) => line.includes('▸')),
      [false, true, false],
    );
    assert.match(h.view(), /↑↓ select · k stop/);
    ui.terminal.rows++;
    panel.handleInput('k'); // A resize is pending.
    h.view(1);
    panel.handleInput('k'); // A clipped row with no visible ID is not actionable.
    assert.deepEqual(stopRun.mock.calls, []);
    h.view();
    panel.handleInput('\x1b[107;1:2u'); // Kitty repeat.
    panel.handleInput('\x1b[200~k\x1b[201~'); // Pasted text isn't a key press.
    assert.deepEqual(stopRun.mock.calls, []);
    panel.handleInput('k');
    assert.match(h.view(), /Stopping 00000000…/);
    panel.handleInput('k');
    panel.handleInput('\x1b[B');
    assert.deepEqual(selectedRuns(h.view()), shortIds(rows.slice(2)));
    panel.handleInput('k'); // Don't start a second stop while the first is in flight.
    pending.resolve({ outcome: 'stopped' });
    await tick();
    panel.handleInput('k'); // Legacy repeats cannot stop the newly selected row either.
    assert.deepEqual(stopRun.mock.calls, [[rows[1].runId]]);
    assert.match(h.view(), /Stopped: 00000000/);
    assert.match(h.view(), /↑↓ before k/);
    panel.handleInput('\x1b[1;1:2B'); // A Kitty Down repeat isn't a fresh press.
    h.view();
    panel.handleInput('k');
    assert.deepEqual(stopRun.mock.calls, [[rows[1].runId]]);
    panel.handleInput('\x1b[B'); // A new navigation press (clamped at the end) re-arms k.
    assert.deepEqual(selectedRuns(h.view()), shortIds(rows.slice(2)));
    assert.match(h.view(), /k stop/);
    panel.handleInput('k');
    assert.deepEqual(stopRun.mock.calls, [[rows[1].runId], [rows[2].runId]]);
    panel.handleInput('\x1b');
    await open;
  },
);

test('refresh keeps the selected ID through reorder, but removing it disarms even if it returns', async () => {
  const [a, b, c] = finishedRows(3).map((row) => ({ ...row, status: 'running' }));
  const readTree = vi.fn();
  for (const rows of [
    [a, b, c],
    [b, a, c],
    [a, c],
    [b, a, c],
  ])
    readTree.mockResolvedValueOnce({ rows, partial: false });
  const stopRun = vi.fn().mockResolvedValue({ outcome: 'refused', error: 'not verified' });
  const h = harness(readTree, undefined, stopRun);
  const open = h.open('ps');
  await tick();
  const { panel } = h.host;
  assert.deepEqual(selectedRuns(h.view()), shortIds([a]));
  panel.handleInput('\x1b[B');
  assert.deepEqual(selectedRuns(h.view()), shortIds([b]));
  await advance();
  panel.handleInput('k'); // The old painting and current selection still name the same run.
  await tick();
  assert.deepEqual(visibleRuns(h.view()), shortIds([b, a, c]));
  assert.deepEqual(selectedRuns(h.view()), shortIds([b]));
  assert.deepEqual(stopRun.mock.calls, [[b.runId]]);

  await advance();
  panel.handleInput('k'); // The screen has not yet shown the disappearance.
  assert.deepEqual(selectedRuns(h.view()), []);
  panel.handleInput('k');
  await advance();
  assert.deepEqual(selectedRuns(h.view()), []);
  panel.handleInput('k');
  assert.deepEqual(stopRun.mock.calls, [[b.runId]]);
  panel.handleInput('\x1b[B');
  assert.deepEqual(selectedRuns(h.view()), shortIds([b]));
  panel.handleInput('k');
  assert.deepEqual(stopRun.mock.calls, [[b.runId], [b.runId]]);
  panel.handleInput('\x1b');
  await open;
});

test('loading, an empty list, and contextual or unverifiable rows cannot stop a run', async () => {
  const rows = finishedRows(4).map((row, i) => ({
    ...row,
    status: ['finished', 'failed', 'unknown', 'running'][i],
    depth: i,
  }));
  const readTree = vi
    .fn()
    .mockResolvedValueOnce({ rows: [], partial: false })
    .mockResolvedValue({ rows, partial: false });
  const stopRun = vi.fn().mockResolvedValue({ outcome: 'stopped' });
  const h = harness(readTree, undefined, stopRun);
  const open = h.open('ps');
  await Promise.resolve();
  const { panel } = h.host;
  assert.match(h.view(), /Reading runs/);
  panel.handleInput('k');
  await tick();
  assert.match(h.view(), /No verified running runs/);
  panel.handleInput('k');
  await advance();
  assert.doesNotMatch(h.view(), /▸/);
  panel.handleInput('k');
  for (const row of rows.slice(0, 3)) {
    panel.handleInput('\x1b[B');
    assert.ok(
      h
        .view()
        .split('\n')
        .find((line) => line.includes('▸'))
        .includes(row.runId.slice(0, 8)),
    );
    panel.handleInput('k');
  }
  assert.deepEqual(stopRun.mock.calls, []);
  panel.handleInput('\x1b[B');
  assert.deepEqual(selectedRuns(h.view()), shortIds(rows.slice(-1)));
  panel.handleInput('k');
  assert.deepEqual(stopRun.mock.calls, [[rows[3].runId]]);
  panel.handleInput('\x1b');
  await open;
});

test.each([
  [{ outcome: 'already_exited' }, /Already exited: aaaaaaaa/],
  [
    { outcome: 'refused', error: 'Cannot verify leader' },
    /Stop refused: aaaaaaaa · Cannot verify leader/,
  ],
  [{ outcome: 'failed', error: 'group survived' }, /Stop failed: aaaaaaaa · group survived/],
  [new Error('ledger unavailable'), /Stop failed: aaaaaaaa · ledger unavailable/],
])('reports the stop outcome and keeps Esc working: %j', async (response, status) => {
  const stopRun =
    response instanceof Error
      ? vi.fn().mockRejectedValue(response)
      : vi.fn().mockResolvedValue(response);
  const h = harness(
    vi.fn().mockResolvedValue({ rows: [{ ...root, status: 'running' }], partial: false }),
    undefined,
    stopRun,
  );
  const open = h.open();
  await tick();
  const { panel } = h.host;
  h.view();
  panel.handleInput('k');
  await tick();
  assert.match(h.view(), status);
  assert.match(h.view(), /Esc close/);
  panel.handleInput('\x1b');
  await open;
});

test('closing and reopening while stopping still requires navigation after it settles', async () => {
  const rows = finishedRows(2).map((row) => ({ ...row, status: 'running' }));
  const pending = Promise.withResolvers();
  const stopRun = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({ outcome: 'stopped' });
  const h = harness(vi.fn().mockResolvedValue({ rows, partial: false }), undefined, stopRun);
  const open = h.open('ls');
  await tick();
  assert.deepEqual(selectedRuns(h.view()), shortIds(rows.slice(0, 1)));
  h.host.panel.handleInput('k');
  h.host.panel.handleInput('\x1b');
  await open;

  const reopened = h.open('ps');
  await tick();
  h.view();
  h.host.panel.handleInput('\x1b[B');
  assert.deepEqual(selectedRuns(h.view()), shortIds(rows.slice(1)));
  h.host.ui.requestRender.mockClear();
  pending.resolve({ outcome: 'stopped' });
  await tick();
  assert.deepEqual(h.ctx.ui.notify.mock.calls, [['Stopped: 00000000', 'info']]);
  assert.deepEqual(h.host.ui.requestRender.mock.calls, []);
  h.host.panel.handleInput('k');
  assert.deepEqual(stopRun.mock.calls, [[rows[0].runId]]);
  assert.match(h.view(), /↑↓ before k/);
  h.host.panel.handleInput('\x1b[B');
  assert.deepEqual(selectedRuns(h.view()), shortIds(rows.slice(1)));
  h.host.panel.handleInput('k');
  assert.deepEqual(stopRun.mock.calls, [[rows[0].runId], [rows[1].runId]]);
  h.host.panel.handleInput('\x1b');
  await reopened;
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

test.each(['ls', 'ps'])(
  'a ledger read failure is explicit in /proc %s and clears on refresh',
  async (command) => {
    const readTree = vi
      .fn()
      .mockRejectedValueOnce(new Error('store inaccessible'))
      .mockResolvedValue({
        ...snapshot,
        rows: [{ ...root, status: command === 'ls' ? 'unknown' : 'running' }],
      });
    const h = harness(readTree);
    h.host.ui.terminal.rows = 60;
    const open = h.open(command);
    await Promise.resolve();
    assert.match(h.view(), /Current session +│\n│ +Reading runs…/);
    assert.equal(h.view().split('\n').length, 6);
    await tick();
    assert.match(
      h.view(),
      /Pi process ledger +│\n│ +Current session +│\n│ +Cannot read ledger: store inaccessible +│/,
    );
    assert.doesNotMatch(
      h.view(),
      /No tracked launches|No verified running runs|Partial results|Reading runs|Run ID/,
    );
    assert.equal(h.view().split('\n').length, 6);
    await advance();
    assert.match(
      h.view(),
      command === 'ls'
        ? /\? Director +aaaaaaaa prompt  stdout  stderr +│/
        : /◷ Director +aaaaaaaa prompt  stdout  stderr +│/,
    );
    assert.doesNotMatch(h.view(), /Cannot read ledger|Partial results/);
    h.host.panel.handleInput('\x1b');
    await open;
  },
);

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
