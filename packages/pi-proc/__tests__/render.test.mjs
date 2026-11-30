import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { stripVTControlCharacters } from 'node:util';
import { test } from 'vitest';
import piProc from '../extensions/proc/index.ts';

// Use the host's terminal-width implementation, not JavaScript string length.
const hostRequire = createRequire(
  realpathSync(
    new URL('../node_modules/@earendil-works/pi-coding-agent/package.json', import.meta.url),
  ),
);
const { visibleWidth } = await import(hostRequire.resolve('@earendil-works/pi-tui'));

let tool;
piProc({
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

test.each([{}, { action: 'run' }, { action: 'wait' }, { action: 'run', prompt: 'partial' }])(
  'streaming partial arguments are safe: %j',
  (args) => {
    const text = call(args, { argsComplete: false, executionStarted: false });
    assert.ok(text.trim());
    noSuccess(text);
    assert.doesNotMatch(text, /undefined|null|NaN/);
  },
);

test.each([
  [runArgs, /running/i],
  [{ action: 'wait', runIds: [runId] }, /waiting/i],
])('call activity uses native execution context: %j', (args, marker) => {
  assert.match(call(args, { executionStarted: true, isPartial: true }), marker);
  assert.doesNotMatch(call(args, { executionStarted: false, isPartial: true }), marker);
  assert.doesNotMatch(call(args, { executionStarted: true, isPartial: false }), marker);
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
    if (exitCode === 0) assert.match(expanded, /Exit code: 0/);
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
  assert.doesNotMatch(first, /✓|Completed|exit\s+\d/);
  // A restored row needs only content and native context, not process state or session_start.
  assert.equal(result(snapshot, options), first);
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

test('expansion preserves full identifiers, statuses, returned tails, notices and artifact paths', () => {
  const completed = entry({ result: '[truncated; see log]\nOUT_FIRST\nOUT_LAST' });
  const failed = entry({
    runId: '87654321-4321-4765-89ab-abcdef012345',
    sessionId: 'fedcba98-7654-4321-89ab-fedcba987654',
    status: 'failed',
    exitCode: 31,
    result: 'FAILED_OUT_FIRST\nFAILED_OUT_LAST',
    error: '[truncated; see log]\nERR_FIRST\nERR_LAST',
    logPath: '/nonexistent/failed/stdout.log',
  });
  const running = { runId: 'running-full-id', sessionId: 'running-session-id', status: 'running' };
  const value = waitResponse([completed, failed, running], true);
  const args = { action: 'wait', runIds: [completed.runId, failed.runId, running.runId] };
  const expanded = result(value, { args, expanded: true });
  for (const run of [completed, failed, running]) {
    for (const field of ['runId', 'sessionId', 'status', 'result', 'error', 'logPath']) {
      if (typeof run[field] === 'string') {
        for (const line of run[field].split('\n')) assert.ok(expanded.includes(line), line);
      }
    }
  }
  assert.match(expanded, /exit(?: code)?\s*[:=]?\s*31\b/i);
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

test.each([40, 80, 120])('Unicode, multiline and control text fit %i visible columns', (width) => {
  const task = `Review 界面 👩‍💻 e\u0301\n\tTASK_VISIBLE ${'界👩‍💻 '.repeat(80)}\r\u0007END`;
  call({ ...runArgs, prompt: task }, {}, width);
  const output = `OUTPUT_VISIBLE 界面 👩‍💻 e\u0301\n${'界👩‍💻 '.repeat(80)}\r\u0007\u001b[2JTAIL`;
  const value = runResponse({ result: output });
  assert.match(result(value, { width }), /OUTPUT_VISIBLE/);
  assert.match(result(value, { width, expanded: true }), /OUTPUT_VISIBLE/);
  result({ content: [{ type: 'text', text: output }] }, { width });
});
