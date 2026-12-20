// Run with the path to a Pi 1.10 installation, not the workspace's older Pi dependency.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

assert(process.argv[2], 'Pass the Pi installation directory');
const pi = resolve(process.argv[2]);
const fromPi = (path) => import(pathToFileURL(join(pi, path)).href);
const { createJiti } = await fromPi('node_modules/jiti/lib/jiti.mjs');
const { runToolCall } = await fromPi(
  'node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js',
);
const { wrapToolDefinition } = await fromPi('dist/core/tools/tool-definition-wrapper.js');
const { toToolDeclaration } = await fromPi(
  'node_modules/@earendil-works/pi-ai/dist/utils/transcript.js',
);
const { registerMergeReadyTargets } = await createJiti(import.meta.url, { fsCache: false }).import(
  fileURLToPath(new URL('../extensions/merge-ready/targets.ts', import.meta.url)),
);
let definition;
registerMergeReadyTargets(
  {
    on() {},
    registerTool: (tool) => {
      definition = tool;
    },
  },
  () => [],
);
assert.equal(toToolDeclaration(definition).parameters.type, 'object');

// Use the real definition and preflight; omit the execution body so this needs no session or provider.
let executions = 0;
const tool = wrapToolDefinition({
  ...definition,
  async execute(_id, params) {
    executions++;
    return { content: [], details: params };
  },
});
const run = (args) =>
  runToolCall(
    { type: 'toolCall', name: tool.name, id: 'check', arguments: args },
    { context: { messages: [], tools: [tool] } },
  );
const valid = [
  { action: 'add', cwd: '.' },
  { action: 'remove', cwd: '.' },
  { action: 'list' },
  { action: 'clear' },
];
const invalid = [
  {},
  null,
  [],
  'list',
  { action: 'watch' },
  { action: 'add' },
  { action: 'remove' },
  { action: 'list', cwd: null },
  { action: 'list', cwd: '.' },
  { action: 'clear', cwd: '.' },
  { action: 'add', cwd: 1 },
  { action: 'remove', cwd: false },
  { action: 'add', cwd: [] },
  { action: 'list', extra: true },
];
for (const args of valid) {
  const result = await run(args);
  assert.equal(result.isError, false, JSON.stringify(args));
  assert.deepEqual(result.result.details, args);
}
for (const args of invalid) {
  const result = await run(args);
  assert.equal(result.isError, true, JSON.stringify(args));
}
assert.equal(executions, valid.length);
console.log(`Pi argument validation: ${valid.length} accepted, ${invalid.length} rejected`);
