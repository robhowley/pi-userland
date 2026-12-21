import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Socket } from 'node:net';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

function trace(direction, record) {
  if (process.env.TEST_RPC_TRAFFIC)
    fs.appendFileSync(
      process.env.TEST_RPC_TRAFFIC,
      JSON.stringify({ pid: process.pid, direction, record }) + '\n',
    );
}
const send = (msg) => {
  trace('out', msg);
  return process.stdout.write(JSON.stringify(msg) + '\n');
};
const { TEST_RPC_GATE: gate, TEST_RPC_WIRE: wire, TEST_STUBBORN_PID: pidFile } = process.env;
const holdReply = async (marker, timeout = 8000) => {
  const deadline = Date.now() + timeout;
  while (!fs.existsSync(`${gate}.${marker}`) && Date.now() < deadline) await delay(15);
};

if (process.argv.includes('--version')) {
  if (process.argv.length !== 3) throw new Error('Version probe must not carry session arguments');
  const plan = process.env.TEST_RPC_PROBES?.split(',');
  if (plan) {
    const attempt = fs.readFileSync(wire, 'utf8').match(/"type":"probe-start"/g)?.length ?? 0;
    const outcome = plan[attempt] ?? 'ok';
    const probe = {
      type: 'probe-start',
      pid: process.pid,
      cwd: process.cwd(),
      args: process.argv.slice(2),
    };
    fs.appendFileSync(wire, `${JSON.stringify(probe)}\n`);
    if (outcome === 'timeout') await delay(8000);
    else await holdReply(`probe-${attempt + 1}`);
    fs.appendFileSync(wire, `${JSON.stringify({ type: 'probe-finish', outcome })}\n`);
    if (outcome === 'temporary-failure' || outcome === 'failed') {
      process.stdout.write('fixture private stdout /private/probe --session\n');
      process.stderr.write('fixture private stderr token=probe-secret\n');
      process.exit(outcome === 'temporary-failure' ? 75 : 1);
    }
  }
  process.stdout.write(`${process.env.TEST_RPC_VERSION || '1.9.0'}\n`);
  process.exit(0);
}
const session = process.argv[process.argv.indexOf('--session') + 1];
const dir = process.argv[process.argv.indexOf('--session-dir') + 1];
let sessionFile = session;
let sessionId = randomUUID();
try {
  sessionId = JSON.parse(fs.readFileSync(sessionFile, 'utf8').split('\n', 1)[0]).id;
} catch {}
const starts = process.env.TEST_RPC_STARTS;
if (starts) {
  fs.appendFileSync(
    starts,
    JSON.stringify({ pid: process.pid, cwd: process.cwd(), session }) + '\n',
  );
}
const crashGate = process.env.TEST_RPC_CRASH_GATE;
if (crashGate) {
  process.stdin.once('end', async () => {
    fs.appendFileSync(session, 'late session write\n');
    const deadline = Date.now() + 8000;
    while (!fs.existsSync(crashGate) && Date.now() < deadline) await delay(10);
  });
}
const closeGate = process.env.TEST_RPC_HOLD_STDOUT;
if (closeGate && !fs.existsSync(`${closeGate}.pid`)) {
  // Keep the RPC child's stdout open after that child exits, but do not inherit its store lock.
  const holder = spawn(
    process.execPath,
    [
      '-e',
      `
    const fs = require('node:fs');
    const timer = setInterval(() => {
      if (fs.existsSync(process.argv[1])) process.exit(0);
    }, 10);
    setTimeout(() => clearInterval(timer), 8000).unref();
  `,
      closeGate,
    ],
    { stdio: ['ignore', 'inherit', 'ignore'] },
  );
  holder.unref();
  fs.writeFileSync(`${closeGate}.pid`, String(holder.pid));
}
const brokenPipePid = process.env.TEST_RPC_BROKEN_PIPE_PID;
if (brokenPipePid && !fs.existsSync(brokenPipePid)) {
  // Read the handshake without giving Node ownership of fd 0 through process.stdin.
  const byte = Buffer.alloc(1);
  let line = '';
  while (fs.readSync(0, byte, 0, 1, null) === 1 && byte[0] !== 10) line += byte.toString();
  const request = JSON.parse(line);
  if (request.type !== 'get_state') throw new Error('Expected the startup handshake');
  fs.closeSync(0);
  process.on('SIGTERM', () => {});
  fs.writeFileSync(brokenPipePid, String(process.pid));
  setTimeout(() => process.exit(23), 8_000);
  while (!fs.existsSync(gate)) await delay(15);
  send({
    type: 'response',
    command: 'get_state',
    id: request.id,
    success: true,
    data: { sessionId, sessionFile },
  });
  await new Promise(() => {}); // Stay alive until the board kills us or the timer fires.
}
if (pidFile) {
  process.on('SIGTERM', () => {});
  process.stdin.once('end', () => process.exit(0));
  setTimeout(() => process.exit(86), 8_000).unref(); // Bound even a failed test's lifetime.
  fs.writeFileSync(pidFile, String(process.pid));
}
let ready = false;
let nextState;
let holdStateAfterBatch = false;
let busy = false;
let compacting = false;
let level = 'off';
let model = {
  provider: 'hidden-provider',
  id: 'hidden-model',
  contextWindow: 900_000,
  apiKey: 'secret',
  baseUrl: 'https://hidden.invalid',
};
const queue = { steering: [], followUp: [] };
const configFile = `${gate}.commands`;
const config = () => {
  if (!fs.existsSync(configFile)) return {};
  const { perPid, ...common } = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  return { ...common, ...perPid?.[process.pid] };
};
const helper = process.argv[process.argv.indexOf('--extension') + 1];
const token = process.env.PI_TROUTLINE_RELOAD_TOKEN;
if (token && config().reload) {
  const socket = new Socket({ fd: 4, readable: true, writable: true });
  socket.unref();
  socket.on('error', () => socket.destroy());
  const reply = (data) => socket.write(JSON.stringify({ token, ...data }) + '\n');
  readline.createInterface({ input: socket }).on('line', (id) => {
    fs.appendFileSync(wire, JSON.stringify({ type: 'fixture-reload', id }) + '\n');
    const outcome = config().reload;
    if (outcome !== 'timeout') reply({ id, outcome });
  });
  if (fs.existsSync(helper)) reply({ ready: true });
}
if (process.env.TEST_RPC_UI) {
  // These records are independent of incoming RPCs (timers, background extensions, run events).
  setInterval(() => {
    const targeted = `${gate}.ui-${process.pid}`;
    const output = fs.existsSync(targeted) ? targeted : `${gate}.ui`;
    if (!fs.existsSync(output)) return;
    const events = JSON.parse(fs.readFileSync(output, 'utf8'));
    fs.unlinkSync(output);
    for (const event of events) {
      if (event.type === 'agent_start') busy = true;
      if (event.type === 'agent_settled') busy = false;
      if (event.type === 'compaction_start') compacting = true;
      if (event.type === 'compaction_end') compacting = false;
      send(event);
    }
  }, 15).unref();
}

for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  fs.appendFileSync(wire, `${line}\n`);
  trace('in', request);
  const response = { type: 'response', command: request.type, id: request.id, success: true };
  const reply = (data) => send({ ...response, data });
  const commandConfig = config();
  if (request.type === 'get_state') {
    const partialAfterReply = nextState && commandConfig.partialAfterReply;
    const eventsAfterState = nextState && commandConfig.eventsAfterState;
    const data = {
      sessionId,
      sessionName: 'private prior name',
      sessionFile,
      messageCount: 0,
      model: commandConfig.noModel
        ? undefined
        : { ...model, input: commandConfig.modelInput ?? model.input },
      isStreaming: busy || commandConfig.stateBusy === true,
      isCompacting: compacting || commandConfig.compacting === true,
      thinkingLevel: level,
      pendingMessageCount:
        queue.steering.length + queue.followUp.length + (commandConfig.pending ?? 0),
      ...(nextState ?? (ready ? commandConfig.preState : commandConfig.startupState)),
    };
    nextState = undefined;
    if (!ready) {
      if (!process.argv.includes(process.env.TEST_RPC_SILENT_SESSION)) {
        send({ ...response, id: 'not-the-request', data });
        send({ ...response, command: 'wrong-command', data });
      }
      if (process.env.TEST_RPC_STARTUP_STDERR) {
        process.stderr.write(`${process.env.TEST_RPC_STARTUP_STDERR}\n`);
      }
      for (const event of commandConfig.startupUi ?? []) send(event);
      while (!process.stdin.readableEnded && !fs.existsSync(gate)) await delay(15);
      if (process.stdin.readableEnded) break;
      const verdict = fs.readFileSync(gate, 'utf8');
      if (verdict === 'reject') {
        send({ ...response, success: false, error: 'fixture-rejected-RPC-payload-91e1' });
        continue;
      }
      if (verdict === 'malformed') {
        reply({ sessionId: 42, detail: 'fixture-malformed-RPC-payload-b601' });
        continue;
      }
      ready = true;
    }
    if (partialAfterReply)
      process.stdout.write(JSON.stringify({ ...response, data }) + '\n{"type":');
    else if (eventsAfterState)
      process.stdout.write(
        [{ ...response, data }, ...eventsAfterState]
          .map((event) => JSON.stringify(event))
          .join('\n') + '\n',
      );
    else if ((commandConfig.holdState || holdStateAfterBatch) && request.id !== 'troutline-ready')
      void holdReply('state-reply').then(() => reply(data));
    else reply(data);
  } else if (request.type === 'new_session') {
    for (const event of commandConfig.switchEvents ?? []) send(event);
    if (commandConfig.holdNew) await holdReply('new', 25_000);
    nextState = commandConfig.afterState;
    if (commandConfig.rejectNew) send({ ...response, success: false });
    else if (commandConfig.newReply) send({ ...response, ...commandConfig.newReply });
    else {
      sessionFile = path.join(dir, `${randomUUID()}.jsonl`);
      sessionId = randomUUID();
      if (commandConfig.freshHeader) {
        const header = {
          type: 'session',
          id: sessionId,
          cwd: process.cwd(),
          ...commandConfig.freshHeader,
        };
        fs.writeFileSync(sessionFile, JSON.stringify(header) + '\n');
      }
      reply({ cancelled: false });
    }
  } else if (['switch_session', 'fork', 'clone'].includes(request.type)) {
    if (commandConfig.cancelSwitch) {
      reply({ cancelled: true });
    } else if (commandConfig.failSwitch) {
      send({ ...response, success: false, error: 'private error' });
    } else {
      if (request.type === 'switch_session') {
        sessionFile = request.sessionPath;
        sessionId = JSON.parse(fs.readFileSync(sessionFile, 'utf8').split('\n', 1)[0]).id;
      } else {
        sessionId = randomUUID();
        sessionFile = path.join(dir, `${sessionId}.jsonl`);
        fs.writeFileSync(
          sessionFile,
          JSON.stringify({ type: 'session', cwd: process.cwd(), id: sessionId }) + '\n',
        );
      }
      nextState = commandConfig.afterState;
      reply({
        cancelled: false,
        ...(request.type === 'fork' && { text: 'private prompt was not restored to composer' }),
      });
    }
  } else if (request.type === 'get_entries') {
    if (commandConfig.afterEntriesState) nextState = commandConfig.afterEntriesState;
    const entries = request.since ? [] : (commandConfig.entries ?? []);
    if (!request.since && commandConfig.toolOutputChars) {
      entries.push({
        type: 'message',
        id: 'tool',
        parentId: 'root',
        message: {
          role: 'toolResult',
          content: [{ type: 'text', text: 'é'.repeat(commandConfig.toolOutputChars) }],
        },
      });
    }
    const data = { entries, leafId: commandConfig.leaf ?? null };
    if (commandConfig.nativeEntriesOrder) {
      const { id, type, command, success } = response;
      send({ id, type, command, success, data });
    } else reply(data);
  } else if (request.type === 'get_last_assistant_text') {
    if (commandConfig.copyFailure) send({ ...response, success: false, error: 'private error' });
    else reply({ text: commandConfig.copyText ?? null });
  } else if (request.type === 'export_html') {
    if (commandConfig.exportSymlink) {
      fs.rmSync(request.outputPath);
      fs.symlinkSync(commandConfig.exportSymlink, request.outputPath);
    } else {
      fs.writeFileSync(
        request.outputPath,
        '<!DOCTYPE html><script>globalThis.notExecuted = 1</script>',
      );
    }
    reply({ path: commandConfig.exportPath ?? request.outputPath });
  } else if (request.type === 'get_commands') {
    const respond = () => {
      if (commandConfig.unsupported) {
        send({ ...response, success: false, error: 'private discovery error' });
      } else reply({ commands: commandConfig.commands ?? [] });
    };
    if (commandConfig.hold) {
      const data = { commands: [{ source: 'extension', name: 'wrongReply' }] };
      send({ ...response, id: 'troutline-control-stale', data });
      send({ ...response, command: 'get_state', data });
      void holdReply('commands-reply').then(respond);
    } else respond();
  } else if (request.type === 'prompt') {
    if (!ready) throw new Error('Received a prompt before get_state succeeded');
    if (commandConfig.preparationRace) {
      if (request.message === 'A') {
        busy = true; // Preparation precedes agent_start on the real wire.
        void holdReply('reject-A').then(() => {
          busy = false;
          send({ ...response, success: false, error: 'preparation failed' });
        });
        continue;
      }
      if (request.message === 'B') await holdReply('admit-B');
    }
    if (commandConfig.holdPrompt) await holdReply('prompt');
    if (request.images) {
      if (commandConfig.imageOutcome === 'reject') {
        send({
          ...response,
          success: false,
          error: `private image rejection ${request.images[0].data}`,
        });
        continue;
      }
      if (commandConfig.imageOutcome === 'disconnect') process.exit(32);
      if (commandConfig.imageOutcome === 'handled') {
        reply({ disposition: 'handled' });
        continue;
      }
      const { imageOutcome } = commandConfig;
      const user = {
        role: 'user',
        content: [
          { type: 'text', text: request.message },
          ...(imageOutcome === 'drop' ? [] : request.images),
        ],
      };
      // Match the installed Pi order, including the normalized user event.
      const events = [
        { ...response, data: { disposition: 'started' } },
        { type: 'agent_start' },
        ...(imageOutcome === 'missing-event' ? [] : [{ type: 'message_start', message: user }]),
        ...(imageOutcome === 'large-user-frames' ? [{ type: 'message_end', message: user }] : []),
        {
          type: 'message_end',
          message: {
            role: 'assistant',
            stopReason: imageOutcome === 'provider-error' ? 'error' : 'stop',
            content: [
              {
                type: 'text',
                text:
                  imageOutcome === 'provider-error'
                    ? `private provider error ${request.images[0].data}`
                    : 'fixture screenshot turn',
              },
            ],
          },
        },
        ...(imageOutcome === 'large-user-frames' ? [{ type: 'agent_end', messages: [user] }] : []),
        { type: 'agent_settled' },
      ];
      if (imageOutcome === 'late-user-event') {
        for (const event of events.splice(0, 2)) send(event);
        await holdReply('user-event');
      }
      process.stdout.write(events.map((event) => JSON.stringify(event)).join('\n') + '\n');
      continue;
    }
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
      const respond = () => {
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
      };
      for (const event of commandConfig.promptUi ?? []) send(event);
      if (commandConfig.holdSlash) void holdReply(commandConfig.holdSlash).then(respond);
      else respond();
      continue;
    }
    if (compacting) {
      send({
        ...response,
        success: false,
        error: 'Cannot submit a prompt while compaction is in progress.',
      });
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
      if (commandConfig.holdQueuedReceipts)
        void holdReply('queued-acks').then(() => reply({ disposition: 'queued' }));
      else reply({ disposition: 'queued' });
      continue;
    }
    if (commandConfig.breakAfterDispatch === request.message) process.exit(31);
    if (commandConfig.rejectPrompt === request.message) {
      send({ ...response, success: false, error: 'private prompt error' });
      continue;
    }
    if (commandConfig.handlePrompt === request.message) {
      reply({ disposition: 'handled' });
      continue;
    }
    const assistant = {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: commandConfig.assistantText ?? `fixture received: ${request.message}`,
          },
        ],
      },
    };
    if (commandConfig.batchPrompt === request.message) {
      holdStateAfterBatch = commandConfig.holdStateAfterBatch === true;
      const records = [
        { ...response, data: { disposition: 'started' } },
        { type: 'agent_start' },
        assistant,
        { type: 'agent_settled' },
      ];
      process.stdout.write(records.map((record) => JSON.stringify(record)).join('\n') + '\n');
      continue;
    }
    const lateAck = commandConfig.settleBeforeAck === request.message;
    const heldAck = commandConfig.holdStartedAck === request.message;
    if (heldAck && commandConfig.unrelatedPromptReplies) {
      send({ ...response, id: `${request.id}-unrelated` });
      send({ ...response, command: 'get_state' });
      send({ ...response, success: 'true' });
      send({ ...response, data: { disposition: 'unexpected' } });
      void holdReply('ack').then(() => reply({ disposition: 'started' }));
    } else if (heldAck) void holdReply('ack').then(() => reply({ disposition: 'started' }));
    else if (!lateAck) reply({ disposition: 'started' });
    if (commandConfig.holdStreamingStart === request.message) {
      busy = true;
      void holdReply('start').then(() => send({ type: 'agent_start' }));
      continue;
    }
    if (commandConfig.holdStart === request.message) await holdReply('start');
    send({ type: 'agent_start' });
    if (request.message === 'hold run' || request.message === commandConfig.holdRun) {
      busy = true;
      if (commandConfig.toolStart) {
        send({ type: 'tool_execution_start', ...commandConfig.toolStart });
      }
      if (commandConfig.levelOnRun) {
        level = commandConfig.levelOnRun;
        send({ type: 'thinking_level_changed', level });
      }
      continue;
    }
    send(assistant);
    send({ type: 'agent_settled' });
    if (lateAck) {
      await holdReply('ack');
      reply({ disposition: 'started' });
    }
  } else if (['steer', 'follow_up'].includes(request.type)) {
    queue[request.type === 'steer' ? 'steering' : 'followUp'].push(request.message);
    reply({ disposition: 'queued' });
  } else if (request.type === 'abort') {
    if (commandConfig.holdAbort) await holdReply('abort');
    if (commandConfig.exitOnAbort) process.exit(0);
    busy = false;
    reply();
    send({ type: 'agent_settled' });
  } else if (request.type === 'get_session_stats') {
    const data = {
      totalMessages: 9,
      toolCalls: 3,
      tokens: { total: 42 },
      sessionFile,
      sessionId,
      contextUsage: commandConfig.contextUsage,
      ...commandConfig.statsIdentity,
    };
    const respond = () => {
      if (commandConfig.unsupportedStats) send({ ...response, success: false });
      else reply(data);
    };
    if (commandConfig.holdStats) {
      const marker = commandConfig.holdStats;
      void holdReply(marker).then(() => {
        respond();
        fs.writeFileSync(`${gate}.${marker}-sent`, '');
      });
    } else respond();
  } else if (request.type === 'get_available_models') {
    if (commandConfig.holdModels) await holdReply(commandConfig.holdModels);
    if (commandConfig.rejectModels)
      send({ ...response, success: false, error: 'private catalog error' });
    else
      reply({
        models: commandConfig.availableModels ?? [
          model,
          { ...model, provider: 'other', id: 'vendor/model:tag' },
        ],
      });
  } else if (request.type === 'get_available_thinking_levels') {
    if (commandConfig.holdLevels) await holdReply(commandConfig.holdLevels);
    reply({ levels: commandConfig.availableLevels ?? ['off', 'high'] });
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
    if (commandConfig.holdCompactStart) await holdReply('compact-start');
    if (commandConfig.pauseCompactOutput) {
      process.stdout.cork();
      void holdReply('stdout').then(() => process.stdout.uncork());
    }
    compacting = true;
    if (!commandConfig.omitCompactStart) send({ type: 'compaction_start', reason: 'manual' });
    const respond = async () => {
      compacting = false;
      const result = commandConfig.rejectCompact
        ? undefined
        : { summary: 'private compaction', tokensBefore: 123 };
      if (!commandConfig.omitCompactEnd)
        send({
          type: 'compaction_end',
          reason: 'manual',
          result,
          aborted: false,
          willRetry: false,
        });
      if (commandConfig.holdCompactReceipt) await holdReply('compact-reply');
      if (result) reply(commandConfig.badCompactReceipt ? {} : result);
      else send({ ...response, success: false });
    };
    if (commandConfig.holdControls) void holdReply('compact').then(respond);
    else void respond();
  } else if (request.type === 'set_model') {
    if (commandConfig.holdControls) await holdReply('model');
    if (
      request.modelId === 'refused' ||
      (commandConfig.availableModels &&
        !commandConfig.availableModels.some(
          (candidate) =>
            candidate?.provider === request.provider && candidate.id === request.modelId,
        ))
    ) {
      send({ ...response, success: false, error: 'private provider error https://hidden.invalid' });
    } else {
      model = { ...model, id: request.modelId, provider: request.provider };
      if (level !== 'off') {
        level = 'off';
        if (!commandConfig.noThinkingEvent) send({ type: 'thinking_level_changed', level });
      }
      reply(commandConfig.badModelReceipt ? {} : model);
    }
  } else if (request.type !== 'extension_ui_response') {
    throw new Error(`Unexpected fixture command: ${request.type}`);
  }
}
