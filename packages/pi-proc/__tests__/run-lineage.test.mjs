import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';
import {
  InteractiveMode,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
} from '@earendil-works/pi-coding-agent';
import { getOsc8LinkAtColumn, visibleWidth } from '@earendil-works/pi-tui';
import { expect, test, vi } from 'vitest';
import { openTestLedger, withRunDb } from './ledger-fixture.mjs';

const exec = promisify(execFile);
const pi = pathToFileURL(findPackageJSON('@earendil-works/pi-coding-agent', import.meta.url));
const { theme } = await import(new URL('./dist/modes/interactive/theme/theme.js', pi));
const extensionPaths = ['../extensions/proc/index.ts', './run-lineage-fixture.mjs'].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);

function lineageFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pi-proc-lineage-')));
  const profile = join(root, 'profile #');
  const store = join(profile, 'pi-proc', 'ledger');
  const runs = join(store, 'runs');
  const cwd = join(root, 'checkout');
  const binary = join(root, 'pi');
  const quote = (arg) => `'${arg.replaceAll("'", "'\\''")}'`;
  const cli = [
    process.execPath,
    fileURLToPath(new URL('./dist/cli.js', pi)),
    '-ne',
    ...extensionPaths.flatMap((path) => ['-e', path]),
    '--provider',
    'run-lineage',
    '--model',
    'fixture',
    '--offline',
    '--no-mcp',
    '--no-context-files',
    '--no-skills',
    '--no-prompt-templates',
  ];
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: root,
    TMPDIR: root,
    JITI_FS_CACHE: '0',
    PI_CODING_AGENT_DIR: profile,
    PI_OFFLINE: '1',
    PI_PROC_BIN: binary,
    PI_TELEMETRY: '0',
    RUN_LINEAGE_ROOT: root,
  };
  const invoke = (step) => {
    const command = exec(binary, ['-p', `lineage ${step}`], { cwd, env, timeout: 20000 });
    command.child.stdin.end();
    return command;
  };
  const file = (run, name) => join(runs, run.runId, name);
  const release = (gate) => writeFileSync(join(root, gate), '');

  function runIds() {
    return existsSync(runs)
      ? readdirSync(runs, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      : [];
  }

  async function cleanup() {
    const deadline = Date.now() + 8000;
    while (true) {
      const ids = new Set(runIds());
      const pending = [...ids].filter((runId) => !existsSync(file({ runId }, 'exit')));
      // Check for the independent Pi after the director's exit and before re-listing runs.
      if (existsSync(join(root, 'independent-pi-pending'))) pending.push('independent Pi');
      if (!pending.length) {
        // The top-level launcher is done. Re-list after seeing the known exits in case
        // one of those runs created a nested run after the first listing.
        pending.push(...runIds().filter((runId) => !ids.has(runId)));
      }
      if (!pending.length) break;
      assert.ok(
        Date.now() < deadline,
        `Fixture kept at ${root}; awaiting exit for ${pending.join(', ')}`,
      );
      await setTimeout(20);
    }
    rmSync(root, { recursive: true, force: true });
  }

  async function records() {
    const ledger = await openTestLedger(store);
    try {
      const entries = [];
      for (const runId of runIds()) {
        const prompt = file({ runId }, 'prompt.txt');
        if (!existsSync(prompt)) continue;
        const step = readFileSync(prompt, 'utf8').slice('lineage '.length);
        const state = ledger.read(runId);
        assert.ok(state, `ledger row for ${step}`);
        entries.push([step, state]);
      }
      assert.equal(new Set(entries.map(([step]) => step)).size, entries.length, 'unique launches');
      return Object.fromEntries(entries);
    } finally {
      ledger.close();
    }
  }

  mkdirSync(cwd);
  mkdirSync(join(root, 'worker'));
  mkdirSync(join(root, 'grandchild'));
  writeFileSync(binary, `#!/bin/sh\nexec ${cli.map(quote).join(' ')} "$@"\n`, { mode: 0o700 });
  return { root, profile, store, cwd, env, invoke, file, records, release, cleanup };
}

test('real Pi launches persist their immediate execution parent across cwd, mode and resume', async () => {
  const { root, cwd, invoke, file, records, release, cleanup } = lineageFixture();
  try {
    const { stdout: launchOutput } = await invoke('launch');
    const launcherSessionId = launchOutput.trim();
    assert.ok(launcherSessionId);
    const original = await records();
    const a = original['director A'];
    const b = original['director B'];
    assert.notEqual(a.runId, b.runId);
    assert.notEqual(a.sessionId, b.sessionId);
    for (const director of [a, b]) {
      assert.equal(director.cwd, cwd);
      assert.equal(director.mode, 'async');
      assert.equal(readFileSync(file(director, 'exit'), 'utf8'), '0');
      assert.equal(readFileSync(file(director, 'stdout.log'), 'utf8').trim(), director.sessionId);
    }

    const detached = original.detached;
    assert.ok(existsSync(join(root, 'detached-ready')));
    assert.equal(detached.mode, 'detached');
    assert.equal(detached.status, 'running');
    assert.equal(existsSync(file(detached, 'exit')), false);
    process.kill(detached.pid, 0);

    const { stdout: resumeOutput } = await invoke(`resume ${a.sessionId}`);
    const resumerSessionId = resumeOutput.trim();
    assert.ok(resumerSessionId);
    assert.notEqual(resumerSessionId, a.sessionId);
    assert.notEqual(resumerSessionId, launcherSessionId);
    const resumed = (await records())['resumed director'];
    assert.notEqual(resumed.runId, a.runId);
    // Compare the real Pi session IDs, not just pi-proc's original resume selector.
    assert.equal(readFileSync(file(resumed, 'stdout.log'), 'utf8').trim(), a.sessionId);

    release('release-detached');
    await invoke(`settle ${detached.runId}`); // A fresh Pi in the same profile.
    const final = await records();
    assert.equal(final.detached.runId, detached.runId);
    for (const run of Object.values(final)) {
      assert.equal(run.status, 'completed');
      assert.equal(readFileSync(file(run, 'exit'), 'utf8'), '0');
      assert.ok(
        existsSync(file(run, 'tracking-ready')),
        `No startup acknowledgement for ${run.runId}`,
      );
    }
    assert.equal(final['worker A'].cwd, join(root, 'worker'));
    assert.equal(final['worker A'].mode, 'async');
    assert.equal(final.grandchild.cwd, join(root, 'grandchild'));
    assert.equal(final.grandchild.mode, 'sync');

    expect({
      ...Object.fromEntries(Object.entries(final).map(([step, run]) => [step, run.parentRunId])),
      'detached before release': detached.parentRunId,
    }).toStrictEqual({
      'director A': null,
      'director B': null,
      'resumed director': null,
      'worker A': a.runId,
      'worker B': b.runId,
      'resumed worker': resumed.runId,
      grandchild: final['worker A'].runId,
      unrelated: null,
      detached: a.runId,
      'detached before release': a.runId,
    });
    expect(
      Object.fromEntries(Object.entries(final).map(([step, run]) => [step, run.launcherSessionId])),
    ).toStrictEqual({
      'director A': launcherSessionId,
      'director B': launcherSessionId,
      'resumed director': resumerSessionId,
      'worker A': a.sessionId,
      'worker B': b.sessionId,
      'resumed worker': a.sessionId,
      grandchild: final['worker A'].sessionId,
      unrelated: a.sessionId, // Same session ID as director A, but not launched by its execution.
      detached: a.sessionId,
    });
  } finally {
    // An unsuccessful CLI invocation may have left a director waiting at a gate.
    release('release-all-gates');
    await cleanup();
  }
}, 45000);

async function startRunsTui({ cwd, profile }, sessionManager = SessionManager.create(cwd)) {
  let input;
  let output = '';
  const plainOutput = () => stripVTControlCharacters(output).slice(-8000);
  let turns = 0;
  const noop = () => {};
  // Pi's Terminal injection runs the real TUI without depending on a system PTY.
  const terminal = {
    start(onInput) {
      input = onInput;
    },
    stop: noop,
    write(data) {
      output += data;
    },
    rows: 28,
    columns: 80, // The 78-column frame leaves one history cell on each side.
    kittyProtocolActive: false,
    hideCursor: noop,
    showCursor: noop,
    moveBy: noop,
    clearLine: noop,
    clearFromCursor: noop,
    clearScreen: noop,
    setTitle: noop,
    setProgress: noop,
    setProgramStatus: noop,
  };
  const runtime = await createAgentSessionRuntime(
    async ({ sessionManager }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir: profile,
        settingsManager: SettingsManager.inMemory({ quietStartup: true }),
        modelRuntime: await ModelRuntime.create({
          authPath: join(profile, 'auth.json'),
          modelsPath: join(profile, 'models.json'),
          refreshOnCreate: false,
        }),
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noThemes: true,
          noPromptTemplates: true,
          noContextFiles: true,
          additionalExtensionPaths: extensionPaths,
          extensionFactories: [
            (pi) =>
              pi.on('turn_start', () => {
                turns++;
              }),
          ],
        },
      });
      assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
      assert.deepEqual(services.diagnostics, []);
      const model = services.modelRuntime.getModel('run-lineage', 'fixture');
      assert.ok(model);
      const result = await createAgentSessionFromServices({ services, sessionManager, model });
      return { ...result, services, diagnostics: services.diagnostics };
    },
    { cwd, agentDir: profile, sessionManager },
  );
  const { session } = runtime;
  const tui = new InteractiveMode(runtime, { terminal, tuiMode: 'regular' });
  const stop = async () => {
    tui.stop();
    await runtime.dispose();
  };
  try {
    await tui.init();
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    session,
    input: (key) => input(key),
    clearOutput: () => {
      output = '';
    },
    output: plainOutput,
    rawOutput: () => output,
    see: async (pattern) => {
      await expect.poll(plainOutput, { timeout: 8000 }).toMatch(pattern);
    },
    conversation: () => {
      const path = session.sessionManager.getSessionFile();
      return structuredClone({
        entries: session.sessionManager.getEntries(),
        messages: session.messages,
        persisted: path && existsSync(path) ? fileSnapshot(path) : undefined,
        turns,
      });
    },
    stop,
  };
}

const fileSnapshot = (path) => ({
  text: readFileSync(path, 'utf8'),
  mtime: statSync(path).mtimeMs,
});

function storeSnapshot(store) {
  // WAL and shared-memory files can change even when the application does not write rows.
  const rows = withRunDb(store, (db) => db.prepare('SELECT * FROM runs ORDER BY run_id').all(), {
    readOnly: true,
  });
  const files = Object.fromEntries(
    readdirSync(store, { recursive: true, withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() && !(entry.parentPath === store && entry.name.startsWith('ledger.sqlite')),
      )
      .map(({ parentPath, name }) => {
        const path = join(parentPath, name);
        return [path, fileSnapshot(path)];
      }),
  );
  return { rows, files };
}

const exitOf = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined);
const short = (run) => run.runId.slice(0, 8);
const rootRow = (run, glyph = '[◷✓]') => `^.│( +(?:▸ )?)${glyph} anon +${short(run)} +`;
const scopeCount = (count) => new RegExp(`^.│ +Current session +${count} +│.$`, 'm');
const fileLabels = 'prompt  stdout  stderr';

function assertRunLinks(output, run, file) {
  const row = output.split('\n').findLast((line) => {
    const plain = stripVTControlCharacters(line);
    return plain.includes('│') && plain.includes(`${short(run)} `) && plain.includes(fileLabels);
  });
  assert.ok(row, `Missing linked ledger row for ${run.runId}`);
  const osc =
    /\x1b\]8;;([^\x07\x1b]+)(?:\x07|\x1b\\)\x1b\[4m(prompt|stdout|stderr)\x1b\[24m\x1b\]8;;(?:\x07|\x1b\\)/g;
  const expected = [
    ['prompt', 'prompt.txt'],
    ['stdout', 'stdout.log'],
    ['stderr', 'stderr.log'],
  ].map(([label, name]) => [label, pathToFileURL(file(run, name)).href]);
  const matches = [...row.matchAll(osc)];
  assert.deepEqual(
    matches.map(([, url, label]) => [label, url]),
    expected,
  );
  assert.ok(row.includes(theme.fg('muted', matches.map(([link]) => link).join('  '))));
  const plain = stripVTControlCharacters(row);
  const filesStart = plain.indexOf(fileLabels);
  for (const [label, url] of expected) {
    assert.match(url, /\/profile%20%23\//);
    const start = visibleWidth(plain.slice(0, plain.indexOf(label, filesStart)));
    for (let i = 0; i < label.length; i++) assert.equal(getOsc8LinkAtColumn(row, start + i), url);
    assert.equal(getOsc8LinkAtColumn(row, start - 1), undefined);
    assert.equal(getOsc8LinkAtColumn(row, start + label.length), undefined);
  }
}

test('real /proc ls and ps link tracked runs and ls follows a detached grandchild after reopen', async () => {
  const fixture = lineageFixture();
  const { cwd, store, env, file, records, release, cleanup } = fixture;
  for (const [key, value] of Object.entries(env)) {
    if (key !== 'PATH') vi.stubEnv(key, value);
  }
  vi.stubEnv('PI_PROC_HOME', undefined);
  vi.stubEnv('PI_PROC_MANAGED_RUN', undefined);
  const command = '/proc ls';
  const heading = /^.│ +Pi process ledger +│.$/m;
  const empty = /No tracked launches for this conversation/;
  let ui;
  const checkPanel = async (command, ...patterns) => {
    const conversation = ui.conversation();
    const before = storeSnapshot(store);
    ui.clearOutput();
    const opened = ui.session.prompt(command);
    await ui.see(heading);
    for (const pattern of patterns) await ui.see(pattern);
    const panel = ui.output();
    ui.input('\x1b');
    await opened;
    assert.deepEqual(ui.conversation(), conversation);
    assert.deepEqual(storeSnapshot(store), before);
    return panel;
  };
  try {
    ui = await startRunsTui(fixture);
    await ui.session.prompt('lineage runs launch');
    const director = (await records())['runs director'];
    assert.ok(director, 'The conversation must launch the director');
    assert.equal(director.mode, 'async');
    await expect
      .poll(() => existsSync(file(director, 'tracking-ready')), { timeout: 8000 })
      .toBe(true);
    ui.clearOutput();
    ui.input('\x0f'); // Expand the production launch card.
    await ui.see(/\/proc ls *$/m);
    const originalSessionId = ui.session.sessionManager.getSessionId();
    const sessionFile = ui.session.sessionManager.getSessionFile();
    assert.ok(sessionFile && existsSync(sessionFile));
    assert.equal(director.launcherSessionId, originalSessionId);
    const directorRow = rootRow(director);
    const runningDirector = new RegExp(`${rootRow(director, '◷')}${fileLabels} +│.$`, 'm');
    const originalSession = ui.conversation();
    const beforeOpen = storeSnapshot(store);

    ui.clearOutput();
    const firstPanel = ui.session.prompt(command);
    await ui.see(heading);
    await ui.see(scopeCount('1 running'));
    await ui.see(new RegExp(`▸ ◷ anon +${short(director)} `));
    await ui.see(/↑↓ select · k stop/);
    assertRunLinks(ui.rawOutput(), director, file);
    assert.deepEqual(storeSnapshot(store), beforeOpen);

    release('start-runs-worker');
    const threeRunning = scopeCount('3 running');
    await ui.see(threeRunning);
    const { 'runs worker': worker, 'runs grandchild': grandchild } = await records();
    assert.equal(worker.parentRunId, director.runId);
    assert.equal(worker.launcherSessionId, director.sessionId);
    assert.equal(grandchild.parentRunId, worker.runId);
    assert.equal(grandchild.launcherSessionId, worker.sessionId);
    assert.notEqual(grandchild.launcherSessionId, originalSessionId);
    assert.equal(grandchild.mode, 'detached');
    const workerRow = new RegExp(`^.│( +)↳ ◷ anon +${short(worker)} +${fileLabels} +│.$`, 'm');
    // The wrapper can be verified live before the child acknowledges tracking.
    const grandchildRow = new RegExp(
      `^.│( +)↳ ◷ anon +${short(grandchild)} +${fileLabels} +(?:! )?detached +│.$`,
      'm',
    );
    // Ignore earlier terminal updates that may have shown only the director or worker.
    const [, rows] = ui.output().split(threeRunning);
    const directorMatch = rows.match(runningDirector);
    const workerMatch = rows.match(workerRow);
    const grandchildMatch = rows.match(grandchildRow);
    assert.ok(directorMatch && workerMatch && grandchildMatch, rows);
    assert.ok(directorMatch.index < workerMatch.index && workerMatch.index < grandchildMatch.index);
    assert.equal(workerMatch[1].length, directorMatch[1].length + 2);
    assert.equal(grandchildMatch[1].length, workerMatch[1].length + 2);
    ui.clearOutput();
    ui.input('\x1b[B'); // Navigate with the real focused overlay and terminal input path.
    await ui.see(new RegExp(`▸ +↳ ◷ anon +${short(worker)} `));
    ui.clearOutput();
    ui.input('\x1b[A');
    await ui.see(new RegExp(`▸ ◷ anon +${short(director)} `));
    await expect
      .poll(() => existsSync(file(grandchild, 'tracking-ready')), { timeout: 8000 })
      .toBe(true);
    ui.clearOutput();
    release('finish-runs-worker');
    const finishedWorker = new RegExp(`^.│ +↳ ✓ anon +${short(worker)} +`, 'm');
    await ui.see(finishedWorker);
    ui.input('\x1b');
    await firstPanel;
    assert.deepEqual(ui.conversation(), originalSession);
    // Quit the launching context before the director's normal async completion notice.
    await ui.stop();
    ui = undefined;
    release('finish-runs-director');
    await expect
      .poll(async () => (await records())['runs director'].status, { timeout: 8000 })
      .toBe('completed');
    assert.equal(exitOf(file(director, 'exit')), '0');
    assert.equal(exitOf(file(grandchild, 'exit')), undefined);

    // Same cwd and store, but a fresh conversation with its own direct launch.
    ui = await startRunsTui(fixture);
    const otherSessionId = ui.session.sessionManager.getSessionId();
    assert.notEqual(otherSessionId, originalSessionId);
    assert.doesNotMatch(await checkPanel(command, empty), new RegExp(directorRow, 'm'));
    await ui.session.prompt('lineage runs other');
    const other = (await records())['runs leaf'];
    assert.ok(other, 'The second conversation must also launch a run');
    assert.equal(other.launcherSessionId, otherSessionId);
    assert.equal(other.parentRunId, null);
    const otherRow = rootRow(other);
    assert.doesNotMatch(
      await checkPanel(command, scopeCount('1 finished'), new RegExp(rootRow(other, '✓'), 'm')),
      new RegExp(directorRow, 'm'),
    );
    await ui.stop();
    ui = undefined;

    ui = await startRunsTui(fixture, SessionManager.open(sessionFile));
    assert.equal(ui.session.sessionManager.getSessionId(), originalSessionId);
    assert.equal(ui.session.sessionManager.getSessionFile(), sessionFile);
    const reopenedSession = ui.conversation();
    const beforeReopen = storeSnapshot(store);
    const directorHistory = new RegExp(`${rootRow(director, '✓')}\\d+:\\d{2} +${fileLabels}`, 'm');
    const detachedRow = (mark) =>
      new RegExp(`^.│ +↳ ${mark} anon +${short(grandchild)} +- +${fileLabels} +detached +│.$`, 'm');
    const counts = scopeCount('1 running · 2 finished');
    await checkPanel('/proc ps', counts, directorHistory, finishedWorker, detachedRow('◷'));
    for (const run of [director, worker, grandchild]) assertRunLinks(ui.rawOutput(), run, file);

    ui.clearOutput();
    const reopened = ui.session.prompt(command);
    await ui.see(heading);
    await ui.see(counts);
    await ui.see(directorHistory);
    await ui.see(finishedWorker);
    await ui.see(detachedRow('◷'));
    assert.doesNotMatch(ui.output(), new RegExp(otherRow, 'm'));
    assert.deepEqual(storeSnapshot(store), beforeReopen);

    ui.clearOutput();
    release('finish-runs-grandchild');
    await ui.see(scopeCount('3 finished'));
    await ui.see(detachedRow('✓'));
    assertRunLinks(ui.rawOutput(), grandchild, file);
    assert.equal(exitOf(file(grandchild, 'exit')), '0');
    assert.deepEqual((await records())['runs grandchild'], grandchild);
    const afterExit = storeSnapshot(store);
    ui.input('\x1b');
    await reopened;
    assert.deepEqual(ui.conversation(), reopenedSession);
    assert.deepEqual(storeSnapshot(store), afterExit);
    await ui.stop();
    ui = undefined;

    ui = await startRunsTui(fixture, SessionManager.forkFrom(sessionFile, cwd));
    assert.notEqual(ui.session.sessionManager.getSessionId(), originalSessionId);
    assert.ok(
      ui.session.messages.some(
        (message) =>
          message.role === 'toolResult' &&
          message.toolName === 'pi_process' &&
          message.content.some(
            (item) => item.type === 'text' && item.text.includes(director.runId),
          ),
      ),
      'The fork contains the original launch receipt',
    );
    assert.doesNotMatch(await checkPanel(command, empty), new RegExp(directorRow, 'm'));
  } finally {
    try {
      release('release-all-gates');
      await ui?.stop();
      await cleanup();
    } finally {
      vi.unstubAllEnvs();
    }
  }
}, 45000);
