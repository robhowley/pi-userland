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
import { afterAll, afterEach, test, vi } from 'vitest';
import { visibleWidth } from '@earendil-works/pi-tui';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-wait-preview-'));
const home = join(root, 'state');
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
function seed(prompt, status = 'starting') {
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
  for (const name of ['openSync', 'readFileSync', 'statSync', 'lstatSync', 'existsSync', 'watch']) {
    vi.spyOn(fs, name).mockImplementation((path, ...args) => {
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
    reads.push({ fd, path: descriptors.get(fd), length, position });
    return originals.readSync(fd, buffer, offset, length, position);
  });
  vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
    closed.push({ fd, path: descriptors.get(fd) });
    return originals.closeSync(fd);
  });
  syncBuiltinESMExports();
  return { opened, reads, closed, logs, prompts };
}
function render(response, ids, expanded = false, isPartial = true, width = 120) {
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

test('execute publishes one bounded snapshot in request order, including terminal runs and duplicates', async () => {
  const first = seed('  Review\n\t\x1b[2J界面\x07 code  ');
  const completed = seed('Already finished task', 'completed');
  const last = seed('Wait for this task');
  const ids = [completed.runId, first.runId, first.runId, last.runId];
  const artifacts = trackArtifacts();
  let settled = false;
  const { execution, updates, controller } = execute(ids);
  execution.then(() => (settled = true));
  assert.equal(settled, false, 'Snapshot arrives while execution is blocked');
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].content, [], 'No prompt copy enters model-facing content');
  assert.deepEqual(Object.keys(updates[0].details), ['waitPreview']);
  assert.deepEqual(
    updates[0].details.waitPreview,
    ids.map((runId) => ({
      runId,
      prompt:
        runId === first.runId
          ? 'Review 界面 code'
          : runId === completed.runId
            ? 'Already finished task'
            : 'Wait for this task',
      stdout: join(runsDir, runId, 'stdout.log'),
      stderr: join(runsDir, runId, 'stderr.log'),
    })),
  );
  const beforeRender = { reads: artifacts.reads.length, opened: artifacts.opened.length };
  assert.equal(render(updates[0], ids), '', 'Actual execution update adds no collapsed output');
  for (const width of [24, 120, 240]) {
    const expanded = render(updates[0], ids, true, true, width);
    assert.match(expanded, /Requested runs:/);
    assert.ok(expanded.replace(/\s/g, '').includes(first.runId));
  }
  assert.deepEqual(
    { reads: artifacts.reads.length, opened: artifacts.opened.length },
    beforeRender,
    'Renderer expansion and resize never access artifacts',
  );
  assert.deepEqual(artifacts.logs, [], 'Preview does not read, stat or open either log');
  assert.equal(artifacts.reads.length, 3, 'Read once per distinct run, not per request slot');
  assert.ok(artifacts.reads.every(({ length, position }) => length <= 4096 && position === 0));
  assert.deepEqual(
    artifacts.closed,
    artifacts.opened.map(({ fd, path }) => ({ fd, path })),
  );
  writeFileSync(join(first.dir, 'exit'), '0');
  await vi.waitFor(() => {
    assert.equal(
      JSON.parse(readFileSync(join(first.dir, 'status.json'), 'utf8')).status,
      'completed',
    );
  });
  assert.equal(settled, false, 'Another target keeps the wait open');
  assert.equal(updates.length, 1, 'Target completion does not publish live status updates');
  assert.equal(artifacts.reads.length, 3, 'Target completion does not refresh previews');
  assert.deepEqual(artifacts.logs, [], 'Observation still does not read logs');
  controller.abort();
  const output = decode(await execution);
  assert.deepEqual(output, {
    runs: ids.map((runId) => ({
      runId,
      sessionId:
        runId === first.runId
          ? first.state.sessionId
          : runId === completed.runId
            ? completed.state.sessionId
            : last.state.sessionId,
      status: runId === last.runId ? 'starting' : 'completed',
      ...(runId === last.runId
        ? {}
        : { exitCode: 0, result: '', logPath: join(runsDir, runId, 'stdout.log') }),
    })),
    timedOut: true,
  });
  assert.equal(updates.length, 1);
  assert.equal(JSON.parse(readFileSync(join(last.dir, 'status.json'), 'utf8')).status, 'starting');
});

test.each([
  ['80 columns', 'x'.repeat(80), 'x'.repeat(80)],
  ['81 columns', 'x'.repeat(81), 'x'.repeat(77) + '...'],
  ['wide Unicode', '界面 👩‍💻 e\u0301 '.repeat(100), /界面 👩‍💻 e\u0301 .*\.\.\.$/],
  ['split trailing UTF-8', 'Label' + ' '.repeat(4089) + '界SECRET_END', 'Label...'],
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
  const preview = updates[0].details.waitPreview[0].prompt;
  if (expected instanceof RegExp) assert.match(preview, expected);
  else assert.equal(preview, expected);
  if (preview !== undefined) {
    assert.ok(visibleWidth(preview) <= 80);
    assert.doesNotMatch(preview, /\ufffd|[\x00-\x1f\x7f]|DO_NOT_SCAN_DEEPER|SECRET_END/);
  }
  const expanded = render(updates[0], [saved.runId], true);
  if (preview === undefined) assert.doesNotMatch(expanded, /prompt  :/);
  else assert.match(expanded, /prompt  :/);
  assert.equal(artifacts.reads.length, 1);
  assert.equal(artifacts.reads[0].length, 4096);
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
    assert.equal(updates[0].details.waitPreview[0].prompt, undefined);
    const expanded = render(updates[0], [saved.runId], true);
    assert.doesNotMatch(expanded, /prompt  :/);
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
);

test('all targets finishing replace the ephemeral preview with unchanged final results', async () => {
  const saved = seed('Task');
  const { execution, updates } = execute([saved.runId]);
  assert.equal(updates.length, 1);
  writeFileSync(join(saved.dir, 'exit'), '0');
  const response = await execution;
  const output = decode(response);
  const finalDisplay = render(response, [saved.runId], true, false);
  assert.match(finalDisplay, /1 completed/);
  assert.doesNotMatch(finalDisplay, /Requested runs|prompt  :|stderr  :/);
  assert.equal(output.timedOut, false);
  assert.equal(output.runs[0].status, 'completed');
  assert.deepEqual(Object.keys(output).sort(), ['runs', 'timedOut']);
  assert.equal(updates.length, 1);
});
