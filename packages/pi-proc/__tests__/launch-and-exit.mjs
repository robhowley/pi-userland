// Used by the regression suite to verify parent-exit ownership of child processes.
import { existsSync } from 'node:fs';
const { default: piProc } = await import('../extensions/proc/index.ts');
let tool;
const cwd = process.env.PI_PROC_TEST_CWD;
const ctx = {
  cwd,
  hasUI: false,
  sessionManager: {
    getSessionId() {
      return 'parent-exit';
    },
  },
};
piProc({
  registerCommand() {},
  registerMessageRenderer() {},
  on() {},
  registerTool(value) {
    tool = value;
  },
});
const response = await tool.execute(
  'test',
  {
    action: 'run',
    agent: 'worker',
    mode: process.argv[2],
    prompt: 'SLEEP:400',
  },
  new AbortController().signal,
  () => {},
  ctx,
);
const ready = process.env.PI_PROC_TEST_READY;
if (ready && !response.isError) {
  const deadline = Date.now() + 3000;
  while (!existsSync(ready) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  if (!existsSync(ready)) throw new Error(`Child did not become ready: ${ready}`);
}
console.log(response.content[0].text);
