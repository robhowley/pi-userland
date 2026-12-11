import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, afterEach, test, vi } from 'vitest';
import { visibleWidth } from '@earendil-works/pi-tui';
import { openTestLedger, seedRun, withRunDb } from './ledger-fixture.mjs';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-wait-preview-'));
const home = join(root, 'state # artifacts');
const ledgerDir = join(home, 'ledger');
const runsDir = join(ledgerDir, 'runs');
process.env.PI_PROC_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(root, 'profile');
const { default: piProc } = await import('../extensions/proc/index.ts');
const ledger = await openTestLedger(ledgerDir);
const hooks = new Map();
let tool;
piProc({
  registerCommand() {},
  registerMessageRenderer() {},
  registerTool: (value) => (tool = value),
  on: (event, callback) => hooks.set(event, callback),
  sendMessage() {
    assert.fail('Seeded runs have no notification obligation');
  },
});
const ctx = {
  cwd: root,
  hasUI: false,
  isIdle: () => true,
  sessionManager: { getSessionId: () => 'wait-preview-tests', getBranch: () => [] },
};
await hooks.get('session_start')({}, ctx);
const controllers = [];
const executions = [];
const originals = Object.fromEntries(
  [
    'openSync',
    'readSync',
    'closeSync',
    'fstatSync',
    'readFileSync',
    'statSync',
    'lstatSync',
    'existsSync',
    'watch',
  ].map((name) => [name, fs[name]]),
);
function seed(prompt, status = 'starting', metadata = {}) {
  const runId = randomUUID();
  const dir = join(runsDir, runId);
  mkdirSync(dir);
  const state = {
    runId,
    sessionId: randomUUID(),
    cwd: root,
    mode: 'detached',
    status,
    startedAt: new Date().toISOString(),
    ...(status === 'completed' ? { exitCode: 0 } : {}),
    ...metadata,
  };
  seedRun(ledgerDir, state);
  if (prompt !== undefined) writeFileSync(join(dir, 'prompt.txt'), prompt);
  return {
    runId,
    dir,
    state,
    promptPath: prompt === undefined ? undefined : join(dir, 'prompt.txt'),
  };
}
function execute(runIds, { timeoutMs, signal, onUpdate } = {}) {
  const controller = new AbortController();
  controllers.push(controller);
  const updates = [];
  const execution = tool.execute(
    'wait-preview-test',
    { action: 'wait', runIds, timeoutMs },
    signal ?? controller.signal,
    (update) => {
      updates.push(update);
      onUpdate?.(update);
    },
    ctx,
  );
  executions.push(execution);
  return { execution, updates, controller };
}
function trackArtifacts({ failingOperation, failingPath } = {}) {
  const descriptors = new Map();
  const opened = [];
  const reads = [];
  const closed = [];
  const logs = [];
  const prompts = [];
  const accesses = [];
  const failures = [];
  function failIfTargeted(operation, path) {
    if (operation === failingOperation && path === failingPath) {
      failures.push([operation, path]);
      throw new Error('Optional tail failure');
    }
  }
  for (const name of [
    'openSync',
    'readFileSync',
    'fstatSync',
    'statSync',
    'lstatSync',
    'existsSync',
    'watch',
  ]) {
    vi.spyOn(fs, name).mockImplementation((path, ...args) => {
      accesses.push([name, path]);
      if (typeof path === 'string' && /\/(stdout|stderr)\.log$/.test(path)) logs.push([name, path]);
      if (typeof path === 'string' && path.endsWith('/prompt.txt')) {
        prompts.push([name, path]);
        if (name === 'readFileSync')
          assert.fail('Prompt enrichment must use a bounded descriptor read');
      }
      failIfTargeted(name, descriptors.get(path) ?? path);
      const value = originals[name](path, ...args);
      if (name === 'openSync') {
        descriptors.set(value, path);
        opened.push({ fd: value, path, flags: args[0] });
      }
      return value;
    });
  }
  vi.spyOn(fs, 'readSync').mockImplementation((fd, buffer, offset, length, position) => {
    accesses.push(['readSync', fd]);
    reads.push({ fd, path: descriptors.get(fd), length, position });
    failIfTargeted('readSync', descriptors.get(fd));
    return originals.readSync(fd, buffer, offset, length, position);
  });
  vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
    accesses.push(['closeSync', fd]);
    closed.push({ fd, path: descriptors.get(fd) });
    return originals.closeSync(fd);
  });
  syncBuiltinESMExports();
  return { opened, reads, closed, logs, prompts, accesses, failures };
}
function renderRaw(response, ids, expanded = false, isPartial = true, width = 120) {
  return tool
    .renderResult(
      response,
      { expanded, isPartial },
      { fg: (_color, text) => text },
      { args: { action: 'wait', runIds: ids }, isError: false },
    )
    .render(width)
    .join('\n');
}
function render(...args) {
  return stripVTControlCharacters(renderRaw(...args));
}
function assertLogLinks(text, runs, { complete = false } = {}) {
  const link =
    /\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)\x1b\[4m(prompt|stdout|stderr)\x1b\[24m\x1b\]8;;(?:\x07|\x1b\\)/g;
  const target = (run, label) =>
    pathToFileURL(label === 'prompt' ? run.promptPath : join(run.dir, `${label}.log`)).href;
  const uncolored = text.replace(/\x1b\[(?:31|32|34|39)m/g, '');
  const rows = uncolored
    .split('\n')
    .filter((line) => /^\s*[◷✓✕]\s+\S+\s+(?:\d{2}:\d{2}|--:--)/u.test(line));
  if (complete) assert.equal(rows.length, runs.length);
  for (const row of rows) {
    const links = [...row.matchAll(link)];
    if (complete) assert.ok(links.length >= 2, 'File links survive before preview truncation');
    if (links.length) {
      const run = runs.find(
        (run) =>
          (links[0][2] !== 'prompt' || run.promptPath) && target(run, links[0][2]) === links[0][1],
      );
      assert.ok(run, 'Link points to a requested run');
      const labels = [...(run.promptPath ? ['prompt'] : []), 'stdout', 'stderr'];
      assert.deepEqual(
        links.map((match) => match[2]),
        labels.slice(0, links.length),
      );
      if (complete)
        assert.equal(links.length, labels.length, 'All known files have complete links');
      for (const match of links) {
        assert.equal(
          match[1],
          target(run, match[2]),
          'Exact encoded file destination, with every link belonging to the same run',
        );
        assert.match(match[1], /state%20%23%20artifacts/, 'Space and # are encoded');
      }
      if (complete) {
        const label = /^\s*[◷✓✕]\s+(\S+)\s+/u.exec(stripVTControlCharacters(row))?.[1];
        assert.equal(
          label,
          run.state.agent ?? run.runId.slice(0, 8) + '...',
          'Log links belong to the run identified by this row',
        );
      }
    }
    assert.doesNotMatch(
      row.replace(link, ''),
      /\x1b|\x07|\b(?:p|pr|pro|prom|promp|s|st|std|stdo|stdou|stde|stder)(?:…|\.\.\.|\s*$)/,
      'Tiny rows never leave an OSC fragment or a truncated link label',
    );
  }
  assert.doesNotMatch(
    uncolored.replace(link, ''),
    /\x1b|\x07/,
    'Every OSC opener and closer is complete',
  );
}
const decode = (response) => {
  assert.notEqual(response.isError, true, response.content[0]?.text);
  assert.ok(Array.isArray(response.details?.waitPreview), 'Final wait retains UI-only snapshots');
  return JSON.parse(response.content[0].text);
};
afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.abort();
  await Promise.allSettled(executions.splice(0));
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});
afterAll(async () => {
  await hooks.get('session_shutdown')({}, ctx);
  ledger.close();
  rmSync(root, { recursive: true, force: true });
});

test('live mixed waits retain terminal rows, request multiplicity and bounded artifact reads', async () => {
  const now = Date.now();
  const runs = Array.from({ length: 12 }, (_, index) =>
    seed(
      index === 0 ? '  Review\n\t\x1b[2J界面\x07 code  ' : `Task ${index}`,
      index === 1 ? 'completed' : index === 2 ? 'failed' : 'running',
      {
        ...(index % 2 === 0
          ? {
              agent: [
                'reviewer',
                '',
                'worker2',
                '',
                '界面界面界面',
                '',
                'e\u0301'.repeat(12),
                '',
                '👩‍💻',
                '',
                'worker10',
              ][index],
            }
          : {}),
        ...(index !== 1 && index !== 2 ? { pid: process.pid } : {}),
        startedAt: new Date(now - 65000).toISOString(),
        ...(index === 1 || index === 2
          ? { finishedAt: new Date(now - 47000).toISOString(), exitCode: index === 1 ? 0 : 1 }
          : {}),
      },
    ),
  );
  const ids = [...runs.map((run) => run.runId), runs[0].runId];
  const artifacts = trackArtifacts();
  let settled = false;
  const { execution, updates, controller } = execute(ids);
  execution.then(() => (settled = true));
  await vi.waitFor(() =>
    assert.equal(updates.length, 1, 'Initial partial arrives before blocking'),
  );
  assert.equal(settled, false);
  assert.deepEqual(updates[0].content, [], 'Progress is UI-only');
  const rows = (update) =>
    render(update, ids, true)
      .split('\n')
      .filter((line) => /^\s*[◷✓✕]/u.test(line));
  const initial = rows(updates[0]);
  assert.equal(initial.length, ids.length);
  assert.deepEqual(
    [...renderRaw(updates[0], ids, true).matchAll(/\x1b\[(\d+)m([^\x1b]+)\x1b\[39m/g)].map(
      (match) => [Number(match[1]), match[2]],
    ),
    [...Array(11).fill([34, '\u25F7']), [32, '\u2713'], [31, '\u2715']],
    'Only status marks receive exact terminal foreground colors and text codepoints',
  );
  assert.match(
    initial[0],
    /◷\s+reviewer\s+01:0[5-9]\s+prompt\s+stdout\s+stderr\s+Review 界面 code\s*$/,
  );
  assertLogLinks(renderRaw(updates[0], ids, true), [...runs, runs[0]], { complete: true });
  assert.ok(
    initial.slice(0, 11).every((line) => line.includes('◷')),
    'Active rows come first',
  );
  assert.deepEqual(
    initial.slice(1, 10).map((line) => /Task (\d+)/.exec(line)?.[1]),
    Array.from({ length: 9 }, (_, index) => String(index + 3)),
    'Active rows retain request order',
  );
  for (const index of [1, 2]) {
    const label = index === 1 ? runs[index].runId.slice(0, 8) + '...' : 'worker2';
    assert.ok(initial.some((line) => line.includes(label) && line.includes('00:18')));
  }
  const columns = initial.map((line) => {
    const match =
      /^(\s*[◷✓✕]\s+)(\S+)(\s+)(\d{2}:\d{2})(\s+)(prompt)(\s+)(stdout)(\s+)(stderr)(\s*|$)/u.exec(
        line,
      );
    assert.ok(match, line);
    return [
      match[1].replace(/[◷✓✕]/u, '').length,
      visibleWidth(match[2] + match[3]),
      visibleWidth(match.slice(2, 6).join('')),
      visibleWidth(match.slice(2, 8).join('')),
      visibleWidth(match.slice(2, 10).join('')),
    ];
  });
  assert.deepEqual(
    columns,
    Array(ids.length).fill(columns[0]),
    'Every mark has the same explicit gap; the remaining columns share display-width padding',
  );
  const beforeRender = {
    reads: artifacts.reads.length,
    opened: artifacts.opened.length,
    prompts: artifacts.prompts.length,
    accesses: artifacts.accesses.length,
  };
  assert.equal(
    renderRaw(updates[0], ids),
    '',
    'Collapsed result stays empty, without OSC controls',
  );
  for (const width of [1, 4, 12, 24, 40, 60, 80, 120, 240]) {
    const raw = renderRaw(updates[0], ids, true, true, width);
    assertLogLinks(raw, [...runs, runs[0]], { complete: width >= 60 });
    const expanded = stripVTControlCharacters(raw);
    assert.ok(expanded.split('\n').every((line) => visibleWidth(line) <= width));
    assert.ok(
      expanded
        .split('\n')
        .filter((line) => /^\s*[◷✓✕]/u.test(line))
        .every((line) => visibleWidth(line) <= Math.min(80, width)),
      'Progress rows obey the 80-column cap',
    );
    assert.equal(expanded.split('\n').length, ids.length, 'Only compact rows remain');
    assert.doesNotMatch(expanded, /Requested runs:|runId\s*:|session\s*:|exitCode\s*:|error\s*:/);
    for (const run of runs) {
      for (const value of [run.runId, join(run.dir, 'stdout.log'), join(run.dir, 'stderr.log')])
        assert.ok(!expanded.includes(value), `No plain detail field: ${value}`);
    }
  }
  assert.deepEqual(
    {
      reads: artifacts.reads.length,
      opened: artifacts.opened.length,
      prompts: artifacts.prompts.length,
      accesses: artifacts.accesses.length,
    },
    beforeRender,
    'Renderer expansion and resize perform no artifact work',
  );
  assert.equal(
    artifacts.reads.length,
    runs.length - 2,
    'One prompt read per distinct pending target',
  );
  assert.ok(artifacts.reads.every(({ length, position }) => length <= 4096 && position === 0));
  assert.deepEqual(
    artifacts.closed,
    artifacts.opened.map(({ fd, path }) => ({ fd, path })),
  );
  writeFileSync(join(runs[0].dir, 'exit'), '0');
  await vi.waitFor(() => {
    assert.ok(updates.length > 1);
    assert.ok(rows(updates.at(-1)).some((line) => /✓\s+reviewer/.test(line)));
  });
  const frozen = /\d{2}:\d{2}/.exec(
    rows(updates.at(-1)).find((line) => /✓\s+reviewer/.test(line)),
  )[0];
  const updateCount = updates.length;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  writeFileSync(join(runs[3].dir, 'exit'), '1');
  await vi.waitFor(() => {
    assert.ok(updates.length > updateCount);
    assert.ok(
      rows(updates.at(-1)).some(
        (line) => line.includes('✕') && line.includes(runs[3].runId.slice(0, 8) + '...'),
      ),
    );
  });
  const latest = rows(updates.at(-1));
  assert.equal(/\d{2}:\d{2}/.exec(latest.find((line) => /✓\s+reviewer/.test(line)))[0], frozen);
  assert.ok(latest.filter((line) => /(?:✓|✕)/u.test(line)).some((line) => line.includes('00:18')));
  assert.ok(latest.slice(0, 8).every((line) => line.includes('◷')));
  assert.ok(
    /\d{2}:\d{2}/.exec(latest.find((line) => line.includes('界面界面界面')))[0] >
      /\d{2}:\d{2}/.exec(initial.find((line) => line.includes('界面界面界面')))[0],
    'Active durations advance on an observed progress update, without a wall-clock redraw',
  );
  assert.equal(settled, false, 'Remaining targets keep the wait open');
  assert.ok(updates.every((update) => update.content.length === 0));
  assert.equal(artifacts.reads.length, runs.length - 2, 'Missing terminal logs do not add reads');
  assert.ok(artifacts.logs.every(([operation]) => operation === 'openSync'));
  const tailOpens = artifacts.logs.map(([, path]) => path);
  assert.equal(
    new Set(tailOpens).size,
    tailOpens.length,
    'Optional tails are tried once per artifact',
  );
  controller.abort();
  const output = decode(await execution);
  assert.deepEqual(
    artifacts.prompts.filter(([operation]) => operation === 'lstatSync'),
    runs.map((run) => ['lstatSync', join(run.dir, 'prompt.txt')]),
    'Each unique run gets one no-follow metadata check across updates and settlement',
  );
  assert.equal(output.timedOut, true);
  assert.deepEqual(
    output.runs.map((run) => run.runId),
    ids,
    'Final order and duplicates are unchanged',
  );
  assert.deepEqual(
    output.runs.map((run) => run.status),
    [
      ...runs.map((_, index) => (index <= 1 ? 'completed' : index <= 3 ? 'failed' : 'running')),
      'completed',
    ],
  );
  assert.equal(ledger.read(runs[4].runId).status, 'running');
});

test('mixed waits read bounded terminal tails once, retain the end on resize, and reuse final results', async () => {
  const finished = seed('NEVER_SHOW_TERMINAL_PROMPT', 'completed', { agent: 'worker' });
  const pending = seed('Still working');
  const output = '界'.repeat(3000) + '\n\x1b[2JActual output end\x07';
  writeFileSync(join(finished.dir, 'stdout.log'), output);
  const failed = seed('NEVER_SHOW_FAILED_PROMPT', 'failed', { error: 'Failure diagnostic' });
  const stderr = seed('NEVER_SHOW_STDERR_PROMPT', 'failed');
  writeFileSync(join(stderr.dir, 'stdout.log'), ' \n');
  writeFileSync(join(stderr.dir, 'stderr.log'), 'Error from stderr');
  const ids = [finished.runId, pending.runId, finished.runId, failed.runId, stderr.runId];
  const artifacts = trackArtifacts();
  const { execution, updates, controller } = execute(ids);
  await vi.waitFor(() => assert.equal(updates.length, 1));
  const initial = render(updates[0], ids, true);
  assert.doesNotMatch(initial, /NEVER_SHOW/);
  assert.equal(initial.match(/Actual output end/g)?.length, 2);
  assert.match(initial, /Failure diagnostic/);
  assert.match(initial, /Error from stderr/);
  const tailReads = artifacts.reads.filter(({ path }) => /\/(stdout|stderr)\.log$/.test(path));
  assert.equal(
    tailReads.length,
    3,
    'One bounded read per existing terminal artifact, duplicates reuse it',
  );
  const stdoutRead = tailReads.find(({ path }) => path === join(finished.dir, 'stdout.log'));
  assert.equal(stdoutRead.length, 4096);
  assert.equal(
    stdoutRead.position,
    Buffer.byteLength(output) - 4096,
    'Read starts inside UTF-8 safely',
  );
  assert.ok(tailReads.every(({ length }) => length <= 4096));
  const accesses = artifacts.accesses.length;
  for (const width of [1, 12, 24, 40, 60, 80, 120]) {
    const raw = renderRaw(updates[0], ids, true, true, width);
    assertLogLinks(raw, [finished, pending, failed, stderr]);
    assert.ok(raw.split('\n').every((line) => visibleWidth(line) <= width));
    assert.doesNotMatch(stripVTControlCharacters(raw), /\ufffd|\x1b|\x07/);
    if (width >= 80) assert.match(stripVTControlCharacters(raw), /Actual output end/);
    else if (width === 60) {
      const tailRow = stripVTControlCharacters(raw)
        .split('\n')
        .find((line) => /✓\s+worker/.test(line));
      assert.match(
        tailRow,
        /prompt  stdout  stderr  ….*output end$/,
        'Three links leave only the end-clipped tail at 60 columns',
      );
    }
  }
  assert.equal(artifacts.accesses.length, accesses, 'Rerenders do not reread tails');
  controller.abort();
  const response = await execution;
  const json = decode(response);
  assert.equal(
    json.runs[0].result,
    output.trim(),
    'Final JSON keeps the ordinary complete result tail',
  );
  const readsAfterSettlement = artifacts.accesses.length;
  const final = render(response, ids, true, false);
  assert.match(final, /Actual output end/);
  assert.doesNotMatch(final, /NEVER_SHOW|Output:/);
  assert.equal(
    artifacts.accesses.length,
    readsAfterSettlement,
    'Final rendering reuses returned output',
  );
});

test.each([
  'missing',
  'directory',
  'fifo',
  'symlink',
  'open failure',
  'fstat failure',
  'read failure',
])('optional %s terminal tails cannot block or fail a mixed wait', async (kind) => {
  const finished = seed('NEVER_SHOW_PROMPT', 'completed');
  const pending = seed('Working');
  const path = join(finished.dir, 'stdout.log');
  if (kind === 'directory') mkdirSync(path);
  else if (kind === 'fifo') execFileSync('/usr/bin/mkfifo', [path]);
  else if (kind === 'symlink') {
    writeFileSync(join(finished.dir, 'target'), 'SECRET_TARGET');
    symlinkSync(join(finished.dir, 'target'), path);
  } else if (kind.endsWith('failure')) writeFileSync(path, 'OPTIONAL_OUTPUT');
  const failingOperation = {
    'open failure': 'openSync',
    'fstat failure': 'fstatSync',
    'read failure': 'readSync',
  }[kind];
  const artifacts = trackArtifacts({ failingOperation, failingPath: path });
  const ids = [finished.runId, pending.runId, finished.runId];
  const { execution, updates, controller } = execute(ids);
  await vi.waitFor(() => assert.equal(updates.length, 1));
  const initial = render(updates[0], ids, true);
  assert.equal(initial.match(/✓/g)?.length, 2);
  assert.doesNotMatch(initial, /NEVER_SHOW|SECRET_TARGET|OPTIONAL_OUTPUT/);
  assert.match(initial, /Working/, 'Unrelated pending prompt reads still succeed');
  assert.deepEqual(artifacts.failures, failingOperation ? [[failingOperation, path]] : []);
  assert.deepEqual(
    artifacts.closed,
    artifacts.opened.map(({ fd, path }) => ({ fd, path })),
  );
  assert.equal(
    artifacts.reads.filter(({ path: value }) => value === path).length,
    kind === 'read failure' ? 1 : 0,
    'Only the injected read failure attempts a read of the unsafe terminal tail',
  );
  // Restore the artifact before the existing model-facing result reader runs.
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  rmSync(path, { recursive: true, force: true });
  writeFileSync(path, 'Final output');
  controller.abort();
  assert.equal(decode(await execution).timedOut, true);
});

test.each([
  ['80 columns', 'x'.repeat(80), /^x+…$/],
  ['wide Unicode', '界面 👩‍💻 e\u0301 '.repeat(100), /^界面 👩‍💻 e\u0301 .*…$/],
  ['split trailing UTF-8', 'Label' + ' '.repeat(4089) + '界SECRET_END', /^Label/],
  ['empty prefix', ' '.repeat(4096) + 'DO_NOT_SCAN_DEEPER', undefined],
  ['invalid UTF-8', Buffer.from([0xff, 0xfe, 0x61]), undefined],
  ['incomplete UTF-8', Buffer.from([0xe7, 0x95]), undefined],
  ['empty', '', undefined],
  ['controls only', '\x1b[2J\x00\x07\t\n', undefined],
  ['BOM', '\ufeffTask', 'Task'],
])('execute safely bounds and normalizes %s prompt prefixes', async (_label, prompt, expected) => {
  const saved = seed(prompt);
  const artifacts = trackArtifacts();
  const { execution, updates, controller } = execute([saved.runId, saved.runId]);
  await vi.waitFor(() => assert.equal(updates.length, 1));
  const raw = renderRaw(updates[0], [saved.runId], true);
  assertLogLinks(raw, [saved, saved], { complete: true });
  const expanded = stripVTControlCharacters(raw);
  const rows = expanded.split('\n').filter((line) => /^\s*◷/u.test(line));
  assert.equal(rows.length, 2, 'Duplicate requests retain two rows');
  assert.equal(rows[0], rows[1]);
  const preview = rows[0].replace(/^.*\d{2}:\d{2}\s+prompt\s+stdout\s+stderr\s*/, '').trim();
  if (expected instanceof RegExp) assert.match(preview, expected);
  else assert.equal(preview, expected ?? '');
  assert.ok(visibleWidth(rows[0]) <= 80);
  assert.doesNotMatch(expanded, /\ufffd|[\x00-\x09\x0b-\x1f\x7f]|DO_NOT_SCAN_DEEPER|SECRET_END/);
  assert.equal(artifacts.reads.length, 1);
  assert.ok(artifacts.reads[0].length <= 4096);
  assert.equal(artifacts.reads[0].position, 0);
  assert.deepEqual(
    artifacts.closed,
    artifacts.opened.map(({ fd, path }) => ({ fd, path })),
  );
  assert.deepEqual(artifacts.logs, []);
  const accesses = artifacts.prompts.length;
  controller.abort();
  assert.equal(decode(await execution).timedOut, true);
  assert.equal(artifacts.prompts.length, accesses, 'Settlement reuses even empty cached prompts');
  assert.equal(artifacts.reads.length, 1);
});

test.each([
  'missing',
  'directory',
  'fifo',
  'symlink',
  'open failure',
  'fstat failure',
  'read failure',
])(
  'optional %s prompt artifacts neither fail nor block waiting, and opened descriptors close',
  async (kind) => {
    const saved = seed();
    const promptPath = join(saved.dir, 'prompt.txt');
    if (kind === 'directory') mkdirSync(promptPath);
    else if (kind === 'fifo') execFileSync('/usr/bin/mkfifo', [promptPath]);
    else if (kind === 'symlink') {
      const target = join(saved.dir, 'target');
      writeFileSync(target, 'Must not follow this target');
      symlinkSync(target, promptPath);
    } else if (kind.endsWith('failure')) writeFileSync(promptPath, 'Task');
    const artifacts = trackArtifacts();
    if (kind === 'open failure') {
      vi.spyOn(fs, 'openSync').mockImplementation((path, ...args) => {
        if (path === promptPath) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return originals.openSync(path, ...args);
      });
    } else if (kind === 'fstat failure') {
      vi.spyOn(fs, 'fstatSync').mockImplementation(() => {
        throw new Error('fstat failed');
      });
    } else if (kind === 'read failure') {
      vi.spyOn(fs, 'readSync').mockImplementation(() => {
        throw new Error('read failed');
      });
    }
    syncBuiltinESMExports();
    const { execution, updates, controller } = execute([saved.runId]);
    await vi.waitFor(() => assert.equal(updates.length, 1));
    const expanded = render(updates[0], [saved.runId], true);
    const row = expanded.split('\n').find((line) => /^\s*◷/u.test(line));
    assert.ok(row, 'Missing or unsafe prompt still renders a progress row');
    const regular = kind.endsWith('failure');
    saved.promptPath = regular ? promptPath : undefined;
    assert.equal(updates[0].details.waitPreview[0].promptPath, saved.promptPath);
    assert.match(
      row,
      regular ? /\d{2}:\d{2}\s+prompt\s+stdout\s+stderr\s*$/ : /\d{2}:\d{2}\s+stdout\s+stderr\s*$/,
    );
    assertLogLinks(renderRaw(updates[0], [saved.runId], true), [saved], { complete: true });
    assert.doesNotMatch(expanded, /Task|Must not follow this target/);
    assert.doesNotMatch(expanded, /Requested runs:|stdout\s*:|stderr\s*:/);
    assert.deepEqual(
      artifacts.closed,
      artifacts.opened.map(({ fd, path }) => ({ fd, path })),
    );
    if (['directory', 'fifo', 'symlink'].includes(kind))
      assert.equal(artifacts.reads.length, 0, 'Never read nonregular prompt artifacts');
    assert.deepEqual(artifacts.logs, []);
    const accesses = artifacts.prompts.length;
    controller.abort();
    assert.equal(decode(await execution).timedOut, true);
    assert.equal(artifacts.prompts.length, accesses, 'Settlement never retries a missing prompt');
  },
);

test.each(['poll', 'initially aborted'])(
  '%s wait enriches only pending settled rows without publishing progress',
  async (kind) => {
    const pending = seed('Working');
    const finished = seed('NEVER_READ_TERMINAL_PROMPT', 'completed');
    const ids = [pending.runId, finished.runId, pending.runId];
    const artifacts = trackArtifacts();
    const { execution, updates } = execute(ids, {
      timeoutMs: kind === 'poll' ? 0 : undefined,
      signal: kind === 'initially aborted' ? AbortSignal.abort() : undefined,
    });
    const response = await execution;
    const output = decode(response);
    assert.deepEqual(updates, [], 'Settled enrichment never sends a progress update');
    assert.equal(output.timedOut, true);
    assert.deepEqual(
      response.details.waitPreview.map((row) => row.runId),
      ids,
    );
    assert.deepEqual(
      response.details.waitPreview.map((row) => row.prompt),
      ['Working', undefined, 'Working'],
    );
    assert.equal(Object.hasOwn(response.details.waitPreview[1], 'prompt'), false);
    assert.deepEqual(
      artifacts.prompts,
      [
        ['lstatSync', join(pending.dir, 'prompt.txt')],
        ['openSync', join(pending.dir, 'prompt.txt')],
        ['lstatSync', join(finished.dir, 'prompt.txt')],
      ],
      'One no-follow metadata check per run, one bounded content open only for the pending run',
    );
    assertLogLinks(renderRaw(response, ids, true, false), [pending, finished, pending], {
      complete: true,
    });
    assert.match(render(response, ids, true, false), /Working/);
  },
);

test.each(['completed', 'malformed ID', 'missing run'])(
  '%s wait publishes nothing and checks prompt metadata only after validation',
  async (kind) => {
    const saved = seed('Never read this prompt', kind === 'completed' ? 'completed' : 'starting');
    const artifacts = trackArtifacts();
    const { execution, updates } = execute([
      saved.runId,
      ...(kind === 'malformed ID' ? ['../bad-id'] : kind === 'missing run' ? [randomUUID()] : []),
    ]);
    const response = await execution;
    assert.deepEqual(updates, []);
    assert.deepEqual(
      artifacts.prompts,
      kind === 'completed' ? [['lstatSync', join(saved.dir, 'prompt.txt')]] : [],
      'Invalid requests never access prompts; valid completed waits only check metadata',
    );
    assert.deepEqual(artifacts.opened, []);
    assert.deepEqual(artifacts.reads, []);
    if (kind !== 'completed') {
      assert.equal(response.isError, true);
    } else {
      const output = decode(response);
      assert.equal(output.timedOut, kind !== 'completed');
      assert.equal(output.runs[0].status, kind === 'completed' ? 'completed' : 'starting');
      assertLogLinks(renderRaw(response, [saved.runId], true, false), [saved], { complete: true });
      assert.doesNotMatch(render(response, [saved.runId], true, false), /Never read this prompt/);
    }
  },
);

test.each(['regular', 'missing', 'directory', 'fifo', 'symlink', 'metadata failure'])(
  'settled waits discover %s prompt metadata once without reading contents',
  async (kind) => {
    const saved = seed(undefined, 'completed');
    const path = join(saved.dir, 'prompt.txt');
    if (kind === 'directory') mkdirSync(path);
    else if (kind === 'fifo') execFileSync('/usr/bin/mkfifo', [path]);
    else if (kind === 'symlink') {
      const target = join(saved.dir, 'target');
      writeFileSync(target, 'SECRET_PROMPT_BODY');
      symlinkSync(target, path);
    } else if (kind !== 'missing') writeFileSync(path, 'SECRET_PROMPT_BODY');
    saved.promptPath = kind === 'regular' ? path : undefined;
    const artifacts = trackArtifacts({
      failingOperation: kind === 'metadata failure' ? 'lstatSync' : undefined,
      failingPath: path,
    });
    const response = await tool.execute(
      'settled-files',
      { action: 'wait', runIds: [saved.runId, saved.runId] },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(decode(response).timedOut, false);
    assert.deepEqual(
      artifacts.prompts,
      [['lstatSync', path]],
      'One check, including duplicate and failed checks',
    );
    assert.deepEqual(artifacts.opened, [], 'Metadata discovery never opens prompt contents');
    assert.deepEqual(artifacts.reads, []);
    assert.ok(response.details.waitPreview.every((row) => row.promptPath === saved.promptPath));
    assertLogLinks(renderRaw(response, [saved.runId, saved.runId], true, false), [saved, saved], {
      complete: true,
    });
    assert.doesNotMatch(
      render(response, [saved.runId, saved.runId], true, false),
      /SECRET_PROMPT_BODY/,
    );
    const accesses = artifacts.accesses.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      artifacts.accesses.length,
      accesses,
      'No artifact work continues after settlement',
    );
  },
);

test('invalid optional terminal timestamps do not break preview publication or final waits', async () => {
  const finished = seed('NEVER_SHOW_PROMPT', 'completed', { finishedAt: 'not-a-timestamp' });
  const pending = seed('Pending');
  const ids = [finished.runId, pending.runId];
  const { execution, updates } = execute(ids, { timeoutMs: 5 });
  const response = await execution;
  const output = decode(response);
  assert.equal(output.timedOut, true);
  for (const [value, partial] of [
    [updates[0], true],
    [response, false],
  ]) {
    const card = render(value, ids, true, partial);
    assert.match(card, /✓\s+\S+\s+--:--\s+prompt\s+stdout\s+stderr/);
    assert.doesNotMatch(card, /NaN|NEVER_SHOW_PROMPT/);
  }
});

test.each(['timeout', 'poll', 'initially aborted'])(
  '%s wait without an update consumer discovers files without reading prompt contents',
  async (kind) => {
    const saved = seed('Never read this prompt');
    const artifacts = trackArtifacts();
    const response = await tool.execute(
      'wait-without-updates',
      { action: 'wait', runIds: [saved.runId], timeoutMs: kind === 'poll' ? 0 : 5 },
      kind === 'initially aborted' ? AbortSignal.abort() : undefined,
      undefined,
      ctx,
    );
    assert.equal(decode(response).timedOut, true);
    assert.deepEqual(artifacts.prompts, [['lstatSync', join(saved.dir, 'prompt.txt')]]);
    assert.equal(response.details.waitPreview[0].promptPath, saved.promptPath);
    assertLogLinks(renderRaw(response, [saved.runId], true, false), [saved], { complete: true });
    assert.doesNotMatch(render(response, [saved.runId], true, false), /Never read this prompt/);
    assert.deepEqual(artifacts.opened, []);
    assert.deepEqual(artifacts.reads, []);
  },
);

test('timeout emits one preview, preserves pending final JSON, and does not change run state', async () => {
  const saved = seed('Task');
  const initial = ledger.read(saved.runId);
  const { execution, updates } = execute([saved.runId], { timeoutMs: 5 });
  const output = decode(await execution);
  assert.deepEqual(output, {
    runs: [{ runId: saved.runId, sessionId: saved.state.sessionId, status: 'starting' }],
    timedOut: true,
  });
  assert.equal(updates.length, 1);
  assert.deepEqual(ledger.read(saved.runId), initial);
});

test.each(['completed', 'timeout', 'cancelled', 'missing run'])(
  'a throwing preview consumer preserves %s wait results and releases subscriptions',
  async (outcome) => {
    const saved = seed('Task');
    const watchers = [];
    vi.spyOn(fs, 'watch').mockImplementation((...args) => {
      const watcher = originals.watch(...args);
      watchers.push(vi.spyOn(watcher, 'close'));
      return watcher;
    });
    syncBuiltinESMExports();
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const clearIntervals = vi.spyOn(globalThis, 'clearInterval');
    const signal = new AbortController();
    const added = vi.spyOn(signal.signal, 'addEventListener');
    const removed = vi.spyOn(signal.signal, 'removeEventListener');
    const { execution, updates } = execute([saved.runId], {
      signal: signal.signal,
      timeoutMs: outcome === 'timeout' ? 5 : undefined,
      onUpdate() {
        throw new Error('Preview consumer failed');
      },
    });
    await vi.waitFor(() => {
      assert.equal(updates.length, 1);
      assert.equal(watchers.length, 1, 'Publication failure must not prevent subscription');
    });
    if (outcome === 'completed') writeFileSync(join(saved.dir, 'exit'), '0');
    else if (outcome === 'cancelled') signal.abort();
    else if (outcome === 'missing run') {
      withRunDb(ledgerDir, (db) =>
        db.prepare('DELETE FROM runs WHERE run_id = ?').run(saved.runId),
      );
      writeFileSync(join(saved.dir, 'exit'), '0');
    }
    const response = await execution;
    if (outcome === 'missing run') {
      assert.equal(response.isError, true, 'Genuine wait errors still fail');
      assert.match(response.content[0].text, /unknown run/i);
    } else {
      assert.deepEqual(decode(response), {
        runs: [
          {
            runId: saved.runId,
            sessionId: saved.state.sessionId,
            status: outcome === 'completed' ? 'completed' : 'starting',
            ...(outcome === 'completed'
              ? { exitCode: 0, result: '', logPath: join(saved.dir, 'stdout.log') }
              : {}),
          },
        ],
        timedOut: outcome !== 'completed',
      });
    }
    assert.equal(updates.length, 1, 'Failed publication is never retried');
    assert.ok(watchers.every((close) => close.mock.calls.length === 1));
    assert.equal(intervals.mock.results.length, 1);
    assert.ok(
      clearIntervals.mock.calls.some(([timer]) => timer === intervals.mock.results[0].value),
    );
    assert.equal(added.mock.calls.length, 1);
    assert.deepEqual(removed.mock.calls, [['abort', added.mock.calls[0][1]]]);
  },
  15_000, // Allow the 5000 ms observer fallback to settle before the test times out.
);

test('all targets finishing replace the ephemeral preview with unchanged final results', async () => {
  const saved = seed('Task');
  const { execution, updates } = execute([saved.runId]);
  await vi.waitFor(() => assert.equal(updates.length, 1));
  assert.equal(updates[0].details.waitPreview[0].prompt, 'Task');
  writeFileSync(join(saved.dir, 'exit'), '0');
  const response = await execution;
  assert.equal(response.details.waitPreview[0].status, 'completed');
  assert.equal(Object.hasOwn(response.details.waitPreview[0], 'prompt'), false);
  const output = decode(response);
  const finalDisplay = render(response, [saved.runId], true, false);
  assertLogLinks(renderRaw(response, [saved.runId], true, false), [saved], { complete: true });
  assert.match(finalDisplay, /1 completed/);
  assert.doesNotMatch(finalDisplay, /Requested runs:|runId\s*:|session\s*:|exitCode\s*:|error\s*:/);
  assert.doesNotMatch(finalDisplay, /Task|Output:/);
  assert.equal(output.timedOut, false);
  assert.equal(output.runs[0].status, 'completed');
  assert.deepEqual(Object.keys(output).sort(), ['runs', 'timedOut']);
  assert.ok(updates.every((update) => update.content.length === 0));
});
