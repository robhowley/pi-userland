import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test, vi } from 'vitest';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { Type } from '@sinclair/typebox';

vi.mock('node:child_process', async (original) => ({
  ...(await original()),
  spawn: vi.fn(),
}));

let root;
let session;
let children;
let requests;
let extensionErrors;
let toolCallId;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-proc-completion-turns-'));
  vi.stubEnv('PI_PROC_HOME', join(root, 'processes'));
  vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'agent'));
  vi.stubEnv('PI_OFFLINE', '1');
  // pi-proc captures its storage directory at module load. Each test gets fresh state.
  vi.resetModules();
  children = [];
  requests = [];
  extensionErrors = [];
  toolCallId = 0;
  spawn.mockImplementation((_bin, argv) => {
    const child = new EventEmitter();
    child.pid = process.pid;
    child.exitCode = null;
    child.signalCode = null;
    child.unref = () => {};
    child.dir = argv[3];
    children.push(child);
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
});

afterEach(async () => {
  if (session) {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    session = undefined;
  }
  vi.useRealTimers();
  spawn.mockReset();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function complete(child) {
  writeFileSync(join(child.dir, 'stdout.log'), 'Finished work');
  writeFileSync(join(child.dir, 'stderr.log'), '');
  writeFileSync(join(child.dir, 'exit'), '0');
  child.exitCode = 0;
  child.emit('close', 0, null);
}

const runIds = () =>
  children.map((child) => JSON.parse(readFileSync(join(child.dir, 'status.json'), 'utf8')).runId);
const flush = () => vi.advanceTimersByTimeAsync(25);
const call = (name, args) => ({
  type: 'toolCall',
  id: `call-${++toolCallId}`,
  name,
  arguments: args,
});
const launch = () => call('pi_process', { action: 'run', mode: 'async', prompt: 'TASK' });
const notices = () =>
  session.messages.filter(
    (message) => message.role === 'custom' && message.customType === 'pi-proc-completion',
  );

async function parent(respond) {
  const { default: piProc } = await import('../extensions/proc/index.ts');
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: root,
    agentDir: join(root, 'agent'),
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [piProc],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(root, 'agent', 'auth.json'),
    modelsPath: join(root, 'agent', 'models.json'),
    refreshOnCreate: false,
  });
  modelRuntime.registerProvider('completion-test', {
    api: 'openai-completions',
    baseUrl: 'http://unused.invalid/v1',
    apiKey: 'fixture-only',
    models: [
      {
        id: 'scripted',
        name: 'Scripted',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 1024,
      },
    ],
  });
  ({ session } = await createAgentSession({
    cwd: root,
    agentDir: join(root, 'agent'),
    resourceLoader,
    modelRuntime,
    model: modelRuntime.getModel('completion-test', 'scripted'),
    thinkingLevel: 'off',
    tools: ['pi_process', 'nested_wait'],
    sessionManager: SessionManager.inMemory(root),
    settingsManager,
    customTools: [
      {
        name: 'nested_wait',
        label: 'Nested wait',
        description: 'Expose a nested terminal wait result, like a codemode return.',
        parameters: Type.Object({ runIds: Type.Array(Type.String()) }),
        async execute(_id, args, _signal, _update, ctx) {
          const outcome = await ctx.executeTool('pi_process', { action: 'wait', ...args });
          return {
            ...outcome.result,
            isError: outcome.isError,
            content: [{ type: 'text', text: JSON.stringify({ returned: outcome.result.content }) }],
          };
        },
      },
    ],
  }));
  // Public Agent seam: replace only the provider stream, not host queue/boundary logic.
  session.agent.streamFunction = async (model, context) => {
    requests.push(structuredClone(context.messages));
    assert.ok(requests.length <= 6, 'unexpected continuation loop');
    const content = await respond(requests.length);
    const message = {
      role: 'assistant',
      content,
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: content.some((block) => block.type === 'toolCall') ? 'toolUse' : 'stop',
      timestamp: Date.now(),
    };
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: 'done', reason: message.stopReason, message };
      },
      result: async () => message,
    };
  };
  await session.bindExtensions({ onError: (error) => extensionErrors.push(error) });
  vi.useFakeTimers();
}

const done = () => [{ type: 'text', text: 'Processed the useful results.' }];
function assertHostSucceeded() {
  assert.deepEqual(extensionErrors, []);
  assert.deepEqual(
    session.messages.filter((message) => message.role === 'toolResult' && message.isError),
    [],
  );
  assert.deepEqual(
    session.messages.filter(
      (message) =>
        message.role === 'assistant' && ['error', 'aborted'].includes(message.stopReason),
    ),
    [],
  );
  assert.equal(session.isIdle, true);
}

for (const action of ['wait', 'stop', 'nested wait']) {
  test(`busy completion followed by late terminal ${action} needs no acknowledgment request`, async () => {
    await parent(async (request) => {
      if (request === 1) return [launch()];
      if (request === 2) {
        assert.equal(session.isIdle, false);
        complete(children[0]);
        // The old implementation hands a follow-up to Pi here, before the terminal tool call.
        await flush();
        return [
          action === 'nested wait'
            ? call('nested_wait', { runIds: runIds() })
            : call('pi_process', { action, runIds: runIds() }),
        ];
      }
      return done();
    });
    await session.prompt('Start work and incorporate the terminal result.');
    await flush();
    await session.waitForIdle();
    assertHostSucceeded();
    const result = session.messages.findLast((message) => message.role === 'toolResult');
    assert.match(JSON.stringify(result.content), /Finished work/);
    assert.match(JSON.stringify(result.content), /completed/);
    assert.match(
      JSON.stringify(requests[2]),
      /Finished work/,
      'useful synthesis sees the terminal result',
    );
    assert.equal(
      requests.length,
      3,
      'launch, terminal tool, useful synthesis only; no stale-notice request',
    );
    assert.deepEqual(notices(), []);
  });
}

test('a busy A/B batch consumed only through A reports B alone at settlement', async () => {
  await parent(async (request) => {
    if (request === 1) return [launch(), launch()];
    if (request === 2) {
      children.forEach(complete);
      await flush();
      return [call('pi_process', { action: 'wait', runIds: [runIds()[0]] })];
    }
    return done();
  });
  await session.prompt('Start A and B, then consume only A.');
  await flush();
  await session.waitForIdle();
  assertHostSucceeded();
  assert.equal(requests.length, 4, 'one request for the genuinely unseen B result');
  assert.equal(notices().length, 1);
  assert.deepEqual(
    notices()[0].details.runs.map((run) => run.runId),
    [runIds()[1]],
  );
});

for (const when of ['busy', 'idle']) {
  test(`untouched ${when} completion wakes the parent exactly once`, async () => {
    await parent(async (request) => {
      if (request === 1) return [launch()];
      if (request === 2 && when === 'busy') {
        complete(children[0]);
        await flush();
      }
      return done();
    });
    await session.prompt('Start work without waiting for it.');
    if (when === 'idle') {
      assert.equal(requests.length, 2);
      assert.equal(session.isIdle, true);
      complete(children[0]);
    }
    await flush();
    await session.waitForIdle();
    assertHostSucceeded();
    assert.equal(requests.length, 3);
    assert.equal(notices().length, 1);
    assert.deepEqual(
      notices()[0].details.runs.map((run) => run.runId),
      runIds(),
    );
    // A duplicate child close and another timer window must not create another turn.
    children[0].emit('close', 0, null);
    await flush();
    await session.waitForIdle();
    assert.equal(requests.length, 3);
    assert.equal(notices().length, 1);
  });
}
