import fs from 'node:fs';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const { TEST_RPC_GATE: gate, TEST_RPC_WIRE: wire, TEST_STUBBORN_PID: pidFile } = process.env;
if (pidFile) {
  process.on('SIGTERM', () => {});
  process.stdin.once('end', () => process.exit(0));
  setTimeout(() => process.exit(86), 8_000).unref(); // Bound even a failed test's lifetime.
  fs.writeFileSync(pidFile, String(process.pid));
}
let ready = false;

for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  fs.appendFileSync(wire, `${line}\n`);
  if (request.type === 'get_state') {
    const response = {
      type: 'response',
      command: 'get_state',
      id: request.id,
      success: true,
      data: { sessionId: 'fixture' },
    };
    send({ ...response, id: 'not-the-request' });
    while (!fs.existsSync(gate)) await delay(15);
    if (fs.readFileSync(gate, 'utf8') === 'reject') {
      send({ ...response, success: false, error: 'fixture rejected get_state' });
    } else {
      ready = true;
      send(response);
    }
  } else if (request.type === 'prompt') {
    if (!ready) throw new Error('Received a prompt before get_state succeeded');
    send({ type: 'response', command: 'prompt', success: true, data: { disposition: 'started' } });
    send({ type: 'agent_start' });
    send({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `fixture received: ${request.message}` }],
      },
    });
    send({ type: 'agent_settled' });
  }
}
