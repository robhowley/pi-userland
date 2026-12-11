import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { test, vi } from 'vitest';

// Pure rendering tests should not query an inherited managed worker's ledger.
vi.stubEnv('PI_PROC_MANAGED_RUN', undefined);
const { default: piProc } = await import('../extensions/proc/index.ts');
vi.unstubAllEnvs();

const hostPackage = realpathSync(
  new URL('../node_modules/@earendil-works/pi-coding-agent/package.json', import.meta.url),
);
const hostRequire = createRequire(hostPackage);
const { truncateToWidth, visibleWidth } = await import(
  hostRequire.resolve('@earendil-works/pi-tui')
);
const hostEntry = new URL('./dist/index.js', pathToFileURL(hostPackage));
const { CustomMessageComponent } = await import(
  new URL('./modes/interactive/components/custom-message.js', hostEntry).href
);
const { initTheme } = await import(new URL('./modes/interactive/theme/theme.js', hostEntry).href);

const renderers = new Map();
piProc({
  on() {}, // No session_start, process execution, or artifact setup.
  registerCommand() {},
  registerTool() {},
  registerMessageRenderer(type, callback) {
    assert.ok(!renderers.has(type), 'Register each custom type once');
    renderers.set(type, callback);
  },
});
const theme = {
  fg: (_color, text) => text,
  bg: () => assert.fail('Completion components must not paint a background'),
  bold: (text) => text,
  italic: (text) => text,
  underline: (text) => text,
  strikethrough: (text) => text,
};
const runId = '12345678-1234-4567-89ab-123456789abc';
const entry = (overrides = {}) => ({
  runId,
  status: 'completed',
  summary: 'Inspection complete.',
  exitCode: 0,
  logPath: `/nonexistent/pi-proc/${runId}/stdout.log`,
  ...overrides,
});
const message = (runs = [entry()]) => ({
  role: 'custom',
  customType: 'pi-proc-completion',
  display: true,
  timestamp: 0,
  content: `Pi process completion:\n${JSON.stringify({ runs })}\nUse pi_process wait for full results.`,
  details: { runs },
});
function renderer() {
  const callback = renderers.get('pi-proc-completion');
  assert.equal(typeof callback, 'function', 'Register the native pi-proc-completion renderer');
  return callback;
}
function lines(component, width) {
  assert.equal(
    typeof component?.render,
    'function',
    'Return a native Pi component, not host fallback',
  );
  assert.equal(typeof component.invalidate, 'function');
  const output = component.render(width);
  assert.ok(Array.isArray(output));
  for (const line of output) {
    assert.equal(typeof line, 'string');
    assert.ok(visibleWidth(line) <= width, `Line exceeds ${width} visible columns`);
    assert.doesNotMatch(line, /\x1b\[2J/, 'Do not emit terminal control commands');
    assert.doesNotMatch(stripVTControlCharacters(line), /[\x00-\x08\x0b-\x1f\x7f]/);
  }
  return output.map(stripVTControlCharacters);
}
function render(
  value = message(),
  { expanded = false, outputPad = 0, width = 120, activeTheme = theme } = {},
) {
  // Pi 1.2.0 MessageRenderOptions, deliberately no newer keyHint/keyText helpers.
  return lines(renderer()(value, { expanded, outputPad }, activeTheme), width);
}
const noSuccess = (text) => assert.doesNotMatch(text, /✓|Completed|\bcompleted\b/);

test('registers a renderer that renders restored messages without live state and preserves machine data', () => {
  const restored = JSON.parse(JSON.stringify(message()));
  const before = structuredClone(restored);
  const first = render(restored);
  assert.deepEqual(render(restored), first);
  render(restored, { expanded: true });
  assert.deepEqual(restored, before, 'Rendering must not alter model-facing content or details');
  assert.deepEqual(JSON.parse(restored.content.split('\n')[1]), restored.details);
  assert.match(restored.content, /Use pi_process wait for full results/);
});

test('single success has a short-ID header and one indented summary, not the internal message', () => {
  const output = render();
  assert.equal(output.length, 2);
  assert.match(output[0], /^│ ✓ Completed · pi_process · 12345678\s*$/);
  assert.match(output[1], /^│   Inspection complete\.\s*$/);
  assert.doesNotMatch(
    output.join('\n'),
    /pi-proc-completion|"runs"|"summary"|Pi process completion|Use pi_process wait/,
  );
  assert.ok(!output.join('\n').includes(runId));
});

for (const status of ['completed', 'failed']) {
  for (const exitCode of status === 'completed' ? [0, null, undefined] : [31, null, undefined]) {
    test(`${status} uses supplied status and only known numeric exits (${exitCode})`, () => {
      const run = entry({ status, exitCode, summary: 'Worker finished.' });
      if (exitCode === undefined) delete run.exitCode;
      const value = message([run]);
      const collapsed = render(value).join('\n');
      assert.match(collapsed, status === 'completed' ? /✓ Completed/ : /✕ Failed/);
      assert.match(collapsed, /Worker finished\./);
      if (status === 'failed') assert.doesNotMatch(collapsed, /✓|Completed/);
      const expanded = render(value, { expanded: true }).join('\n');
      if (typeof exitCode === 'number') {
        assert.match(expanded, new RegExp(`exit(?: code)?\\s*[:=]?\\s*${exitCode}\\b`, 'i'));
        if (status === 'failed') assert.match(collapsed, /exit(?: code)?\s*[:=]?\s*31\b/i);
      } else {
        for (const text of [collapsed, expanded])
          assert.doesNotMatch(text, /exit(?: code)?\s*[:=]?\s*(?:\d|null|undefined)/i);
      }
    });
  }
}

const batch = (statuses) =>
  statuses.map((status, index) =>
    entry({
      runId: `${String(index + 1).padStart(8, '0')}-1234-4567-89ab-123456789abc`,
      status,
      exitCode: status === 'failed' ? 31 : 0,
      summary: `Summary ${index + 1}`,
    }),
  );

test.each([
  ['completed', 'completed', 'completed'],
  ['completed', 'failed', 'completed'],
  ['completed', 'failed', 'failed', 'completed', 'failed', 'failed'],
])(
  'batch counts every run, sorts failures stably, caps rows without mutating input (%j)',
  (...statuses) => {
    const runs = batch(statuses);
    const value = message(runs);
    const before = structuredClone(value);
    const output = render(value);
    const failures = runs.filter((run) => run.status === 'failed');
    const successes = runs.filter((run) => run.status === 'completed');
    assert.match(output[0], /pi_process/);
    assert.match(output[0], new RegExp(`${successes.length} completed`));
    if (failures.length) {
      assert.match(output[0], new RegExp(`${failures.length} failed`));
      assert.doesNotMatch(output[0], /✓/, 'Mixed batch header must not imply overall success');
    }
    const rows = output.filter((line) => /^│\s+[✓✕]/.test(line));
    assert.equal(rows.length, Math.min(3, runs.length));
    const ordered = [...failures, ...successes];
    rows.forEach((row, index) => {
      assert.ok(row.includes(ordered[index].runId.slice(0, 8)));
      assert.match(row, ordered[index].status === 'failed' ? /✕/ : /✓/);
      assert.match(row, /Summary/);
    });
    if (runs.length > 3) assert.match(output.join('\n'), new RegExp(`\\+${runs.length - 3} more`));
    else assert.doesNotMatch(output.join('\n'), /\+\d+ more/);
    const expanded = render(value, { expanded: true }).join('\n');
    for (const run of runs) assert.ok(expanded.includes(run.runId));
    assert.deepEqual(value, before);
  },
);

test('every card row has a muted rule and text, with semantic color only on status icons', () => {
  const colors = { muted: '90', success: '32', error: '31' };
  const activeTheme = {
    ...theme,
    fg: (color, text) => {
      assert.ok(color in colors, `Unexpected completion color: ${color}`);
      return `\x1b[${colors[color]}m${text}\x1b[39m`;
    },
  };
  const values = [
    message(),
    message([entry({ status: 'failed', exitCode: 23 })]),
    message(batch(['completed', 'failed', 'completed', 'failed', 'completed'])),
    { ...message(), details: undefined, content: 'Fallback text '.repeat(30) },
  ];
  for (const value of values) {
    for (const expanded of [false, true]) {
      const component = renderer()(value, { expanded, outputPad: 3 }, activeTheme);
      const output = lines(component, 40);
      assert.ok(output.every((line) => line.startsWith('   │ ')));
      for (const line of component.render(40)) {
        assert.ok(line.includes(activeTheme.fg('muted', '│ ')), 'Mute the visible gutter');
        let color;
        for (const token of line.matchAll(/\x1b\[([\d;]+)m|([^\x1b]+)/g)) {
          if (token[1]) color = token[1];
          else if (token[2].trim()) {
            const text = token[2].trim();
            assert.equal(
              color,
              text === '✓' ? '32' : text === '✕' ? '31' : '90',
              JSON.stringify({ text, expanded, line }),
            );
          }
        }
      }
    }
  }
});

test('expansion retains all supplied summary text, full IDs, status, numeric exits and log paths', () => {
  const summary = `SUMMARY_START ${'available text '.repeat(80)} SUMMARY_END\nSECOND_LINE`;
  const runs = [
    entry({ summary }),
    entry({
      runId: '87654321-4321-4765-89ab-abcdef012345',
      status: 'failed',
      exitCode: 23,
      summary: 'Provider failed.',
      logPath: '/nonexistent/failed/stdout.log',
    }),
  ];
  const value = message(runs);
  const expanded = render(value, { expanded: true }).join('\n');
  for (const run of runs) {
    for (const token of [run.runId, run.logPath, run.status])
      assert.ok(expanded.toLowerCase().includes(token.toLowerCase()), token);
  }
  // Wrapping may insert newlines; it must not silently apply the sender's 300-character cap again.
  const normalized = expanded.replace(/│ /g, '').replace(/\s+/g, ' ');
  assert.ok(normalized.includes(summary.replace(/\s+/g, ' ')));
  assert.match(expanded, /exit(?: code)?\s*[:=]?\s*23\b/i);
  assert.doesNotMatch(render(value).join('\n'), /SUMMARY_END|SECOND_LINE|\/nonexistent\//);
  const narrow = render(value, { expanded: true, width: 40, outputPad: 3 });
  assert.ok(narrow.every((line) => line.startsWith('   │ ')));
  const unwrapped = narrow.join('').replace(/│ /g, '').replace(/\s+/g, '');
  for (const run of runs)
    for (const supplied of [run.runId, run.summary, run.logPath])
      assert.ok(unwrapped.includes(supplied.replace(/\s+/g, '')), supplied);
});

test.each([
  undefined,
  null,
  {},
  { runs: [] },
  { runs: 'wrong' },
  { runs: [null] },
  { runs: [entry({ status: 'running' })] },
  { runs: [entry({ summary: 42 })] },
  { runs: [entry({ runId: '' })] },
  { runs: [entry({ status: 'completed', exitCode: 23 })] },
  { runs: [entry(), null] },
])('missing or invalid details fall back without fabricating success (%j)', (details) => {
  const value = { ...message(), details, content: 'AVAILABLE_FALLBACK' };
  for (const expanded of [false, true]) {
    const text = render(value, { expanded }).join('\n');
    noSuccess(text);
    assert.match(text, /AVAILABLE_FALLBACK/);
  }
});

test.each(['string', 'blocks'])(
  'fallback uses available %s content, clipped collapsed and complete expanded',
  (kind) => {
    const first = `FALLBACK_START ${'available raw text '.repeat(100)} FALLBACK_END`;
    const second = 'SECOND_TEXT_BLOCK';
    const content =
      kind === 'string'
        ? `${first}\n${second}`
        : [
            { type: 'text', text: first },
            { type: 'image', data: '', mimeType: 'image/png' },
            { type: 'text', text: second },
          ];
    const value = { ...message(), details: undefined, content };
    const collapsed = render(value, { width: 80 }).join('\n');
    noSuccess(collapsed);
    assert.match(collapsed, /FALLBACK_START/);
    assert.ok(collapsed.length < 500);
    assert.doesNotMatch(collapsed, /FALLBACK_END/);
    const expanded = render(value, { expanded: true }).join('\n');
    noSuccess(expanded);
    for (const token of ['FALLBACK_START', 'FALLBACK_END', second])
      assert.ok(expanded.includes(token));
  },
);

test.each(['', []])('empty available content is safe and has no success label (%j)', (content) => {
  const value = { ...message(), details: undefined, content };
  for (const expanded of [false, true]) {
    const text = render(value, { expanded }).join('\n');
    noSuccess(text);
    assert.ok(text.length < 500);
    assert.doesNotMatch(text, /undefined|null|NaN/);
  }
});

for (const width of [40, 80, 120]) {
  for (const outputPad of [0, 3]) {
    test(`clips Unicode/control/multiline content at ${width} columns with outputPad ${outputPad}`, () => {
      const summary = `VISIBLE 界面 👩‍💻 e\u0301\n\t${'界👩‍💻 '.repeat(80)}\r\u0007\u001b[2JHIDDEN_TAIL`;
      const value = message([entry({ summary })]);
      const collapsed = render(value, { width, outputPad });
      assert.equal(
        collapsed.length,
        2,
        'Collapsed summaries clip, not wrap or grow with input lines',
      );
      assert.match(collapsed[1], /VISIBLE/);
      assert.doesNotMatch(collapsed.join('\n'), /HIDDEN_TAIL/);
      assert.ok(collapsed[0].startsWith(`${' '.repeat(outputPad)}│ ✓`));
      assert.ok(collapsed[1].startsWith(`${' '.repeat(outputPad)}│   `));
      for (const line of collapsed) {
        assert.ok(line.endsWith(' '.repeat(outputPad)), 'Include right-side padding');
        assert.ok(
          visibleWidth(line.trimEnd()) <= width - outputPad,
          'Keep content outside right-side padding',
        );
      }
      render(value, { width, outputPad, expanded: true });
      render({ ...value, details: undefined, content: summary }, { width, outputPad });
    });
  }
}

test.each([40, 80, 120])('batch rendering stays bounded and repeatable at %i columns', (width) => {
  const runs = batch(['completed', 'failed', 'completed', 'failed', 'completed']);
  for (const run of runs) run.summary = `VISIBLE 界面 👩‍💻 ${'long summary '.repeat(30)}\x1b[2J`;
  const component = renderer()(message(runs), { expanded: false, outputPad: 3 }, theme);
  const first = lines(component, width);
  assert.equal(first.length, 5, 'One header, three rows, one omitted-count hint');
  assert.equal(
    first[0].trim(),
    '│ ' +
      stripVTControlCharacters(truncateToWidth('pi_process · 3 completed · 2 failed', width - 8)),
  );
  assert.match(first[1], /✕ 00000002/);
  assert.match(first[2], /✕ 00000004/);
  assert.match(first.at(-1), /\+2 more/);
  for (const line of first) {
    assert.ok(line.startsWith('   │ '));
    assert.ok(line.endsWith('   '));
    assert.ok(visibleWidth(line.trimEnd()) <= width - 3);
  }
  assert.deepEqual(lines(component, width), first);
  component.invalidate();
  assert.deepEqual(lines(component, width), first);
});

test('very narrow cards omit the rule when it would leave no content column', () => {
  const values = [
    message(),
    message(batch(['completed', 'failed'])),
    { ...message(), details: undefined, content: '界 👩‍💻 e\u0301 fallback' },
  ];
  for (const width of [0, 1, 2, 3, 4, 5, 8]) {
    for (const outputPad of [0, 3]) {
      for (const expanded of [false, true]) {
        for (const value of values) {
          const output = render(value, { width, outputPad, expanded });
          if (width === 0) assert.deepEqual(output, []);
          else if (width <= 2 || (outputPad === 3 && width <= 8))
            assert.ok(output.every((line) => !line.includes('│')));
          else assert.ok(output.every((line) => line.startsWith('│ ')));
        }
      }
    }
  }
});

test('real Pi 1.2.0 host uses the component instead of its purple box, and forwards expansion/padding', () => {
  initTheme('dark', false);
  const callback = renderer();
  const seen = [];
  const value = JSON.parse(JSON.stringify(message()));
  const host = new CustomMessageComponent(
    value,
    (message, options, theme) => {
      seen.push({ ...options });
      return callback(message, options, theme);
    },
    undefined,
    3,
  );
  const collapsed = lines(host, 80).join('\n');
  assert.match(collapsed, /✓ Completed/);
  assert.doesNotMatch(collapsed, /\[pi-proc-completion\]|"runs"|Pi process completion/);
  const raw = host.render(80).join('\n');
  assert.doesNotMatch(raw, /\x1b\[(?:48;|4[0-7]m|10[0-7]m)/, 'No painted background');
  assert.deepEqual(seen.at(-1), { expanded: false, outputPad: 3 });
  host.setExpanded(true);
  assert.ok(lines(host, 120).join('\n').includes(runId));
  assert.deepEqual(seen.at(-1), { expanded: true, outputPad: 3 });
  host.setOutputPad(0);
  lines(host, 40);
  assert.deepEqual(seen.at(-1), { expanded: true, outputPad: 0 });
});
