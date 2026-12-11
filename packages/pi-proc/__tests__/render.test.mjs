import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { stripVTControlCharacters } from 'node:util';
import { pathToFileURL } from 'node:url';
import { test, vi } from 'vitest';

// Use the test host, not the parent Pi's ledger or theme directory.
vi.stubEnv('PI_PROC_MANAGED_RUN', undefined);
vi.stubEnv('PI_PACKAGE_DIR', undefined);
const { default: piProc } = await import('../extensions/proc/index.ts');

// Use the host's terminal-width implementation, not JavaScript string length.
const hostRequire = createRequire(
  realpathSync(
    new URL('../node_modules/@earendil-works/pi-coding-agent/package.json', import.meta.url),
  ),
);
const { Box, Text, visibleWidth } = await import(hostRequire.resolve('@earendil-works/pi-tui'));
const { getThemeByName } = await import(
  new URL(
    '../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js',
    import.meta.url,
  ).href
);
const coloredTheme = getThemeByName('dark');
vi.unstubAllEnvs();
assert.ok(coloredTheme, 'the test host provides its bundled dark theme');

let tool;
piProc({
  registerCommand() {},
  registerMessageRenderer() {},
  on() {},
  registerTool(value) {
    tool = value;
  },
});

// Styling is deliberately neutral so assertions concern text, not theme colors.
const theme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
  italic: (text) => text,
  underline: (text) => text,
  strikethrough: (text) => text,
};
const runId = '12345678-1234-4567-89ab-123456789abc';
const sessionId = 'abcdef01-2345-4678-9abc-abcdef012345';
const runArgs = { action: 'run', prompt: 'Inspect the code' };
const entry = (overrides = {}) => ({
  runId,
  sessionId,
  status: 'completed',
  exitCode: 0,
  result: 'Inspection complete',
  logPath: `/nonexistent/pi-proc/${runId}/stdout.log`,
  ...overrides,
});
const response = (value) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  details: undefined,
});
const runResponse = (overrides) => response({ action: 'run', ...entry(overrides) });
const waitResponse = (runs, timedOut = false) => response({ runs, timedOut });

function context(args, overrides = {}) {
  // Pi 1.2.0 context, intentionally without newer keyHint/keyText helpers.
  return {
    args,
    toolCallId: 'render-test',
    invalidate() {
      assert.fail('Snapshot rendering must not request row updates');
    },
    lastComponent: undefined,
    state: {},
    cwd: '/nonexistent/pi-proc-render-test',
    executionStarted: true,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: false,
    isError: false,
    durationMs: undefined,
    outputPad: 0,
    ...overrides,
  };
}

function lines(component, width = 120) {
  assert.equal(typeof component?.render, 'function', 'Native hooks return a Pi component');
  const rendered = component.render(width);
  assert.ok(Array.isArray(rendered));
  for (const line of rendered) {
    assert.equal(typeof line, 'string');
    assert.ok(visibleWidth(line) <= width, `Line exceeds ${width} terminal columns`);
    assert.doesNotMatch(stripVTControlCharacters(line), /[\x00-\x08\x0b-\x1f\x7f]/);
    assert.doesNotMatch(line, /\x1b\[2J/, 'Returned output must not clear the terminal');
  }
  return rendered.map(stripVTControlCharacters);
}

function call(args, overrides = {}, width = 120) {
  assert.equal(typeof tool.renderCall, 'function', 'pi_process must register renderCall');
  return lines(tool.renderCall(args, theme, context(args, overrides)), width).join('\n');
}

function result(value, { args = runArgs, width = 120, ...overrides } = {}) {
  assert.equal(typeof tool.renderResult, 'function', 'pi_process must register renderResult');
  const ctx = context(args, overrides);
  return lines(
    tool.renderResult(value, { expanded: ctx.expanded, isPartial: ctx.isPartial }, theme, ctx),
    width,
  ).join('\n');
}

const noSuccess = (text) => assert.doesNotMatch(text, /✓|↗ Launched|↗ Detached/);

// Only the SGR attributes used by native theme foreground/background wrappers.
// Record effective state at each character, including resets and trailing padding.
function styledCharacters(text) {
  const state = { fg: null, bg: null, faint: false };
  const characters = [];
  for (const token of text.match(/\x1b\[[\d;]*m|[^\x1b]/gu) ?? []) {
    if (!token.startsWith('\x1b')) {
      characters.push({ char: token, ...state });
      continue;
    }
    const codes = token.slice(2, -1).split(';').map(Number);
    for (let index = 0; index < codes.length; index++) {
      const code = codes[index];
      if (code === 0) Object.assign(state, { fg: null, bg: null, faint: false });
      else if (code === 2) state.faint = true;
      else if (code === 22) state.faint = false;
      else if (code === 39) state.fg = null;
      else if (code === 49) state.bg = null;
      else if (code === 38 || code === 48) {
        const count = codes[index + 1] === 2 ? 4 : 2;
        state[code === 38 ? 'fg' : 'bg'] = codes.slice(index + 1, index + count + 1).join(';');
        index += count;
      } else assert.fail(`Unexpected test SGR code: ${code}`);
    }
  }
  return characters;
}

function coloredBox(component, background, width) {
  const box = new Box(1, 0, (text) => coloredTheme.bg(background, text));
  box.addChild(component);
  box.addChild(new Text('Sibling', 0, 0));
  return box.render(width);
}

function assertBoxStyles(rendered, background, foregrounds, width) {
  const expectedBg = styledCharacters(coloredTheme.bg(background, 'x'))[0].bg;
  assert.ok(expectedBg, 'Fixture must use a colored native tool background');
  for (const [index, line] of rendered.entries()) {
    assert.equal(visibleWidth(line), width);
    const chars = styledCharacters(`${line}AFTER`);
    const content = chars.slice(0, -5);
    assert.ok(
      content.every((char) => char.bg === expectedBg),
      'Background includes ellipsis/padding',
    );
    const foreground = foregrounds[index];
    if (foreground) {
      assert.match(stripVTControlCharacters(line), /\.\.\.\s*$/);
      const expected = styledCharacters(coloredTheme.fg(foreground, 'x'))[0];
      const end = content.findLastIndex((char) => char.char !== ' ');
      for (const char of content.slice(end - 2, end + 1)) {
        assert.equal(char.char, '.');
        assert.equal(char.fg, expected.fg, 'Ellipsis keeps its local text color');
        assert.equal(char.faint, expected.faint, 'Ellipsis keeps its local faint styling');
      }
    }
    assert.equal(content.at(-1).fg, null, 'Right padding does not inherit local text color');
    assert.equal(content.at(-1).faint, false);
    assert.ok(chars.slice(-5).every((char) => !char.bg && !char.fg && !char.faint));
  }
  const sibling = styledCharacters(rendered.at(-1));
  assert.ok(
    sibling.every((char) => !char.fg && !char.faint),
    'No style leaks into sibling',
  );
}

test.each(['toolPendingBg', 'toolSuccessBg', 'toolErrorBg'])(
  'native %s box preserves capped prompt ellipsis and padding styles',
  (background) => {
    const args = { ...runArgs, prompt: '界面 👩‍💻 e\u0301 '.repeat(40) };
    const component = tool.renderCall(args, coloredTheme, context(args));
    const rendered = coloredBox(component, background, 120);
    assertBoxStyles(rendered, background, [null, 'dim'], 120);
    const preview = stripVTControlCharacters(rendered[1]).trim();
    assert.ok(visibleWidth(preview) <= 80);
    assert.ok(preview.startsWith('界面 👩‍💻 e\u0301'));
    assert.doesNotMatch(preview, /\ufffd/);
  },
);

test.each(['toolPendingBg', 'toolSuccessBg', 'toolErrorBg'])(
  'native %s box preserves viewport-clipped header and prompt styles',
  (background) => {
    const args = { ...runArgs, agent: 'reviewer'.repeat(20), prompt: '界面 task '.repeat(40) };
    const component = tool.renderCall(args, coloredTheme, context(args));
    assertBoxStyles(coloredBox(component, background, 24), background, ['toolTitle', 'dim'], 24);
  },
);

test.each([3, 4, 5])('native box keeps styles when only %s columns fit', (width) => {
  const component = tool.renderCall(runArgs, coloredTheme, context(runArgs));
  const rendered = coloredBox(component, 'toolSuccessBg', width);
  assertBoxStyles(rendered, 'toolSuccessBg', [], width);
  const expected = styledCharacters(coloredTheme.fg('dim', 'x'))[0];
  const preview = styledCharacters(rendered[1]).filter((char) => char.char !== ' ');
  assert.equal(preview.length, width - 2);
  assert.ok(preview.every((char) => char.char === '.' && char.fg === expected.fg));
});

test('native box preserves the 160-column result excerpt ellipsis and padding', () => {
  const ctx = context(runArgs);
  const component = tool.renderResult(
    runResponse({ result: '界面 output '.repeat(40) }),
    { expanded: false, isPartial: false },
    coloredTheme,
    ctx,
  );
  const rendered = coloredBox(component, 'toolSuccessBg', 240);
  assertBoxStyles(rendered, 'toolSuccessBg', [null, 'success'], 240);
  assert.ok(visibleWidth(stripVTControlCharacters(rendered[1]).trim()) <= 160);
});

test('expanded native results style wrapped summaries without coloring detail lines', () => {
  const ctx = context(runArgs, { expanded: true });
  const component = tool.renderResult(
    runResponse({ result: '界面 output '.repeat(40) }),
    { expanded: true, isPartial: false },
    coloredTheme,
    ctx,
  );
  const rendered = coloredBox(component, 'toolSuccessBg', 24);
  assertBoxStyles(rendered, 'toolSuccessBg', [], 24);
  const summaryColor = styledCharacters(coloredTheme.fg('success', 'x'))[0].fg;
  assert.equal(styledCharacters(rendered[1]).find((char) => char.char === '界').fg, summaryColor);
  const detail = rendered.find((line) => stripVTControlCharacters(line).includes('Run:'));
  assert.ok(detail, 'Expanded identifiers still render');
  assert.ok(styledCharacters(detail).every((char) => !char.fg && !char.faint));
});

test.each([
  ['completed', 'toolSuccessBg', 'success'],
  ['failed', 'toolErrorBg', 'error'],
  ['running', 'toolPendingBg', 'muted'],
])('native box preserves %s result color across viewport ellipsis', (status, background, color) => {
  const ctx = context(runArgs);
  const value = runResponse({
    status,
    result: '界面 output '.repeat(40),
    error: 'failure '.repeat(40),
  });
  const component = tool.renderResult(
    value,
    { expanded: false, isPartial: false },
    coloredTheme,
    ctx,
  );
  const rendered = coloredBox(component, background, 12);
  assertBoxStyles(rendered, background, Array(rendered.length - 1).fill(color), 12);
});

test.each(['sync', 'async', 'detached'])(
  'call describes run %s and normalizes the prompt',
  (mode) => {
    const text = call({ action: 'run', mode, prompt: 'Inspect\n  the\tcode' });
    assert.match(text, /run/i);
    assert.ok(text.includes(mode));
    assert.match(text, /Inspect the code/);
    assert.doesNotMatch(text, /"prompt"|"action"|\{"/);
  },
);

test('call defaults to sync and prefers the supplied agent label to an explicit model', () => {
  const text = call({ ...runArgs, agent: 'reviewer', model: 'provider/private-model' });
  assert.match(text, /sync/);
  assert.match(text, /reviewer/);
  assert.doesNotMatch(text, /provider\/private-model/);
  assert.match(call({ ...runArgs, model: 'provider/explicit-model' }), /provider\/explicit-model/);
});

test('call truncates a long task instead of wrapping the entire prompt or dumping JSON', () => {
  const prompt = `TASK_START ${'wide task description '.repeat(100)} PRIVATE_PROMPT_END`;
  const text = call({ ...runArgs, prompt }, {}, 80);
  assert.match(text, /TASK_START/);
  assert.doesNotMatch(text, /PRIVATE_PROMPT_END|"prompt"/);
  assert.ok(text.length < 500);
});

test.each([
  ['ASCII', 'Inspect '.repeat(40), 'Inspect Inspect'],
  ['Unicode', '界面 👩‍💻 e\u0301 '.repeat(40), '界面 👩‍💻 e\u0301'],
  [
    'whitespace/control',
    `  Inspect\n\t\u001b[2Jthe\r\ncode\u0007 ${'task '.repeat(80)}`,
    'Inspect the code',
  ],
])('call caps the %s prompt at 80 display columns on wide terminals', (_label, prompt, prefix) => {
  const args = Object.freeze({ ...runArgs, mode: 'async', prompt });
  for (const width of [120, 240]) {
    const rendered = call(args, {}, width).split('\n');
    assert.equal(rendered.length, 2, 'Prompt stays on one preview line');
    const preview = rendered[1];
    assert.ok(preview.startsWith(prefix));
    assert.ok(visibleWidth(preview) <= 80, 'Cap includes the ellipsis');
    assert.match(preview, /\.\.\.$/);
    assert.doesNotMatch(preview, /\s{2,}|\ufffd/);
  }
  assert.equal(args.prompt, prompt, 'Rendering leaves the full tool argument untouched');
});

test.each([
  [0, /poll/i],
  [1500, /1500|1\.5\s*s/i],
  [undefined, /indefinite|until|no timeout/i],
])('wait call shows count and timeout/poll information (%s)', (timeoutMs, marker) => {
  const args = { action: 'wait', runIds: [runId, 'second-run', 'third-run'] };
  if (timeoutMs !== undefined) args.timeoutMs = timeoutMs;
  const text = call(args);
  assert.match(text, /wait/i);
  assert.match(text, /3\s+runs?/i);
  assert.match(text, marker);
  assert.doesNotMatch(text, /"runIds"/);
});

test.each([
  {},
  { action: 'run' },
  { action: 'wait' },
  { action: 'stop' },
  { action: 'run', prompt: 'partial' },
])('streaming partial arguments are safe: %j', (args) => {
  const text = call(args, { argsComplete: false, executionStarted: false });
  assert.ok(text.trim());
  noSuccess(text);
  assert.doesNotMatch(text, /undefined|null|NaN/);
});

test.each([
  [runArgs, /running/i],
  [{ action: 'wait', runIds: [runId] }, /waiting/i],
  [{ action: 'stop', runIds: [runId] }, /stopping/i],
])('call activity uses native execution context: %j', (args, marker) => {
  assert.match(call(args, { executionStarted: true, isPartial: true }), marker);
  assert.doesNotMatch(call(args, { executionStarted: false, isPartial: true }), marker);
  assert.doesNotMatch(call(args, { executionStarted: true, isPartial: false }), marker);
});

const waitArgs = { action: 'wait', runIds: [runId, sessionId, runId] };
const requestedRows = waitArgs.runIds.map((id, index) => ({
  runId: id,
  status: 'running',
  ...(index === 1 ? {} : { prompt: 'Inspect the code', elapsedMs: 18_000 }),
  stdout: `/nonexistent/pi-proc/${id}/stdout.log`,
  stderr: `/nonexistent/pi-proc/${id}/stderr.log`,
}));
const waitPreviewResponse = (rows = requestedRows) => ({
  content: [],
  details: { waitPreview: rows },
});

test('in-flight wait stays exactly one header line while collapsed', () => {
  assert.equal(
    call(waitArgs, { isPartial: true }),
    'pi_process · wait · 3 runs · indefinite wait · Waiting…',
  );
  assert.equal(result(waitPreviewResponse(), { args: waitArgs, isPartial: true }), '');
  assert.equal(
    call(waitArgs, { isPartial: true, expanded: true }),
    call(waitArgs, { isPartial: true }),
    'Expansion leaves the header unchanged',
  );
});

test('expanded in-flight wait shows only compact rows in request order', () => {
  const expanded = result(waitPreviewResponse(), {
    args: waitArgs,
    isPartial: true,
    expanded: true,
    width: 240,
  });
  assert.equal(expanded.split('\n').length, requestedRows.length);
  assert.deepEqual(
    expanded.split('\n').map((line) => line.match(/^◷\s+(\S+)/)[1]),
    requestedRows.map((row) => `${row.runId.slice(0, 8)}...`),
  );
  assert.match(expanded, /Inspect the code/);
  assert.doesNotMatch(expanded, /Requested runs:|runId\s*:|session\s*:|exitCode\s*:|error\s*:/);
  assert.doesNotMatch(expanded, /Pending runs|Partial result|Status:|completed|running|prompt  :/);
});

test.each([12, 24, 40, 80])('compact rows clip without wrapping at %s columns', (width) => {
  const expanded = result(waitPreviewResponse(), {
    args: waitArgs,
    isPartial: true,
    expanded: true,
    width,
  });
  assert.equal(expanded.split('\n').length, requestedRows.length);
  for (const row of requestedRows) {
    assert.ok(!expanded.includes(row.runId));
    assert.ok(!expanded.includes(row.stdout));
    assert.ok(!expanded.includes(row.stderr));
  }
});

test.each(
  [40, 80, 240].flatMap((width) => [
    [width, true],
    [width, false],
  ]),
)(
  'wait cards retain only compact rows and links at %s columns (partial: %s)',
  (width, isPartial) => {
    const preview = waitPreviewResponse([{ ...requestedRows[0], sessionId, exitCode: 31 }]);
    const value = isPartial ? preview : { ...waitResponse([entry()]), details: preview.details };
    const before = JSON.stringify(value);
    const ctx = context(waitArgs, { expanded: true, isPartial });
    const raw = tool.renderResult(value, { expanded: true, isPartial }, theme, ctx).render(width);
    const expanded = raw.map(stripVTControlCharacters).join('\n');
    assert.equal(raw.length, isPartial ? 1 : 2, 'No detail block or blank separators');
    for (const label of ['stdout', 'stderr']) {
      assert.ok(raw.join('\n').includes(`file://${requestedRows[0][label]}`));
      assert.match(expanded, new RegExp(label));
      assert.ok(!expanded.includes(requestedRows[0][label]));
    }
    assert.doesNotMatch(expanded, /Requested runs:|runId\s*:|session\s*:|exitCode\s*:|error\s*:/);
    assert.ok(!expanded.includes(runId));
    assert.ok(!expanded.includes(sessionId));
    assert.equal(
      JSON.stringify(value),
      before,
      'Rendering leaves model JSON and metadata unchanged',
    );
  },
);

test.each([16, 40, 120, 240])(
  'wait prompt previews cap Unicode/control text and clip to %s columns',
  (width) => {
    const prompt = `  Inspect\n\t\x1b[2J界面 👩‍💻 e\u0301\x07 ${'task '.repeat(100)}`;
    const value = waitPreviewResponse([{ ...requestedRows[0], prompt }]);
    const expanded = result(value, { args: waitArgs, isPartial: true, expanded: true, width });
    const progress = expanded.trimEnd();
    const [preview] = progress.split('\n');
    assert.equal(progress.split('\n').length, 1, 'Progress stays on one clipped line');
    assert.match(preview, /^◷/);
    assert.ok(visibleWidth(preview) <= Math.min(width, 80));
    if (width >= 120) {
      assert.match(preview, /Inspect 界面 👩‍💻 e\u0301/);
      assert.match(preview, /…$/);
    }
    assert.doesNotMatch(preview, /\ufffd|\x1b|[\x00-\x1f\x7f]/);
    assert.equal(value.details.waitPreview[0].prompt, prompt, 'Rendering is read-only');
  },
);

test.each([
  undefined,
  null,
  {},
  { waitPreview: [] },
  { waitPreview: [null] },
  { waitPreview: [{ ...requestedRows[0], prompt: 7 }] },
  { waitPreview: [{ ...requestedRows[0], status: undefined }] },
  { waitPreview: [{ ...requestedRows[0], status: 'unknown' }] },
  { waitPreview: [{ ...requestedRows[0], agent: 7 }] },
  ...[-1, NaN, Infinity, '18000'].map((elapsedMs) => ({
    waitPreview: [requestedRows[0], { ...requestedRows[1], elapsedMs }],
  })),
])('absent or malformed wait details fall back to available IDs only: %j', (details) => {
  const value = { content: [], details };
  assert.equal(result(value, { args: waitArgs, isPartial: true }), '');
  const expanded = result(value, { args: waitArgs, isPartial: true, expanded: true });
  assert.equal(
    expanded
      .split('\n')
      .map((line) => line.trimEnd())
      .join('\n'),
    waitArgs.runIds.map((id) => `◷  ${id.slice(0, 8)}...  --:--`).join('\n'),
  );
  assert.doesNotMatch(expanded, /stdout|stderr|prompt|Partial result|Requested runs:|✓|✕/);
});

test.each([undefined, null, {}, { action: 'wait' }, { action: 'wait', runIds: [null, {}, 7] }])(
  'empty partial results tolerate incomplete arguments: %j',
  (args) => {
    result(
      { content: [], details: { waitPreview: [null] } },
      { args, isPartial: true, expanded: true },
    );
  },
);

test('wait preview handling preserves errors and nonempty partial-text fallback', () => {
  const value = {
    ...waitPreviewResponse(),
    content: [{ type: 'text', text: 'AVAILABLE_PARTIAL_TEXT' }],
  };
  for (const expanded of [false, true]) {
    const text = result(value, { args: waitArgs, isPartial: true, expanded });
    assert.match(text, /AVAILABLE_PARTIAL_TEXT/);
    assert.doesNotMatch(text, /Requested runs/);
    const error = result(value, { args: waitArgs, isPartial: true, isError: true, expanded });
    assert.match(error, /✕ Failed/);
    assert.match(error, /AVAILABLE_PARTIAL_TEXT/);
    assert.doesNotMatch(error, /Requested runs/);
  }
});

test('final wait results ignore stale preview metadata and show existing diagnostics', () => {
  const final = {
    ...waitResponse([entry()]),
    details: waitPreviewResponse([
      { ...requestedRows[0], error: 'STALE_ERROR', tail: 'STALE_TAIL' },
    ]).details,
  };
  const expanded = result(final, { args: waitArgs, expanded: true });
  assert.match(expanded, /1 completed/);
  assert.match(expanded, /Inspection complete/);
  assert.match(expanded, /✓/);
  assert.doesNotMatch(expanded, /Requested runs:|runId\s*:/);
  assert.doesNotMatch(expanded, /Inspect the code|◷|Output:|STALE_ERROR|STALE_TAIL/);
});

test('stop call describes its action and run count without wait-timeout language', () => {
  const text = call({ action: 'stop', runIds: [runId, 'second-run'] });
  assert.match(text, /stop/i);
  assert.match(text, /2\s+runs?/i);
  assert.doesNotMatch(text, /wait|timeout|poll|"runIds"/i);
});

test.each([
  ['stopped', 'failed', /stopped/i],
  ['already_exited', 'completed', /already[ _-]exited/i],
  ['refused', 'running', /refused/i],
  ['failed', 'running', /failed/i],
])('stop result distinguishes %s from run status %s', (outcome, status, marker) => {
  const error = ['refused', 'failed'].includes(outcome)
    ? 'Cannot verify the live leader'
    : status === 'failed'
      ? 'Pi process terminated'
      : undefined;
  const snapshot = entry({ outcome, status, exitCode: status === 'failed' ? null : 0, error });
  const value = response({ action: 'stop', runs: [snapshot] });
  const args = { action: 'stop', runIds: [runId] };
  const collapsed = result(value, { args });
  assert.match(collapsed, marker);
  assert.doesNotMatch(collapsed, /✓ Completed|↗ Launched|↗ Detached|"action"|wait ended/i);
  if (['refused', 'failed'].includes(outcome)) {
    noSuccess(collapsed);
    assert.ok(collapsed.includes(error));
  }
  const expanded = result(value, { args, expanded: true });
  assert.ok(expanded.includes(runId));
  assert.ok(expanded.includes(sessionId));
  assert.match(expanded, marker);
});

test('mixed stop results retain refusals instead of claiming every run stopped', () => {
  const args = { action: 'stop', runIds: [runId, 'refused-run'] };
  const value = response({
    action: 'stop',
    runs: [
      entry({
        outcome: 'stopped',
        status: 'failed',
        exitCode: null,
        error: 'Pi process terminated',
      }),
      entry({
        runId: 'refused-run',
        outcome: 'refused',
        status: 'running',
        error: 'Missing start identity',
      }),
    ],
  });
  const text = result(value, { args });
  noSuccess(text);
  assert.match(text, /1\s+stopped/i);
  assert.match(text, /1\s+refused/i);
  assert.match(text, /Missing start identity/);
  assert.doesNotMatch(text, /"action"|wait ended/i);
});

test.each(['Inspection complete', ''])(
  'sync completion renders a short output or empty message (%j)',
  (output) => {
    const text = result(runResponse({ result: output }));
    assert.match(text, /✓ Completed/);
    assert.match(text, output ? /Inspection complete/ : /no output/i);
    assert.doesNotMatch(text, /"result"/);
  },
);

test.each(['result', 'error'])('%s preview retains its 160-column cap', (field) => {
  const output = 'x'.repeat(200);
  const value = runResponse({
    [field]: output,
    ...(field === 'error' ? { status: 'failed', exitCode: 23 } : {}),
  });
  const preview = result(value, { width: 240 }).split('\n')[1];
  assert.equal(visibleWidth(preview), 160);
  assert.ok(preview.startsWith('x'.repeat(157)));
  assert.match(preview, /\.\.\.$/);
});

test.each(['run', 'wait'])(
  '%s completed with a nonzero exit uses bounded plain-text fallback',
  (action) => {
    const contradictory = entry({ exitCode: 23, result: `${'hidden tail '.repeat(100)}RAW_END` });
    const value =
      action === 'run'
        ? response({ action, ...contradictory })
        : waitResponse([entry(), contradictory]);
    const args = action === 'run' ? runArgs : { action, runIds: [runId] };
    const collapsed = result(value, { args });
    noSuccess(collapsed);
    assert.doesNotMatch(collapsed, /✕ Failed/);
    assert.ok(collapsed.startsWith(value.content[0].text.slice(0, 40)));
    assert.ok(collapsed.length < 500);
    assert.ok(!collapsed.includes('RAW_END'));
    const expanded = result(value, { args, expanded: true });
    noSuccess(expanded);
    assert.doesNotMatch(expanded, /✕ Failed/);
    assert.ok(expanded.includes('"exitCode":23'));
    assert.ok(expanded.includes('RAW_END'));
  },
);

test.each([0, null, undefined])(
  'completed status remains authoritative with zero or unknown exit code (%s)',
  (exitCode) => {
    const completed = entry({ exitCode });
    assert.match(result(response({ action: 'run', ...completed })), /✓ Completed/);
    assert.match(
      result(waitResponse([completed]), { args: { action: 'wait', runIds: [runId] } }),
      /✓ 1 completed/,
    );
    const expanded = result(response({ action: 'run', ...completed }), { expanded: true });
    if (exitCode === 0) assert.match(expanded, /Exit code: +0/);
    else assert.doesNotMatch(expanded, /Exit code:/);
  },
);

test('interrupted sync wait reports running rather than completion', () => {
  const text = result(response({ action: 'run', runId, sessionId, status: 'running' }));
  assert.match(text, /still running/i);
  assert.ok(text.includes(runId.slice(0, 8)));
  noSuccess(text);
  assert.doesNotMatch(text, /exit\s*[:=]?\s*\d|SIG[A-Z]+|cancelled|canceled/i);
});

test.each([
  ['async', '↗ Launched'],
  ['detached', '↗ Detached'],
])('%s launch is a returned snapshot without filesystem or live-session setup', (mode, label) => {
  const snapshot = response({ action: 'run', runId, sessionId, status: 'running', mode });
  const options = { args: { ...runArgs, mode } };
  const first = result(snapshot, options);
  assert.ok(first.includes(label));
  assert.ok(first.includes(runId.slice(0, 8)));
  assert.doesNotMatch(first, /✓|Completed|exit\s+\d|\/proc /);
  // A restored row needs only content and native context, not process state or session_start.
  assert.equal(result(snapshot, options), first);
});

test('async launch expansion aligns old snapshots and only links returned log paths', () => {
  const args = { ...runArgs, mode: 'async' };
  const snapshot = response({ action: 'run', runId, sessionId, status: 'running', mode: 'async' });
  const unpad = (text) =>
    text
      .split('\n')
      .map((line) => line.trimEnd())
      .join('\n');
  const receipt = `↗ Launched · 12345678\n  Run:     ${runId}\n  Session: ${sessionId}\n  Status:  running`;
  assert.equal(unpad(result(snapshot, { args, expanded: true })), `${receipt}\n  /proc ls`);
  const logs = {
    stdout: '/nonexistent/state # artifacts/stdout.log',
    stderr: '/nonexistent/state # artifacts/stderr.log',
  };
  const linked = { ...snapshot, details: { logs } };
  assert.equal(result(linked, { args }), result(snapshot, { args }));
  assert.equal(
    unpad(result(linked, { args, expanded: true })),
    `${receipt}\n  Files:   stdout  stderr\n  /proc ls`,
  );
  for (const options of [{ isPartial: true }, { isError: true }]) {
    const ctx = context(args, options);
    const raw = tool
      .renderResult(linked, { expanded: true, isPartial: !!options.isPartial }, theme, ctx)
      .render(120)
      .join('\n');
    assert.doesNotMatch(raw, /\x1b\]8;|Files:|\/proc /);
  }
  const detached = {
    ...linked,
    content: response({ action: 'run', runId, sessionId, status: 'running', mode: 'detached' })
      .content,
  };
  assert.doesNotMatch(
    result(detached, { args: { ...args, mode: 'detached' }, expanded: true }),
    /Files:|\/proc /,
  );
  for (const width of [16, 17, 120]) {
    const ctx = context(args, { expanded: true });
    const component = tool.renderResult(
      linked,
      { expanded: true, isPartial: false },
      coloredTheme,
      ctx,
    );
    lines(component, width);
    const raw = component.render(width).join('\n');
    const link =
      /\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)\x1b\[4m(stdout|stderr)\x1b\[24m\x1b\]8;;(?:\x07|\x1b\\)/g;
    const matches = [...raw.matchAll(link)];
    assert.equal(matches.length, 2 * Number(width >= 17));
    for (const [, url, label] of matches) assert.equal(url, pathToFileURL(logs[label]).href);
    assert.doesNotMatch(raw.replace(link, ''), /\x1b\]8|\x1b\[(?:4|24|0)m/);
    if (width >= 3) {
      // Remove only the link and underline escapes, leaving background/color resets observable.
      const rendered = coloredBox(component, 'toolSuccessBg', width).map((line) =>
        line.replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[(?:4|24)m/g, ''),
      );
      assertBoxStyles(rendered, 'toolSuccessBg', [], width);
    }
  }
});

test.each([undefined, 'sync'])(
  'pending sync expansion reuses async details without a second summary (%s)',
  (mode) => {
    const args = { ...runArgs, mode };
    const logs = {
      stdout: '/nonexistent/state # artifacts/stdout.log',
      stderr: '/nonexistent/state # artifacts/stderr.log',
    };
    const preview = {
      content: [],
      details: { runningPreview: { runId, sessionId, status: 'running' }, logs },
    };
    assert.equal(result(preview, { args, isPartial: true }), '');
    assert.equal(
      call(args, { isPartial: true }),
      'pi_process · run sync · Running…\nInspect the code',
    );
    const launched = {
      ...response({ action: 'run', runId, sessionId, status: 'running', mode: 'async' }),
      details: { logs },
    };
    for (const width of [17, 120]) {
      const component = tool.renderResult(
        preview,
        { expanded: true, isPartial: true },
        coloredTheme,
        context(args, { expanded: true, isPartial: true }),
      );
      lines(component, width);
      const asyncComponent = tool.renderResult(
        launched,
        { expanded: true, isPartial: false },
        coloredTheme,
        context({ ...args, mode: 'async' }, { expanded: true }),
      );
      const rendered = component.render(width);
      const launch = asyncComponent.render(width);
      const hint = launch.findIndex((line) => stripVTControlCharacters(line).trim() === '/proc ls');
      assert.ok(hint >= 0);
      assert.deepEqual(rendered, launch.slice(hint - rendered.length, hint));
    }
    const text = result(preview, { args, expanded: true, isPartial: true });
    assert.equal(
      text
        .split('\n')
        .map((line) => line.trimEnd())
        .join('\n'),
      `  Run:     ${runId}\n  Session: ${sessionId}\n  Status:  running\n  Files:   stdout  stderr`,
    );
    for (const options of [
      { isPartial: false },
      { isPartial: true, isError: true },
      { isPartial: true, executionStarted: false },
      { isPartial: true, args: { ...args, mode: 'async' } },
      { isPartial: true, args: { ...args, mode: 'detached' } },
    ]) {
      assert.doesNotMatch(result(preview, { args, expanded: true, ...options }), /Files:|Session:/);
    }
    for (const runningPreview of [
      undefined,
      {},
      { runId, status: 'running' },
      { runId, sessionId, status: 'completed' },
      { runId, sessionId, status: 'starting' },
    ]) {
      assert.equal(
        result(
          { content: [], details: { runningPreview, logs } },
          { args, expanded: true, isPartial: true },
        ),
        result({ content: [], details: undefined }, { args, expanded: true, isPartial: true }),
      );
    }
    const final = runResponse();
    assert.equal(
      result({ ...final, details: preview.details }, { args, expanded: true }),
      result({ ...final, details: { logs } }, { args, expanded: true }),
      'Final rendering does not use the running preview',
    );
  },
);

test.each(
  [undefined, 'sync'].flatMap((mode) =>
    [false, true].flatMap((isError) =>
      ['completed', 'failed'].map((status) => ({ mode, isError, status })),
    ),
  ),
)('expanded terminal sync preserves full diagnostics and links before output: %j', (options) => {
  const { mode, status, isError } = options;
  const snapshot = runResponse({
    mode,
    status,
    exitCode: status === 'failed' ? 31 : 0,
    result: 'OUT_FIRST\n' + 'hidden '.repeat(80) + '\nOUT_LAST',
    ...(status === 'failed' ? { error: 'ERR_FIRST\nERR_LAST' } : {}),
  });
  const logs = { stdout: entry().logPath, stderr: '/nonexistent/recorded profile/stderr.log' };
  const linked = { ...snapshot, details: { logs } };
  const before = JSON.stringify(linked);
  assert.equal(result(linked, { isError }), result(snapshot, { isError }));
  const ctx = context(runArgs, { expanded: true, isError });
  const raw = tool
    .renderResult(linked, { expanded: true, isPartial: false }, theme, ctx)
    .render(120)
    .join('\n');
  const text = stripVTControlCharacters(raw);
  const fields = text
    .split('\n')
    .filter((line) => /^  (Run|Session|Status|Exit code|Files):/.test(line));
  assert.deepEqual(
    fields.map((line) => line.trimEnd()),
    [
      `  Run:       ${runId}`,
      `  Session:   ${sessionId}`,
      `  Status:    ${status}`,
      `  Exit code: ${status === 'failed' ? 31 : 0}`,
      '  Files:     stdout  stderr',
    ],
  );
  assert.ok(text.indexOf('Files:') < text.indexOf('Output:'));
  assert.ok(text.includes('OUT_FIRST') && text.includes('OUT_LAST'));
  assert.ok(text.includes('hidden '.repeat(10)), 'Expanded output is not a wait-style tail');
  if (status === 'failed') assert.match(text, /Error:\s*\nERR_FIRST\s*\nERR_LAST/);
  for (const [label, path] of Object.entries(logs)) {
    assert.ok(raw.includes(pathToFileURL(path).href));
    assert.ok(raw.includes(`\x1b[4m${label}\x1b[24m`));
  }
  assert.equal(JSON.stringify(linked), before, 'Snapshot rendering is read-only');
  for (const details of [undefined, {}, { logs: {} }, { logs: { stdout: 'relative.log' } }]) {
    const legacy = result({ ...snapshot, details }, { expanded: true, isError });
    assert.ok(
      legacy.includes(`Log: ${entry().logPath}`),
      'Recorded path survives without a usable link',
    );
    assert.ok(legacy.includes('OUT_LAST'));
  }
  const partial = result(linked, { expanded: true, isPartial: true });
  assert.doesNotMatch(partial, /Files:/);
});

test.each([undefined, 'sync'])('settled running sync uses final metadata (%s)', (mode) => {
  const snapshot = runResponse({ mode, status: 'running', exitCode: undefined, result: '' });
  const logs = { stdout: entry().logPath, stderr: '/final/stderr.log' };
  const linked = { ...snapshot, details: { logs, promptPath: '/final/prompt.txt' } };
  const expanded = result(linked, { expanded: true });
  assert.match(expanded, /^Still running · /);
  assert.match(expanded, /Status:\s+running/);
  assert.match(expanded, /Files:\s+prompt  stdout  stderr/);
  assert.match(expanded, /Output:\s*\nNo output/);
  assert.doesNotMatch(expanded, /Completed|Failed|Exit code:|Log:/);
  assert.equal(result(linked), result(snapshot));
  assert.equal(
    result(
      {
        ...linked,
        details: {
          ...linked.details,
          runningPreview: {
            runId: 'stale-run',
            sessionId: 'stale-session',
            status: 'running',
          },
        },
      },
      { expanded: true },
    ),
    expanded,
  );
  const legacy = result(snapshot, { expanded: true });
  assert.match(legacy, /\nRun: /);
  assert.match(legacy, /Log: /);
  assert.doesNotMatch(legacy, /Files:/);
});

test.each([18, 19, 120])('sync log links clip safely in the native box at %s columns', (width) => {
  const logs = { stdout: entry().logPath, stderr: '/nonexistent/state # artifacts/stderr.log' };
  const value = {
    ...runResponse({ status: 'failed', exitCode: 31, error: 'failure' }),
    details: { logs },
  };
  const component = tool.renderResult(
    value,
    { expanded: true, isPartial: false },
    coloredTheme,
    context(runArgs, { expanded: true }),
  );
  lines(component, width);
  const raw = component.render(width).join('\n');
  const link =
    /\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)\x1b\[4m(stdout|stderr)\x1b\[24m\x1b\]8;;(?:\x07|\x1b\\)/g;
  const matches = [...raw.matchAll(link)];
  assert.equal(matches.length, 2 * Number(width >= 19));
  for (const [, url, label] of matches) assert.equal(url, pathToFileURL(logs[label]).href);
  assert.doesNotMatch(raw.replace(link, ''), /\x1b\]8|\x1b\[(?:4|24|0)m/);
  if (width >= 3) {
    const rendered = coloredBox(component, 'toolErrorBg', width).map((line) =>
      line.replace(/\x1b\]8;;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[(?:4|24)m/g, ''),
    );
    assertBoxStyles(rendered, 'toolErrorBg', [], width);
  }
});

test.each([
  [['completed', 'completed'], true, /2\s+completed/i],
  [['completed', 'running'], false, /1\s+completed/i],
  [['completed', 'failed'], false, /1\s+failed/i],
  [['completed', 'failed', 'running'], false, /1\s+failed/i],
])('wait summarizes statuses %j truthfully', (statuses, allCompleted, count) => {
  const runs = statuses.map((status, index) =>
    status === 'running'
      ? { runId: `run-${index}`, sessionId, status }
      : entry({
          runId: `run-${index}`,
          status,
          ...(status === 'failed' ? { error: 'permission denied', exitCode: 23 } : {}),
        }),
  );
  const text = result(waitResponse(runs, statuses.includes('running')), {
    args: { action: 'wait', runIds: runs.map((run) => run.runId) },
  });
  assert.match(text, count);
  if (allCompleted) assert.match(text, /✓/);
  else noSuccess(text);
  if (statuses.includes('running')) assert.match(text, /1\s+(?:running|pending)/i);
  if (statuses.includes('failed')) assert.match(text, /permission denied/);
});

test.each([0, 1500, undefined])('pending wait does not claim deadline expiry (%s)', (timeoutMs) => {
  const text = result(waitResponse([{ runId, sessionId, status: 'running' }], true), {
    args: { action: 'wait', runIds: [runId], timeoutMs },
  });
  noSuccess(text);
  assert.match(text, /running|pending/i);
  // timedOut also means cancellation ended waiting. It does not identify the cause.
  assert.doesNotMatch(text, /timed out|timeout expired|deadline|cancelled|canceled|SIG[A-Z]+/i);
});

test.each([23, 0, null, undefined])(
  'failure shows only the supplied exit code (%s)',
  (exitCode) => {
    const failed = entry({ status: 'failed', exitCode, error: 'could not start worker' });
    if (exitCode === undefined) delete failed.exitCode;
    const text = result(response({ action: 'run', ...failed }));
    assert.match(text, /✕ Failed/);
    assert.match(text, /could not start worker/);
    noSuccess(text);
    if (typeof exitCode === 'number') {
      assert.match(text, new RegExp(`exit(?: code)?\\s*[:=]?\\s*${exitCode}\\b`, 'i'));
    } else {
      assert.doesNotMatch(text, /exit(?: code)?\s*[:=]?\s*\d/i);
    }
    assert.doesNotMatch(text, /SIG[A-Z]+/);
  },
);

test.each(['pi_process: Unknown run: missing-run', 'pi_process: spawn pi ENOENT'])(
  'invocation error uses context.isError without inventing a failed run: %s',
  (error) => {
    // Pi strips top-level isError before calling renderResult.
    const value = { content: [{ type: 'text', text: error }], details: undefined };
    const text = result(value, { isError: true });
    assert.match(text, /✕ Failed/);
    assert.ok(text.includes(error));
    noSuccess(text);
    assert.doesNotMatch(text, /exit(?: code)?\s*[:=]?\s*\d|SIG[A-Z]+|1\s+failed/i);
  },
);

test('native error context cannot be overridden by a success-shaped payload', () => {
  const text = result(runResponse(), { isError: true });
  noSuccess(text);
  assert.match(text, /✕ Failed/);
});

test('wait expansion keeps failure summary and end-clipped tails without detail fields', () => {
  const completed = entry({ result: 'OUT_FIRST\n' + 'hidden '.repeat(80) + '\nOUT_LAST' });
  const failed = entry({
    runId: '87654321-4321-4765-89ab-abcdef012345',
    sessionId: 'fedcba98-7654-4321-89ab-fedcba987654',
    status: 'failed',
    exitCode: 31,
    result: 'FAILED_OUT_FIRST\n' + 'hidden '.repeat(80) + '\nFAILED_OUT_LAST',
    error: '[truncated; see log]\nERR_FIRST\nERR_LAST',
    logPath: '/nonexistent/failed/stdout.log',
  });
  const running = { runId: 'running-full-id', sessionId: 'running-session-id', status: 'running' };
  const value = waitResponse([completed, failed, running], true);
  const args = { action: 'wait', runIds: [completed.runId, failed.runId, running.runId] };
  const expanded = result(value, { args, expanded: true });
  for (const run of [completed, failed, running]) {
    for (const field of ['runId', 'sessionId', 'logPath']) {
      if (typeof run[field] === 'string') assert.ok(!expanded.includes(run[field]));
    }
  }
  assert.doesNotMatch(expanded, /Requested runs:|runId\s*:|session\s*:|exitCode\s*:|error\s*:/);
  assert.match(expanded, /ERR_FIRST ERR_LAST/);
  assert.match(expanded, /exit(?: code)?\s*[:=]?\s*31\b/i);
  assert.match(expanded, /OUT_LAST/);
  assert.match(expanded, /FAILED_OUT_LAST/);
  assert.doesNotMatch(expanded, /OUT_FIRST|Output:/);
  const collapsed = result(value, { args });
  for (const hidden of [
    completed.runId,
    completed.sessionId,
    failed.runId,
    completed.logPath,
    'OUT_LAST',
  ]) {
    assert.ok(!collapsed.includes(hidden), `Collapsed view should hide ${hidden}`);
  }
});

test('sync expansion retains every returned output line, not just an excerpt', () => {
  const output = Array.from({ length: 40 }, (_, index) => `OUTPUT_LINE_${index}`).join('\n');
  const value = runResponse({ result: output });
  const expanded = result(value, { expanded: true });
  for (const line of output.split('\n')) assert.ok(expanded.includes(line));
  const collapsed = result(value);
  assert.ok(!collapsed.includes('OUTPUT_LINE_39'));
  assert.ok(!collapsed.includes(runId));
  assert.ok(!collapsed.includes(sessionId));
});

test.each([
  { content: [], details: undefined },
  {},
  { content: [{ type: 'image', data: '', mimeType: 'image/png' }] },
  { content: [{ type: 'text' }] },
  response(null),
  response({ unexpected: 'UNKNOWN_SHAPE' }),
  response({ action: 'run', status: 'completed' }),
  response({ action: 'run', ...entry(), mode: 'unknown' }),
  response({ runs: [null, { status: 'completed' }], timedOut: false }),
  { content: [{ type: 'text', text: '{"action":"run","status":' }] },
])('missing, malformed or unknown content has no false success: %j', (value) => {
  const text = result(value);
  noSuccess(text);
  assert.ok(text.length < 500);
  const expanded = result(value, { expanded: true });
  noSuccess(expanded);
});

test('fallback expansion retains available text blocks while collapsed output stays bounded', () => {
  const first = `MALFORMED_START ${'raw text '.repeat(100)} MALFORMED_END`;
  const second = 'SECOND_BLOCK_TEXT';
  const value = {
    content: [
      { type: 'text', text: first },
      { type: 'text', text: second },
    ],
  };
  const collapsed = result(value, { width: 80 });
  noSuccess(collapsed);
  assert.ok(collapsed.length < 500);
  assert.ok(!collapsed.includes('MALFORMED_END'));
  const expanded = result(value, { expanded: true });
  for (const token of ['MALFORMED_START', 'MALFORMED_END', second])
    assert.ok(expanded.includes(token));
  noSuccess(expanded);
});

test('partial results never present final success and retain available text expanded', () => {
  const text = result(runResponse(), { isPartial: true });
  noSuccess(text);
  const fragment = '{"action":"run","result":"STREAM_FRAGMENT';
  const expanded = result(
    { content: [{ type: 'text', text: fragment }] },
    {
      isPartial: true,
      expanded: true,
    },
  );
  noSuccess(expanded);
  assert.ok(expanded.includes('STREAM_FRAGMENT'));
});

const promptPath = '/nonexistent/exact run # 界%/prompt.txt';
const filePaths = {
  prompt: promptPath,
  stdout: entry().logPath,
  stderr: '/nonexistent/exact run # 界%/stderr.log',
};
const fileMetadata = {
  promptPath,
  logs: { stdout: filePaths.stdout, stderr: filePaths.stderr },
};
const fileLinkPattern =
  /\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)\x1b\[4m(prompt|stdout|stderr)\x1b\[24m\x1b\]8;;(?:\x07|\x1b\\)/g;

function fileCard(phase, metadata = fileMetadata) {
  const args = { ...runArgs, agent: 'named-reviewer' };
  let value;
  let isPartial = false;
  if (phase === 'pending') {
    isPartial = true;
    value = {
      content: [],
      details: { runningPreview: { runId, sessionId, status: 'running' }, ...metadata },
    };
  } else if (phase === 'async') {
    args.mode = 'async';
    value = {
      ...response({ action: 'run', runId, sessionId, status: 'running', mode: 'async' }),
      details: metadata,
    };
  } else {
    value = {
      ...runResponse(
        phase === 'failed' ? { status: 'failed', exitCode: 31, error: 'Process failed' } : {},
      ),
      details: metadata,
    };
  }
  return { args, value, isPartial };
}

test.each(['async', 'pending', 'completed', 'failed'])(
  '%s expanded card uses exact prompt target and wraps only whole links',
  (phase) => {
    const { args, value, isPartial } = fileCard(phase);
    const ctx = context(args, { expanded: true, isPartial });
    const component = tool.renderResult(value, { expanded: true, isPartial }, theme, ctx);
    const indent = phase === 'async' || phase === 'pending' ? 11 : 13;
    // Async and completed cover both indents; other phases only need wiring proof.
    const widths =
      phase === 'async' || phase === 'completed'
        ? [0, 1, 3, indent + 5, indent + 6, indent + 13, indent + 14, indent + 21, indent + 22, 120]
        : [120];
    for (const width of widths) {
      lines(component, width);
      const rendered = component.render(width);
      const raw = rendered.join('\n');
      const links = [...raw.matchAll(fileLinkPattern)];
      assert.deepEqual(
        links.map((match) => match[2]),
        width >= indent + 6 ? ['prompt', 'stdout', 'stderr'] : [],
      );
      for (const [, url, label] of links) assert.equal(url, pathToFileURL(filePaths[label]).href);
      assert.doesNotMatch(raw.replace(fileLinkPattern, ''), /\x1b\]8|\x1b\[(?:4|24)m/);
      if (width === indent + 14) {
        assert.deepEqual(
          rendered.map(stripVTControlCharacters).filter((line) => /Files:|stderr/.test(line)),
          [`  ${'Files:'.padEnd(indent - 2)}prompt  stdout`, `${' '.repeat(indent)}stderr`],
        );
      }
    }
    const wide = result(value, { args, isPartial, expanded: true });
    assert.match(wide, /Files:\s+prompt  stdout  stderr/);
    if (phase === 'completed' || phase === 'failed')
      assert.ok(wide.indexOf('Files:') < wide.indexOf('Output:'));
    const withoutFiles = {
      ...value,
      details: { ...value.details, promptPath: undefined, logs: undefined },
    };
    assert.equal(result(value, { args, isPartial }), result(withoutFiles, { args, isPartial }));
    assert.equal(call(args, { expanded: true, isPartial }), call(args, { isPartial }));
  },
);

test.each([undefined, null, 7, {}, '', 'relative/prompt.txt', '/bad\0/prompt.txt'])(
  'invalid or missing prompt path %j preserves existing run and wait links',
  (invalid) => {
    for (const phase of ['async', 'pending', 'completed', 'failed']) {
      const { args, value, isPartial } = fileCard(phase, { ...fileMetadata, promptPath: invalid });
      const raw = tool
        .renderResult(value, { expanded: true, isPartial }, theme, context(args, { isPartial }))
        .render(120)
        .join('\n');
      assert.deepEqual(
        [...raw.matchAll(fileLinkPattern)].map((match) => match[2]),
        ['stdout', 'stderr'],
      );
    }
    for (const isPartial of [true, false]) {
      const row = { ...requestedRows[0], promptPath: invalid };
      const value = isPartial
        ? waitPreviewResponse([row])
        : { ...waitResponse([entry()]), details: { waitPreview: [row] } };
      const raw = tool
        .renderResult(value, { expanded: true, isPartial }, theme, context(waitArgs, { isPartial }))
        .render(120)
        .join('\n');
      assert.deepEqual(
        [...raw.matchAll(fileLinkPattern)].map((match) => match[2]),
        ['stdout', 'stderr'],
      );
    }
  },
);

test.each([
  {
    args: { ...runArgs, mode: 'detached' },
    value: response({ action: 'run', runId, sessionId, status: 'running', mode: 'detached' }),
  },
  {
    args: { action: 'stop', runIds: [runId] },
    value: response({ action: 'stop', runs: [{ ...entry(), outcome: 'already_exited' }] }),
  },
  {
    args: runArgs,
    value: { content: [{ type: 'text', text: 'pi_process: prompt write failed' }] },
    isError: true,
  },
])('file metadata does not change out-of-scope cards: %j', ({ args, value, isError = false }) => {
  const linked = { ...value, details: fileMetadata };
  for (const expanded of [true, false]) {
    const render = (snapshot) =>
      tool
        .renderResult(
          snapshot,
          { expanded, isPartial: false },
          theme,
          context(args, { expanded, isError }),
        )
        .render(120)
        .join('\n');
    assert.equal(render(linked), render(value));
    assert.doesNotMatch(render(linked), /\x1b\]8|Files:/);
  }
});

test('wait prompt links come only from path metadata, never model fields or prompt text', () => {
  const untrusted = '/untrusted/not-the-run/prompt.txt';
  const value = waitResponse([entry({ promptPath: untrusted })]);
  for (const row of [
    undefined,
    { ...requestedRows[0], prompt: untrusted },
    { ...requestedRows[0], promptPath, prompt: untrusted },
  ]) {
    const snapshot = { ...value, details: { waitPreview: row ? [row] : [] } };
    const raw = tool
      .renderResult(snapshot, { expanded: true, isPartial: false }, theme, context(waitArgs))
      .render(120)
      .join('\n');
    const promptLinks = [...raw.matchAll(fileLinkPattern)].filter((match) => match[2] === 'prompt');
    assert.deepEqual(
      promptLinks.map((match) => match[1]),
      row?.promptPath ? [pathToFileURL(promptPath).href] : [],
    );
    assert.ok(!raw.includes(pathToFileURL(untrusted).href));
  }
});

test.each([true, false])(
  'wait uses three inline links before preview without wrapping (partial: %s)',
  (isPartial) => {
    const row = {
      ...requestedRows[0],
      ...fileMetadata.logs,
      promptPath,
      agent: 'a'.repeat(40),
      prompt: 'PREVIEW_SENTINEL',
    };
    const value = isPartial
      ? waitPreviewResponse([row])
      : { ...waitResponse([entry({ result: 'TAIL_SENTINEL' })]), details: { waitPreview: [row] } };
    const component = tool.renderResult(
      value,
      { expanded: true, isPartial },
      theme,
      context(waitArgs, { isPartial }),
    );
    const baseline = tool.renderResult(
      { ...value, details: undefined },
      { expanded: true, isPartial },
      theme,
      context(waitArgs, { isPartial }),
    );
    for (const width of [...Array.from({ length: 81 }, (_, i) => i), 120]) {
      lines(component, width);
      const rendered = component.render(width);
      if (!width) {
        assert.equal(rendered.length, 0);
        continue;
      }
      assert.equal(rendered.length, isPartial ? 1 : baseline.render(width).length);
      const raw = rendered.join('\n');
      const links = [...raw.matchAll(fileLinkPattern)];
      assert.deepEqual(
        links.map((match) => match[2]),
        ['prompt', 'stdout', 'stderr'].slice(0, links.length),
      );
      for (const [, url, label] of links) assert.equal(url, pathToFileURL(filePaths[label]).href);
      assert.doesNotMatch(raw.replace(fileLinkPattern, ''), /\x1b\]8|\x1b\[(?:4|24)m/);
      if (width >= 80) {
        assert.equal(links.length, 3);
        assert.ok(stripVTControlCharacters(raw).includes('a'.repeat(40)), 'No new fixed name cap');
      }
    }
    const shorterRow = { ...row, agent: 'reviewer' };
    const shorter = isPartial
      ? waitPreviewResponse([shorterRow])
      : { ...value, details: { waitPreview: [shorterRow] } };
    const text = result(shorter, { args: waitArgs, isPartial, expanded: true });
    assert.match(
      text,
      new RegExp(`prompt  stdout  stderr  ${isPartial ? 'PREVIEW_SENTINEL' : 'TAIL_SENTINEL'}`),
    );
    assert.equal(
      result(value, { args: waitArgs, isPartial }),
      result({ ...value, details: undefined }, { args: waitArgs, isPartial }),
    );
  },
);

test.each([40, 80, 120])('Unicode, multiline and control text fit %i visible columns', (width) => {
  const task = `Review 界面 👩‍💻 e\u0301\n\tTASK_VISIBLE ${'界👩‍💻 '.repeat(80)}\r\u0007END`;
  call({ ...runArgs, prompt: task }, {}, width);
  const output = `OUTPUT_VISIBLE 界面 👩‍💻 e\u0301\n${'界👩‍💻 '.repeat(80)}\r\u0007\u001b[2JTAIL`;
  const value = runResponse({ result: output });
  assert.match(result(value, { width }), /OUTPUT_VISIBLE/);
  assert.match(result(value, { width, expanded: true }), /OUTPUT_VISIBLE/);
  result({ content: [{ type: 'text', text: output }] }, { width });
});
