import fs from 'node:fs';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const { TEST_RPC_GATE: gate, TEST_RPC_WIRE: wire, TEST_STUBBORN_PID: pidFile } = process.env;
if (process.argv.includes('--version')) {
  process.stdout.write(`${process.env.TEST_RPC_VERSION || '1.8.0'}\n`);
  process.exit(0);
}
if (pidFile) {
  process.on('SIGTERM', () => {});
  process.stdin.once('end', () => process.exit(0));
  setTimeout(() => process.exit(86), 8_000).unref(); // Bound even a failed test's lifetime.
  fs.writeFileSync(pidFile, String(process.pid));
}
let ready = false;
let busy = false;
let level = 'off';
const queue = { steering: [], followUp: [] };

for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  fs.appendFileSync(wire, `${line}\n`);
  const response = { type: 'response', command: request.type, id: request.id, success: true };
  const reply = (data) => send({ ...response, data });
  if (request.type === 'get_state') {
    const data = {
      sessionId: 'fixture',
      sessionName: 'private prior name',
      sessionFile: '/private/session.jsonl',
      model: {
        provider: 'hidden-provider',
        id: 'hidden-model',
        apiKey: 'secret',
        baseUrl: 'https://hidden.invalid',
      },
      isStreaming: busy,
      isCompacting: false,
      thinkingLevel: level,
      pendingMessageCount: queue.steering.length + queue.followUp.length,
    };
    if (!ready) {
      send({ ...response, id: 'not-the-request', data });
      while (!fs.existsSync(gate)) await delay(15);
      if (fs.readFileSync(gate, 'utf8') === 'reject') {
        send({ ...response, success: false, error: 'fixture rejected get_state' });
        continue;
      }
      ready = true;
    }
    reply(data);
  } else if (request.type === 'prompt') {
    if (!ready) throw new Error('Received a prompt before get_state succeeded');
    if (request.message === 'held follow-up' && request.streamingBehavior === 'followUp') {
      const deadline = Date.now() + 8_000;
      while (!fs.existsSync(`${gate}.reply`) && Date.now() < deadline) await delay(15);
    }
    if (busy) {
      queue[request.streamingBehavior === 'followUp' ? 'followUp' : 'steering'].push(
        request.message,
      );
      reply({ disposition: 'queued' });
      continue;
    }
    reply({ disposition: 'started' });
    send({ type: 'agent_start' });
    if (request.message === 'hold run') {
      busy = true;
      continue;
    }
    send({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `fixture received: ${request.message}` }],
      },
    });
    send({ type: 'agent_settled' });
  } else if (request.type === 'abort') {
    busy = false;
    reply();
    send({ type: 'agent_settled' });
  } else if (request.type === 'get_session_stats') {
    reply({
      totalMessages: 9,
      toolCalls: 3,
      tokens: { total: 42 },
      sessionFile: '/private/session.jsonl',
    });
  } else if (request.type === 'get_available_thinking_levels') {
    reply({ levels: ['off', 'high'] });
  } else if (request.type === 'set_thinking_level') {
    level = request.level === 'off' ? 'off' : 'high';
    reply();
  } else if (request.type === 'clear_queue') {
    send({ ...response, command: 'set_model', success: false, error: 'private wrong command' });
    reply({ steering: queue.steering.splice(0), followUp: queue.followUp.splice(0) });
  } else if (request.type === 'set_session_name') {
    reply();
  } else if (request.type === 'compact') {
    reply({ summary: 'private compaction', tokensBefore: 123 });
  } else if (request.type === 'set_model') {
    if (request.modelId === 'refused') {
      send({ ...response, success: false, error: 'private provider error https://hidden.invalid' });
    } else {
      reply({ id: request.modelId, provider: request.provider, baseUrl: 'https://hidden.invalid' });
    }
  } else {
    throw new Error(`Unexpected fixture command: ${request.type}`);
  }
}
