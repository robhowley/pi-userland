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
let model = {
  provider: 'hidden-provider',
  id: 'hidden-model',
  apiKey: 'secret',
  baseUrl: 'https://hidden.invalid',
};
const queue = { steering: [], followUp: [] };
const configFile = `${gate}.commands`;
const holdReply = async (marker) => {
  const deadline = Date.now() + 8000;
  while (!fs.existsSync(`${gate}.${marker}`) && Date.now() < deadline) await delay(15);
};

for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  fs.appendFileSync(wire, `${line}\n`);
  const response = { type: 'response', command: request.type, id: request.id, success: true };
  const reply = (data) => send({ ...response, data });
  const commandConfig = fs.existsSync(configFile)
    ? JSON.parse(fs.readFileSync(configFile, 'utf8'))
    : {};
  if (request.type === 'get_state') {
    const data = {
      sessionId: 'fixture',
      sessionName: 'private prior name',
      sessionFile: '/private/session.jsonl',
      model: commandConfig.noModel ? undefined : model,
      isStreaming: busy || commandConfig.stateBusy === true,
      isCompacting: commandConfig.compacting === true,
      thinkingLevel: level,
      pendingMessageCount:
        queue.steering.length + queue.followUp.length + (commandConfig.pending ?? 0),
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
    if (commandConfig.holdState && request.id !== 'mirc-ready')
      void holdReply('state-reply').then(() => reply(data));
    else reply(data);
  } else if (request.type === 'get_commands') {
    const respond = () => {
      if (commandConfig.unsupported) {
        send({ ...response, success: false, error: 'private discovery error' });
      } else reply({ commands: commandConfig.commands ?? [] });
    };
    if (commandConfig.hold) {
      const data = { commands: [{ source: 'extension', name: 'wrongReply' }] };
      send({ ...response, id: 'mirc-control-stale', data });
      send({ ...response, command: 'get_state', data });
      void holdReply('commands-reply').then(respond);
    } else respond();
  } else if (request.type === 'prompt') {
    if (!ready) throw new Error('Received a prompt before get_state succeeded');
    if (request.message === 'held follow-up' && request.streamingBehavior === 'followUp') {
      await holdReply('reply');
    }
    const name = request.message.split(' ', 1)[0].slice(1);
    const kinds = ['extension', ...(name.startsWith('skill:') ? ['skill'] : []), 'prompt'];
    const kind =
      request.message.startsWith('/') && Array.isArray(commandConfig.commands)
        ? kinds.find((source) =>
            commandConfig.commands.some((c) => c?.source === source && c.name === name),
          )
        : undefined;
    if (kind) {
      if (name === 'Refused' || (kind !== 'extension' && commandConfig.busyOnPrompt)) {
        send({ ...response, success: false, error: 'private slash error' });
      } else if (commandConfig.legacy) reply();
      else {
        if (commandConfig.modelOnCommand) model = commandConfig.modelOnCommand;
        reply({
          disposition:
            commandConfig.dispositions?.[name] ??
            (kind === 'extension' && name !== 'Unexpected' ? 'handled' : 'started'),
        });
      }
      continue;
    }
    if (busy && !request.streamingBehavior) {
      send({ ...response, success: false, error: 'agent already processing' });
      continue;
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
      if (commandConfig.levelOnRun) {
        level = commandConfig.levelOnRun;
        send({ type: 'thinking_level_changed', level });
      }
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
    if (commandConfig.exitOnAbort) process.exit(0);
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
    const previous = level;
    level = request.level === 'off' ? 'off' : 'high';
    if (previous !== level) send({ type: 'thinking_level_changed', level });
    reply();
  } else if (request.type === 'clear_queue') {
    send({ ...response, command: 'set_model', success: false, error: 'private wrong command' });
    reply({ steering: queue.steering.splice(0), followUp: queue.followUp.splice(0) });
  } else if (request.type === 'set_session_name') {
    reply();
  } else if (request.type === 'compact') {
    const respond = () => reply({ summary: 'private compaction', tokensBefore: 123 });
    if (commandConfig.holdControls) void holdReply('compact').then(respond);
    else respond();
  } else if (request.type === 'set_model') {
    if (commandConfig.holdControls) await holdReply('model');
    if (request.modelId === 'refused') {
      send({ ...response, success: false, error: 'private provider error https://hidden.invalid' });
    } else {
      model = { ...model, id: request.modelId, provider: request.provider };
      if (level !== 'off') {
        level = 'off';
        if (!commandConfig.noThinkingEvent) send({ type: 'thinking_level_changed', level });
      }
      reply(model);
    }
  } else {
    throw new Error(`Unexpected fixture command: ${request.type}`);
  }
}
