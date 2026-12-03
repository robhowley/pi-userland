import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { importReadyHandoff, preserveHandoff } from '../extensions/remembrancer/capture-handoff.js';
import { CaptureWorkerOwnership } from '../extensions/remembrancer/capture-jobs.js';
import { CheckpointStore } from '../extensions/remembrancer/checkpoints.js';

const source = fileURLToPath(new URL('../extensions/remembrancer/', import.meta.url));
const bootstrap = join(source, 'capture-worker-bootstrap.mjs');
const hostEntry = realpathSync(
  process.env['PI_REMEMBRANCER_TEST_PI_ENTRY'] ??
    fileURLToPath(
      new URL('../node_modules/@earendil-works/pi-coding-agent/dist/cli.js', import.meta.url),
    ),
);
const nodeExecutable = process.env['PI_REMEMBRANCER_TEST_NODE'] ?? process.execPath;
const canary = 'credential-canary-must-not-be-logged';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'capture-bootstrap-'));
  dirs.push(dir);
  const database = join(dir, 'db.sqlite');
  const inbox = join(dir, 'inbox');
  const entry = join(dir, 'capture-worker-bootstrap.mjs');
  copyFileSync(bootstrap, entry);
  return { dir, database, inbox, entry };
}

function launch(f: ReturnType<typeof fixture>, piEntry = hostEntry, entry = f.entry) {
  // Deliberately inherit no credentials, user settings, task database, or shared caches.
  return spawnSync(nodeExecutable, [entry, piEntry, f.database, f.inbox], {
    cwd: f.dir,
    env: {
      PATH: dirname(nodeExecutable),
      HOME: f.dir,
      PI_CODING_AGENT_DIR: join(f.dir, 'agent'),
      PI_OFFLINE: '1',
      XDG_STATE_HOME: join(f.dir, 'state'),
      XDG_CONFIG_HOME: join(f.dir, 'config'),
      XDG_CACHE_HOME: join(f.dir, 'cache'),
      TMPDIR: f.dir,
      JITI_FS_CACHE: '1',
      NODE_COMPILE_CACHE: join(f.dir, 'node-compile'),
      TASKRC: join(f.dir, 'taskrc'),
      TASKDATA: join(f.dir, 'tasks'),
    },
    encoding: 'utf8',
  });
}

function copyOwnership(f: ReturnType<typeof fixture>) {
  for (const name of ['capture-jobs.ts', 'private-sqlite.mjs'])
    copyFileSync(join(source, name), join(f.dir, name));
}

async function preserveEmpty(f: ReturnType<typeof fixture>, id: string) {
  const session = join(f.dir, 'session.jsonl');
  // An empty session proves recovery without any model or network request.
  writeFileSync(
    session,
    JSON.stringify({ type: 'session', version: 3, id: 'saved', cwd: f.dir }) + '\n',
  );
  return preserveHandoff({
    id,
    inbox: f.inbox,
    source: { file: session, sessionId: 'saved' },
    execution: {
      cwd: f.dir,
      agentDir: join(f.dir, 'agent'),
      authorization: { autoCapture: true, disabled: false },
      host: { nodeExecutable, piEntry: hostEntry },
      runtime: {
        projectTrusted: true,
        thinkingLevel: 'medium',
        model: {
          provider: 'offline',
          id: 'unused',
          name: 'No model call',
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:1/v1',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1024,
          maxTokens: 128,
        },
      },
    },
  });
}

describe('capture bootstrap failures', () => {
  it.each([
    'pi-entry',
    'host-dependencies',
    'ownership-import',
    'ownership-claim',
    'worker-import',
    'worker-run',
  ])('identifies %s without exposing paths or error text', (stage) => {
    const f = fixture();
    let piEntry = hostEntry;
    if (stage === 'pi-entry') piEntry = join(f.dir, canary);
    if (stage === 'host-dependencies') {
      piEntry = join(f.dir, 'host', canary, 'cli.js');
      mkdirSync(dirname(piEntry), { recursive: true });
      writeFileSync(piEntry, '');
    }
    if (['ownership-claim', 'worker-import', 'worker-run'].includes(stage)) copyOwnership(f);
    if (stage === 'ownership-claim') symlinkSync(join(f.dir, canary), f.database);
    if (stage === 'worker-run')
      writeFileSync(
        join(f.dir, 'capture-worker.ts'),
        `import { readFileSync } from 'node:fs';
         export async function runCaptureWorker() {
           readFileSync(${JSON.stringify(join(f.dir, canary))});
         }`,
      );

    const child = launch(f, piEntry);
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(1);
    const log = readFileSync(f.database + '.capture.log', 'utf8');
    const code = ['pi-entry', 'ownership-claim', 'worker-run'].includes(stage) ? ' (ENOENT)' : '';
    expect(log).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z Worker bootstrap failed[^\n]+\n$/);
    expect(log.slice(24)).toBe(
      ` Worker bootstrap failed${code} [stage=${stage}, parent=${process.pid}]\n`,
    );
    expect(log).not.toContain(f.dir);
    expect(log).not.toContain(canary);
    expect(child.stdout).toBe('');
    expect(child.stderr).not.toContain(canary);
  });

  it('retains a handoff after a missing entry and completes it on a later bootstrap', async () => {
    const f = fixture();
    const saved = await preserveEmpty(f, 'retained');
    expect(launch(f, join(f.dir, canary), bootstrap).status).toBe(1);
    expect(existsSync(saved.ready)).toBe(true);
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
    expect(existsSync(f.database)).toBe(false);
    const failure = readFileSync(f.database + '.capture.log', 'utf8');

    expect(launch(f, hostEntry, bootstrap).status).toBe(0);
    const store = new CheckpointStore(f.database);
    try {
      expect(store.captureJob('retained')?.state).toBe('completed');
      expect(store.reviewed()).toEqual([]);
      expect(store.proposals()).toEqual([]);
    } finally {
      store.close();
    }
    expect(existsSync(saved.ready)).toBe(false);
    expect(existsSync(saved.manifest.snapshot)).toBe(false);
    expect(readFileSync(f.database + '.capture.log', 'utf8')).toBe(failure);
  });

  it.each(['removed', 'relocated'])(
    'exits normally after the historical inbox is %s',
    async (change) => {
      const f = fixture();
      await preserveEmpty(f, 'historical');
      expect(launch(f, hostEntry, bootstrap).status).toBe(0);
      if (change === 'removed') rmSync(f.inbox, { recursive: true });
      else {
        const relocated = join(f.dir, 'relocated-inbox');
        renameSync(f.inbox, relocated);
        f.inbox = relocated;
      }
      const child = launch(f, hostEntry, bootstrap);
      expect(child.status).toBe(0);
      expect(existsSync(f.database + '.capture.log')).toBe(false);
      const store = new CheckpointStore(f.database);
      try {
        expect(store.captureJob('historical')?.state).toBe('completed');
        expect(store.captureRecoveryPending()).toBe(false);
      } finally {
        store.close();
      }
    },
  );

  it('retains queued work with a missing inbox and recovers after the directory is restored', async () => {
    const f = fixture();
    const saved = await preserveEmpty(f, 'queued');
    const store = new CheckpointStore(f.database);
    const owner = store.claimCaptureWorker();
    try {
      await importReadyHandoff(store, owner, saved.ready);
    } finally {
      owner.release();
      store.close();
    }
    const retained = join(f.dir, 'retained-inbox');
    renameSync(f.inbox, retained);
    expect(launch(f, hostEntry, bootstrap).status).toBe(1);
    expect(readFileSync(f.database + '.capture.log', 'utf8')).toContain(
      'Worker bootstrap failed (ENOENT) [stage=worker-run,',
    );
    expect(existsSync(join(retained, basename(saved.manifest.snapshot)))).toBe(true);
    renameSync(retained, f.inbox);
    expect(launch(f, hostEntry, bootstrap).status).toBe(0);
    const recovered = new CheckpointStore(f.database);
    try {
      expect(recovered.captureJob('queued')?.state).toBe('completed');
    } finally {
      recovered.close();
    }
  });

  it('fences current ready signals despite a missing historical alias and recovers after restoration', async () => {
    const f = fixture();
    const history = await preserveEmpty(f, 'historical');
    const alias = join(f.dir, 'historical-inbox');
    symlinkSync(f.inbox, alias);
    history.manifest.snapshot = join(alias, basename(history.manifest.snapshot));
    writeFileSync(history.ready, JSON.stringify(history.manifest));
    expect(launch(f, hostEntry, bootstrap).status).toBe(0);

    const earlier = await preserveEmpty(f, 'earlier');
    const later = await preserveEmpty(f, 'later');
    const store = new CheckpointStore(f.database);
    const owner = store.claimCaptureWorker();
    try {
      await importReadyHandoff(store, owner, later.ready);
      unlinkSync(alias);
      expect(store.nextRunnableCaptureJob(owner)).toBeUndefined();
      expect(store.captureRecoveryPending()).toBe(false);
      expect(store.claimCaptureAttempt(owner, 'later')).toBeUndefined();
      expect(store.captureJob('later')?.attemptCount).toBe(0);
      // With no unimported signal, the real queued row is still selectable.
      renameSync(earlier.ready, earlier.ready + '.held');
      try {
        expect(store.nextRunnableCaptureJob(owner)?.manifest.id).toBe('later');
        expect(store.captureRecoveryPending()).toBe(true);
      } finally {
        renameSync(earlier.ready + '.held', earlier.ready);
      }
    } finally {
      owner.release();
      store.close();
    }
    // A missing alias is not permission to change the existing one-inbox identity rule.
    expect(launch(f, hostEntry, bootstrap).status).toBe(0);
    expect(existsSync(earlier.ready)).toBe(true);
    expect(existsSync(later.manifest.snapshot)).toBe(true);
    symlinkSync(f.inbox, alias);
    expect(launch(f, hostEntry, bootstrap).status).toBe(0);
    const recovered = new CheckpointStore(f.database);
    try {
      expect(recovered.captureJob('earlier')?.state).toBe('completed');
      expect(recovered.captureJob('later')?.state).toBe('completed');
    } finally {
      recovered.close();
    }
    expect(existsSync(earlier.ready)).toBe(false);
    expect(existsSync(earlier.manifest.snapshot)).toBe(false);
    expect(existsSync(later.manifest.snapshot)).toBe(false);
  });

  it('exits quietly under ownership contention before importing the worker', () => {
    const f = fixture();
    copyOwnership(f);
    const owner = CaptureWorkerOwnership.claim(f.database);
    try {
      // No worker module exists. A premature import would fail.
      expect(launch(f).status).toBe(0);
      expect(existsSync(f.database + '.capture.log')).toBe(false);
    } finally {
      owner.release();
    }
    expect(launch(f).status).toBe(1);
    expect(readFileSync(f.database + '.capture.log', 'utf8')).toContain('[stage=worker-import,');
  });
});
