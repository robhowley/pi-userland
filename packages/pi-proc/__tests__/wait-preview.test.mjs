import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { afterAll, afterEach, test, vi } from 'vitest';
import { visibleWidth } from '@earendil-works/pi-tui';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-wait-preview-'));
const home = join(root, 'state # artifacts');
const runsDir = join(home, 'runs');
mkdirSync(runsDir, { recursive: true });
process.env.PI_PROC_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(root, 'profile');
const { default: piProc } = await import('../extensions/proc/index.ts');
const hooks = new Map();
let tool;
piProc({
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
  writeFileSync(join(dir, 'status.json'), JSON.stringify(state));
  if (prompt !== undefined) writeFileSync(join(dir, 'prompt.txt'), prompt);
  return { runId, dir, state };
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
function trackArtifacts() {
  const descriptors = new Map();
  const opened = [];
  const reads = [];
  const closed = [];
  const logs = [];
  const prompts = [];
  const accesses = [];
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
    return originals.readSync(fd, buffer, offset, length, position);
  });
  vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
    accesses.push(['closeSync', fd]);
    closed.push({ fd, path: descriptors.get(fd) });
    return originals.closeSync(fd);
  });
  syncBuiltinESMExports();
  return { opened, reads, closed, logs, prompts, accesses };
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
  const link = /\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)(stdout|stderr)\x1b\]8;;(?:\x07|\x1b\\)/g;
  const uncolored = text.replace(/\x1b\[(?:31|32|34|39)m/g, '');
  const rows = uncolored.split('\n').filter((line) => /^\s*[⏳✔✘]/u.test(line));
  if (complete) assert.equal(rows.length, runs.length);
  for (const row of rows) {
    const links = [...row.matchAll(link)];
    assert.deepEqual(
      links.map((match) => match[2]),
      ['stdout', 'stderr'].slice(0, links.length),
    );
    if (complete) assert.equal(links.length, 2, 'Both log links survive before prompt truncation');
    if (links.length) {
      const run = runs.find(
        (run) => pathToFileURL(join(run.dir, links[0][2] + '.log')).href === links[0][1],
      );
      assert.ok(run, 'Link points to a requested run');
      for (const match of links) {
        assert.equal(
          match[1],
          pathToFileURL(join(run.dir, match[2] + '.log')).href,
          'Exact encoded file destination, with both links belonging to the same run',
        );
        assert.match(match[1], /state%20%23%20artifacts/, 'Space and # are encoded');
      }
      if (complete) {
        const label = /^\s*[⏳✔✘]\uFE0E?\s+(\S+)\s+/u.exec(stripVTControlCharacters(row))?.[1];
        assert.equal(
          label,
          run.state.agent ?? run.runId.slice(0, 8) + '...',
          'Log links belong to the run identified by this row',
        );
      }
    }
    assert.doesNotMatch(
      row.replace(link, ''),
      /\x1b|\x07|\b(?:s|st|std|stdo|stdou|stde|stder)(?:…|\.\.\.|\s*$)/,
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
  assert.equal(response.details, undefined, 'Preview metadata never reaches final results');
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
  assert.equal(settled, false);
  assert.equal(updates.length, 1, 'Initial partial arrives before blocking');
  assert.deepEqual(updates[0].content, [], 'Progress is UI-only');
  const rows = (update) =>
    render(update, ids, true)
      .split('\n')
      .filter((line) => /^\s*[⏳✔✘]/u.test(line));
  const initial = rows(updates[0]);
  assert.equal(initial.length, ids.length);
  assert.deepEqual(
    [...renderRaw(updates[0], ids, true).matchAll(/\x1b\[(\d+)m([^\x1b]+)\x1b\[39m/g)].map(
      (match) => [Number(match[1]), match[2]],
    ),
    [...Array(11).fill([34, '\u23F3\uFE0E']), [32, '\u2714'], [31, '\u2718']],
    'Only status marks receive exact terminal foreground colors and text codepoints',
  );
  assert.match(
    initial[0],
    /⏳\uFE0E\s+reviewer\s+01:0[5-9]\s+stdout\s+stderr\s+Review 界面 code\s*$/,
  );
  assertLogLinks(renderRaw(updates[0], ids, true), [...runs, runs[0]], { complete: true });
  assert.ok(
    initial.slice(0, 11).every((line) => line.includes('⏳')),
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
      /^(\s*[⏳✔✘]\uFE0E?\s+)(\S+)(\s+)(\d{2}:\d{2})(\s+)(stdout)(\s+)(stderr)(\s+)/u.exec(line);
    assert.ok(match, line);
    return [
      visibleWidth(match[1]),
      visibleWidth(match[1] + match[2] + match[3]),
      visibleWidth(match.slice(1, 6).join('')),
      visibleWidth(match.slice(1, 8).join('')),
      visibleWidth(match[0]),
    ];
  });
  assert.deepEqual(
    columns,
    Array(ids.length).fill(columns[0]),
    'Name, duration, stdout, stderr and prompt columns align by display width',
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
        .filter((line) => /^\s*[⏳✔✘]/u.test(line))
        .every((line) => visibleWidth(line) <= Math.min(80, width)),
      'Progress rows obey the 80-column cap',
    );
    if (width >= 24) {
      // Rejoin wrapped escape sequences before decoding them.
      const unwrapped = expanded
        .replace(/\s/g, '')
        .replace(/\\u([0-9a-f]{4})/g, (_match, hex) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        )
        .replace(/\s/g, '');
      for (const run of runs) {
        for (const value of [run.runId, join(run.dir, 'stdout.log'), join(run.dir, 'stderr.log')])
          assert.ok(
            unwrapped.includes(value.replace(/\s/g, '')),
            `Full detail survives wrapping: ${value}`,
          );
      }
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
  assert.equal(artifacts.reads.length, runs.length, 'One prompt read per distinct target');
  assert.ok(artifacts.reads.every(({ length, position }) => length <= 4096 && position === 0));
  assert.deepEqual(
    artifacts.closed,
    artifacts.opened.map(({ fd, path }) => ({ fd, path })),
  );
  writeFileSync(join(runs[0].dir, 'exit'), '0');
  await vi.waitFor(() => {
    assert.ok(updates.length > 1);
    assert.ok(rows(updates.at(-1)).some((line) => /✔\s+reviewer/.test(line)));
  });
  const frozen = /\d{2}:\d{2}/.exec(
    rows(updates.at(-1)).find((line) => /✔\s+reviewer/.test(line)),
  )[0];
  const updateCount = updates.length;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  writeFileSync(join(runs[3].dir, 'exit'), '1');
  await vi.waitFor(() => {
    assert.ok(updates.length > updateCount);
    assert.ok(
      rows(updates.at(-1)).some(
        (line) => line.includes('✘') && line.includes(runs[3].runId.slice(0, 8) + '...'),
      ),
    );
  });
  const latest = rows(updates.at(-1));
  assert.equal(/\d{2}:\d{2}/.exec(latest.find((line) => /✔\s+reviewer/.test(line)))[0], frozen);
  assert.ok(latest.filter((line) => /(?:✔|✘)/u.test(line)).some((line) => line.includes('00:18')));
  assert.ok(latest.slice(0, 8).every((line) => line.includes('⏳')));
  assert.ok(
    /\d{2}:\d{2}/.exec(latest.find((line) => line.includes('界面界面界面')))[0] >
      /\d{2}:\d{2}/.exec(initial.find((line) => line.includes('界面界面界面')))[0],
    'Active durations advance on an observed progress update, without a wall-clock redraw',
  );
  assert.equal(settled, false, 'Remaining targets keep the wait open');
  assert.ok(updates.every((update) => update.content.length === 0));
  assert.equal(artifacts.reads.length, runs.length, 'Transitions reuse the prompt cache');
  assert.deepEqual(artifacts.logs, [], 'Preview observation never accesses logs');
  controller.abort();
  const output = decode(await execution);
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
  assert.equal(
    JSON.parse(readFileSync(join(runs[4].dir, 'status.json'), 'utf8')).status,
    'running',
  );
});

test.each([
  ['80 columns', 'x'.repeat(80), /^x+…$/],
  ['81 columns', 'x'.repeat(81), /^x+…$/],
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
  const raw = renderRaw(updates[0], [saved.runId], true);
  assertLogLinks(raw, [saved, saved], { complete: true });
  const expanded = stripVTControlCharacters(raw);
  const rows = expanded.split('\n').filter((line) => /^\s*⏳/u.test(line));
  assert.equal(rows.length, 2, 'Duplicate requests retain two rows');
  assert.equal(rows[0], rows[1]);
  const preview = rows[0].replace(/^.*\d{2}:\d{2}\s+stdout\s+stderr\s*/, '').trim();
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
  controller.abort();
  assert.equal(decode(await execution).timedOut, true);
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
    assert.equal(updates.length, 1);
    const expanded = render(updates[0], [saved.runId], true);
    const row = expanded.split('\n').find((line) => /^\s*⏳/u.test(line));
    assert.ok(row, 'Missing or unsafe prompt still renders a progress row');
    assert.match(row, /\d{2}:\d{2}\s+stdout\s+stderr\s*$/);
    assert.doesNotMatch(expanded, /Task|Must not follow this target/);
    assert.match(expanded, /stdout  :/);
    assert.match(expanded, /stderr  :/);
    assert.deepEqual(
      artifacts.closed,
      artifacts.opened.map(({ fd, path }) => ({ fd, path })),
    );
    if (['directory', 'fifo', 'symlink'].includes(kind))
      assert.equal(artifacts.reads.length, 0, 'Never read nonregular prompt artifacts');
    assert.deepEqual(artifacts.logs, []);
    controller.abort();
    assert.equal(decode(await execution).timedOut, true);
  },
);

test.each([
  'poll',
  'completed',
  'initially aborted',
  'malformed ID',
  'missing run',
  'corrupt state',
])('%s wait publishes nothing and never accesses prompt artifacts', async (kind) => {
  const saved = seed('Never read this prompt', kind === 'completed' ? 'completed' : 'starting');
  if (kind === 'corrupt state') writeFileSync(join(saved.dir, 'status.json'), '{');
  const artifacts = trackArtifacts();
  const { execution, updates } = execute(
    [
      saved.runId,
      ...(kind === 'malformed ID' ? ['../bad-id'] : kind === 'missing run' ? [randomUUID()] : []),
    ],
    {
      timeoutMs: kind === 'poll' ? 0 : undefined,
      signal: kind === 'initially aborted' ? AbortSignal.abort() : undefined,
    },
  );
  const response = await execution;
  assert.deepEqual(updates, []);
  assert.deepEqual(artifacts.prompts, []);
  if (['malformed ID', 'missing run', 'corrupt state'].includes(kind)) {
    assert.equal(response.isError, true);
  } else {
    const output = decode(response);
    assert.equal(output.timedOut, kind !== 'completed');
    assert.equal(output.runs[0].status, kind === 'completed' ? 'completed' : 'starting');
  }
});

test('missing optional progress metadata keeps the ordinary partial fallback', () => {
  const id = randomUUID();
  for (const details of [undefined, null, {}]) {
    const partial = { content: [], ...(details === undefined ? {} : { details }) };
    assert.equal(render(partial, [id]), '');
    const expanded = render(partial, [id], true);
    assert.match(expanded, /Requested runs:/);
    assert.ok(expanded.includes(id));
    assert.doesNotMatch(expanded, /stdout|stderr|undefined|NaN/);
  }
});

test('wait without an update consumer skips optional enrichment', async () => {
  const saved = seed('Never read this prompt');
  const artifacts = trackArtifacts();
  const response = await tool.execute(
    'wait-without-updates',
    { action: 'wait', runIds: [saved.runId], timeoutMs: 5 },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(decode(response).timedOut, true);
  assert.deepEqual(artifacts.prompts, []);
  assert.deepEqual(artifacts.opened, []);
  assert.deepEqual(artifacts.reads, []);
});

test('timeout emits one preview, preserves pending final JSON, and does not change run state', async () => {
  const saved = seed('Task');
  const { execution, updates } = execute([saved.runId], { timeoutMs: 5 });
  const output = decode(await execution);
  assert.deepEqual(output, {
    runs: [{ runId: saved.runId, sessionId: saved.state.sessionId, status: 'starting' }],
    timedOut: true,
  });
  assert.equal(updates.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(saved.dir, 'status.json'), 'utf8')), saved.state);
});

test.each(['completed', 'timeout', 'cancelled', 'corrupt state'])(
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
    assert.equal(updates.length, 1);
    assert.equal(watchers.length, 1, 'Publication failure must not prevent subscription');
    if (outcome === 'completed') writeFileSync(join(saved.dir, 'exit'), '0');
    else if (outcome === 'cancelled') signal.abort();
    else if (outcome === 'corrupt state') {
      writeFileSync(join(saved.dir, 'status.json'), '{');
      writeFileSync(join(saved.dir, 'exit'), '0');
    }
    const response = await execution;
    if (outcome === 'corrupt state') {
      assert.equal(response.isError, true, 'Genuine wait errors still fail');
      assert.doesNotMatch(response.content[0].text, /Preview consumer failed/);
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
  assert.equal(updates.length, 1);
  writeFileSync(join(saved.dir, 'exit'), '0');
  const response = await execution;
  const output = decode(response);
  const finalDisplay = render(response, [saved.runId], true, false);
  assert.doesNotMatch(
    renderRaw(response, [saved.runId], true, false),
    /\x1b\]8;/,
    'Final completion output does not acquire live-card log links',
  );
  assert.match(finalDisplay, /1 completed/);
  assert.doesNotMatch(finalDisplay, /Requested runs|prompt  :|stderr  :/);
  assert.equal(output.timedOut, false);
  assert.equal(output.runs[0].status, 'completed');
  assert.deepEqual(Object.keys(output).sort(), ['runs', 'timedOut']);
  assert.ok(updates.every((update) => update.content.length === 0));
});
