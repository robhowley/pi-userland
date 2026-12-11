import { createConnection } from 'node:net';
import { once } from 'node:events';

const phase = process.argv[2];
if (phase === 'worker') {
  // The wrapper cannot finish until the test releases this connection. If the test
  // closes the server on failure, both existing and late workers exit instead.
  const gate = createConnection(process.env.PI_PROC_TEST_SOCKET).setEncoding('utf8');
  let reply = '';
  gate.on('data', (chunk) => (reply += chunk));
  gate.on('error', () => (process.exitCode = 1));
  gate.on('end', () => {
    if (reply === 'release') console.log('worker ran');
    else process.exitCode = 1;
  });
} else {
  const { RunLedger } = await import('../extensions/proc/ledger.ts');
  const { default: piProc } = await import('../extensions/proc/index.ts');
  if (phase) {
    const original = RunLedger.prototype[phase];
    // Pause at one real ledger call. Do not substitute a write or a result.
    RunLedger.prototype[phase] = async function (...args) {
      RunLedger.prototype[phase] = original;
      const reserved = phase === 'reserve' ? await original.apply(this, args) : undefined;
      const release = once(process, 'message');
      process.send({ event: phase });
      await release;
      if (phase === 'reserve') return reserved;
      if (phase !== 'markRunning') return original.apply(this, args);

      let pending = true;
      const turn = new Promise((resolve) =>
        setImmediate(() => {
          process.send({ event: 'loop-turn', pending });
          resolve();
        }),
      );
      try {
        return await original.apply(this, args);
      } finally {
        pending = false;
        await turn;
      }
    };
  }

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
    const response = await tool.execute(
      'ledger-concurrency',
      params,
      new AbortController().signal,
      () => {},
      {
        cwd: process.cwd(),
        hasUI: false,
        sessionManager: { getSessionId: () => 'ledger-concurrency-tests' },
      },
    );
    process.send({ event: 'response', response }, () => process.disconnect());
  });
  process.send({ event: 'ready' });
}
