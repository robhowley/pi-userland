// Script tool calls in real Pi without a network provider.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Type } from '@sinclair/typebox';

const pi = import.meta.resolve('@earendil-works/pi-coding-agent');
const ai = pathToFileURL(findPackageJSON('@earendil-works/pi-ai', pi));
const { createAssistantMessageEventStream } = await import(new URL('./dist/index.js', ai));
const exec = promisify(execFile);
const root = process.env.RUN_LINEAGE_ROOT;

async function waitForGate(name, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(join(root, name)) && !existsSync(join(root, 'release-all-gates'))) {
    assert.ok(Date.now() < deadline, `fixture gate timed out: ${name}`);
    await setTimeout(20);
  }
}

export default function runLineageFixture(pi) {
  pi.registerProvider('run-lineage', {
    api: 'run-lineage',
    apiKey: 'local-fixture',
    baseUrl: 'http://127.0.0.1:1',
    models: [
      {
        id: 'fixture',
        name: 'Fixture',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 1000,
      },
    ],
    streamSimple(model, { messages }) {
      const text = (message) =>
        typeof message.content === 'string' ? message.content : message.content[0]?.text;
      const prompt = messages.findLastIndex(
        (message) => message.role === 'user' && text(message)?.startsWith('lineage '),
      );
      assert.notEqual(prompt, -1, 'Expected a lineage fixture prompt');
      const result = messages.slice(prompt + 1).find((message) => message.role === 'toolResult');
      const step = text(messages[prompt]).trim().slice('lineage '.length);
      const launch =
        step === 'runs launch'
          ? { action: 'run', mode: 'async', prompt: 'lineage runs director' }
          : step === 'runs other'
            ? { action: 'run', prompt: 'lineage runs leaf' }
            : undefined;
      const stream = createAssistantMessageEventStream();
      stream.end({
        role: 'assistant',
        api: model.api,
        model: model.id,
        provider: model.provider,
        timestamp: Date.now(),
        stopReason: result ? (result.isError ? 'error' : 'stop') : 'toolUse',
        errorMessage: result?.isError ? text(result) : undefined,
        content: result
          ? [{ type: 'text', text: text(result) }]
          : [
              {
                type: 'toolCall',
                id: randomUUID(),
                name: launch ? 'pi_process' : 'lineage_fixture',
                arguments: launch ?? { step },
              },
            ],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      });
      return stream;
    },
  });

  pi.registerTool({
    name: 'lineage_fixture',
    label: 'Lineage fixture',
    description: 'Run a scripted step.',
    parameters: Type.Object({ step: Type.String() }),
    async execute(_id, { step }, _signal, _onUpdate, ctx) {
      async function call(params) {
        const { result, isError } = await ctx.executeTool('pi_process', params);
        assert.equal(isError, false, result.content[0].text);
        return result.structuredContent;
      }
      async function run(step, options) {
        const result = await call({ action: 'run', prompt: `lineage ${step}`, ...options });
        const running = options?.mode === 'async' || options?.mode === 'detached';
        assert.equal(result.status, running ? 'running' : 'completed', JSON.stringify(result));
        return result;
      }
      async function wait(...runIds) {
        const result = await call({ action: 'wait', runIds, timeoutMs: 15000 });
        assert.equal(result.timedOut, false, JSON.stringify(result));
        for (const run of result.runs) assert.equal(run.status, 'completed', JSON.stringify(run));
      }

      const sessionId = ctx.sessionManager.getSessionId();
      switch (step) {
        case 'runs director':
          await waitForGate('start-runs-worker', 25000);
          await run('runs worker', { cwd: '../worker' });
          await waitForGate('finish-runs-director', 25000);
          break;
        case 'runs worker':
          await run('runs grandchild', { mode: 'detached', cwd: '../grandchild' });
          await waitForGate('finish-runs-worker', 25000);
          break;
        case 'runs grandchild':
          await waitForGate('finish-runs-grandchild', 25000);
          break;
        case 'launch': {
          const a = await run('director A', { mode: 'async' });
          const b = await run('director B', { mode: 'async' });
          writeFileSync(join(root, 'both-directors-launched'), '');
          await wait(a.runId, b.runId);
          break;
        }
        case 'director A': {
          await waitForGate('both-directors-launched');
          const worker = await run('worker A', { mode: 'async', cwd: '../worker' });
          await run('detached', { mode: 'detached' });
          await waitForGate('detached-ready');
          const pending = join(root, 'independent-pi-pending');
          // Register before spawning; a dead director cannot confirm that this Pi stopped.
          writeFileSync(pending, '', { flag: 'wx' });
          // Deliberately inherit the exact environment, cwd, and even the session ID.
          // Store the independent transcript separately so the two Pis do not write one file.
          const command = exec(
            process.env.PI_PROC_BIN,
            [
              '--session-id',
              sessionId,
              '--session-dir',
              join(root, 'independent'),
              '-p',
              'lineage independent',
            ],
            { timeout: 10000 },
          );
          command.child.once('close', () => rmSync(pending));
          command.child.stdin.end();
          assert.equal((await command).stdout.trim(), sessionId);
          await wait(worker.runId);
          break;
        }
        case 'director B':
          await waitForGate('both-directors-launched');
          await run('worker B');
          break;
        case 'worker A':
          await run('grandchild', { cwd: '../grandchild' });
          break;
        case 'independent':
          await run('unrelated');
          break;
        case 'detached':
          writeFileSync(join(root, 'detached-ready'), '');
          await waitForGate('release-detached', 25000);
          break;
        case 'resumed director':
          await run('resumed worker');
          break;
        case 'runs leaf':
        case 'grandchild':
        case 'worker B':
        case 'unrelated':
        case 'resumed worker':
          break;
        default: {
          const [action, id] = step.split(' ');
          if (action === 'resume') await run('resumed director', { sessionId: id });
          else if (action === 'settle') await wait(id);
          else assert.fail(`unknown step: ${step}`);
        }
      }
      return { content: [{ type: 'text', text: sessionId }] };
    },
  });
}
