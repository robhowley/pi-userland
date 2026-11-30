// Used by the regression suite to verify parent-exit ownership of child processes.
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
console.log(response.content[0].text);
