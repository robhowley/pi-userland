import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it as baseIt, vi } from 'vitest';
import {
  captureDisposition,
  captureRecord,
  captureReference,
  captureToolCalls,
  reviewerPaths,
} from './fixtures/capture-reviewer.js';
import type { EvidencePageEntry } from '../extensions/remembrancer/review-pages.js';
import { writeCompletion } from './fixtures/openai-loopback.js';
import * as reviewer from '../extensions/remembrancer/reviewer.js';
import * as nativeReader from '../extensions/remembrancer/native-reader.js';
import * as taskwarrior from '../extensions/remembrancer/taskwarrior.js';
import * as handoffs from '../extensions/remembrancer/capture-handoff.js';
import { CheckpointStore } from '../extensions/remembrancer/checkpoints.js';
import { preserveHandoff, type HandoffInput } from '../extensions/remembrancer/capture-handoff.js';
import {
  launchCaptureWorker,
  runCaptureWorker,
} from '../extensions/remembrancer/capture-worker.js';
import type { reviewPreparedCapture } from '../extensions/remembrancer/capture.js';
import { CaptureRetryableError } from '../extensions/remembrancer/capture-jobs.js';
import { readProposalNotice } from '../extensions/remembrancer/capture-notices.js';

const execFileAsync = promisify(execFile);
function trackCommand<T extends Promise<unknown> & { child: ChildProcess }>(
  resources: Resources,
  command: T,
): T {
  resources.children.add(command.child);
  return command;
}
type Resources = {
  dirs: string[];
  children: Set<ChildProcess>;
  workerPids: Set<number>;
  taskPidFiles: Set<string>;
  servers: Server[];
  readers: Map<string, CheckpointStore>;
};
// Fresh for each file invocation, shared only by this file's real workers.
const jitiTemp = mkdtempSync(join(tmpdir(), 'capture-jiti-'));
afterAll(() => rmSync(jitiTemp, { recursive: true, force: true }));
const it = baseIt.extend<{ resources: Resources }>({
  resources: async ({ task }, use) => {
    const resources: Resources = {
      dirs: [],
      children: new Set(),
      workerPids: new Set(),
      taskPidFiles: new Set(),
      servers: [],
      readers: new Map(),
    };
    try {
      await use(resources);
    } finally {
      if (task.result?.state === 'fail') {
        for (const dir of resources.dirs) {
          for (const name of readdirSync(dir, { recursive: true })) {
            if (String(name).endsWith('.capture.log'))
              console.error(task.name, readFileSync(join(dir, String(name)), 'utf8'));
          }
        }
      }
      await cleanup(resources);
    }
  },
});
async function cleanup({ dirs, children, workerPids, taskPidFiles, servers, readers }: Resources) {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }
  children.clear();
  for (const pid of workerPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already exited */
    }
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  }
  workerPids.clear();
  for (const file of taskPidFiles) {
    if (!existsSync(file)) continue;
    for (const pid of readFileSync(file, 'utf8').trim().split('\n').map(Number)) {
      if (!Number.isSafeInteger(pid) || pid <= 1) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already exited */
      }
      await waitFor(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      });
    }
  }
  taskPidFiles.clear();
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
  servers.length = 0;
  for (const store of readers.values()) store.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}
const bootstrap = fileURLToPath(
  new URL('../extensions/remembrancer/capture-worker-bootstrap.mjs', import.meta.url),
);
const hostEntry = realpathSync(
  process.env['PI_REMEMBRANCER_TEST_PI_ENTRY'] ??
    fileURLToPath(
      new URL('../node_modules/@earendil-works/pi-coding-agent/dist/cli.js', import.meta.url),
    ),
);
const nodeExecutable = process.env['PI_REMEMBRANCER_TEST_NODE'] ?? process.execPath;
const record = (value: unknown) => JSON.stringify(value) + '\n';
async function fixture(resources: Resources) {
  const { dirs } = resources;
  const dir = mkdtempSync(join(tmpdir(), 'detached-capture-'));
  dirs.push(dir);
  const source = join(dir, 'session.jsonl');
  writeFileSync(
    source,
    record({ type: 'session', version: 3, id: 'saved', cwd: dir }) +
      record({
        type: 'message',
        id: 'promise',
        parentId: null,
        timestamp: '2026-11-16T00:00:00.000Z',
        message: { role: 'user', content: 'Send Maya the comparison', timestamp: Date.now() },
      }),
  );
  const database = join(dir, 'db.sqlite');
  const agentDir = join(dir, 'agent');
  mkdirSync(agentDir);
  const input: HandoffInput = {
    id: 'first',
    inbox: join(dir, 'inbox'),
    source: { file: source, sessionId: 'saved' },
    execution: {
      cwd: dir,
      agentDir,
      authorization: { autoCapture: true, disabled: false },
      host: { nodeExecutable, piEntry: hostEntry },
      runtime: {
        projectTrusted: true,
        thinkingLevel: 'high',
        model: {
          provider: 'offline',
          id: 'not-in-catalog',
          name: 'Selected model',
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:1/v1',
          reasoning: true,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 1024,
          compat: { supportsReasoningEffort: true, supportsDeveloperRole: false },
        },
      },
    },
  };
  return { dir, database, input, inbox: input.inbox, agentDir, resources };
}
function readAll(current: Parameters<typeof reviewPreparedCapture>[0]) {
  let page;
  do {
    page = current.page() as { hasMore: boolean };
  } while (page.hasMore);
}
const emptyReview: typeof reviewPreparedCapture = async (current, _store, _input, check) => {
  readAll(current);
  check();
  current.completion([]);
  return [];
};
// Poll through an independent connection, not repeated schema initialization.
// Each SELECT still observes committed state from the real worker connection.
function job(f: Awaited<ReturnType<typeof fixture>>, id = 'first') {
  let store = f.resources.readers.get(f.database);
  if (!store) {
    store = new CheckpointStore(f.database);
    f.resources.readers.set(f.database, store);
  }
  return store.captureJob(id);
}
// Advance only the disposable retry timestamp, never sleep for the production delay.
function makeDue(f: Awaited<ReturnType<typeof fixture>>, id = 'first') {
  const database = f.database;
  expect(job(f, id)?.nextAttemptAt).toBeGreaterThan(Date.now());
  const sql = new DatabaseSync(database);
  try {
    sql.exec('PRAGMA busy_timeout = 5000');
    sql.prepare('UPDATE capture_jobs SET next_attempt_at = ? WHERE id = ?').run(Date.now(), id);
  } finally {
    sql.close();
  }
}
async function waitFor(predicate: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw Error('Timed out waiting for worker');
    await new Promise((r) => setTimeout(r, 20));
  }
}
function isolatedEnv(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    PATH: join(f.dir, 'bin') + ':' + dirname(nodeExecutable),
    HOME: f.dir,
    XDG_STATE_HOME: join(f.dir, 'state'),
    XDG_CONFIG_HOME: join(f.dir, 'config'),
    XDG_CACHE_HOME: join(f.dir, 'cache'),
    PI_CODING_AGENT_DIR: f.agentDir,
    PI_OFFLINE: '1',
    JITI_FS_CACHE: '1',
    TMPDIR: jitiTemp,
    NODE_COMPILE_CACHE: join(jitiTemp, 'node-compile'),
    TASKRC: join(f.dir, 'taskrc'),
    TASKDATA: join(f.dir, 'tasks'),
  };
}
function launch(f: Awaited<ReturnType<typeof fixture>>, entry = bootstrap) {
  const child = spawn(nodeExecutable, [entry, hostEntry, f.database, f.inbox], {
    env: isolatedEnv(f),
    stdio: 'ignore',
    detached: true,
  });
  f.resources.children.add(child);
  return child;
}

async function control(f: Awaited<ReturnType<typeof fixture>>, action: 'pause' | 'resume') {
  await trackCommand(
    f.resources,
    execFileAsync(
      nodeExecutable,
      [
        '--loader',
        fileURLToPath(new URL('./fixtures/typescript-loader.mjs', import.meta.url)),
        fileURLToPath(new URL('./fixtures/capture-jobs-child.mjs', import.meta.url)),
        f.database,
        'first',
        `control-${action}`,
        String(Date.now()),
      ],
      { env: isolatedEnv(f) },
    ),
  );
}

type ProviderMessage = {
  role: string;
  content?: string | { text?: string }[];
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
};
function messageText(content: ProviderMessage['content']) {
  return typeof content === 'string'
    ? content
    : (content ?? []).map((part) => part.text ?? '').join('');
}
function openingInstruction(messages: ProviderMessage[]) {
  return messageText(messages.find((message) => message.role === 'user')!.content);
}
function requestedTools(body: Record<string, unknown>) {
  return (body['messages'] as ProviderMessage[]).flatMap((message) => message.tool_calls ?? []);
}
function nextCaptureCall(messages: ProviderMessage[], empty: boolean) {
  const paths = reviewerPaths(openingInstruction(messages));
  const calls = messages.flatMap((message) => message.tool_calls ?? []);
  const results = calls.map((call) => ({
    name: call.function.name,
    args: JSON.parse(call.function.arguments) as { path?: string; page?: number },
    text: messageText(messages.find((message) => message.tool_call_id === call.id)!.content),
  }));
  if (!results.length) return { name: 'remembrancer_read', args: { path: paths.skill } };
  const pages = results
    .filter((result) => result.name === 'remembrancer_read' && result.args.path === paths.review)
    .map(
      (result) =>
        JSON.parse(result.text) as {
          groups: { sessionId: string; branchId: string; entries: EvidencePageEntry[] }[];
          hasMore: boolean;
        },
    );
  if (!pages.length || pages.at(-1)!.hasMore)
    return { name: 'remembrancer_read', args: { path: paths.review, page: pages.length } };
  if (!results.some((result) => result.name === 'remembrancer_tasks'))
    return { name: 'remembrancer_tasks', args: {} };
  const proposals = results.find((result) => result.name === 'remembrancer_proposals');
  if (!proposals) return { name: 'remembrancer_proposals', args: {} };
  if (empty) return { name: 'remembrancer_submit', args: { records: [], dispositions: [] } };
  const entry = pages.flatMap((page) =>
    page.groups.flatMap(({ entries, ...group }) =>
      entries.map((entry) => ({ ...group, ...entry })),
    ),
  )[0]!;
  const reference = captureReference(entry);
  const change = {
    operation: 'add' as const,
    fields: { description: 'comparison' },
    annotations: [],
  };
  const listed = JSON.parse(proposals.text) as {
    proposals: { id: string; revision: number }[];
    nextOffset: null;
  };
  expect(listed.nextOffset).toBeNull();
  return {
    name: 'remembrancer_submit',
    args: {
      records: [
        captureRecord(
          'comparison',
          [{ kind: 'accepted', reference }],
          [
            {
              branchId: reference.branchId,
              state: {
                summary: 'Send comparison',
                status: 'active',
                draft: { change, question: null },
              },
            },
          ],
          {
            // Identical words in these independent project sessions report separate obligations.
            candidates: listed.proposals.map(({ id, revision }) => ({
              kind: 'proposal' as const,
              id,
              revision,
              judgment: 'different' as const,
            })),
          },
        ),
      ],
      dispositions: [
        captureDisposition(
          ['comparison'],
          {
            change,
            question: null,
            explanation: 'User requested the comparison.',
          },
          'Accepted obligation',
        ),
      ],
    },
  };
}

async function provider(
  f: Awaited<ReturnType<typeof fixture>>,
  {
    commands = false,
    onRequest,
  }: {
    commands?: boolean;
    onRequest?: (instruction: string, count: number) => void;
  } = {},
) {
  const requests: { body: Record<string, unknown>; headers: Record<string, unknown> }[] = [];
  let block = false;
  let failure: string | undefined;
  const blocked = new Set<() => void>();
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ body, headers: req.headers });
    const pid = Number(req.headers['x-worker-pid']);
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid)
      f.resources.workerPids.add(pid);
    if (block) await new Promise<void>((r) => blocked.add(r));
    if (failure) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ error: { message: failure } })}\n\n`);
      return;
    }
    const messages = body.messages as ProviderMessage[];
    const instruction = openingInstruction(messages);
    onRequest?.(instruction, requests.length);
    writeCompletion(
      res,
      captureToolCalls([nextCaptureCall(messages, false)], requests.length),
      'tool_calls',
      'not-in-catalog',
    );
  });
  f.resources.servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address() as { port: number };
  f.input.execution.runtime!.model.baseUrl = `http://127.0.0.1:${address.port}/v1`;
  f.input.execution.runtime!.headerNames = commands ? ['X-Command', 'X-Worker-Pid'] : [];
  writeFileSync(
    join(f.agentDir, 'models.json'),
    record({
      providers: {
        offline: {
          api: 'openai-completions',
          baseUrl: f.input.execution.runtime!.model.baseUrl,
          headers: commands
            ? { 'X-Command': '!printf command-header', 'X-Worker-Pid': '!printf "$PPID"' }
            : {},
          models: [],
        },
      },
    }),
  );
  const lockCheck = `import {DatabaseSync} from 'node:sqlite'; import {writeFileSync} from 'node:fs';
    const lock=new DatabaseSync(${JSON.stringify(f.database + '.lock')}); lock.exec('BEGIN IMMEDIATE'); lock.close();`;
  const credentialCommand = join(f.dir, 'credential.mjs');
  writeFileSync(
    credentialCommand,
    `${lockCheck} writeFileSync(${JSON.stringify(join(f.dir, 'auth-outside-lock'))},'yes'); process.stdout.write('fixture-key');`,
  );
  writeFileSync(
    join(f.agentDir, 'auth.json'),
    record({
      offline: {
        type: 'api_key',
        key: commands
          ? `!${JSON.stringify(nodeExecutable)} ${JSON.stringify(credentialCommand)}`
          : 'fixture-key',
      },
    }),
  );
  mkdirSync(join(f.dir, 'bin'));
  writeFileSync(
    join(f.dir, 'bin', 'task'),
    commands
      ? `#!${nodeExecutable}\n${lockCheck}
        if(!process.argv.includes('export'))process.exit(1);
        writeFileSync(${JSON.stringify(join(f.dir, 'tasks-outside-lock'))},'yes'); process.stdout.write('[]');`
      : `#!/bin/sh\ncase " $* " in *' export '*) printf '[]';; *) exit 1;; esac\n`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(f.agentDir, 'settings.json'),
    record({ defaultThinkingLevel: 'off', 'pi-remembrancer': { autoCapture: false } }),
  );
  mkdirSync(join(f.agentDir, 'extensions'));
  writeFileSync(
    join(f.agentDir, 'extensions', 'forbidden.ts'),
    'throw Error("Arbitrary extension loaded");',
  );
  return {
    requests,
    fail: (message: string) => {
      failure = message;
    },
    block: () => {
      block = true;
    },
    release: () => {
      block = false;
      for (const resume of blocked) resume();
      blocked.clear();
    },
  };
}

async function drainInChild(f: Awaited<ReturnType<typeof fixture>>, reviews = 0, wakes = 1) {
  const entry = fileURLToPath(new URL('./fixtures/capture-worker-drain.mjs', import.meta.url));
  const child = spawn(nodeExecutable, [entry, hostEntry, f.database, f.inbox, String(wakes)], {
    env: isolatedEnv(f),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  f.resources.children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr!.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const [code] = await once(child, 'close');
  expect(code, stderr).toBe(0);
  expect(stdout).toBe(String(reviews));
}

describe.sequential('in-process drains', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  it('commits before preparation and never starts work when the durable claim write fails', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    await preserveHandoff(f.input);
    const initial = new CheckpointStore(f.database);
    initial.close();
    const sql = new DatabaseSync(f.database);
    const prepare = vi.spyOn(CheckpointStore.prototype, 'prepareCaptureJob');
    const review = vi.fn(emptyReview);
    try {
      sql.exec(`CREATE TRIGGER claim_fault BEFORE UPDATE OF attempt_count ON capture_jobs
      BEGIN SELECT RAISE(ABORT, 'claim write fault'); END`);
      await expect(runCaptureWorker({ ...f, review })).rejects.toThrow('claim write fault');
      expect(prepare).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
      expect(job(f)).toMatchObject({ attemptCount: 0, activeAttemptId: null });
      sql.exec('DROP TRIGGER claim_fault');
      prepare.mockRestore();
      const implementation = CheckpointStore.prototype.prepareCaptureJob;
      vi.spyOn(CheckpointStore.prototype, 'prepareCaptureJob').mockImplementation(function (
        this: CheckpointStore,
        owner,
        attempt,
      ) {
        expect(job(f)).toMatchObject({ attemptCount: 1, activeAttemptId: attempt.id });
        return implementation.call(this, owner, attempt);
      });
      await runCaptureWorker({ ...f, review });
      expect(review).toHaveBeenCalledOnce();
      expect(job(f)).toMatchObject({ state: 'completed', attemptCount: 1 });
    } finally {
      sql.close();
    }
  });

  it.for([false, true])(
    'never restarts permanent or exhausted jobs on repeated wakes (temporary=%s)',
    async (temporary, { resources }) => {
      const f = await fixture(resources);
      const saved = await preserveHandoff(f.input);
      const review = vi
        .fn<typeof reviewPreparedCapture>()
        .mockRejectedValue(
          temporary
            ? new CaptureRetryableError('temporarily unavailable')
            : Error('unknown failure'),
        );
      await runCaptureWorker({ ...f, review });
      if (temporary) {
        makeDue(f);
        await runCaptureWorker({ ...f, review });
      }
      const stopped = job(f);
      expect(stopped).toMatchObject({
        retryEligible: false,
        nextAttemptAt: null,
        attemptCount: temporary ? 2 : 1,
      });
      for (let wake = 0; wake < 3; wake++) await runCaptureWorker({ ...f, review });
      expect(review).toHaveBeenCalledTimes(temporary ? 2 : 1);
      expect(job(f)).toEqual(stopped);
      expect(existsSync(saved.manifest.snapshot)).toBe(true);
    },
  );

  it('synchronously fences quick pause/resume and stale callbacks without replacing the pause failure', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    await preserveHandoff(f.input);
    let late: (() => unknown) | undefined;
    let paused: ReturnType<typeof job>;
    await runCaptureWorker({
      ...f,
      review: async (current, _store, _input, check) => {
        readAll(current);
        late = () => current.completion([]);
        const connection = new CheckpointStore(f.database);
        connection.setCapturePaused(true);
        paused = job(f);
        connection.setCapturePaused(false);
        connection.close();
        expect(check).toThrow('durable capture attempt');
        expect(late).toThrow('durable capture attempt');
        return [];
      },
    });
    expect(late).toThrow();
    expect(job(f)).toEqual(paused!);
    expect(job(f)).toMatchObject({
      attemptCount: 1,
      activeAttemptId: null,
      retryEligible: true,
    });
    await runCaptureWorker({ ...f, review: emptyReview });
    expect(job(f)).toEqual(paused!);
  });

  it.for([false, true])(
    'polls authority and fences late output (cooperative=%s)',
    async (cooperative, { resources }) => {
      const f = await fixture(resources);
      await preserveHandoff(f.input);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      let ready!: () => void;
      const started = new Promise<void>((resolve) => {
        ready = resolve;
      });
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let late!: () => unknown;
      let cleaned = false;
      const terminate = vi.fn((): never => {
        throw Error('fatal exit');
      });
      const drain = runCaptureWorker({
        ...f,
        budgetMs: 30_000,
        graceMs: 200,
        terminate,
        review: async (current, _store, input) => {
          readAll(current);
          late = () => current.completion([]);
          if (cooperative) input.signal!.addEventListener('abort', finish, { once: true });
          ready();
          await pending;
          cleaned = true;
          expect(late).toThrow();
          return [];
        },
      });
      // A real fatal exit never returns; the injected exit releases ownership.
      const settled = drain.catch((error: unknown) => error);
      try {
        await started;
        const connection = new CheckpointStore(f.database);
        connection.setCapturePaused(true);
        const paused = job(f);
        connection.setCapturePaused(false);
        connection.close();
        await vi.advanceTimersByTimeAsync(250);
        expect(late).toThrow();
        if (cooperative) {
          await drain;
          expect(cleaned).toBe(true);
          await vi.advanceTimersByTimeAsync(200);
          expect(terminate).not.toHaveBeenCalled();
        } else {
          expect(cleaned).toBe(false);
          await expect(vi.advanceTimersByTimeAsync(200)).rejects.toThrow('fatal exit');
          expect(terminate).toHaveBeenCalledOnce();
          finish();
          expect(String(await settled)).toContain('No matching capture worker ownership');
        }
        expect(job(f)).toEqual(paused);
        expect(job(f)).toMatchObject({ attemptCount: 1, activeAttemptId: null });
      } finally {
        finish();
        await settled;
        vi.useRealTimers();
      }
    },
  );

  it('honors capture-off admission, delays repeated wakes and publishes the final durable attempt', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    const handoff = await preserveHandoff(f.input);
    writeFileSync(
      join(f.agentDir, 'settings.json'),
      record({ 'pi-remembrancer': { disabled: true, autoCapture: false } }),
    );
    const review = vi
      .fn<typeof reviewPreparedCapture>()
      .mockRejectedValue(new CaptureRetryableError('provider unavailable'));
    const released = vi.fn(async () => {});
    await runCaptureWorker({ ...f, review, afterRelease: released });
    expect(review).toHaveBeenCalledTimes(1);
    expect(released).toHaveBeenCalledTimes(1);
    const failed = job(f);
    expect(failed).toMatchObject({ state: 'failed', retryEligible: true, attemptCount: 1 });
    for (let wake = 0; wake < 3; wake++) await runCaptureWorker({ ...f, review });
    expect(review).toHaveBeenCalledTimes(1);
    expect(job(f)).toEqual(failed);
    expect(existsSync(handoff.manifest.snapshot)).toBe(true);
    expect(await readProposalNotice(f.database)).toEqual({ generation: 0, pending: 0 });
    makeDue(f);
    await runCaptureWorker({ ...f, review: emptyReview });
    expect(job(f)).toMatchObject({ state: 'completed', attemptCount: 2 });
    expect(existsSync(handoff.manifest.snapshot)).toBe(false);
    expect(await readProposalNotice(f.database)).toEqual({ generation: 0, pending: 0 });
    // Already-covered work also produces no proposal notice.
    await preserveHandoff({ ...f.input, id: 'covered' });
    await runCaptureWorker({ ...f, review });
    expect(review).toHaveBeenCalledTimes(1);
    expect(await readProposalNotice(f.database)).toEqual({ generation: 0, pending: 0 });
  });

  it('does not own the manual lock through model work or cleanup; contention defers quietly', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    await preserveHandoff(f.input);
    const manual = new CheckpointStore(f.database);
    manual.claimReview();
    const review = vi.fn(emptyReview);
    await runCaptureWorker({ ...f, review });
    expect(review).not.toHaveBeenCalled();
    expect(existsSync(f.database + '.capture.log')).toBe(false);
    expect(job(f)).toMatchObject({ attemptCount: 0, activeAttemptId: null });
    manual.releaseReview();
    let checked = false;
    await runCaptureWorker({
      ...f,
      review: async (...args) => {
        if (!checked) {
          manual.claimReview();
          manual.releaseReview();
          checked = true;
        }
        return emptyReview(...args);
      },
    });
    expect(job(f)).toMatchObject({ state: 'failed', attemptCount: 1 });
    makeDue(f);
    await runCaptureWorker({ ...f, review: emptyReview });
    expect(job(f)).toMatchObject({ state: 'completed', attemptCount: 2 });
    manual.close();
  });

  it('releases and rechecks handoffs, reacquires fresh authority, and fences old callbacks', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    await preserveHandoff(f.input);
    let oldCheck: (() => void) | undefined;
    let latePage: (() => unknown) | undefined;
    let released = false;
    const calls: string[] = [];
    const graceMs = 50;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    await runCaptureWorker({
      ...f,
      graceMs,
      review: async (...args) => {
        calls.push(args[2].sessionId);
        if (!oldCheck) {
          oldCheck = args[3];
          latePage = () => args[0].page();
        } else {
          expect(oldCheck).toThrow();
          expect(latePage).toThrow();
          // A completed attempt cannot arm termination or revoke this attempt.
          await vi.advanceTimersByTimeAsync(graceMs * 2);
          expect(args[2].signal!.aborted).toBe(false);
          expect(args[3]).not.toThrow();
        }
        return emptyReview(...args);
      },
      afterRelease: async () => {
        if (released) return;
        released = true;
        expect(oldCheck).toThrow();
        const file = join(f.dir, 'other.jsonl');
        writeFileSync(
          file,
          readFileSync(f.input.source.file, 'utf8').replace('"id":"saved"', '"id":"other"'),
        );
        await preserveHandoff({ ...f.input, id: 'second', source: { file, sessionId: 'other' } });
      },
    });
    expect(job(f)?.state).toBe('completed');
    expect(job(f, 'second')?.state).toBe('completed');
    expect(calls).toEqual(['saved', 'other']);
    expect(oldCheck).toThrow();
    // The stale check still throws after worker shutdown, without an orphan timer.
    await vi.advanceTimersByTimeAsync(graceMs * 2);
    vi.useRealTimers();
  });

  it.for([true, false])(
    'uses originating project trust (%s), including temporary trust without a trust file',
    async (trusted, { resources }) => {
      const f = await fixture(resources);
      f.input.execution.runtime!.projectTrusted = trusted;
      mkdirSync(join(f.dir, '.pi'));
      writeFileSync(join(f.agentDir, 'settings.json'), record({ defaultThinkingLevel: 'off' }));
      writeFileSync(join(f.dir, '.pi/settings.json'), record({ defaultThinkingLevel: 'low' }));
      await preserveHandoff(f.input);
      await runCaptureWorker({
        ...f,
        review: async (...args) => {
          expect(args[2].settingsManager!.getDefaultThinkingLevel()).toBe(trusted ? 'low' : 'off');
          expect(args[2].thinkingLevel).toBe('high');
          expect(args[2].agentDir).toBe(f.agentDir);
          expect(existsSync(join(f.agentDir, 'trust.json'))).toBe(false);
          return emptyReview(...args);
        },
      });
      expect(job(f)?.state).toBe('completed');
    },
  );

  it('observes admission while the exiting owner still holds its singleton, even when that launch loses contention', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    await preserveHandoff(f.input);
    let launched: Promise<void> | undefined;
    await runCaptureWorker({
      ...f,
      review: async (...args) => {
        const file = join(f.dir, 'new.jsonl');
        if (args[2].sessionId === 'saved') {
          writeFileSync(
            file,
            readFileSync(f.input.source.file, 'utf8').replace('"id":"saved"', '"id":"new"'),
          );
          await preserveHandoff({ ...f.input, id: 'next', source: { file, sessionId: 'new' } });
          const duplicate = launch(f);
          launched = once(duplicate, 'exit').then(([code]) => {
            expect(code).toBe(0);
          });
          await launched;
        }
        return emptyReview(...args);
      },
    });
    await launched;
    expect(job(f, 'next')?.state).toBe('completed');
  });

  it('invalidates timed-out output even if it returns before cleanup grace expires', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    const saved = await preserveHandoff(f.input);
    const attempts: { signal: AbortSignal; check: () => void; aborted: boolean }[] = [];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const drain = runCaptureWorker({
      ...f,
      budgetMs: 1_000,
      graceMs: 200,
      review: async (current, _db, input, check) => {
        const attempt = { signal: input.signal!, check, aborted: false };
        attempts.push(attempt);
        readAll(current);
        const aborted = once(attempt.signal, 'abort');
        ready();
        await aborted;
        attempt.aborted = true;
        expect(check).toThrow();
        return [];
      },
    });
    await started;
    await vi.advanceTimersByTimeAsync(1_000);
    await drain;
    vi.useRealTimers();
    expect(attempts).toHaveLength(1);
    for (const attempt of attempts) {
      expect(attempt.aborted).toBe(true);
      expect(attempt.signal.aborted).toBe(true);
      expect(attempt.check).toThrow();
    }
    expect(job(f)).toMatchObject({ state: 'failed', retryEligible: true });
    const db = new CheckpointStore(f.database);
    expect(db.reviewed()).toEqual([]);
    expect(db.proposals()).toEqual([]);
    db.close();
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
  });

  it('reports a failed direct launch without deleting or importing the handoff', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    const saved = await preserveHandoff(f.input);
    await expect(
      launchCaptureWorker(f.database, f.inbox, {
        nodeExecutable: join(f.dir, 'missing'),
        piEntry: hostEntry,
      }),
    ).rejects.toThrow();
    expect(existsSync(saved.ready)).toBe(true);
    expect(job(f)).toBeUndefined();
  });

  it('retains a handoff after bootstrap failure following successful spawn; a later wake recovers', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    const saved = await preserveHandoff(f.input);
    const child = spawn(
      nodeExecutable,
      [bootstrap, join(f.dir, 'missing-pi', 'cli.js'), f.database, f.inbox],
      { env: isolatedEnv(f), stdio: 'ignore' },
    );
    f.resources.children.add(child);
    const [code] = await once(child, 'exit');
    expect(code).toBe(1);
    expect(existsSync(saved.ready)).toBe(true);
    expect(readFileSync(f.database + '.capture.log', 'utf8')).toContain('Worker bootstrap failed');
    await runCaptureWorker({ ...f, review: emptyReview });
    expect(job(f)?.state).toBe('completed');
  });

  it('expires the continuing SDK review after delivered reads and retries without publishing partial work', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    // Expire on the third request, after skill and evidence delivery, before matching.
    vi.spyOn(taskwarrior, 'readTaskCatalog').mockResolvedValue([
      {
        uuid: '12345678-1234-1234-1234-123456789abc',
        status: 'pending',
        description: 'Unrelated',
      },
    ]);
    const now = performance.now.bind(performance);
    let elapsed = 0;
    let expire = true;
    vi.spyOn(performance, 'now').mockImplementation(() => now() + elapsed);
    const p = await provider(f, {
      onRequest: (_instruction, count) => {
        if (expire) elapsed = Math.min(count * 20_000, 50_000);
      },
    });
    const saved = await preserveHandoff(f.input);
    const signals: AbortSignal[] = [];
    let completed = 0;
    const acceptedReads: number[] = [];
    const failures: unknown[] = [];
    const realReviewer = reviewer.runReviewer;
    vi.spyOn(reviewer, 'runReviewer').mockImplementation(async (input) => {
      signals.push(input.signal!);
      const index = signals.length - 1;
      acceptedReads[index] = 0;
      try {
        await realReviewer({
          ...input,
          acceptToolResult(result) {
            input.acceptToolResult?.(result);
            acceptedReads[index]!++;
          },
        });
        completed++;
      } catch (error) {
        failures.push(error);
        throw error;
      }
    });
    const publish = vi.spyOn(CheckpointStore.prototype, 'finishCaptureJob');
    await runCaptureWorker({ ...f, budgetMs: 50_000 });
    expect(p.requests).toHaveLength(3);
    expect(completed).toBe(0);
    expect(acceptedReads).toEqual([2]);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toBeInstanceOf(CaptureRetryableError);
    expect((failures[0] as Error).message).toBe('Capture review timed out');
    expect(publish).not.toHaveBeenCalled();
    expect(job(f)).toMatchObject({
      state: 'failed',
      attemptCount: 1,
      retryEligible: true,
    });
    let db = new CheckpointStore(f.database);
    expect(db.reviewed()).toEqual([]);
    expect(db.proposals()).toEqual([]);
    db.close();
    expect(existsSync(saved.manifest.snapshot)).toBe(true);

    // No real timer wait: a fresh session rereads guidance/evidence under a new deadline.
    expire = false;
    elapsed = 0;
    makeDue(f);
    await runCaptureWorker({ ...f, budgetMs: 50_000 });
    expect(p.requests).toHaveLength(8);
    expect(signals).toHaveLength(2);
    expect(signals[1]).not.toBe(signals[0]);
    expect(signals[1]!.aborted).toBe(false);
    expect(completed, failures.map(String).join('\n')).toBe(1);
    expect(acceptedReads).toEqual([2, 5]);
    const firstPaths = reviewerPaths(
      openingInstruction(p.requests[0]!.body['messages'] as ProviderMessage[]),
    );
    const retryPaths = reviewerPaths(
      openingInstruction(p.requests[3]!.body['messages'] as ProviderMessage[]),
    );
    expect(retryPaths.skill).toBe(firstPaths.skill);
    expect(retryPaths.review).not.toBe(firstPaths.review);
    expect(existsSync(firstPaths.review)).toBe(false);
    expect(existsSync(retryPaths.review)).toBe(false);
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0]![2]).toHaveLength(1);
    expect(job(f)).toMatchObject({ state: 'completed', attemptCount: 2 });
    db = new CheckpointStore(f.database);
    expect(db.reviewed()).not.toEqual([]);
    expect(db.proposals()).toHaveLength(1);
    db.close();
  });

  it('reaches atomic publication with a staged real-SDK proposal before an injected storage failure', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    vi.spyOn(taskwarrior, 'readTaskCatalog').mockResolvedValue([]);
    const p = await provider(f);
    const saved = await preserveHandoff(f.input);
    const failure = new Error('fixture publication failed');
    const publish = vi
      .spyOn(CheckpointStore.prototype, 'finishCaptureJob')
      .mockImplementationOnce(() => {
        throw failure;
      });
    await runCaptureWorker(f);
    expect(requestedTools(p.requests.at(-1)!.body).map((call) => call.function.name)).toEqual([
      'remembrancer_read',
      'remembrancer_read',
      'remembrancer_tasks',
      'remembrancer_proposals',
    ]);
    const paths = reviewerPaths(
      openingInstruction(p.requests[0]!.body['messages'] as ProviderMessage[]),
    );
    expect(existsSync(paths.review)).toBe(false);
    expect(existsSync(paths.skill)).toBe(true);
    expect(publish).toHaveBeenCalledOnce();
    const submissions = publish.mock.calls[0]![2];
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({
      change: { operation: 'add', fields: { description: 'comparison' } },
      references: [
        expect.objectContaining({ entryId: 'promise', quote: 'Send Maya the comparison' }),
      ],
    });
    expect(job(f)).toMatchObject({
      state: 'failed',
      attemptCount: 1,
      retryEligible: false,
    });
    const db = new CheckpointStore(f.database);
    expect(db.reviewed()).toEqual([]);
    expect(db.proposals()).toEqual([]);
    db.close();
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
  });

  it('rejects synchronous reviewer output after absolute expiry before timers can run', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    const saved = await preserveHandoff(f.input);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    let deadlineRejections = 0;
    let validationRejections = 0;
    let earlyAborts = 0;
    await runCaptureWorker({
      ...f,
      budgetMs: 25,
      review: async (current, _db, input, check) => {
        readAll(current);
        clock.mockReturnValue(60);
        if (input.signal!.aborted) earlyAborts++;
        try {
          check();
        } catch {
          deadlineRejections++;
        }
        try {
          check();
          current.completion([]);
        } catch {
          validationRejections++;
        }
        return [];
      },
    });
    vi.useRealTimers();
    expect(earlyAborts).toBe(0);
    expect(deadlineRejections).toBe(1);
    expect(validationRejections).toBe(1);
    expect(job(f)).toMatchObject({ state: 'failed', retryEligible: true });
    const db = new CheckpointStore(f.database);
    expect(db.reviewed()).toEqual([]);
    expect(db.proposals()).toEqual([]);
    db.close();
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
  });

  it('scopes cwd through awaited reviewer cleanup, restores it on failure and omits provider secrets from diagnostics', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    await preserveHandoff(f.input);
    const original = process.cwd();
    const cleanupCwds: string[] = [];
    const sentinel = 'provider-body-credential-command-secret';
    await runCaptureWorker({
      ...f,
      review: async () => {
        try {
          throw Object.assign(Error(`No API key found for ${sentinel}`), {
            name: sentinel,
            cause: Error(sentinel),
          });
        } finally {
          await new Promise((resolve) => setTimeout(resolve, 1));
          cleanupCwds.push(process.cwd());
        }
      },
    });
    expect(process.cwd()).toBe(original);
    expect(cleanupCwds).toEqual([realpathSync(f.dir)]);
    const diagnostic = job(f)!.diagnostic!;
    expect(diagnostic).toContain('reviewer-setup-prompt-cleanup');
    expect(diagnostic).toContain('first');
    expect(diagnostic).not.toContain(sentinel);
    const log = readFileSync(f.database + '.capture.log', 'utf8');
    expect(log).toContain(diagnostic);
    expect(log).not.toContain(sentinel);
    expect(job(f)).toMatchObject({ attemptCount: 1, retryEligible: false, nextAttemptAt: null });
  });

  it('drains one physical inbox through symlink and real paths without changing accepted bodies', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    mkdirSync(f.inbox);
    const alias = join(f.dir, 'alias');
    symlinkSync(f.inbox, alias);
    const first = await preserveHandoff({ ...f.input, inbox: alias });
    const accepted = JSON.parse(readFileSync(first.ready, 'utf8'));
    const review = vi.fn(emptyReview);
    await runCaptureWorker({ ...f, review });
    expect(job(f)?.manifest).toEqual(accepted);
    await preserveHandoff({ ...f.input, id: 'second' });
    await runCaptureWorker({ ...f, inbox: alias, review });
    expect(job(f, 'second')?.state).toBe('completed');
    expect(review).toHaveBeenCalledTimes(1);
    expect(existsSync(first.manifest.snapshot)).toBe(false);
  });

  it.for(['snapshot', 'coverage'] as const)(
    'keeps the safe native reader remedy in capture status and log after %s failure',
    async (phase, { resources }) => {
      const f = await fixture(resources);
      const saved = await preserveHandoff(f.input);
      if (phase === 'coverage') {
        appendFileSync(
          f.input.source.file,
          record({
            type: 'message',
            id: 'later',
            parentId: 'promise',
            timestamp: '2026-11-16T00:01:00.000Z',
            message: { role: 'user', content: 'Covered later' },
          }),
        );
        const store = new CheckpointStore(f.database);
        store.enroll('saved', f.input.source.file);
        store.finish([{ ...f.input.source, entryId: 'later' }]);
        store.close();
      }
      const original = nativeReader.readNativeSession;
      const read = vi.spyOn(nativeReader, 'readNativeSession');
      if (phase === 'coverage') read.mockImplementationOnce(original);
      read.mockImplementation(() => {
        const error = new nativeReader.NativeReaderUnavailableError(
          Object.assign(Error('/private/credential-sentinel/addon.node'), { code: 'EAGAIN' }),
        );
        // Even mutated messages and codes must not escape the classification boundary.
        error.message = 'credential-sentinel';
        Object.assign(error, { code: 'EAGAIN' });
        throw error;
      });
      const review = vi.fn(emptyReview);
      await runCaptureWorker({ ...f, review });
      const failed = job(f)!;
      expect(failed).toMatchObject({
        state: 'failed',
        retryEligible: false,
        diagnostic: nativeReader.NATIVE_READER_UNAVAILABLE_DIAGNOSTIC,
      });
      const log = readFileSync(f.database + '.capture.log', 'utf8');
      expect(log).toContain('native-reader-unavailable');
      expect(log).toContain(nativeReader.NATIVE_READER_UNAVAILABLE_DIAGNOSTIC);
      expect(log).not.toContain('credential-sentinel');
      expect(log).not.toContain('EAGAIN');
      expect(read).toHaveBeenCalledTimes(phase === 'coverage' ? 2 : 1);
      await runCaptureWorker({ ...f, review });
      expect(job(f)).toEqual(failed);
      expect(review).not.toHaveBeenCalled();
      expect(existsSync(saved.manifest.snapshot)).toBe(true);
    },
  );

  it('persists immutable preparation failure once, retains evidence and blocks its successor', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    writeFileSync(f.input.source.file, 'not-json\n');
    const saved = await preserveHandoff(f.input);
    await preserveHandoff({ ...f.input, id: 'successor' });
    const prepare = vi.spyOn(CheckpointStore.prototype, 'prepareCaptureJob');
    const review = vi.fn(emptyReview);
    await runCaptureWorker({ ...f, review });
    const failed = job(f);
    expect(failed).toMatchObject({ state: 'failed', retryEligible: false });
    expect(failed!.diagnostic).toContain('invalid');
    expect(prepare).toHaveBeenCalledTimes(1);
    await runCaptureWorker({ ...f, review });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(review).not.toHaveBeenCalled();
    expect(job(f)).toEqual(failed);
    expect(job(f, 'successor')?.state).toBe('queued');
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
    prepare.mockRestore();
  });

  it('repairs completed rows after snapshot cleanup failure without ready signals or reviewer replay', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    const saved = await preserveHandoff(f.input);
    const cleanup = vi.spyOn(handoffs, 'cleanupCompletedSnapshot');
    // Fail all cleanup in the first drain, not the database completion.
    cleanup.mockRejectedValue(
      Object.assign(Error('credential-provider-body-command'), { code: 'EACCES' }),
    );
    const review = vi.fn(emptyReview);
    const cwd = process.cwd();
    await runCaptureWorker({ ...f, review });
    expect(process.cwd()).toBe(cwd);
    expect(job(f)?.state).toBe('completed');
    expect(existsSync(saved.ready)).toBe(false);
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
    const db = new CheckpointStore(f.database);
    const reviewed = db.reviewed();
    db.close();
    cleanup.mockRestore();
    const repairedCleanup = vi.spyOn(handoffs, 'cleanupCompletedSnapshot');
    await runCaptureWorker({ ...f, review });
    expect(repairedCleanup).toHaveBeenCalledTimes(1);
    await runCaptureWorker({ ...f, review });
    expect(repairedCleanup).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(1);
    expect(existsSync(saved.manifest.snapshot)).toBe(false);
    const reopened = new CheckpointStore(f.database);
    expect(reopened.reviewed()).toEqual(reviewed);
    expect(reopened.proposals()).toEqual([]);
    reopened.close();
    const log = readFileSync(f.database + '.capture.log', 'utf8');
    expect(log).toContain('snapshot-cleanup');
    expect(log).toContain('EACCES');
    expect(log).not.toContain('credential-provider-body-command');
    expect(log).not.toContain('contention');
  });

  it('executes committed imports despite pending signal cleanup, exits once, and retries next wake', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    const saved = await preserveHandoff(f.input);
    const original = handoffs.importReadyHandoff;
    const imported = vi
      .spyOn(handoffs, 'importReadyHandoff')
      .mockImplementation(async (store, owner, ready) => {
        // Import transaction commits while the real ready file remains visible.
        const manifest = JSON.parse(readFileSync(ready, 'utf8'));
        return {
          job: store.importCaptureJob(owner, manifest),
          signalCleanupPending: true,
          cleanupDiagnostic: 'Capture ready-cleanup: local-failure (EACCES) [first]',
        };
      });
    const review = vi.fn(emptyReview);
    const released = vi.fn(async () => {});
    await runCaptureWorker({ ...f, review, afterRelease: released });
    expect(imported).toHaveBeenCalledTimes(1);
    expect(released).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(1);
    expect(job(f)?.state).toBe('completed');
    expect(existsSync(saved.ready)).toBe(true);
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
    imported.mockImplementation(original);
    await runCaptureWorker({ ...f, review });
    expect(review).toHaveBeenCalledTimes(1);
    expect(existsSync(saved.ready)).toBe(false);
    expect(existsSync(saved.manifest.snapshot)).toBe(false);
    imported.mockRestore();
  });

  it('retains unsupported unimported signals and does not bypass their selection barrier or spin', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    const saved = await preserveHandoff(f.input);
    await preserveHandoff({ ...f.input, id: 'later' });
    const manifest = JSON.parse(readFileSync(saved.ready, 'utf8'));
    manifest.version = 2;
    writeFileSync(saved.ready, JSON.stringify(manifest));
    const review = vi.fn(emptyReview);
    const released = vi.fn(async () => {});
    await runCaptureWorker({ ...f, review, afterRelease: released });
    expect(review).not.toHaveBeenCalled();
    expect(released).toHaveBeenCalledTimes(1);
    expect(job(f)).toBeUndefined();
    expect(job(f, 'later')?.state).toBe('queued');
    expect(existsSync(saved.ready)).toBe(true);
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
  });

  it('passes the actual attempt signal and awaits cooperative reviewer cleanup before release', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    await preserveHandoff(f.input);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let cleaned = false;
    let released = false;
    const terminate = vi.fn((): never => {
      throw Error('unexpected exit');
    });
    const drain = runCaptureWorker({
      ...f,
      budgetMs: 1_500,
      graceMs: 200,
      terminate,
      review: async (_current, _store, input) => {
        const aborted = once(input.signal!, 'abort');
        ready();
        await aborted;
        expect(input.signal!.aborted).toBe(true);
        expect(released).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 15));
        cleaned = true;
        return [];
      },
      afterRelease: async () => {
        expect(cleaned).toBe(true);
        released = true;
      },
    });
    await started;
    await vi.advanceTimersByTimeAsync(1_515);
    await drain;
    expect(released).toBe(true);
    expect(terminate).not.toHaveBeenCalled();
    expect(job(f)).toMatchObject({ state: 'failed', retryEligible: true });
    vi.useRealTimers();
  });

  it('drains two projects from a third cwd with identical stored-auth commands and fresh provider/model/override headers', async ({
    resources,
  }) => {
    const a = await fixture(resources);
    const b = await fixture(resources);
    const c = await fixture(resources);
    c.database = b.database;
    c.inbox = c.input.inbox = b.inbox;
    c.input.id = 'second';
    c.input.source.sessionId = 'other';
    writeFileSync(
      c.input.source.file,
      readFileSync(c.input.source.file, 'utf8').replace('"id":"saved"', '"id":"other"'),
    );
    const providers = [];
    for (const [label, f] of [
      ['B', b],
      ['C', c],
    ] as const) {
      providers.push(await provider(f));
      for (const kind of ['credential', 'header', 'model-header', 'override-header']) {
        writeFileSync(
          join(f.dir, kind),
          `#!/bin/sh\nprintf %s "$PWD" > '${kind}-cwd'\nprintf %s '${kind}-${label}'\n`,
          { mode: 0o700 },
        );
      }
      writeFileSync(
        join(f.agentDir, 'auth.json'),
        record({ offline: { type: 'api_key', key: '!./credential' } }),
      );
      f.input.execution.runtime.headerNames = [
        'X-Command',
        'X-Model',
        'X-Override',
        'X-Worker-Pid',
      ];
      writeFileSync(
        join(f.agentDir, 'models.json'),
        record({
          providers: {
            offline: {
              api: 'openai-completions',
              baseUrl: f.input.execution.runtime.model.baseUrl,
              headers: { 'X-Command': '!./header', 'X-Worker-Pid': '!printf "$PPID"' },
              models: [
                { ...f.input.execution.runtime.model, headers: { 'X-Model': '!./model-header' } },
              ],
              modelOverrides: {
                'not-in-catalog': { headers: { 'X-Override': '!./override-header' } },
              },
            },
          },
        }),
      );
      writeFileSync(
        join(f.dir, 'bin/task'),
        `#!/bin/sh\ncase " $* " in *' export '*) ;; *) exit 1;; esac\nprintf %s "$PWD" > task-cwd\nprintf '[]'\n`,
        { mode: 0o700 },
      );
      await preserveHandoff(f.input);
    }
    // Project isolation, not process creation, is the boundary here. Keep the real
    // SDK and credential/header/task commands, with one sequential drain.
    const original = process.cwd();
    for (const [name, value] of Object.entries(isolatedEnv(a))) vi.stubEnv(name, value);
    vi.stubEnv('PATH', join(b.dir, 'bin') + ':' + dirname(nodeExecutable));
    try {
      process.chdir(a.dir);
      await runCaptureWorker(b);
      expect(process.cwd()).toBe(realpathSync(a.dir));
    } finally {
      process.chdir(original);
      vi.unstubAllEnvs();
    }
    expect(job(b)?.state).toBe('completed');
    expect(job(b, 'second')?.state).toBe('completed');
    for (const [index, label, f] of [
      [0, 'B', b],
      [1, 'C', c],
    ] as const) {
      const requests = providers[index]!.requests;
      expect(requests.filter(({ body }) => requestedTools(body).length === 0)).toHaveLength(1);
      expect(requests).toHaveLength(5);
      const messages = requests.at(-1)!.body['messages'] as ProviderMessage[];
      const proposalCall = requestedTools(requests.at(-1)!.body).find(
        (call) => call.function.name === 'remembrancer_proposals',
      )!;
      const listed = JSON.parse(
        messageText(messages.find((message) => message.tool_call_id === proposalCall.id)!.content),
      );
      expect(listed.proposals).toHaveLength(index);
      expect(listed.nextOffset).toBeNull();
      for (const { headers } of requests) {
        expect(headers['authorization']).toBe(`Bearer credential-${label}`);
        expect(headers['x-command']).toBe(`header-${label}`);
        expect(headers['x-model']).toBe(`model-header-${label}`);
        expect(headers['x-override']).toBe(`override-header-${label}`);
      }
      for (const kind of ['credential', 'header', 'model-header', 'override-header', 'task'])
        expect(readFileSync(join(f.dir, kind + '-cwd'), 'utf8')).toBe(realpathSync(f.dir));
    }
    expect(providers[0]!.requests[0]!.headers['x-worker-pid']).toBe(
      providers[1]!.requests[0]!.headers['x-worker-pid'],
    );
  }, 30_000);
});

// Each proof creates competing processes itself. Avoid overlapping unrelated
// worker startups on the smaller native CI runners.
describe.sequential('child-only proofs', () => {
  // Keep the existing 30 s lifecycle budget plus 15 s for fixture readiness.
  it('runs relocated lifecycle admission through real detached review, capture-off crash recovery and committed TUI notice', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    f.database = join(f.dir, 'state', 'pi-remembrancer', 'checkpoints.sqlite3');
    f.inbox = f.input.inbox = join(dirname(f.database), 'capture-inbox');
    // Only this proof needs real credential/header/task commands and lock probes.
    const p = await provider(f, { commands: true });
    p.block();
    writeFileSync(
      join(f.agentDir, 'settings.json'),
      record({ 'pi-remembrancer': { autoCapture: true } }),
    );
    {
      const packageDir = join(f.dir, 'packed');
      mkdirSync(packageDir);
      const packEnv = {
        ...isolatedEnv(f),
        PATH: process.env['PATH'],
        npm_config_cache: join(packageDir, 'npm-cache'),
      };
      const packed = JSON.parse(
        (
          await trackCommand(
            f.resources,
            execFileAsync(
              'npm',
              ['pack', '--json', '--ignore-scripts', '--pack-destination', packageDir],
              {
                cwd: resolve('.'),
                env: packEnv,
                encoding: 'utf8',
              },
            ),
          )
        ).stdout,
      ) as { filename: string }[];
      await trackCommand(
        f.resources,
        execFileAsync('tar', ['-xzf', join(packageDir, packed[0]!.filename), '-C', packageDir], {
          env: packEnv,
        }),
      );
    }
    const relocated = join(f.dir, 'packed', 'package');
    expect(existsSync(join(relocated, 'node_modules'))).toBe(false);
    const inputFile = join(f.dir, 'lifecycle-input.json');
    writeFileSync(inputFile, JSON.stringify(f.input));
    const entry = fileURLToPath(new URL('./fixtures/capture-lifecycle-child.mjs', import.meta.url));
    const noticeFile = join(f.dir, 'notifications.json');
    resources.taskPidFiles.add(noticeFile + '.workers');
    const lifecycle = (action: string) => {
      const child = spawn(
        nodeExecutable,
        [entry, hostEntry, relocated, inputFile, action, noticeFile],
        {
          env: isolatedEnv(f),
          cwd: f.dir,
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      );
      f.resources.children.add(child);
      return child;
    };
    // Admission acknowledges only preservation/spawn. Its parent exits before the model replies.
    const child = lifecycle('admit');
    let stderr = '';
    child.stderr!.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-8_192);
    });
    // Exclude fixture cold boot from the natural-exit budget, not shutdown admission.
    let stage = 'reach shutdown readiness within 15 s';
    try {
      await waitFor(() => {
        if (existsSync(noticeFile + '.ready')) return true;
        if (child.exitCode !== null || child.signalCode !== null)
          throw Error('Child exited before shutdown readiness');
        return false;
      });
      // Natural exit must happen while the detached provider is still blocked.
      stage = 'exit naturally within 8 s after shutdown readiness';
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, 8_000);
      expect(child.exitCode, stderr).toBe(0);
    } catch (cause) {
      throw new Error(
        `Detached admission child failed to ${stage} (pid=${child.pid}, exitCode=${child.exitCode}, signalCode=${child.signalCode})\nstderr (last 8192 characters):\n${stderr}`,
        { cause },
      );
    }
    const workerPid = Number(readFileSync(noticeFile + '.workers', 'utf8').trim());
    expect(workerPid).toBeGreaterThan(0);
    await waitFor(() => p.requests.length === 1);
    expect(Number(p.requests[0]!.headers['x-worker-pid'])).toBe(workerPid);
    const snapshot = readdirSync(f.inbox).find((name) => name.endsWith('.snapshot.jsonl'))!;
    const id = snapshot.replace('.snapshot.jsonl', '');
    expect(job(f, id)?.state).toBe('queued');
    expect(readFileSync(join(f.inbox, snapshot), 'utf8')).toBe(
      readFileSync(f.input.source.file, 'utf8'),
    );
    expect(readFileSync(f.database).includes(Buffer.from('secret-do-not-save'))).toBe(false);
    const manual = new CheckpointStore(f.database);
    manual.claimReview();
    manual.releaseReview();
    manual.close();
    writeFileSync(
      join(f.agentDir, 'settings.json'),
      record({ 'pi-remembrancer': { autoCapture: false } }),
    );
    process.kill(workerPid, 'SIGKILL');
    await waitFor(() => {
      try {
        process.kill(workerPid, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect(job(f, id)?.state).toBe('queued');
    expect(existsSync(join(f.inbox, snapshot))).toBe(true);
    // Interrupted work is recovered once and delayed.
    p.release();
    await drainInChild(f);
    expect(job(f, id)).toMatchObject({ attemptCount: 1, retryEligible: true });
    makeDue(f, id);
    // A capture-off terminal uses the actual recovery launch and asynchronous notice tick.
    const observer = lifecycle('observe');
    observer.stderr!.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-8_192);
    });
    const observed = once(observer, 'exit');
    await waitFor(() => existsSync(noticeFile + '.started'));
    p.release();
    const [observerCode] = await observed;
    expect(observerCode, stderr).toBe(0);
    expect(JSON.parse(readFileSync(noticeFile, 'utf8'))).toEqual([
      { message: '1 task proposals · /remembrancer proposals', level: 'info' },
    ]);
    expect(job(f, id)?.state).toBe('completed');
    expect(existsSync(join(f.inbox, snapshot))).toBe(false);
    expect(await readProposalNotice(f.database)).toEqual({ generation: 1, pending: 1 });
    const finalWorkerPid = Number(p.requests.at(-1)!.headers['x-worker-pid']);
    await waitFor(() => {
      try {
        process.kill(finalWorkerPid, 0);
        return false;
      } catch {
        return true;
      }
    });
    // The recovered attempt starts after observer enrollment.
    expect(p.requests.filter(({ body }) => requestedTools(body).length === 0)).toHaveLength(2);
    expect(p.requests[0]!.body['model']).toBe('not-in-catalog');
    expect(p.requests[0]!.body['reasoning_effort']).toBe('high');
    expect(p.requests[0]!.headers['authorization']).toBe('Bearer fixture-key');
    expect(p.requests[0]!.headers['x-command']).toBe('command-header');
    expect(existsSync(join(f.dir, 'auth-outside-lock'))).toBe(true);
    expect(existsSync(join(f.dir, 'tasks-outside-lock'))).toBe(true);
    const tools = p.requests[0]!.body['tools'] as { function: { name: string } }[];
    expect(tools.map((t) => t.function.name)).toEqual([
      'remembrancer_read',
      'remembrancer_context',
      'remembrancer_tasks',
      'remembrancer_proposals',
      'remembrancer_submit',
    ]);
    const store = new CheckpointStore(f.database);
    expect(store.proposals()).toHaveLength(1);
    expect(store.reviewed()).toHaveLength(1);
    store.close();
    expect(readFileSync(f.database).includes(Buffer.from('fixture-key'))).toBe(false);
  }, 45_000);

  it('persists two actual worker deaths across competing launches and repeated restart wakes', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    const p = await provider(f);
    p.block();
    const saved = await preserveHandoff(f.input);
    for (let count = 1; count <= 2; count++) {
      const child = launch(f);
      await waitFor(() => p.requests.length === count);
      const active = job(f);
      expect(active).toMatchObject({ state: 'queued', attemptCount: count });
      expect(active!.activeAttemptId).toEqual(expect.any(String));
      const contender = launch(f);
      expect((await once(contender, 'exit'))[0]).toBe(0);
      expect(job(f)).toEqual(active);
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
      await drainInChild(f, 0, 3);
      expect(job(f)).toMatchObject({
        state: 'failed',
        attemptCount: count,
        activeAttemptId: null,
        retryEligible: count < 2,
      });
      expect(p.requests).toHaveLength(count);
      if (count < 2) makeDue(f);
    }
    const stopped = job(f);
    const wake = launch(f);
    expect((await once(wake, 'exit'))[0]).toBe(0);
    expect(job(f)).toEqual(stopped);
    expect(p.requests).toHaveLength(2);
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
    p.release();
  }, 25_000);

  it.for([
    {
      errorMessage:
        'Provider returned error: PermissionDenied; 503 service is temporarily unavailable',
      retryable: false,
    },
    {
      errorMessage: 'Provider returned error: 503 service unavailable',
      retryable: true,
    },
  ])(
    'persists local provider retry classification across wakes ($errorMessage, retryable=$retryable)',
    { timeout: 30_000 },
    async ({ errorMessage, retryable }, { resources }) => {
      const f = await fixture(resources);
      const p = await provider(f);
      const secret = 'credential-provider-body-secret';
      p.fail(`${errorMessage}: ${secret}`);
      const saved = await preserveHandoff(f.input);
      const first = launch(f);
      expect((await once(first, 'exit'))[0]).toBe(0);
      expect(job(f)).toMatchObject({
        state: 'failed',
        attemptCount: 1,
        activeAttemptId: null,
        retryEligible: retryable,
      });
      const status = f.resources.readers.get(f.database)!.captureStatus();
      expect(status.jobs[0]!.diagnostic).toContain('reviewer-setup-prompt-cleanup');
      expect(status.jobs[0]!.diagnostic).not.toContain(secret);
      const log = readFileSync(f.database + '.capture.log', 'utf8');
      expect(log).toContain(status.jobs[0]!.diagnostic);
      expect(log).not.toContain(secret);
      expect(readFileSync(f.database).includes(Buffer.from(secret))).toBe(false);
      expect(p.requests).toHaveLength(1);
      if (retryable) {
        const delayed = job(f);
        const early = launch(f);
        expect((await once(early, 'exit'))[0]).toBe(0);
        expect(job(f)).toEqual(delayed);
        expect(p.requests).toHaveLength(1);
        makeDue(f);
        const retry = launch(f);
        expect((await once(retry, 'exit'))[0]).toBe(0);
      }
      const stopped = job(f);
      expect(stopped).toMatchObject({
        state: 'failed',
        attemptCount: retryable ? 2 : 1,
        activeAttemptId: null,
        retryEligible: false,
        nextAttemptAt: null,
      });
      const restarted = launch(f);
      expect((await once(restarted, 'exit'))[0]).toBe(0);
      expect(p.requests).toHaveLength(retryable ? 2 : 1);
      expect(job(f)).toEqual(stopped);
      expect(existsSync(saved.manifest.snapshot)).toBe(true);
    },
  );

  it.for(['prompt'])(
    'self-terminates a never-settling asynchronous %s after grace, releasing ownership and retaining evidence',
    { timeout: 15_000 },
    async (stage, { resources }) => {
      const f = await fixture(resources);
      await provider(f);
      const saved = await preserveHandoff(f.input);
      const marker = join(f.dir, 'hang-marker');
      const entry = fileURLToPath(new URL('./fixtures/capture-worker-hang.mjs', import.meta.url));
      const child = spawn(nodeExecutable, [entry, hostEntry, f.database, f.inbox], {
        env: { ...isolatedEnv(f), CAPTURE_HANG_STAGE: stage, CAPTURE_HANG_MARKER: marker },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
      f.resources.children.add(child);
      let stderr = '';
      child.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
      });
      const ended = once(child, 'exit');
      await waitFor(() => {
        if (child.exitCode !== null || child.signalCode !== null)
          throw Error(
            `Worker exited before prompt entry (${child.exitCode ?? child.signalCode}): ${stderr}`,
          );
        return existsSync(marker);
      });
      expect(child.exitCode).toBeNull();
      const manual = new CheckpointStore(f.database);
      manual.claimReview();
      manual.releaseReview();
      manual.close();
      // Start the real attempt deadline only after proving the prompt is hung.
      child.send('start-deadline');
      const [code] = await ended;
      expect(code, stderr).toBe(1);
      expect(existsSync(marker), stderr).toBe(true);
      expect(readFileSync(marker, 'utf8')).toBe(stage);
      expect(job(f)).toMatchObject({
        state: 'failed',
        retryEligible: true,
        diagnostic: 'Capture review timed out',
      });
      expect(existsSync(saved.manifest.snapshot)).toBe(true);
      makeDue(f);
      await drainInChild(f, 1);
      expect(job(f)?.state).toBe('completed');
    },
  );

  it('duplicate launches run only one reviewer; killing an owner leaves queued evidence for recovery', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    const p = await provider(f);
    p.block();
    const saved = await preserveHandoff(f.input);
    const first = launch(f);
    await waitFor(() => p.requests.length === 1);
    const manual = new CheckpointStore(f.database);
    manual.claimReview();
    manual.releaseReview();
    manual.close();
    const second = launch(f);
    const [code] = await once(second, 'exit');
    expect(code).toBe(0);
    expect(p.requests).toHaveLength(1);
    expect(job(f)?.state).toBe('queued');
    const ended = once(first, 'exit');
    first.kill('SIGKILL');
    await ended;
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
    await drainInChild(f);
    expect(job(f)).toMatchObject({ state: 'failed', attemptCount: 1 });
    makeDue(f);
    await drainInChild(f, 1);
    expect(job(f)).toMatchObject({ state: 'completed', attemptCount: 2 });
  }, 25_000);

  it('kills its owned blocking task child on attempt abort before the worker exits, then recovers', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    await provider(f);
    const saved = await preserveHandoff(f.input);
    const pidFile = join(f.dir, 'task-pids');
    f.resources.taskPidFiles.add(pidFile);
    writeFileSync(
      join(f.dir, 'bin/task'),
      `#!${nodeExecutable}\nimport {appendFileSync} from 'node:fs';\nprocess.on('SIGTERM',()=>{});\nappendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');\nsetInterval(()=>{},1000);`,
      { mode: 0o700 },
    );
    const child = spawn(
      nodeExecutable,
      [
        fileURLToPath(new URL('./fixtures/capture-worker-hang.mjs', import.meta.url)),
        hostEntry,
        f.database,
        f.inbox,
      ],
      {
        env: { ...isolatedEnv(f), CAPTURE_HANG_STAGE: 'task', CAPTURE_PAUSE_TEST: '1' },
        stdio: 'ignore',
      },
    );
    f.resources.children.add(child);
    const exited = once(child, 'exit');
    await waitFor(() => existsSync(pidFile));
    // Revoke only after the SIGTERM-resistant task is running, not on a short
    // startup deadline. The worker must kill and reap it before returning.
    const connection = new CheckpointStore(f.database);
    connection.setCapturePaused(true);
    connection.close();
    const [code] = await exited;
    expect(code).toBe(0);
    for (const pid of readFileSync(pidFile, 'utf8').trim().split('\n').map(Number)) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
    const resumed = new CheckpointStore(f.database);
    resumed.setCapturePaused(false);
    resumed.close();
    expect(job(f)).toMatchObject({ state: 'failed', retryEligible: true });
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
    makeDue(f);
    await drainInChild(f, 1);
    expect(job(f)?.state).toBe('completed');
  }, 15_000);

  // Five real process startups overlap other child proofs, so allow for loaded CI.
  it('cross-process pause aborts a blocked local provider, persists through wakes and never starts queued jobs', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    const p = await provider(f);
    p.block();
    const saved = await preserveHandoff(f.input);
    await preserveHandoff({ ...f.input, id: 'successor' });
    const child = launch(f);
    const exited = once(child, 'exit');
    await waitFor(() => p.requests.length === 1);
    expect(job(f)).toMatchObject({ attemptCount: 1 });
    await control(f, 'pause');
    const [code] = await exited;
    expect(code).toBe(0);
    // The provider response is still blocked. Worker cancellation does not wait for it.
    expect(p.requests).toHaveLength(1);
    const paused = job(f);
    const wake = launch(f);
    expect((await once(wake, 'exit'))[0]).toBe(0);
    expect(job(f)).toEqual(paused);
    expect(job(f, 'successor')).toMatchObject({ state: 'queued', attemptCount: 0 });
    expect(existsSync(saved.manifest.snapshot)).toBe(true);
    await control(f, 'resume');
    await drainInChild(f);
    expect(job(f)).toEqual(paused);
    p.release();
  }, 15_000);

  it('bootstraps a real detached worker when admission had no foreground database', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    writeFileSync(
      f.input.source.file,
      record({ type: 'session', version: 3, id: 'saved', cwd: f.dir }),
    );
    const handoff = await preserveHandoff(f.input);
    expect(existsSync(f.database)).toBe(false);
    const child = launch(f);
    const [code] = await once(child, 'exit');
    expect(code).toBe(0);
    expect(job(f)?.state).toBe('completed');
    expect(existsSync(handoff.manifest.snapshot)).toBe(false);
    expect(await readProposalNotice(f.database)).toEqual({ generation: 0, pending: 0 });
  });
  it('a launch after the departing owner final recheck starts another owner', async ({
    resources,
  }) => {
    const f = await fixture(resources);
    await preserveHandoff(f.input);
    await drainInChild(f, 1);
    // Same source is already covered, so the new owner needs no model call.
    await preserveHandoff({ ...f.input, id: 'after-exit' });
    const child = launch(f);
    const [code] = await once(child, 'exit');
    expect(code).toBe(0);
    expect(job(f, 'after-exit')?.state).toBe('completed');
  }, 15_000);
});
