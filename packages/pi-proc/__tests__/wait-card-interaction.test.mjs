import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, test, vi } from 'vitest';
import { openTestLedger, seedRun } from './ledger-fixture.mjs';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-wait-interaction-'));
const home = join(root, 'state');
const ledgerDir = join(home, 'ledger');
vi.stubEnv('PI_PROC_HOME', home);
vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'profile'));
const { default: piProc } = await import('../extensions/proc/index.ts');

// Resolve the native component and its TUI from the same host, including on the 1.2.0 floor.
const hostPackage = realpathSync(
  new URL('../node_modules/@earendil-works/pi-coding-agent/package.json', import.meta.url),
);
const hostRequire = createRequire(hostPackage);
const hostModule = (path) => import(new URL(path, pathToFileURL(hostPackage)).href);
const { ToolExecutionComponent } = await hostModule(
  './dist/modes/interactive/components/tool-execution.js',
);
const { CustomEditor } = await hostModule('./dist/modes/interactive/components/custom-editor.js');
const { KeybindingsManager } = await hostModule('./dist/core/keybindings.js');
const { getEditorTheme, initTheme } = await hostModule('./dist/modes/interactive/theme/theme.js');
const { visibleWidth } = await import(hostRequire.resolve('@earendil-works/pi-tui'));
initTheme('dark', false);

(await openTestLedger(ledgerDir)).close();
const hooks = new Map();
let tool;
piProc({
  registerCommand() {},
  registerMessageRenderer() {},
  on: (event, handler) => hooks.set(event, handler),
  registerTool: (value) => (tool = value),
});
const ctx = { cwd: root, hasUI: false };
const ui = { requestRender() {} };

afterAll(async () => {
  await hooks.get('session_shutdown')({}, ctx);
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function seed(prompt, { completed = false } = {}) {
  const runId = randomUUID();
  const dir = join(ledgerDir, 'runs', runId);
  mkdirSync(dir, { recursive: true });
  seedRun(ledgerDir, {
    runId,
    sessionId: randomUUID(),
    cwd: root,
    mode: 'detached',
    status: 'starting',
    startedAt: new Date().toISOString(),
  });
  if (prompt !== undefined) writeFileSync(join(dir, 'prompt.txt'), prompt);
  if (completed) writeFileSync(join(dir, 'exit'), '0');
  return { runId, dir, promptPath: prompt === undefined ? undefined : join(dir, 'prompt.txt') };
}

function render(host, width = 240) {
  return host.render(width).map((line) => {
    assert.ok(visibleWidth(line) <= width, `Native card exceeds ${width} terminal columns`);
    assert.doesNotMatch(line, /\x1b\[2J/, 'Prompt must not inject terminal commands');
    const plain = stripVTControlCharacters(line);
    assert.doesNotMatch(plain, /[\x00-\x08\x0b-\x1f\x7f]|\ufffd/);
    return plain.trimEnd();
  });
}

function clickHeader(host, width = 240) {
  const lines = render(host, width);
  const y = lines.findIndex((line) => line.includes('pi_process'));
  assert.ok(y >= 0, 'Click the rendered call header, not a private child component');
  return host.handleMouse({
    type: 'click',
    button: 'left',
    x: 2,
    y,
    width,
    height: lines.length,
    modifiers: { shift: false, alt: false, ctrl: false },
  });
}

async function blockingWait(runs, check) {
  const args = { action: 'wait', runIds: runs.map((run) => run.runId) };
  const host = new ToolExecutionComponent('pi_process', randomUUID(), args, {}, tool, ui, root);
  host.setArgsComplete();
  host.markExecutionStarted();
  const collapsed = render(host);
  const controller = new AbortController();
  const updates = [];
  let settled = false;
  // Exercise the registered public tool. Never manufacture or inspect private preview details.
  const waiting = tool
    .execute(
      randomUUID(),
      args,
      controller.signal,
      (partial) => {
        updates.push(partial);
        host.updateResult(partial, true);
      },
      ctx,
    )
    .then((result) => {
      settled = true;
      return result;
    });
  try {
    await vi.waitFor(
      () => assert.equal(updates.length, 1, 'Blocking wait publishes one initial partial'),
      {
        timeout: 500,
        interval: 5,
      },
    );
    assert.equal(settled, false, 'Interact before the wait settles');
    assert.deepEqual(updates[0].content, [], 'Preview stays out of model-facing content');
    assert.deepEqual(render(host), collapsed, 'Partial adds no collapsed lines or placeholders');
    assert.deepEqual(
      collapsed.filter((line) => line.trim()).map((line) => line.trim()),
      [`pi_process · wait · ${runs.length} runs · indefinite wait · Waiting…`],
    );
    assert.doesNotMatch(collapsed.join('\n'), /Partial result|Requested runs:|stdout|stderr/);
    await check({ host, collapsed, waiting, updates, isSettled: () => settled });
  } finally {
    controller.abort();
    await waiting;
  }
}

function assertRequested(host, runs, width = 240) {
  const lines = render(host, width);
  const text = lines.join('\n');
  assert.doesNotMatch(text, /Requested runs:|runId\s*:|session\s*:|exitCode\s*:|error\s*:/);
  assert.deepEqual(
    lines
      .filter((line) => /^\s*[◷✓✕]\s+\S+\s+(?:\d{2}:\d{2}|--:--)/u.test(line))
      .map((line) => line.match(/[◷✓✕]\s+(\S+)/u)[1]),
    runs.map((run) => `${run.runId.slice(0, 8)}...`),
    'Active-first stable order and duplicates survive native expansion',
  );
  const rawRows = host
    .render(width)
    .filter((line) =>
      /^\s*[◷✓✕]\s+\S+\s+(?:\d{2}:\d{2}|--:--)/u.test(stripVTControlCharacters(line)),
    );
  assert.equal(rawRows.length, runs.length, 'Every requested run stays on one inline row');
  const linkPattern =
    /\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)\x1b\[4m(prompt|stdout|stderr)\x1b\[24m\x1b\]8;;(?:\x07|\x1b\\)/g;
  for (const [index, run] of runs.entries()) {
    const expected = {
      ...(run.promptPath ? { prompt: run.promptPath } : {}),
      stdout: join(run.dir, 'stdout.log'),
      stderr: join(run.dir, 'stderr.log'),
    };
    const links = [...rawRows[index].matchAll(linkPattern)];
    assert.deepEqual(
      links.map((match) => [match[2], match[1]]),
      Object.entries(expected).map(([label, path]) => [label, pathToFileURL(path).href]),
      'Each inline row has exact standalone underlined file links in order',
    );
    assert.doesNotMatch(rawRows[index].replace(linkPattern, ''), /\x1b\]8|\x1b\[(?:4|24)m/);
    assert.ok(!text.includes(run.runId), 'No full run ID');
    for (const label of ['stdout', 'stderr']) {
      assert.ok(!text.includes(join(run.dir, `${label}.log`)), 'No plain absolute path');
      assert.ok(
        host
          .render(width)
          .join('\n')
          .includes(pathToFileURL(join(run.dir, `${label}.log`)).href),
        'Log target stays clickable',
      );
    }
  }
  assert.doesNotMatch(text, /Partial result|Pending runs:/);
  return lines;
}

test('initial public wait partial unlocks native header clicks; settlement replaces requested rows', async () => {
  const runs = [seed('Inspect the first file'), seed('Check the second file')];
  await blockingWait(runs, async ({ host, collapsed, waiting, updates, isSettled }) => {
    assert.equal(clickHeader(host)?.handled, true);
    const expanded = assertRequested(host, runs);
    assert.equal(
      expanded.find((line) => line.includes('pi_process')),
      collapsed.find((line) => line.includes('pi_process')),
    );
    assert.match(
      expanded.join('\n'),
      /◷\s+\S+\s+00:0\d\s+prompt\s+stdout\s+stderr\s+Inspect the first file/,
    );
    assert.match(
      expanded.join('\n'),
      /◷\s+\S+\s+00:0\d\s+prompt\s+stdout\s+stderr\s+Check the second file/,
    );
    const firstRow = expanded.findIndex((line) => /^\s*◷/u.test(line));
    assert.match(expanded[firstRow + 1], /^\s*◷/u, 'Compact rows remain adjacent');
    assert.equal(isSettled(), false);
    assert.equal(clickHeader(host)?.handled, true);
    assert.deepEqual(
      render(host),
      collapsed,
      'Second header click restores the original collapsed card',
    );
    assert.equal(clickHeader(host)?.handled, true);

    writeFileSync(join(runs[0].dir, 'stdout.log'), 'First output tail');
    writeFileSync(join(runs[0].dir, 'exit'), '0');
    await vi.waitFor(() => {
      assert.ok(updates.length > 1, 'Observed terminal transition refreshes the native card');
      const live = assertRequested(host, [runs[1], runs[0]]).join('\n');
      assert.match(live, /✓\s+\S+\s+\d{2}:\d{2}\s+prompt\s+stdout\s+stderr\s+First output tail/);
      assert.doesNotMatch(live, /Inspect the first file/);
      assert.match(
        live,
        /◷\s+\S+\s+\d{2}:\d{2}\s+prompt\s+stdout\s+stderr\s+Check the second file/,
      );
    });
    assert.equal(isSettled(), false);
    assert.equal(clickHeader(host)?.handled, true);
    assert.deepEqual(render(host), collapsed, 'Live updates leave the collapsed header unchanged');
    assert.equal(clickHeader(host)?.handled, true);
    writeFileSync(join(runs[1].dir, 'stdout.log'), 'Second output tail');
    writeFileSync(join(runs[1].dir, 'exit'), '0');
    const final = await waiting;
    assert.notEqual(final.isError, true);
    assert.ok(final.details?.waitPreview, 'Settlement retains UI snapshots, not model content');
    const output = JSON.parse(final.content[0].text);
    assert.equal(output.timedOut, false);
    assert.deepEqual(
      output.runs.map((run) => run.runId),
      runs.map((run) => run.runId),
    );
    assert.ok(output.runs.every((run) => run.status === 'completed' && run.exitCode === 0));
    assert.ok(
      updates.every((update) => update.content.length === 0),
      'Live updates stay UI-only',
    );
    host.updateResult(final, false);
    const settled = assertRequested(host, runs).join('\n');
    assert.doesNotMatch(
      settled,
      /Inspect the first file|Check the second file|Partial result|Output:/,
    );
    assert.match(settled, /✓\s+\S+\s+\d{2}:\d{2}\s+prompt\s+stdout\s+stderr\s+First output tail/);
    assert.match(settled, /✓\s+\S+\s+\d{2}:\d{2}\s+prompt\s+stdout\s+stderr\s+Second output tail/);
    assert.match(settled, /completed/i);
    for (const run of runs)
      assert.ok(!settled.includes(run.runId), 'Expanded final has no full IDs');
  });
});

test('native settled timeout cards retain failure diagnostics and render old history without metadata', async () => {
  const failed = seed('NEVER_SHOW_PROMPT');
  const pending = seed('Pending task');
  writeFileSync(join(failed.dir, 'stdout.log'), ' \n');
  writeFileSync(join(failed.dir, 'stderr.log'), 'Failure detail\nDIAGNOSTIC_LAST');
  writeFileSync(join(failed.dir, 'exit'), '31');
  const runs = [failed, pending, failed];
  const args = { action: 'wait', runIds: runs.map((run) => run.runId), timeoutMs: 0 };
  const response = await tool.execute(randomUUID(), args, undefined, undefined, ctx);
  assert.notEqual(response.isError, true);
  const json = response.content[0].text;
  const output = JSON.parse(json);
  assert.equal(output.timedOut, true);
  assert.equal(output.runs[0].exitCode, 31);
  assert.equal(output.runs[0].error, 'Failure detail\nDIAGNOSTIC_LAST');
  const host = new ToolExecutionComponent('pi_process', randomUUID(), args, {}, tool, ui, root);
  host.setArgsComplete();
  host.setExpanded(true);
  host.updateResult(response, false);
  const settled = assertRequested(host, [pending, failed, failed]).join('\n');
  assert.match(settled, /0 completed · 2 failed · 1 running/);
  assert.match(settled, /exit 31/);
  assert.match(settled, /Failure detail/);
  assert.match(settled, /DIAGNOSTIC_LAST/);
  assert.doesNotMatch(settled, /NEVER_SHOW_PROMPT|Output:/);
  for (const details of [undefined, null, { waitPreview: [null] }]) {
    host.updateResult({ ...response, details }, false);
    const restored = render(host).join('\n');
    assert.match(restored, /✕\s+\S+\s+--:--\s+stdout\s+Failure detail DIAGNOSTIC_LAST/);
    assert.match(restored, /✕ Failed.*exit 31/);
    assert.doesNotMatch(restored, /stderr|NaN|undefined|Output:/);
    for (const width of [12, 24, 40, 80]) {
      const narrow = render(host, width);
      const joined = narrow.join('\n');
      assert.doesNotMatch(joined, /Requested runs:|runId\s*:|error\s*:/);
      for (const run of runs) assert.ok(!joined.includes(run.runId));
    }
  }
  assert.equal(
    response.content[0].text,
    json,
    'Rendering and restoration do not rewrite result JSON',
  );
});

test('native editor keyboard expansion works while public wait remains pending', async () => {
  const runs = [seed('Keyboard preview'), seed(undefined)];
  await blockingWait(runs, async ({ host, collapsed, isSettled }) => {
    const keybindings = new KeybindingsManager();
    const editor = new CustomEditor(ui, getEditorTheme(), keybindings);
    let expanded = false;
    let actions = 0;
    // Same app action as InteractiveMode: keyboard routes to native setExpanded, not tool-owned state.
    editor.onAction('app.tools.expand', () => {
      actions++;
      host.setExpanded((expanded = !expanded));
    });
    assert.ok(keybindings.matches('\x0f', 'app.tools.expand'), 'Default expansion key is Ctrl+O');
    editor.handleInput('\x0f');
    assert.equal(actions, 1, 'Real native editor dispatches the app action');
    const lines = assertRequested(host, runs);
    assert.equal(
      lines.filter((line) => line.includes('Keyboard preview')).length,
      1,
      'Missing prompt has no placeholder',
    );
    assert.equal(isSettled(), false);
    editor.handleInput('\x0f');
    assert.equal(actions, 2);
    assert.deepEqual(render(host), collapsed);
  });
});

test('native expansion preserves terminal targets, request duplicates and clipped safe previews', async () => {
  const terminal = seed('  界面\n\t\x1b[2Jreview\r\ncode\x07 ' + '👩‍💻 e\u0301 '.repeat(80), {
    completed: true,
  });
  writeFileSync(
    join(terminal.dir, 'stdout.log'),
    '  界面\n\t\x1b[2Jreview\r\ncode\x07 ' + '👩‍💻 e\u0301 '.repeat(80),
  );
  const pending = seed(undefined);
  const runs = [terminal, pending, terminal];
  await blockingWait(runs, async ({ host, isSettled }) => {
    assert.equal(clickHeader(host)?.handled, true);
    const wide = assertRequested(host, [pending, terminal, terminal]);
    const previews = wide.filter((line) => /^\s*✓/u.test(line));
    assert.equal(previews.length, 2);
    assert.equal(previews[0], previews[1]);
    const preview = previews[0].replace(/^.*\d{2}:\d{2}\s+prompt\s+stdout\s+stderr\s+/, '');
    assert.match(preview, /^….*👩‍💻 e\u0301/);
    assert.ok(visibleWidth(preview) <= 80, 'Preview cap includes the ellipsis');
    assert.match(preview, /e\u0301$/);
    assert.ok(
      wide.findIndex((line) => /^\s*◷/u.test(line)) < wide.findIndex((line) => /^\s*✓/u.test(line)),
      'An old terminal record without agent or finishedAt follows the pending target',
    );
    const narrow = render(host, 40);
    const text = narrow.join('\n');
    assert.doesNotMatch(text, /Requested runs:|runId\s*:/);
    for (const run of runs) {
      for (const value of [run.runId, join(run.dir, 'stdout.log'), join(run.dir, 'stderr.log')]) {
        assert.ok(!text.includes(value), `No plain detail field: ${value}`);
      }
    }
    assert.equal(
      narrow.filter((line) => /^\s*✓/u.test(line)).length,
      2,
      'Prompt clips instead of wrapping',
    );
    assert.equal(isSettled(), false);
  });
});
