import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { afterAll, test, vi } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { openTestLedger, seedRun, withRunDb } from './ledger-fixture.mjs';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-process-'));
const home = join(root, 'state');
const ledgerDir = join(home, 'ledger');
const runs = join(ledgerDir, 'runs');
process.env.PI_PROC_HOME = home;
const ledger = await openTestLedger(ledgerDir);
const row = (id) => ledger.read(id);
const ownsSession = (id, store = ledgerDir) =>
  withRunDb(
    store,
    (db) => db.prepare('SELECT owns_session FROM runs WHERE run_id = ?').get(id).owns_session,
  );
const deleteRun = (id, store = ledgerDir) =>
  withRunDb(store, (db) => db.prepare('DELETE FROM runs WHERE run_id = ?').run(id));
process.env.PI_CODING_AGENT_DIR = join(root, 'profile');
const binary = join(root, 'fake-pi.cjs');
writeFileSync(
  binary,
  `#!/usr/bin/env node
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
const argv = process.argv.slice(2);
const fork = argv.indexOf('--fork');
if (fork !== -1 && argv[fork + 1] === 'missing-fork-id') {
  console.error("No session found matching 'missing-fork-id'");
  process.exit(1);
}
if (stdin.startsWith('TERM_GATE:')) {
  const path = stdin.slice(10);
  process.on('SIGTERM', () => fs.writeFileSync(path + '.term', 'terminating'));
  fs.writeFileSync(path + '.ready', String(process.pid));
  setInterval(() => { if (fs.existsSync(path)) process.exit(0); }, 10);
} else if (stdin.startsWith('GATE:')) {
  const path = stdin.slice(5);
  while (!fs.existsSync(path)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
}
if (stdin.startsWith('BACKGROUND:')) {
  const [, code, path] = stdin.split(':');
  const child = require('node:child_process').spawn(process.execPath, ['-e', \`
    const fs = require('node:fs');
    const path = process.argv[1];
    fs.writeFileSync(path + '.ready', String(process.pid));
    setInterval(() => { if (fs.existsSync(path)) process.exit(0); }, 10);
  \`, path], { stdio: 'ignore' });
  child.unref();
  while (!fs.existsSync(path + '.ready')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  process.exitCode = Number(code);
}
if (stdin === 'LARGE_FAIL') {
  fs.writeFileSync(1, 'x'.repeat(32768) + 'OUT_END');
  fs.writeFileSync(2, 'y'.repeat(8192) + 'ERR_END');
  process.exit(31);
}
console.log(JSON.stringify({ stdin, argv, cwd: process.cwd() }));
`,
  { mode: 0o755 },
);
process.env.PI_PROC_BIN = binary;
const { default: piProc, readRunTree } = await import('../extensions/proc/index.ts');
let tool;
const hooks = new Map();
const notifications = [];
piProc({
  registerCommand() {},
  registerMessageRenderer() {},
  on: (event, callback) => hooks.set(event, callback),
  sendMessage(message, options) {
    for (const run of message.details.runs) {
      const saved = row(run.runId);
      assert.equal(saved.status, run.status);
      assert.ok(existsSync(run.logPath));
    }
    notifications.push({ message, options });
  },
  registerTool(value) {
    tool = value;
  },
});
const ctx = {
  cwd: root,
  hasUI: false,
  sessionManager: { getSessionId: () => 'process-tests' },
};
await hooks.get('session_start')({}, ctx);
const execute = (params, signal = new AbortController().signal) =>
  tool.execute('test', params, signal, () => {}, ctx);
const decode = (response) => {
  assert.notEqual(response.isError, true, response.content[0].text);
  const output = JSON.parse(response.content[0].text);
  assert.deepEqual(response.structuredContent, output);
  assert.ok(
    Value.Check(tool.outputSchema, output),
    JSON.stringify([...Value.Errors(tool.outputSchema, output)]),
  );
  return output;
};
const call = async (params) => decode(await execute(params));
const run = (params = {}) => call({ action: 'run', prompt: 'TASK', ...params });
const processes = new Set();
const gates = new Set();
const gate = () => {
  const path = join(root, randomUUID());
  gates.add(path);
  return path;
};
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

async function worker(ready, env = {}) {
  const child = fork(join(import.meta.dirname, 'process-child.mjs'), [], {
    cwd: root,
    env: { ...process.env, PI_PROC_TEST_CWD: root, PI_PROC_TEST_READY: ready, ...env },
    execArgv: ['--experimental-strip-types'],
    silent: true,
  });
  processes.add(child);
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.stdout.resume();
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  const message = () =>
    Promise.race([
      once(child, 'message').then(([value]) => value),
      exited.then((code) => {
        throw new Error(`Worker exited (${code}): ${stderr}`);
      }),
    ]);
  assert.equal(await message(), 'ready');
  return async (params) => {
    const response = message();
    child.send(params);
    const value = await response;
    assert.equal(await exited, 0, stderr);
    processes.delete(child);
    return value;
  };
}

function syntheticRun({ exit, ownsSession = false, ...fields } = {}, store = ledgerDir) {
  const runId = randomUUID();
  const dir = join(store, 'runs', runId);
  mkdirSync(dir);
  const state = {
    runId,
    sessionId: randomUUID(),
    cwd: root,
    mode: 'detached',
    status: 'running',
    pid: process.pid,
    startedAt: new Date().toISOString(),
    ...fields,
  };
  seedRun(store, state, { ownsSession });
  if (exit !== undefined) writeFileSync(join(dir, 'exit'), String(exit));
  return { runId, dir, sessionId: state.sessionId };
}

function savedSession(sessionDir, id) {
  const session = SessionManager.create(root, sessionDir, id ? { id } : undefined);
  writeFileSync(session.getSessionFile(), JSON.stringify(session.getHeader()) + '\n');
  return session;
}

afterAll(async () => {
  vi.useRealTimers();
  await hooks.get('session_shutdown')({}, ctx);
  ledger.close();
  for (const path of gates) writeFileSync(path, 'release');
  for (const child of processes) child.kill();
  // Let released detached wrappers record completion before removing their files.
  await pause();
  rmSync(root, { force: true, recursive: true });
});

test('relative PI_PROC_HOME supports a different child cwd and later run access', async () => {
  const cwd = join(realpathSync(root), 'relative-home-child');
  mkdirSync(cwd);
  const env = { PI_PROC_HOME: 'state' };
  const send = await worker(undefined, env);
  const result = decode(await send({ action: 'run', prompt: 'RELATIVE_HOME', cwd }));
  assert.equal(result.status, 'completed');
  assert.equal(result.exitCode, 0);
  const output = JSON.parse(result.result);
  assert.equal(output.stdin, 'RELATIVE_HOME');
  assert.equal(output.cwd, cwd);
  const dir = join(realpathSync(runs), result.runId);
  assert.equal(result.logPath, join(dir, 'stdout.log'));
  assert.equal(readFileSync(join(dir, 'prompt.txt'), 'utf8'), 'RELATIVE_HOME');
  assert.equal(readFileSync(join(dir, 'exit'), 'utf8'), '0');
  assert.equal(row(result.runId).status, 'completed');
  const reader = await worker(undefined, env);
  const waited = decode(await reader({ action: 'wait', runIds: [result.runId], timeoutMs: 0 }));
  assert.equal(waited.runs[0].status, 'completed');
  assert.equal(waited.runs[0].exitCode, 0);
  assert.equal(waited.runs[0].result, result.result);
  assert.equal(waited.runs[0].logPath, result.logPath);
});

test('launch intent survives completion and failure without a predecessor run', async () => {
  const sessionDir = join(root, 'resume-label-sessions');
  const saved = savedSession(sessionDir);
  const id = saved.getSessionId();
  const missing = join(sessionDir, 'new.jsonl');
  assert.equal(existsSync(missing), false);
  const args = ['--session-dir', sessionDir];
  const expected = new Map();
  for (const sessionId of [undefined, id, id.slice(0, 8), missing]) {
    const result = await run({ sessionId, args });
    const requested = sessionId !== undefined;
    assert.equal(result.status, 'completed');
    assert.equal(row(result.runId).resumeRequested, requested);
    assert.deepEqual(JSON.parse(result.result).argv.slice(0, 3), [
      '--print',
      requested ? '--session' : '--session-id',
      sessionId ?? result.sessionId,
    ]);
    expected.set(result.runId, {
      resumeRequested: requested ? true : undefined,
      status: 'finished',
    });
  }
  const failed = await run({ sessionId: randomUUID(), args, prompt: 'LARGE_FAIL' });
  assert.equal(failed.status, 'failed');
  assert.equal(row(failed.runId).resumeRequested, true);
  expected.set(failed.runId, { resumeRequested: true, status: 'failed' });

  const { rows } = await readRunTree(ctx.sessionManager.getSessionId());
  for (const [runId, projected] of expected) {
    const run = rows.find((row) => row.runId === runId);
    assert.equal(run?.resumeRequested, projected.resumeRequested);
    assert.equal(run?.status, projected.status);
    assert.equal(run?.depth, 0);
  }
});

test('launch records expected missing tracking only for unambiguous default Pi argv', async () => {
  const bin = join(root, 'tracking-bin');
  mkdirSync(bin);
  symlinkSync(binary, join(bin, 'pi'));
  const cases = [
    { args: ['--no-extensions'], disabled: true },
    { args: ['-ne', '--', '-e', 'message'], disabled: true },
    { args: ['--', '--no-extensions'] },
    { args: ['--name', '--no-extensions'] },
    { args: ['-ne', '-e', './unrelated.ts'] },
    { args: ['-ne', '--extension', 'npm:unrelated'] },
    { args: ['-ne', '--extension=builtin:example'] },
    { args: ['-ne', '--unknown', 'value'] },
    { args: ['-ne', '--thinking', 'invalid'] },
    { args: ['-ne', '--agent-dir', 'profile'] },
    { args: ['-ne', '--name', '--agent-dir', 'profile', '--api-key', '-e', './unrelated.ts'] },
    { args: ['-ne'], override: binary },
    { args: ['-ne'], override: 'pi' },
  ];
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
  const expected = new Map();
  try {
    for (const { args, disabled = false, override } of cases) {
      vi.stubEnv('PI_PROC_BIN', override);
      const result = await run({ args });
      const dir = join(runs, result.runId);
      const message = JSON.stringify({ args, override });
      assert.equal(result.status, 'completed', message);
      assert.deepEqual(JSON.parse(result.result).argv.slice(3), args, message);
      assert.equal(existsSync(join(dir, 'tracking-ready')), false, message);
      const mark = join(dir, 'tracking-disabled');
      assert.equal(existsSync(mark), disabled, message);
      if (disabled) assert.equal(statSync(mark).mode & 0o777, 0o600);
      expected.set(result.runId, { disabled, message });
    }
  } finally {
    vi.unstubAllEnvs();
  }
  const { rows } = await readRunTree(ctx.sessionManager.getSessionId());
  for (const [runId, { disabled, message }] of expected) {
    const projected = rows.find((row) => row.runId === runId);
    assert.equal(projected?.status, 'finished', message);
    assert.equal(projected.trackingUnconfirmed, disabled ? undefined : true, message);
  }
});

test('async fork owns a new destination even while its source is owned', async () => {
  const sourceRelease = gate();
  const forkRelease = gate();
  const source = await run({ mode: 'async', prompt: `GATE:${sourceRelease}` });
  try {
    const sourceOwner = row(source.runId);
    assert.equal(sourceOwner.ownsSession, true);
    const forked = await run({
      forkFrom: source.sessionId,
      mode: 'async',
      prompt: `GATE:${forkRelease}`,
    });
    assert.notEqual(forked.sessionId, source.sessionId);
    const destination = row(forked.runId);
    assert.equal(destination.sessionId, forked.sessionId);
    assert.equal(destination.resumeRequested, false);
    assert.equal(destination.ownsSession, true);
    const earlyResume = await execute({
      action: 'run',
      prompt: 'TASK',
      sessionId: forked.sessionId,
    });
    assert.equal(earlyResume.isError, true);
    assert.match(earlyResume.content[0].text, /already running/);

    writeFileSync(forkRelease, 'release');
    const waited = await call({ action: 'wait', runIds: [forked.runId], timeoutMs: 3000 });
    const [finished] = waited.runs;
    assert.equal(finished.runId, forked.runId);
    assert.equal(finished.sessionId, forked.sessionId);
    assert.equal(finished.status, 'completed');
    assert.deepEqual(row(source.runId), sourceOwner);

    const resumed = await run({ sessionId: finished.sessionId });
    assert.equal(resumed.status, 'completed');
    assert.equal(row(resumed.runId).resumeRequested, true);
    assert.deepEqual(JSON.parse(resumed.result).argv, ['--print', '--session', forked.sessionId]);
    assert.equal(row(forked.runId).ownsSession, false);
  } finally {
    writeFileSync(forkRelease, 'release');
    writeFileSync(sourceRelease, 'release');
    await call({ action: 'wait', runIds: [source.runId], timeoutMs: 3000 });
  }
});

test('async fork launch does not hide a missing source failure at completion', async () => {
  const forked = await run({ forkFrom: 'missing-fork-id', mode: 'async' });
  assert.equal(forked.status, 'running');
  const waited = await call({ action: 'wait', runIds: [forked.runId], timeoutMs: 3000 });
  const [failed] = waited.runs;
  assert.equal(failed.runId, forked.runId);
  assert.equal(failed.sessionId, forked.sessionId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.error, "No session found matching 'missing-fork-id'");
  assert.equal(row(forked.runId).resumeRequested, false);
});

test.each(['TASK', 'LARGE_FAIL'])(
  'real sync %s retains JSON diagnostics and adds display-only log paths',
  async (prompt) => {
    const args = { action: 'run', prompt };
    const response = await execute(args);
    const completed = decode(response);
    const failed = prompt === 'LARGE_FAIL';
    const logs = {
      stdout: join(runs, completed.runId, 'stdout.log'),
      stderr: join(runs, completed.runId, 'stderr.log'),
    };
    assert.equal(completed.status, failed ? 'failed' : 'completed');
    assert.equal(completed.exitCode, failed ? 31 : 0);
    const waited = await call({ action: 'wait', runIds: [completed.runId] });
    assert.equal(
      response.content[0].text,
      JSON.stringify({ action: 'run', ...waited.runs[0] }),
      'Sync model JSON keeps the original wait result shape and key order',
    );
    assert.equal(completed.mode, undefined);
    assert.deepEqual(response.details, {
      promptPath: join(runs, completed.runId, 'prompt.txt'),
      logs,
    });
    assert.equal(readFileSync(response.details.promptPath, 'utf8'), args.prompt);
    const render = (value, expanded) =>
      tool
        .renderResult(
          value,
          { expanded, isPartial: false },
          { fg: (_color, text) => text },
          { args, isError: false },
        )
        .render(120)
        .join('\n');
    assert.equal(render(response, false), render({ ...response, details: undefined }, false));
    const expanded = render(response, true);
    const text = stripVTControlCharacters(expanded);
    assert.ok(text.indexOf('Files:') < text.indexOf('Output:'));
    assert.ok(text.includes(`  Exit code: ${completed.exitCode}`));
    for (const [label, path] of Object.entries({ prompt: response.details.promptPath, ...logs })) {
      assert.ok(existsSync(path));
      assert.ok(expanded.includes(pathToFileURL(path).href));
      assert.ok(expanded.includes(`\x1b[4m${label}\x1b[24m`));
    }
    if (failed) {
      assert.match(text, /✕ Failed · exit 31/);
      assert.match(text, /OUT_END/);
      assert.match(text, /Error:/);
      assert.match(text, /ERR_END/);
      assert.ok(completed.error.includes('ERR_END'));
    } else {
      assert.match(text, /✓ Completed/);
      assert.match(text, /TASK/);
    }
  },
);

test.each(['complete', 'abort', 'throw'])(
  'real sync publishes one display-only running snapshot before %s',
  async (outcome) => {
    const release = gate();
    const args = { action: 'run', prompt: `GATE:${release}` };
    const controller = new AbortController();
    const updates = [];
    const order = [];
    let response;
    try {
      response = await tool.execute(
        'preview',
        args,
        controller.signal,
        (update) => {
          updates.push(update);
          order.push('preview');
          if (outcome === 'abort') controller.abort();
          else writeFileSync(release, 'release');
          if (outcome === 'throw') throw new Error('UI failed');
        },
        ctx,
      );
      order.push('result');
      if (outcome === 'abort') {
        assert.equal(existsSync(release), false, 'Process gate remains closed after cancellation');
        assert.equal(decode(response).status, 'running');
      }
    } finally {
      writeFileSync(release, 'release');
    }
    assert.deepEqual(order, ['preview', 'result']);
    assert.equal(updates.length, 1);
    const [preview] = updates;
    assert.deepEqual(preview.content, []);
    const completed = decode(response);
    const { runId, sessionId } = completed;
    const logs = {
      stdout: join(runs, runId, 'stdout.log'),
      stderr: join(runs, runId, 'stderr.log'),
    };
    assert.deepEqual(preview.details, {
      runningPreview: { runId, sessionId, status: 'running' },
      promptPath: join(runs, runId, 'prompt.txt'),
      logs,
    });
    const render = (expanded, value = preview, isPartial = true) =>
      tool
        .renderResult(
          value,
          { expanded, isPartial },
          { fg: (_color, text) => text },
          { args, isError: false, executionStarted: true },
        )
        .render(120)
        .join('\n');
    assert.equal(render(false), '');
    const raw = render(true);
    assert.equal(
      stripVTControlCharacters(raw)
        .split('\n')
        .map((line) => line.trimEnd())
        .join('\n'),
      `  Run:     ${runId}\n  Session: ${sessionId}\n  Status:  running\n  Files:   prompt  stdout  stderr`,
    );
    for (const [label, path] of Object.entries({ prompt: response.details.promptPath, ...logs })) {
      assert.ok(raw.includes(pathToFileURL(path).href));
      assert.ok(raw.includes(`\x1b[4m${label}\x1b[24m`));
    }
    if (outcome === 'abort') {
      const final = render(true, response, false);
      const text = stripVTControlCharacters(final);
      assert.match(text, /^Still running · /);
      assert.match(text, /Status:\s+running/);
      assert.doesNotMatch(text, /Completed|Failed|Exit code:|Status:\s+(?:completed|failed)/);
      const links = [
        ...final.matchAll(
          /\x1b\]8;;([^\x07\x1b]*)(?:\x07|\x1b\\)\x1b\[4m(prompt|stdout|stderr)\x1b\[24m\x1b\]8;;(?:\x07|\x1b\\)/g,
        ),
      ];
      assert.deepEqual(
        links.map(([, url, label]) => [label, url]),
        Object.entries({ prompt: response.details.promptPath, ...logs }).map(([label, path]) => [
          label,
          pathToFileURL(path).href,
        ]),
      );
      assert.equal(
        render(false, response, false).trimEnd(),
        `Still running · ${runId.slice(0, 8)}`,
      );
    }
    assert.equal(completed.status, outcome === 'abort' ? 'running' : 'completed');
    assert.equal(completed.mode, undefined);
    assert.deepEqual(response.details, {
      promptPath: join(runs, completed.runId, 'prompt.txt'),
      logs,
    });
    assert.equal(readFileSync(response.details.promptPath, 'utf8'), args.prompt);
    assert.equal(notifications.length, 0);
    const final = await call({ action: 'wait', runIds: [runId] });
    assert.equal(final.runs[0].status, 'completed');
  },
);

test('aborted sync returns a starting status if the final read sees that persisted status', async () => {
  const release = gate();
  const controller = new AbortController();
  try {
    const response = await tool.execute(
      'reread-starting',
      { action: 'run', prompt: `GATE:${release}` },
      controller.signal,
      ({ details: { runningPreview } }) => {
        controller.abort();
        withRunDb(ledgerDir, (db) =>
          db
            .prepare(
              "UPDATE runs SET status = 'starting', pid = NULL, process_identity = NULL, revision = revision + 1 WHERE run_id = ?",
            )
            .run(runningPreview.runId),
        );
      },
      ctx,
    );
    const output = decode(response);
    const { runId, sessionId } = output;
    assert.deepEqual(output, { action: 'run', runId, sessionId, status: 'starting' });
    writeFileSync(release, 'release');
    await call({ action: 'wait', runIds: [runId] });
  } finally {
    writeFileSync(release, 'release');
    controller.abort();
  }
});

test('real wait snapshots link the exact written prompt without adding model fields', async () => {
  const release = gate();
  const prompt = `GATE:${release}`;
  const launchedResponse = await execute({ action: 'run', mode: 'async', prompt });
  const launched = decode(launchedResponse);
  const promptPath = join(runs, launched.runId, 'prompt.txt');
  const updates = [];
  let response;
  try {
    response = await tool.execute(
      'wait-links',
      { action: 'wait', runIds: [launched.runId] },
      new AbortController().signal,
      (update) => {
        updates.push(update);
        writeFileSync(release, 'release');
      },
      ctx,
    );
  } finally {
    writeFileSync(release, 'release');
  }
  assert.ok(updates.length > 0);
  assert.ok(updates.every((update) => update.content.length === 0));
  for (const update of updates) {
    assert.equal(update.details.waitPreview[0].promptPath, promptPath);
    assert.equal(readFileSync(update.details.waitPreview[0].promptPath, 'utf8'), prompt);
  }
  const [row] = response.details.waitPreview;
  assert.equal(row.promptPath, promptPath);
  assert.equal(readFileSync(row.promptPath, 'utf8'), prompt);
  const output = decode(response);
  assert.equal(output.runs[0].status, 'completed');
  assert.equal(
    response.content[0].text,
    JSON.stringify(await call({ action: 'wait', runIds: [launched.runId], timeoutMs: 0 })),
  );
  assert.ok(!response.content[0].text.includes('promptPath'));
  for (const snapshot of [updates[0], response]) {
    const raw = tool
      .renderResult(
        snapshot,
        { expanded: true, isPartial: snapshot !== response },
        { fg: (_color, text) => text },
        { args: { action: 'wait' } },
      )
      .render(120)
      .join('\n');
    assert.ok(raw.includes(pathToFileURL(promptPath).href));
    assert.match(stripVTControlCharacters(raw), /prompt  stdout  stderr/);
  }
});

test('wait without a written prompt keeps log metadata but invents no prompt link', async () => {
  const { runId } = syntheticRun();
  const response = await execute({ action: 'wait', runIds: [runId], timeoutMs: 0 });
  const [row] = response.details.waitPreview;
  assert.equal(row.promptPath, undefined);
  assert.equal(existsSync(join(runs, runId, 'prompt.txt')), false);
  const raw = tool
    .renderResult(
      response,
      { expanded: true, isPartial: false },
      { fg: (_color, text) => text },
      { args: { action: 'wait' } },
    )
    .render(120)
    .join('\n');
  assert.ok(!raw.includes('\x1b[4mprompt'));
  assert.ok(raw.includes(pathToFileURL(join(runs, runId, 'stdout.log')).href));
});

test('real async exits persist and notify without wait, including failure diagnostics', async () => {
  for (const prompt of ['TASK', 'LARGE_FAIL']) {
    const before = notifications.length;
    const args = { action: 'run', mode: 'async', prompt };
    const response = await execute(args);
    const launched = decode(response);
    assert.deepEqual(launched, {
      action: 'run',
      runId: launched.runId,
      sessionId: launched.sessionId,
      status: 'running',
      mode: 'async',
    });
    assert.equal(response.content[0].text, JSON.stringify(launched));
    const logs = {
      stdout: join(runs, launched.runId, 'stdout.log'),
      stderr: join(runs, launched.runId, 'stderr.log'),
    };
    assert.deepEqual(response.details, {
      promptPath: join(runs, launched.runId, 'prompt.txt'),
      logs,
    });
    assert.equal(readFileSync(response.details.promptPath, 'utf8'), args.prompt);
    const render = (expanded) =>
      tool
        .renderResult(
          response,
          { expanded, isPartial: false },
          { fg: (_color, text) => text },
          {
            args,
            isError: false,
          },
        )
        .render(120)
        .join('\n');
    const expanded = render(true);
    assert.equal(
      stripVTControlCharacters(expanded)
        .split('\n')
        .map((line) => line.trimEnd())
        .join('\n'),
      `↗ Launched · ${launched.runId.slice(0, 8)}\n  Run:     ${launched.runId}\n  Session: ${launched.sessionId}\n  Status:  running\n  Files:   prompt  stdout  stderr\n  /proc ls`,
    );
    for (const [label, path] of Object.entries({ prompt: response.details.promptPath, ...logs })) {
      assert.ok(expanded.includes(pathToFileURL(path).href));
      assert.ok(expanded.includes(`\x1b[4m${label}\x1b[24m`));
    }
    assert.equal(render(false), `↗ Launched · ${launched.runId.slice(0, 8)}`);
    assert.equal(notifications.length, before);
    const deadline = Date.now() + 3000;
    while (notifications.length === before && Date.now() < deadline) await pause();
    assert.equal(notifications.length, before + 1);
    const { message, options } = notifications.at(-1);
    assert.deepEqual(options, { deliverAs: 'followUp', triggerTurn: true });
    const notice = message.details.runs[0];
    assert.equal(notice.runId, launched.runId);
    assert.equal(notice.status, prompt === 'TASK' ? 'completed' : 'failed');
    if (prompt === 'LARGE_FAIL') {
      assert.equal(notice.exitCode, 31);
      assert.match(notice.summary, /y/);
    }
    const full = await call({ action: 'wait', runIds: [launched.runId] });
    assert.equal(full.runs[0].status, notice.status);
    assert.equal(notifications.length, before + 1);
  }
});

test('real timeout and cancellation stop waiting, not the child or eventual notification', async () => {
  const before = notifications.length;
  const release = gate();
  const launched = await run({ mode: 'async', prompt: `GATE:${release}` });
  const timed = await call({ action: 'wait', runIds: [launched.runId], timeoutMs: 10 });
  assert.equal(timed.timedOut, true);
  const controller = new AbortController();
  const waiting = execute({ action: 'wait', runIds: [launched.runId] }, controller.signal);
  controller.abort();
  assert.equal(decode(await waiting).runs[0].status, 'running');
  writeFileSync(release, 'release');
  const deadline = Date.now() + 3000;
  while (notifications.length === before && Date.now() < deadline) await pause();
  assert.equal(notifications.length, before + 1);
  assert.equal(notifications.at(-1).message.details.runs[0].runId, launched.runId);
});

test('pre-aborted and invalid session selections create no run and spawn nothing', async () => {
  const storedIds = () =>
    withRunDb(ledgerDir, (db) => db.prepare('SELECT run_id FROM runs ORDER BY run_id').all());
  const before = readdirSync(runs);
  const beforeIds = storedIds();
  const signal = AbortSignal.abort();
  const response = await execute({ action: 'run', prompt: 'TASK' }, signal);
  assert.equal(response.isError, true);
  assert.equal(response.content[0].text, 'pi_process: Run aborted before launch');
  for (const [params, message] of [
    [{ sessionId: '' }, 'sessionId cannot be empty'],
    [{ sessionId: ' \n\t' }, 'sessionId cannot be empty'],
    [{ forkFrom: '' }, 'forkFrom cannot be empty'],
    [{ forkFrom: ' \n\t' }, 'forkFrom cannot be empty'],
    [{ forkFrom: 'source', sessionId: 'resume' }, 'Specify forkFrom or sessionId, not both'],
    [{ forkFrom: 'source', args: ['--fork', 'other'] }, 'Pi manages --fork; remove it from args'],
  ]) {
    const invalid = await execute({ action: 'run', prompt: 'TASK', ...params });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.content[0].text, `pi_process: ${message}`);
  }
  assert.deepEqual(readdirSync(runs), before);
  assert.deepEqual(storedIds(), beforeIds);
});

test('an abort during the final ledger transition leaves the wrapper ungated', async () => {
  const { RunLedger } = await import('../extensions/proc/ledger.ts');
  const controller = new AbortController();
  const persistRunning = RunLedger.prototype.markRunning;
  let persisted;
  const transition = vi
    .spyOn(RunLedger.prototype, 'markRunning')
    .mockImplementationOnce(async function (...args) {
      persisted = await persistRunning.apply(this, args);
      assert.equal(row(persisted.runId).status, 'running');
      assert.equal(existsSync(join(runs, persisted.runId, 'start')), false);
      controller.abort();
      return persisted;
    });
  try {
    const response = await execute({ action: 'run', prompt: 'TASK' }, controller.signal);
    const { runId, sessionId } = persisted;
    assert.equal(response.isError, true);
    assert.equal(
      response.content[0].text,
      `pi_process: Run aborted before launch\nrunId: ${runId}\nsessionId: ${sessionId}`,
    );
    assert.equal(row(runId).status, 'failed');
    assert.equal(row(runId).error, 'Run aborted before launch');
    assert.equal(existsSync(join(runs, runId, 'start')), false);
    assert.equal(existsSync(join(runs, runId, 'stdout.log')), false);
  } finally {
    transition.mockRestore();
  }
});

test.each([false, true])(
  'result retrieval errors retain stored IDs (resumed: %s)',
  async (resumed) => {
    const sessionId = resumed ? savedSession().getSessionId() : undefined;
    const release = gate();
    const before = new Set(readdirSync(runs));
    const pending = execute({ action: 'run', prompt: `TERM_GATE:${release}`, sessionId });
    const deadline = Date.now() + 3000;
    while (!existsSync(`${release}.ready`) && Date.now() < deadline) await pause();
    assert.ok(existsSync(`${release}.ready`), 'Pi child started');
    const added = readdirSync(runs).filter((id) => !before.has(id));
    assert.equal(added.length, 1);
    const dir = join(runs, added[0]);
    const state = row(added[0]);
    if (resumed) assert.equal(state.sessionId, sessionId);
    const stdout = join(dir, 'stdout.log');
    rmSync(stdout);
    mkdirSync(stdout);
    writeFileSync(release, 'release');
    try {
      const response = await pending;
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /^pi_process: EISDIR: .*read/);
      assert.ok(
        response.content[0].text.endsWith(`\nrunId: ${state.runId}\nsessionId: ${state.sessionId}`),
      );
      assert.doesNotMatch(response.content[0].text, /status:/);
      assert.equal(ownsSession(state.runId), 1);
    } finally {
      rmSync(stdout, { recursive: true });
      writeFileSync(stdout, '');
    }
    const recovered = await call({ action: 'wait', runIds: [state.runId] });
    assert.equal(recovered.runs[0].runId, state.runId);
    assert.equal(recovered.runs[0].sessionId, state.sessionId);
    assert.equal(recovered.runs[0].status, 'completed');
  },
);

test('output tails are bounded while full logs and private prompt remain on disk', async () => {
  const result = await run({ prompt: 'LARGE_FAIL' });
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 31);
  assert.match(result.result, /^\[truncated; see log\]\n/);
  assert.match(result.result, /OUT_END$/);
  assert.ok(Buffer.byteLength(result.result) <= 24 * 1024 + 21);
  assert.match(result.error, /^\[truncated; see log\]\n/);
  assert.match(result.error, /ERR_END$/);
  assert.ok(Buffer.byteLength(result.error) <= 4096 + 21);
  assert.ok(statSync(result.logPath).size > 24 * 1024);
  assert.equal(statSync(join(runs, result.runId, 'prompt.txt')).mode & 0o777, 0o600);
});

test('a pending wait reports a SQLite query error and releases its watcher, timers, and abort listener', async () => {
  const isolatedHome = join(root, 'wait-query-error');
  const store = join(isolatedHome, 'ledger');
  const controller = new AbortController();
  const { signal } = controller;
  const watchers = () =>
    process.getActiveResourcesInfo().filter((type) => type === 'FSEventWrap').length;
  try {
    (await openTestLedger(store)).close();
    const { runId } = syntheticRun({}, store);

    // The extension captures the ledger path at import time.
    let waitTool;
    process.env.PI_PROC_HOME = isolatedHome;
    try {
      vi.resetModules();
      const { default: isolatedProc } = await import('../extensions/proc/index.ts');
      isolatedProc({
        registerCommand() {},
        registerMessageRenderer() {},
        on() {},
        registerTool(value) {
          waitTool = value;
        },
      });
    } finally {
      process.env.PI_PROC_HOME = home;
    }

    const before = watchers();
    vi.useFakeTimers();
    const pending = waitTool.execute(
      'wait-query-error',
      { action: 'wait', runIds: [runId], timeoutMs: 10_000 },
      signal,
      undefined,
      ctx,
    );
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(watchers(), before + 1);
    assert.equal(vi.getTimerCount(), 2);
    assert.equal(getEventListeners(signal, 'abort').length, 1);

    withRunDb(store, (db) => db.exec('DROP TABLE runs'));
    await vi.advanceTimersByTimeAsync(5_000);
    const response = await pending;
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /^pi_process: no such table: runs$/);
    assert.equal(response.structuredContent, undefined);
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(getEventListeners(signal, 'abort').length, 0);
    await vi.waitFor(() => assert.equal(watchers(), before));
  } finally {
    controller.abort();
    vi.useRealTimers();
    rmSync(isolatedHome, { force: true, recursive: true });
  }
});

test('admission releases historical owners without altering artifacts or rewriting settled history', async () => {
  const session = savedSession();
  const transcript = session.getSessionFile();
  const source = readFileSync(transcript, 'utf8');
  const history = [
    syntheticRun({
      ownsSession: true,
      sessionId: session.getSessionId(),
      status: 'completed',
      exit: 0,
      exitCode: 0,
      finishedAt: new Date().toISOString(),
      pid: null,
    }),
    syntheticRun({ ownsSession: true, exit: 31, pid: 1073741824 }),
    syntheticRun({
      ownsSession: true,
      status: 'starting',
      pid: null,
      startedAt: '2000-01-01T00:00:00.000Z',
    }),
  ];
  const artifacts = ['prompt.txt', 'stdout.log', 'stderr.log', 'final.json'];
  for (const { dir, runId } of history)
    for (const file of artifacts) writeFileSync(join(dir, file), `${runId}:${file}`);
  try {
    await run();
    for (const { dir, runId } of history) {
      assert.equal(ownsSession(runId), 0);
      for (const file of artifacts)
        assert.equal(readFileSync(join(dir, file), 'utf8'), `${runId}:${file}`);
    }
    const waited = await call({ action: 'wait', runIds: history.map(({ runId }) => runId) });
    assert.deepEqual(
      waited.runs.map(({ status, exitCode }) => [status, exitCode]),
      [
        ['completed', 0],
        ['failed', 31],
        ['failed', null],
      ],
    );
    const settled = history.map(({ runId }) => row(runId));
    await run();
    assert.deepEqual(
      history.map(({ runId }) => row(runId)),
      settled,
    );
    const resumed = await run({ sessionId: session.getSessionId() });
    assert.equal(resumed.status, 'completed');
    assert.ok(JSON.parse(resumed.result).argv.includes(session.getSessionId()));
    assert.equal(readFileSync(transcript, 'utf8'), source);
  } finally {
    for (const { runId } of history) deleteRun(runId);
  }
});

test('admission retains startup-grace and live ownership', async () => {
  const live = syntheticRun({ ownsSession: true });
  const starting = syntheticRun({ ownsSession: true, status: 'starting', pid: null });
  try {
    await run();
    for (const { runId } of [live, starting]) assert.equal(ownsSession(runId), 1);
    assert.equal(row(starting.runId).status, 'starting');
  } finally {
    for (const { runId, dir } of [live, starting]) {
      deleteRun(runId);
      rmSync(dir, { recursive: true });
    }
  }
});

test('concurrent processes reserve a completed session only once, then wait and resume', async () => {
  const sessionId = randomUUID();
  const first = await run({ sessionId });
  assert.equal(first.status, 'completed');
  assert.equal(row(first.runId).status, 'completed');
  const release = gate();
  const workers = await Promise.all(Array.from({ length: 4 }, () => worker()));
  const responses = await Promise.all(
    workers.map((send) =>
      send({ action: 'run', prompt: `GATE:${release}`, sessionId, mode: 'detached' }),
    ),
  );
  const accepted = responses.filter((response) => !response.isError);
  assert.equal(accepted.length, 1);
  for (const response of responses.filter((response) => response.isError))
    assert.match(response.content[0].text, /already running/);
  const active = decode(accepted[0]);
  assert.equal(ownsSession(first.runId), 0);
  assert.equal(ownsSession(active.runId), 1);
  const historical = await call({ action: 'wait', runIds: [first.runId], timeoutMs: 0 });
  assert.equal(historical.runs[0].status, 'completed');
  assert.equal(ownsSession(active.runId), 1);
  const timed = await call({ action: 'wait', runIds: [active.runId], timeoutMs: 30 });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.runs[0].status, 'running');
  const pending = call({ action: 'wait', runIds: [active.runId], timeoutMs: 3000 });
  writeFileSync(release, 'release');
  const completed = await pending;
  assert.equal(completed.timedOut, false);
  assert.equal(completed.runs[0].status, 'completed');
  const resumed = await run({ sessionId });
  assert.equal(resumed.status, 'completed');
  const argv = JSON.parse(resumed.result).argv;
  assert.equal(argv[argv.indexOf('--session') + 1], sessionId);
  assert.equal(ownsSession(active.runId), 0);
  assert.equal(statSync(join(ledgerDir, 'ledger.sqlite')).mode & 0o777, 0o600);
}, 20000);

// Give each cold worker startup its own test budget, retaining the full alias matrix.
test.each(['id', 'file', 'relative file', 'prefix', 'link', 'relative link', 'file URL'])(
  'native %s excludes all session aliases without changing ownership',
  async (selector) => {
    const session = savedSession();
    const id = session.getSessionId();
    const file = session.getSessionFile();
    const source = readFileSync(file, 'utf8');
    const link = join(root, `${id}-link.jsonl`);
    symlinkSync(file, link);
    const aliases = {
      id,
      file,
      'relative file': relative(root, file),
      prefix: id.slice(0, 8),
      link,
      'relative link': relative(root, link),
      'file URL': pathToFileURL(file).href,
    };
    const sessionId = aliases[selector];
    const release = gate();
    const send = await worker();
    const first = decode(
      await send({ action: 'run', prompt: `GATE:${release}`, sessionId, mode: 'detached' }),
    );
    const owner = row(first.runId);
    assert.equal(owner.ownsSession, true);
    try {
      for (const alias of Object.values(aliases)) {
        const response = await execute({ action: 'run', prompt: 'TASK', sessionId: alias });
        assert.equal(
          response.isError,
          true,
          `accepted ${alias} while ${sessionId} owns the session`,
        );
        assert.match(response.content[0].text, /already running/);
        assert.doesNotMatch(response.content[0].text, /runId:|sessionId:/);
      }
      const otherCwd = await execute({ action: 'run', prompt: 'TASK', sessionId: file, cwd: '..' });
      assert.equal(otherCwd.isError, true);
      assert.match(otherCwd.content[0].text, /already running/);
      assert.deepEqual(row(first.runId), owner);
    } finally {
      writeFileSync(release, 'release');
      await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
    }
    assert.equal(readFileSync(file, 'utf8'), source);
  },
);

test.each(['cli', 'env', 'settings'])(
  '%s session storage resolves ID/path aliases using native precedence',
  async (option) => {
    const sessionDir = join(root, `sessions-${option}`);
    const session = savedSession(sessionDir);
    const settings = join(root, '.pi', 'settings.json');
    mkdirSync(join(root, '.pi'), { recursive: true });
    writeFileSync(
      settings,
      JSON.stringify({
        sessionDir:
          option === 'settings' ? relative(root, sessionDir) : join(root, 'unused-settings'),
      }),
    );
    const previous = process.env.PI_CODING_AGENT_SESSION_DIR;
    if (option !== 'settings')
      process.env.PI_CODING_AGENT_SESSION_DIR =
        option === 'env' ? relative(root, sessionDir) : join(root, 'unused-env');
    else delete process.env.PI_CODING_AGENT_SESSION_DIR;
    const args = option === 'cli' ? ['--session-dir', relative(root, sessionDir)] : [];
    const release = gate();
    let first;
    try {
      const send = await worker();
      first = decode(
        await send({
          action: 'run',
          prompt: `GATE:${release}`,
          sessionId: session.getSessionId().slice(0, 8),
          mode: 'detached',
          args,
        }),
      );
      const response = await execute({
        action: 'run',
        prompt: 'TASK',
        sessionId: session.getSessionFile(),
        args,
      });
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /already running/);
    } finally {
      writeFileSync(release, 'release');
      if (first) await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
      rmSync(settings);
      if (previous === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previous;
    }
  },
);

test('path-based admission reads only the header of a large saved transcript', async () => {
  const session = savedSession();
  const file = session.getSessionFile();
  // Sparse, larger than readFileSync can load. Native discovery only needs the header.
  truncateSync(file, 3 * 1024 ** 3);
  const release = gate();
  const send = await worker();
  const first = decode(
    await send({ action: 'run', prompt: `GATE:${release}`, sessionId: file, mode: 'detached' }),
  );
  try {
    const response = await execute({
      action: 'run',
      prompt: 'TASK',
      sessionId: session.getSessionId(),
    });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /already running/);
  } finally {
    writeFileSync(release, 'release');
    await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
    rmSync(file);
  }
});

test.each(['prefix', 'utf8', 'no-newline', 'limit-eof', 'limit-newline', 'empty'])(
  'path admission preserves native header handling (%s)',
  async (variant) => {
    const session = savedSession();
    const file = session.getSessionFile();
    const header = JSON.stringify({ ...session.getHeader(), note: '🦉'.repeat(4096) });
    const source = {
      prefix: `\nmalformed JSON\nnull\nfalse\n0\n${header}\n`,
      utf8: `${header}\n`,
      'no-newline': header,
      'limit-eof': ' '.repeat(1024 ** 2 - Buffer.byteLength(header)) + header,
      'limit-newline': ' '.repeat(1024 ** 2 - Buffer.byteLength(header) - 1) + header + '\n',
      empty: '',
    }[variant];
    writeFileSync(file, source);
    const state = syntheticRun({ sessionId: file, ownsSession: true });
    try {
      const response = await execute({ action: 'run', prompt: 'TASK', sessionId: file });
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /already running/);
      assert.equal(readFileSync(file, 'utf8'), source);
    } finally {
      deleteRun(state.runId);
      rmSync(state.dir, { recursive: true });
      rmSync(file);
    }
  },
);

test.each([
  ['oversized', ' '.repeat(1024 ** 2 + 1), /Session header exceeds/],
  ['non-header', '{"type":"message","id":"wrong"}\n', /Invalid session file/],
  ['invalid ID', '{"type":"session","id":42}\n', /Invalid session file/],
])('path admission fails closed on an %s header', async (_name, source, pattern) => {
  const session = savedSession();
  const file = session.getSessionFile();
  writeFileSync(file, source + JSON.stringify(session.getHeader()) + '\n');
  const state = syntheticRun({ sessionId: file, ownsSession: true });
  try {
    const response = await execute({ action: 'run', prompt: 'TASK', sessionId: file });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, pattern);
    assert.equal(ownsSession(state.runId), 1);
  } finally {
    deleteRun(state.runId);
    rmSync(state.dir, { recursive: true });
    rmSync(file);
  }
});

test('an active prefix cannot resolve through a different caller storage directory', async () => {
  const session = savedSession(join(root, 'custom-prefix-sessions'));
  const prefix = session.getSessionId().slice(0, 8);
  savedSession(undefined, prefix + randomUUID().slice(8));
  const release = gate();
  const send = await worker();
  const first = decode(
    await send({
      action: 'run',
      prompt: `GATE:${release}`,
      mode: 'detached',
      sessionId: prefix,
      args: ['--session-dir', session.getSessionDir()],
    }),
  );
  try {
    const response = await execute({
      action: 'run',
      prompt: 'TASK',
      sessionId: session.getSessionFile(),
    });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /already running/);
  } finally {
    writeFileSync(release, 'release');
    await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
  }
});

test('fresh-run exclusion survives native session file creation', async () => {
  const release = gate();
  const send = await worker();
  const first = decode(await send({ action: 'run', prompt: `GATE:${release}`, mode: 'detached' }));
  try {
    for (const byPath of [false, true]) {
      const sessionId = byPath
        ? savedSession(undefined, first.sessionId).getSessionFile()
        : first.sessionId;
      const response = await execute({ action: 'run', prompt: 'TASK', sessionId });
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /already running/);
    }
  } finally {
    writeFileSync(release, 'release');
    await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
  }
});

test.each([0, 31])(
  'recorded completion with exit %s retains the session while a background descendant is live',
  async (code) => {
    const release = gate();
    let pid;
    let first;
    try {
      first = await run({ prompt: `BACKGROUND:${code}:${release}` });
      assert.equal(first.status, code === 0 ? 'completed' : 'failed');
      assert.equal(first.exitCode, code);
      pid = Number(readFileSync(`${release}.ready`, 'utf8'));
      process.kill(pid, 0);
      const state = row(first.runId);
      process.kill(-state.pid, 0);
      await run();
      assert.equal(ownsSession(first.runId), 1);
      const rejected = await execute({ action: 'run', prompt: 'TASK', sessionId: first.sessionId });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /already running/);
      process.kill(pid, 0);
    } finally {
      writeFileSync(release, 'release');
      if (pid) {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0);
          } catch (error) {
            if (error.code === 'ESRCH') break;
            throw error;
          }
          await pause();
        }
      }
    }
    const resumed = await run({ sessionId: first.sessionId });
    assert.equal(resumed.status, 'completed');
    assert.equal(ownsSession(first.runId), 0);
  },
);

test('a run deadline claims the run while an explicit stop is still pending', async () => {
  const release = gate();
  const prompt = `TERM_GATE:${release}`;
  const timeoutMs = 60_000;
  const reason = `Pi run timed out after ${timeoutMs} ms`;
  const nativeSetTimeout = setTimeout;
  let expire;
  const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms, ...args) => {
    if (ms === timeoutMs) expire = callback;
    return nativeSetTimeout(callback, ms, ...args);
  });
  const kill = vi.spyOn(process, 'kill');
  let runIds;
  let pid;
  let stopping;
  let stopped;
  let signals;
  try {
    const { runId } = await run({ mode: 'async', prompt, timeoutMs });
    runIds = [runId];
    pid = row(runId).pid;
    assert.equal(typeof expire, 'function');
    await vi.waitFor(() => assert.ok(existsSync(`${release}.ready`)));
    stopping = call({ action: 'stop', runIds }).then((result) => (stopped = result));
    await vi.waitFor(() => assert.ok(existsSync(`${release}.term`)));

    // Fire the actual deadline callback only after the explicit stop sent TERM.
    expire();
    const poll = await call({ action: 'wait', runIds, timeoutMs: 0 });
    assert.equal(stopped, undefined, 'the stop still owns cleanup');
    assert.equal(row(runId).error, reason, 'the deadline was committed before stop finished');
    assert.equal(poll.runs[0].status, 'running');
    assert.equal(poll.runs[0].error, reason);
  } finally {
    writeFileSync(release, 'release');
    try {
      await stopping;
      signals = kill.mock.calls.filter(([target, signal]) => target === -pid && signal !== 0);
    } finally {
      kill.mockRestore();
      timer.mockRestore();
    }
  }
  const [{ outcome, ...finished }] = stopped.runs;
  assert.equal(outcome, 'stopped');
  assert.equal(finished.status, 'failed');
  assert.equal(finished.error, reason);
  assert.equal(finished.exitCode, 0);
  assert.equal(JSON.parse(finished.result).stdin, prompt);
  assert.deepEqual(signals, [[-pid, 'SIGTERM']]);
  assert.deepEqual(await call({ action: 'wait', runIds, timeoutMs: 0 }), {
    runs: [finished],
    timedOut: false,
  });
});

test('parent exit keeps ownership until a cooperatively terminating process group is gone', async () => {
  const release = gate();
  const ready = `${release}.ready`;
  const send = await worker(ready);
  const first = decode(
    await send({ action: 'run', prompt: `TERM_GATE:${release}`, mode: 'async' }),
  );
  const pid = Number(readFileSync(ready, 'utf8'));
  const until = async (predicate) => {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) await pause();
    assert.ok(predicate());
  };
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  };
  try {
    await until(() => existsSync(`${release}.term`));
    assert.ok(alive());
    const state = row(first.runId);
    assert.equal(state.exitCode, undefined);
    assert.equal(state.stoppedAt, undefined, 'parent-exit TERM is not an explicit stop');
    assert.ok(!existsSync(join(runs, first.runId, 'exit')));
    // Model an observer recording the failure before the original group has exited.
    withRunDb(ledgerDir, (db) =>
      db
        .prepare(
          "UPDATE runs SET status = 'failed', finished_at = ?, revision = revision + 1 WHERE run_id = ?",
        )
        .run(new Date().toISOString(), first.runId),
    );
    await run();
    assert.equal(ownsSession(first.runId), 1);
    const contender = await worker();
    const rejected = await contender({ action: 'run', prompt: 'TASK', sessionId: first.sessionId });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /already running/);
    assert.equal(ownsSession(first.runId), 1);
    writeFileSync(release, 'release');
    await until(() => !alive());
    await until(
      () =>
        !execFileSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' })
          .trim()
          .split('\n')
          .some((row) => {
            const [pgid, stat] = row.trim().split(/\s+/);
            return Number(pgid) === state.pid && !/^[ZX]/.test(stat);
          }),
    );
    assert.equal(readFileSync(join(runs, first.runId, 'exit'), 'utf8'), '0');
    const resumed = await run({ sessionId: first.sessionId });
    assert.equal(resumed.status, 'completed');
    assert.equal(ownsSession(first.runId), 0);
    assert.equal(row(first.runId).stoppedAt, undefined);
  } finally {
    writeFileSync(release, 'release');
  }
});

test('parent-exit TERM bounds wrapper lifetime while an ignoring child retains session ownership', async () => {
  const release = gate();
  const send = await worker(`${release}.ready`);
  const first = decode(
    await send({ action: 'run', prompt: `TERM_GATE:${release}`, mode: 'async' }),
  );
  const pid = Number(readFileSync(`${release}.ready`, 'utf8'));
  const state = row(first.runId);
  const group = () =>
    execFileSync('/bin/ps', ['-axo', 'pid=,pgid=,stat='], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .map((row) => row.trim().split(/\s+/))
      .filter(([, pgid, stat]) => Number(pgid) === state.pid && !/^[ZX]/.test(stat))
      .map(([pid]) => Number(pid));
  const until = async (predicate, message, timeout = 3000) => {
    const deadline = Date.now() + timeout;
    while (!predicate() && Date.now() < deadline) await pause();
    assert.ok(predicate(), message);
  };
  try {
    await until(() => existsSync(`${release}.term`), 'parent exit sent TERM');
    assert.ok(group().includes(state.pid), 'leader remains available for bounded escalation');
    const started = Date.now();
    await until(
      () => !group().includes(state.pid),
      'wrapper exits without an explicit stop',
      12000,
    );
    assert.ok(Date.now() - started >= 2000, 'leader hold exceeds the explicit-stop sequence');
    assert.ok(group().includes(pid), 'parent-exit cleanup does not escalate to KILL');
    assert.equal(readFileSync(join(runs, first.runId, 'exit'), 'utf8'), '143');
    const done = await call({ action: 'wait', runIds: [first.runId], timeoutMs: 0 });
    assert.equal(done.runs[0].status, 'failed');
    assert.equal(done.runs[0].exitCode, 143);
    await run(); // Admission must retain the terminal run's live group, not just its leader.
    assert.equal(ownsSession(first.runId), 1);
    const contender = await worker();
    const rejected = await contender({ action: 'run', prompt: 'TASK', sessionId: first.sessionId });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /already running/);
    assert.equal(ownsSession(first.runId), 1);
    assert.ok(group().includes(pid), 'rejected resume leaves the ordinary child untouched');
    writeFileSync(release, 'release');
    await until(() => !group().length, 'released child leaves no live group work');
    const resumed = await run({ sessionId: first.sessionId });
    assert.equal(resumed.status, 'completed');
    assert.equal(ownsSession(first.runId), 0);
  } finally {
    writeFileSync(release, 'release');
    if (group().length) {
      try {
        process.kill(-state.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    await until(() => !group().length, 'regression fixture leaves no live work');
  }
}, 20000);

test('a corrupt SQLite ledger rejects admission without writing run artifacts', async () => {
  const brokenHome = join(root, 'broken-sqlite');
  const brokenStore = join(brokenHome, 'ledger');
  const path = join(brokenStore, 'ledger.sqlite');
  const original = 'not a SQLite file\n';
  mkdirSync(brokenStore, { mode: 0o700, recursive: true });
  writeFileSync(path, original, { mode: 0o600 });
  const send = await worker(undefined, { PI_PROC_HOME: brokenHome });
  const rejected = await send({ action: 'run', prompt: 'TASK' });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /not a database/i);
  assert.equal(readFileSync(path, 'utf8'), original);
  assert.equal(existsSync(join(brokenStore, 'runs')), false);
});

test('an artifact directory without a ledger row is not a run', async () => {
  const runId = randomUUID();
  const dir = join(runs, runId);
  mkdirSync(dir);
  writeFileSync(join(dir, 'exit'), '0');
  try {
    const waited = await execute({ action: 'wait', runIds: [runId], timeoutMs: 0 });
    assert.equal(waited.isError, true);
    assert.match(waited.content[0].text, /unknown run/i);
    assert.equal(row(runId), undefined);
    assert.equal(readFileSync(join(dir, 'exit'), 'utf8'), '0');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('concurrent processes enforce the global 64-run admission limit', async () => {
  const capacityHome = join(root, 'capacity-state');
  const store = join(capacityHome, 'ledger');
  (await openTestLedger(store)).close();
  const contender = () => worker(undefined, { PI_PROC_HOME: capacityHome });
  const live = Array.from({ length: 64 }, () => syntheticRun({ ownsSession: true }, store));
  const release = gate();
  const send = await contender();
  const rejected = await send({ action: 'run', prompt: 'TASK' });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /limit reached/);
  for (const { runId } of live) assert.equal(ownsSession(runId, store), 1);
  deleteRun(live.at(-1).runId, store);
  const stale = syntheticRun(
    {
      ownsSession: true,
      status: 'starting',
      pid: null,
      startedAt: '2000-01-01T00:00:00.000Z',
    },
    store,
  );
  const workers = await Promise.all(Array.from({ length: 4 }, contender));
  const responses = await Promise.all(
    workers.map((send) => send({ action: 'run', prompt: `GATE:${release}`, mode: 'detached' })),
  );
  const accepted = responses.filter((response) => !response.isError);
  assert.equal(accepted.length, 1);
  for (const response of responses.filter((response) => response.isError))
    assert.match(response.content[0].text, /limit reached/);
  const active = decode(accepted[0]);
  assert.equal(ownsSession(stale.runId, store), 0, 'reclaimed ownership frees one slot');
  writeFileSync(release, 'release');
  const observer = await contender();
  const done = decode(await observer({ action: 'wait', runIds: [active.runId], timeoutMs: 3000 }));
  assert.equal(done.runs[0].status, 'completed', JSON.stringify(done.runs[0]));
}, 20000);

test('completion recorded during a liveness probe is not persisted as a failed run', async () => {
  const release = gate();
  const first = await run({ mode: 'detached', prompt: `GATE:${release}` });
  const state = row(first.runId);
  const exit = join(runs, first.runId, 'exit');
  const kill = process.kill.bind(process);
  let released = false;
  const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    const result = kill(pid, signal);
    if (pid === state.pid && signal === 0 && !released) {
      // Pause this probe after kill(0), letting the real wrapper finish before ps.
      released = true;
      writeFileSync(release, 'release');
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const live = execFileSync('/bin/ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' })
          .trim()
          .split('\n')
          .some((row) => {
            const [pgid, stat] = row.trim().split(/\s+/);
            return Number(pgid) === state.pid && !/^[ZX]/.test(stat);
          });
        if (!live) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      assert.equal(readFileSync(exit, 'utf8'), '0', 'real wrapper recorded successful completion');
    }
    return result;
  });
  try {
    const done = await call({ action: 'wait', runIds: [first.runId], timeoutMs: 0 });
    assert.ok(released, 'completion raced the process-table probe');
    assert.equal(done.runs[0].status, 'completed');
    assert.equal(done.runs[0].exitCode, 0);
    const saved = row(first.runId);
    assert.equal(saved.status, 'completed');
    assert.equal(saved.error, undefined);
  } finally {
    probe.mockRestore();
    writeFileSync(release, 'release');
    await call({ action: 'wait', runIds: [first.runId], timeoutMs: 3000 });
  }
});

test('independent waiters persist the same completion', async () => {
  const states = Array.from({ length: 32 }, () => syntheticRun({ exit: 0 }));
  const workers = await Promise.all(Array.from({ length: 4 }, () => worker()));
  const responses = await Promise.all(
    workers.map((send) => send({ action: 'wait', runIds: states.map((state) => state.runId) })),
  );
  for (const response of responses) {
    const done = decode(response);
    assert.equal(done.timedOut, false);
    assert.equal(done.runs.length, states.length);
    assert.ok(done.runs.every((state) => state.status === 'completed'));
  }
  for (const { runId, dir } of states) {
    const saved = row(runId);
    assert.equal(saved.status, 'completed');
    assert.equal(saved.exitCode, 0);
    rmSync(dir, { recursive: true });
  }
}, 20000);
