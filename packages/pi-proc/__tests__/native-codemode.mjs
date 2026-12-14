// A bounded smoke against a real Pi loader and QuickJS Code Mode, without a model or worker.
// Optional argv[2]: file URL of another Pi installation's dist/index.js.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { openTestLedger, seedRun } from './ledger-fixture.mjs';

const root = mkdtempSync(join(tmpdir(), 'pi-proc-codemode-'));
process.env.PI_CODING_AGENT_DIR = join(root, 'profile');
const home = join(root, 'state');
const ledgerDir = join(home, 'ledger');
process.env.PI_PROC_HOME = home;
process.env.PI_PROC_BIN = join(root, 'fake-pi');
writeFileSync(
  process.env.PI_PROC_BIN,
  `#!${process.execPath}
require('node:fs').readFileSync(0, 'utf8');
console.log('worker prose, not JSON');
`,
  { mode: 0o755 },
);
const host = process.argv[2] ?? import.meta.resolve('@earendil-works/pi-coding-agent');
const aiPackage = pathToFileURL(findPackageJSON('@earendil-works/pi-ai', host));
const { validateToolArguments } = await import(new URL('./dist/index.js', aiPackage));
const { loadExtensions } = await import(new URL('./core/extensions/loader.js', host));
const { wrapRegisteredTool } = await import(new URL('./core/extensions/wrapper.js', host));
const { createCodemodeToolDefinition } = await import(
  new URL('./extensions/codemode/tool.js', host)
);

try {
  const loaded = await loadExtensions(
    [fileURLToPath(new URL('../extensions/proc/index.ts', import.meta.url))],
    root,
  );
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions[0];
  const registered = extension.tools.get('pi_process');
  assert.ok(registered.definition.outputSchema);
  const runId = randomUUID();
  const dir = join(ledgerDir, 'runs', runId);
  (await openTestLedger(ledgerDir)).close();
  mkdirSync(dir, { recursive: true });
  seedRun(ledgerDir, {
    runId,
    sessionId: 'native-smoke',
    cwd: root,
    mode: 'detached',
    status: 'failed',
    startedAt: new Date().toISOString(),
    error: 'persisted diagnostic',
  });
  writeFileSync(join(dir, 'stdout.log'), 'worker prose, not JSON');
  let ctx;
  const tool = wrapRegisteredTool(registered, { createToolContext: () => ctx });
  const results = [];
  const validate = (args) =>
    validateToolArguments(tool, {
      type: 'toolCall',
      id: 'validate-deadline',
      name: tool.name,
      arguments: args,
    });
  assert.equal(tool.parameters.type, 'object'); // Provider-facing root must remain an object.
  assert.equal(tool.parameters.properties.forkFrom.type, 'string');
  for (const args of [
    { action: 'run', prompt: 'worker', timeoutMs: 1 },
    { action: 'run', prompt: 'worker', mode: 'sync', timeoutMs: 2_147_483_647 },
    { action: 'run', prompt: 'worker', mode: 'async', timeoutMs: 2000 },
    { action: 'run', prompt: 'worker', mode: 'detached', forkFrom: './source.jsonl' },
    { action: 'wait', runIds: [runId], timeoutMs: 0 },
    { action: 'wait', runIds: [runId], timeoutMs: 0.5 },
    { action: 'stop', runIds: [runId] },
  ])
    assert.deepEqual(validate(args), args);
  for (const args of [
    { mode: 'detached', timeoutMs: 2000 },
    { timeoutMs: 0 },
    { timeoutMs: 0.5 },
    { timeoutMs: 2_147_483_648 },
  ])
    assert.throws(() => validate({ action: 'run', prompt: 'invalid', ...args }));
  ctx = {
    cwd: root,
    hasUI: false,
    tools: [tool],
    sessionManager: { getBranch: () => [], getSessionId: () => 'native-smoke-parent' },
    async executeTool(name, args, { signal }) {
      assert.equal(name, tool.name);
      const toolCall = { type: 'toolCall', id: `nested-${results.length}`, name, arguments: args };
      const validated = validateToolArguments(tool, toolCall);
      const result = await tool.execute(toolCall.id, validated, signal, undefined);
      if (!result.isError) {
        // Exercise Pi's own validator with the output schema, not a parallel validator.
        assert.deepEqual(
          validateToolArguments(
            { ...tool, parameters: tool.outputSchema },
            {
              ...toolCall,
              arguments: result.structuredContent,
            },
          ),
          result.structuredContent,
        );
        assert.deepEqual(result.content, [
          { type: 'text', text: JSON.stringify(result.structuredContent) },
        ]);
      }
      results.push(result);
      return { toolCall, result, isError: result.isError === true };
    },
  };
  const codemode = createCodemodeToolDefinition();
  const result = await codemode.execute(
    'native-smoke',
    {
      code: `
    const declaration = await describeTool('pi_process');
    if (!declaration.includes('Promise<') || !declaration.includes('timedOut') || !declaration.includes('outcome'))
      throw new Error('missing return schema: ' + declaration);
    const input = declaration.split('Promise<')[0];
    const detached = input.split('} | {').find((branch) => branch.includes('mode: "detached"'));
    if (!input.includes('timeoutMs?: number') || !detached || detached.includes('timeoutMs'))
      throw new Error('missing run deadline discrimination: ' + declaration);
    if (!input.includes('forkFrom?: string') || !detached.includes('forkFrom?: string'))
      throw new Error('missing fork source parameter: ' + declaration);
    const run = await tools.pi_process({ action: 'run', prompt: 'fake worker smoke', forkFrom: 'smoke-source', timeoutMs: 2000 });
    if (typeof run !== 'object' || run.action !== 'run' || run.status !== 'completed' || run.result !== 'worker prose, not JSON')
      throw new Error('run did not return an object with free-form worker text');
    const waited = await tools.pi_process({ action: 'wait', runIds: ['${runId}'], timeoutMs: 0 });
    const snapshot = waited.runs?.[0];
    if (waited.timedOut || snapshot?.result !== 'worker prose, not JSON' || snapshot.exitCode !== null || snapshot.error !== 'persisted diagnostic')
      throw new Error('wait did not return an object matching the stored run');
    const stopped = await tools.pi_process({ action: 'stop', runIds: ['${runId}'] });
    const stoppedRun = stopped.runs?.[0];
    if (stopped.action !== 'stop' || stoppedRun?.outcome !== 'already_exited' || stoppedRun.exitCode !== null || stoppedRun.error !== 'persisted diagnostic')
      throw new Error('stop did not return an object matching the stored run');
    let invalidDeadline = false;
    try { await tools.pi_process({ action: 'run', prompt: 'invalid', mode: 'detached', timeoutMs: 2000 }); }
    catch (error) { invalidDeadline = true; }
    if (!invalidDeadline) throw new Error('detached deadline was accepted');
    let rejected = false;
    try { await tools.pi_process({ action: 'wait' }); }
    catch (error) { rejected = error.message === 'pi_process: wait requires runIds'; }
    if (!rejected) throw new Error('wrapper errors must still reject');
    return { nativeObjects: true, freeFormWorker: true, errorsReject: true };
  `,
    },
    new AbortController().signal,
    undefined,
    ctx,
  );
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const output = result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
  assert.match(output, /"nativeObjects":\s*true/);
  assert.equal(results.length, 4);
  const launched = results[0];
  const launchedDir = join(ledgerDir, 'runs', launched.structuredContent.runId);
  assert.deepEqual(launched.details, {
    promptPath: join(launchedDir, 'prompt.txt'),
    logs: { stdout: join(launchedDir, 'stdout.log'), stderr: join(launchedDir, 'stderr.log') },
  });
  assert.equal(results[1].details.waitPreview[0].runId, runId);
  assert.equal(results[2].details, undefined);
  assert.equal(results[3].structuredContent, undefined);
  assert.equal(results[3].details, undefined);
  console.log(JSON.stringify({ host, result: output }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
