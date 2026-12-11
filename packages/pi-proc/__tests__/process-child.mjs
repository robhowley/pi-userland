// Separate Pi process for admission and filesystem-wait regression tests.
import piProc from '../extensions/proc/index.ts';
import { existsSync } from 'node:fs';

let tool;
piProc({
  registerCommand() {},
  registerMessageRenderer() {},
  on() {},
  registerTool(value) {
    tool = value;
  },
});
process.once('message', async (params) => {
  const response = await tool.execute('child', params, new AbortController().signal, () => {}, {
    cwd: process.env.PI_PROC_TEST_CWD,
    hasUI: false,
    sessionManager: { getSessionId: () => 'process-child-tests' },
  });
  // Lifecycle tests must let the child install its SIGTERM handler before parent exit.
  const ready = process.env.PI_PROC_TEST_READY;
  if (ready && !response.isError) {
    const deadline = Date.now() + 3000;
    while (!existsSync(ready) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    if (!existsSync(ready)) throw new Error(`Child did not become ready: ${ready}`);
  }
  process.send(response, () => process.disconnect());
});
process.send('ready');
