import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, test, vi } from 'vitest';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-session-ownership-'));
const home = join(root, 'state');
const runs = join(home, 'runs');
const locks = join(home, 'locks');
process.env.PI_PROC_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(root, 'profile');
const { default: piProc } = await import('../extensions/proc/index.ts');
const hooks = new Map();
let tool;
piProc({
  registerCommand() {},
  registerMessageRenderer() {},
  on: (event, callback) => hooks.set(event, callback),
  registerTool: (value) => (tool = value),
});
const ctx = { cwd: root, hasUI: false, sessionManager: { getSessionId: () => 'ownership-tests' } };
await hooks.get('session_start')({}, ctx);
const execute = (params) =>
  tool.execute('ownership-test', params, new AbortController().signal, () => {}, ctx);
const decode = (response) => {
  assert.notEqual(response.isError, true, response.content[0].text);
  return JSON.parse(response.content[0].text);
};
const pid = 1073741824;
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
const admitted = 'test reached spawn after admission';
let signals;
let spawned;
let evidence;
let fixture;

function seed(platform, overrides = {}) {
  const runId = randomUUID();
  const sessionId = randomUUID();
  const dir = join(runs, runId);
  mkdirSync(dir, { recursive: true });
  const state = {
    runId,
    sessionId,
    cwd: root,
    mode: 'detached',
    status: 'completed',
    startedAt: '2026-11-30T12:00:00.000Z',
    finishedAt: '2026-11-30T12:00:01.000Z',
    exitCode: 0,
    pid,
    processIdentity: platform === 'linux' ? 'linux:123' : 'darwin:Mon Nov 30 12:00:00 2026',
    ...overrides,
  };
  writeFileSync(join(dir, 'status.json'), JSON.stringify(state));
  const pointer = join(
    locks,
    createHash('sha256').update(`${root}\0${sessionId}`).digest('hex') + '.lock',
  );
  writeFileSync(pointer, runId);
  return { state, pointer, dir };
}

async function resume(released) {
  const waited = decode(
    await execute({ action: 'wait', runIds: [fixture.state.runId], timeoutMs: 0 }),
  );
  assert.equal(waited.runs[0].status, fixture.state.status, 'wait keeps the recorded status');
  const response = await execute({
    action: 'run',
    sessionId: fixture.state.sessionId,
    prompt: 'not launched',
  });
  assert.equal(response.isError, true);
  if (released) {
    // Stop at the existing spawn boundary, without launching or signaling any process.
    assert.ok(response.content[0].text.includes(admitted), response.content[0].text);
    assert.equal(spawned, 1, 'the completed session admits a replacement run');
    assert.notEqual(readFileSync(fixture.pointer, 'utf8'), fixture.state.runId);
  } else {
    assert.match(response.content[0].text, /already running/);
    assert.equal(spawned, 0);
    assert.equal(readFileSync(fixture.pointer, 'utf8'), fixture.state.runId);
  }
  assert.deepEqual(signals, [], 'ownership checks never signal the group');
}

beforeEach(() => {
  mkdirSync(runs, { recursive: true });
  mkdirSync(locks, { recursive: true });
  signals = [];
  spawned = 0;
  evidence = {
    start: '123',
    date: 'Mon Nov 30 12:00:00 2026',
    marker: true,
    shell: true,
    pgid: pid,
    table: `${pid} ${pid} S\n`,
    groupPresent: true,
  };
  const read = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation((path, ...args) => {
    if (evidence.statusUnreadable && path === join(fixture.dir, 'status.json'))
      throw Object.assign(new Error('status denied'), { code: 'EACCES' });
    if (path === `/proc/${pid}/stat`) {
      if (evidence.unavailable || evidence.leaderless)
        throw Object.assign(new Error('stat unavailable'), { code: 'ENOENT' });
      if (evidence.malformed) return 'malformed';
      const fields = Array(20).fill('0');
      fields[0] = 'S';
      fields[2] = String(evidence.pgid);
      fields[19] = evidence.start;
      return `${pid} (shell with spaces) ${fields.join(' ')}`;
    }
    if (path === `/proc/${pid}/cmdline`) {
      if (evidence.cmdlineUnavailable) throw new Error('cmdline unavailable');
      return `${evidence.shell ? '/bin/sh' : '/unrelated'}\0-c\0script\0pi-proc:${evidence.marker ? fixture.state.runId : randomUUID()}\0`;
    }
    return read(path, ...args);
  });
  vi.spyOn(childProcess, 'execFileSync').mockImplementation((file, args) => {
    assert.equal(file, '/bin/ps');
    if (args.join(' ') === '-axo pid=,pgid=,stat=') {
      if (evidence.tableUnavailable) throw new Error('group status unavailable');
      return evidence.table;
    }
    if (args.includes('lstart=')) {
      if (evidence.unavailable) throw new Error('ps unavailable');
      if (evidence.leaderless) return '';
      if (evidence.malformed) return 'malformed';
      return `${evidence.pgid} ${evidence.date} ${evidence.shell ? '/bin/sh -c script' : '/unrelated'} pi-proc:${evidence.marker ? fixture.state.runId : randomUUID()} ${fixture.dir}`;
    }
    throw new Error(`Unexpected ps query: ${args.join(' ')}`);
  });
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    assert.equal(Math.abs(target), pid, 'only the synthetic PID is probed');
    if (signal !== 0) signals.push([target, signal]);
    if (!evidence.groupPresent || (target > 0 && evidence.leaderless))
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  });
  vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
    spawned++;
    throw new Error(admitted);
  });
  syncBuiltinESMExports();
});

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  Object.defineProperty(process, 'platform', platformDescriptor);
  rmSync(runs, { recursive: true, force: true });
  rmSync(locks, { recursive: true, force: true });
});
afterAll(async () => {
  await hooks.get('session_shutdown')({}, ctx);
  rmSync(root, { recursive: true, force: true });
});

describe.each(['linux', 'darwin'])('%s terminal session ownership', (platform) => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    fixture = seed(platform);
  });

  test.each(['completed', 'failed'])(
    '%s releases a reused group ID with a different start and wrong marker',
    async (status) => {
      fixture.state.status = status;
      writeFileSync(join(fixture.dir, 'status.json'), JSON.stringify(fixture.state));
      evidence.start = '456';
      evidence.date = 'Mon Nov 30 12:01:00 2026';
      evidence.marker = false;
      evidence.shell = false;
      await resume(true);
    },
  );

  test('a different start releases even if the shell and run marker still match', async () => {
    evidence.start = '456';
    evidence.date = 'Mon Nov 30 12:01:00 2026';
    await resume(true);
  });

  test.each([true, false])(
    'same start retains the lock when marker match is %s',
    async (marker) => {
      evidence.marker = marker;
      await resume(false);
    },
  );

  test.each(['missing', 'legacy', 'other-platform', 'malformed'])(
    '%s recorded identity cannot prove replacement',
    async (identity) => {
      const identities = {
        missing: undefined,
        legacy: 'legacy-identity',
        'other-platform': platform === 'linux' ? 'darwin:Mon Nov 30 12:00:00 2026' : 'linux:123',
        malformed: `${platform}:not-a-start`,
      };
      fixture.state.processIdentity = identities[identity];
      writeFileSync(join(fixture.dir, 'status.json'), JSON.stringify(fixture.state));
      evidence.start = '456';
      evidence.date = 'Mon Nov 30 12:01:00 2026';
      await resume(false);
    },
  );

  test.each(['unavailable', 'malformed', 'empty-start', 'invalid-start', 'not-group-leader'])(
    '%s OS evidence retains ownership',
    async (fault) => {
      evidence.marker = false;
      if (fault === 'empty-start') {
        evidence.start = '';
        evidence.date = '';
      } else if (fault === 'invalid-start') {
        evidence.start = 'not-a-start';
        evidence.date = 'Mon Nov 99 12:00:00 2026';
      } else if (fault === 'not-group-leader') evidence.pgid = pid + 1;
      else evidence[fault] = true;
      await resume(false);
    },
  );

  test('gone leader with surviving descendants retains the lock', async () => {
    evidence.leaderless = true;
    evidence.table = `${pid + 1} ${pid} S\n`;
    await resume(false);
  });

  test('a zombie leader with surviving descendants retains the lock', async () => {
    evidence.table = `${pid} ${pid} Z\n${pid + 1} ${pid} S\n`;
    await resume(false);
  });

  test.each(['zombies', 'gone'])('%s group releases without leader identity', async (kind) => {
    evidence.leaderless = true;
    evidence.groupPresent = kind !== 'gone';
    evidence.table = `${pid} ${pid} Z\n`;
    await resume(true);
  });

  test.each([false, true])(
    'unavailable group status keeps the lock with leaderless=%s and permits unrelated admission',
    async (leaderless) => {
      evidence.tableUnavailable = true;
      evidence.leaderless = leaderless;
      await resume(false);
      const response = await execute({
        action: 'run',
        sessionId: randomUUID(),
        prompt: 'not launched',
      });
      assert.equal(response.isError, true);
      assert.ok(response.content[0].text.includes(admitted), response.content[0].text);
      assert.equal(spawned, 1, 'an unrelated session passes admission');
      assert.equal(readFileSync(fixture.pointer, 'utf8'), fixture.state.runId);
      assert.deepEqual(signals, []);
    },
  );

  test.each(['corrupt', 'unreadable'])(
    '%s state remains an admission error when group status is unavailable',
    async (fault) => {
      evidence.tableUnavailable = true;
      if (fault === 'corrupt') writeFileSync(join(fixture.dir, 'status.json'), '{');
      else evidence.statusUnreadable = true;
      const response = await execute({
        action: 'run',
        sessionId: fixture.state.sessionId,
        prompt: 'not launched',
      });
      assert.equal(response.isError, true);
      assert.match(
        response.content[0].text,
        fault === 'corrupt' ? /JSON|property name/ : /status denied/,
      );
      assert.equal(readFileSync(fixture.pointer, 'utf8'), fixture.state.runId);
      assert.equal(spawned, 0);
      assert.deepEqual(signals, []);
    },
  );

  test('unsupported OS identity evidence retains ownership', async () => {
    Object.defineProperty(process, 'platform', { value: 'unsupported' });
    await resume(false);
  });

  test.each([
    ['different', false],
    ['same', false],
    ['different', true],
  ])('stop refuses a %s start with marker match %s', async (start, marker) => {
    if (start === 'different') {
      evidence.start = '456';
      evidence.date = 'Mon Nov 30 12:01:00 2026';
    }
    evidence.marker = marker;
    const response = decode(await execute({ action: 'stop', runIds: [fixture.state.runId] }));
    assert.equal(response.runs[0].outcome, 'refused');
    assert.match(response.runs[0].error, /Cannot verify process group leader/);
    assert.deepEqual(signals, []);
    assert.ok(existsSync(fixture.pointer));
  });

  if (platform === 'linux') {
    test('unreadable cmdline is uncertainty, not evidence of reuse', async () => {
      evidence.start = '456';
      evidence.cmdlineUnavailable = true;
      await resume(false);
    });
  }
});
