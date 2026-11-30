// Separate Pi process for admission and filesystem-wait regression tests.
import piProc from '../extensions/proc/index.ts';

let tool;
piProc({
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
  });
  process.send(response, () => process.disconnect());
});
process.send('ready');
