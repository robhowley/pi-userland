/* global process */
import { ExtensionRunner, VERSION } from '@earendil-works/pi-coding-agent';
import { Socket } from 'node:net';
import { createInterface } from 'node:readline';

const command = 'troutline-worker-reload';
const stateKey = Symbol.for('pi-troutline.private-reload');

export default function (pi) {
  const proto = ExtensionRunner?.prototype;
  // This staged file is self-contained. Keep in sync with supportsWorkerSessionCommands.
  if (
    typeof VERSION !== 'string' ||
    !/^1\.(?:9|[1-9]\d+)\.(?:0|[1-9]\d*)$/.test(VERSION) ||
    typeof proto?.bindCommandContext !== 'function' ||
    typeof proto.createCommandContext !== 'function' ||
    typeof proto.getRegisteredCommands !== 'function'
  )
    return;

  let state = globalThis[stateKey];
  if (!state) {
    const token = process.env.PI_TROUTLINE_RELOAD_TOKEN;
    if (!/^[\da-f-]{36}$/.test(token ?? '')) return;
    delete process.env.PI_TROUTLINE_RELOAD_TOKEN;
    const socket = new Socket({ fd: 4, readable: true, writable: true });
    socket.on('error', () => socket.destroy());
    socket.unref();
    const send = (data) => {
      if (!socket.destroyed) socket.write(JSON.stringify({ token, ...data }) + '\n');
    };
    state = globalThis[stateKey] = { send, run: undefined, running: false };
    createInterface({ input: socket }).on('line', async (line) => {
      if (!/^troutline-control-[\da-f-]{36}$/.test(line)) return;
      if (state.running) return send({ id: line, outcome: 'busy' });
      const run = state.run;
      if (!run) return send({ id: line, outcome: 'unavailable' });
      state.running = true;
      let outcome;
      try {
        outcome = await run();
      } catch {
        outcome = 'failed';
      } finally {
        state.running = false;
      }
      send({ id: line, outcome });
    });
  }

  // This command never reloads through prompt. Its handler identity locates
  // this helper's runner without depending on extension load order or names.
  const ownHandler = async () => {};
  pi.registerCommand(command, { handler: ownHandler });
  const original = proto.bindCommandContext;
  const restore = () => {
    if (proto.bindCommandContext === bind) proto.bindCommandContext = original;
  };
  const owns = (runner) =>
    runner
      .getRegisteredCommands()
      .some((entry) => entry.invocationName === command && entry.handler === ownHandler);
  let run;
  function bind(actions) {
    Reflect.apply(original, this, [actions]);
    if (typeof actions?.reload !== 'function' || !owns(this)) return;
    restore();
    run = async () => {
      if (!owns(this)) return 'unavailable';
      const ctx = this.createCommandContext();
      if (ctx.mode !== 'rpc') return 'unavailable';
      if (!ctx.isIdle() || ctx.hasPendingMessages()) return 'busy';
      await ctx.reload();
      return state.run && state.run !== run ? 'done' : 'failed';
    };
  }
  proto.bindCommandContext = bind;
  pi.on('session_start', (_event, ctx) => {
    restore();
    if (ctx.mode !== 'rpc') return;
    state.run = run;
    state.send({ ready: !!run });
  });
  pi.on('session_shutdown', () => {
    restore();
    if (!run || state.run !== run) return;
    state.run = undefined;
    state.send({ ready: false });
  });
}
