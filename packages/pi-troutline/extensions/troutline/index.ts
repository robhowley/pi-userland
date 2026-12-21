import path from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { VERSION, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Reference } from '@earendil-works/chord';
import { BACKGROUND_CONTEXT as background } from '@earendil-works/chord/context';
import { cwdSuggestions } from '../../server/cwd-suggestions.mjs';
import { sanitizeChannel } from '../../server/commands.mjs';
import { connectBoard } from '../../server/host-client.mjs';
import { Terminal, HostControl } from '../../server/contracts.mjs';
import {
  failed,
  isThinkingLevel,
  parseControl,
  sessionReadout,
  supportsSessionSettings,
  type Control,
  type ControlResult,
} from '../../server/control-protocol.mjs';

const USAGE =
  '/troutline [channel] to start and attach; /troutline <room> <nick> to join an owned room; /troutline detach (or off) to disconnect; /troutline stop to stop the board.';
const WRITING_STATUS = 'writing response...';
type Attachment = {
  channel: string;
  client: Awaited<ReturnType<typeof connectBoard>>;
  ref: Reference<typeof Terminal>;
  readoutRevision: number;
  pendingTurnReadout?: ExtensionContext;
  postingTurnReadout?: boolean;
  activity: string;
  compacting?: boolean;
  writing: boolean;
  lastStatusPost?: Promise<void>;
};

export default function troutline(pi: ExtensionAPI) {
  let attachment: Attachment | undefined;
  let pendingChange = Promise.resolve();
  function changeAttachment(change: () => Promise<void>) {
    const next = pendingChange.then(change);
    pendingChange = next.catch(() => {});
    return next;
  }
  async function detach() {
    const a = attachment;
    if (!a) return;
    attachment = undefined;
    try {
      await a.ref.detach(a.client.context());
    } catch {
      /* Link loss also releases the terminal reference. */
    } finally {
      await a.client.close();
    }
    return a.channel;
  }
  async function bridge(update: Parameters<Attachment['ref']['update']>[0]) {
    const a = attachment;
    if (!a) return;
    try {
      await a.ref.update(update, a.client.context());
    } catch {
      /* A board failure must never abort a TUI turn. */
    }
  }
  function publishActivity(current: Attachment) {
    const status = current.compacting ? 'compacting' : current.activity;
    // Serialize updates, including those that don't block Pi's lifecycle hooks.
    current.lastStatusPost = Promise.resolve(current.lastStatusPost).then(() =>
      attachment === current ? bridge({ status, busy: status !== 'idle' }) : undefined,
    );
    return current.lastStatusPost;
  }

  function bridgeStatus(status: string) {
    const current = attachment;
    if (!current) return;
    const writing = status === WRITING_STATUS;
    if (writing && current.writing) return;
    current.writing = writing;
    current.activity = status;
    return publishActivity(current);
  }

  function finishCompaction() {
    const current = attachment;
    if (!current?.compacting) return;
    current.compacting = false;
    void publishActivity(current);
  }

  function publishReadout(ctx: ExtensionContext) {
    if (!attachment) return;
    const model = ctx.model;
    const readout = sessionReadout(
      model?.provider,
      model?.id,
      pi.getThinkingLevel(),
      ctx.getContextUsage?.(),
    );
    if (!readout && !attachment.readoutRevision) return;
    return bridge({
      readout,
      // Nonblocking notifications can arrive out of order.
      readoutRevision: ++attachment.readoutRevision,
    });
  }

  async function publishTurnReadout(ctx: ExtensionContext) {
    const current = attachment;
    if (!current) return;
    current.pendingTurnReadout = ctx;
    if (current.postingTurnReadout) return;
    current.postingTurnReadout = true;
    try {
      await Promise.resolve();
      while (attachment === current && current.pendingTurnReadout) {
        const pending = current.pendingTurnReadout;
        delete current.pendingTurnReadout;
        await publishReadout(pending);
      }
    } finally {
      current.postingTurnReadout = false;
    }
  }

  async function runControl(ctx: ExtensionContext, control: Control): Promise<ControlResult> {
    if (ctx.mode !== 'tui') return failed('unsupported');
    switch (control.action) {
      case 'steer':
      case 'followUp':
        if (ctx.isIdle()) return failed('idle');
        pi.sendUserMessage(control.text, {
          deliverAs: control.action,
          expandPromptTemplates: false,
        });
        // This API returns void. Do not promise the message was queued or started.
        return { ok: true, disposition: 'submitted' };
      case 'status': {
        const level = pi.getThinkingLevel();
        const busy = !ctx.isIdle();
        return isThinkingLevel(level)
          ? {
              ok: true,
              level,
              busy,
            }
          : failed('failed');
      }
      case 'rename':
        pi.setSessionName(control.name);
        return { ok: true };
      case 'compact':
        if (!ctx.isIdle() || ctx.hasPendingMessages()) return failed('busy');
        return new Promise((resolve) =>
          ctx.compact({
            onComplete: () => resolve({ ok: true }),
            onError: () => resolve(failed('failed')),
          }),
        );
      case 'thinking': {
        if (!supportsSessionSettings(VERSION)) return failed('unsupported');
        pi.setThinkingLevel(control.level);
        const level = pi.getThinkingLevel();
        return isThinkingLevel(level) ? { ok: true, level } : failed('failed');
      }
      case 'model': {
        if (!supportsSessionSettings(VERSION)) return failed('unsupported');
        if (!ctx.isIdle() || ctx.hasPendingMessages()) return failed('busy');
        const model = ctx.modelRegistry.find(control.provider, control.modelId);
        return model && (await pi.setModel(model)) ? { ok: true } : failed('failed');
      }
      case 'clearQueue':
        return failed('unsupported');
    }
  }

  pi.registerCommand('troutline', {
    description: USAGE,
    handler: (args, ctx) =>
      changeAttachment(async () => {
        const [sub = '', nick, ...extra] = args.trim().split(/\s+/);
        if (extra.length || (nick && ['help', 'off', 'stop', 'detach'].includes(sub))) {
          ctx.ui.notify(USAGE, 'warning');
          return;
        }
        if (sub === 'help') {
          ctx.ui.notify(USAGE, 'info');
          return;
        }
        if (sub === 'detach' || sub === 'off') {
          const name = await detach();
          ctx.ui.setStatus('troutline', undefined);
          ctx.ui.notify(name ? 'Detached from #' + name : 'No troutline channel attached.', 'info');
          return;
        }
        if (!supportsSessionSettings(VERSION)) {
          ctx.ui.notify('Troutline requires Pi 1.10 or later (1.x).', 'error');
          return;
        }
        if (ctx.mode !== 'tui') {
          ctx.ui.notify('Attach an independently running interactive Pi terminal.', 'warning');
          return;
        }
        let client: Awaited<ReturnType<typeof connectBoard>> | undefined;
        try {
          const settings = pi.getSettings?.() as
            | { 'pi-troutline'?: { cwdSuggestions?: unknown } }
            | undefined;
          client = await connectBoard(ctx.cwd, {
            start: sub !== 'stop',
            ...(settings ? { cwds: cwdSuggestions(settings['pi-troutline']?.cwdSuggestions) } : {}),
          });
          if (sub === 'stop') {
            const host = await client.host.get(HostControl, {}, client.context());
            await host.stop(client.context());
            if (client.socket.readyState !== client.socket.CLOSED)
              await once(client.socket, 'close', { signal: AbortSignal.timeout(12000) });
            await client.close();
            ctx.ui.notify('Stopped Troutline.', 'info');
            return;
          }
          const ref = await client.host.get(Terminal, { lease: randomUUID() }, client.context());
          await detach();
          const current: Attachment = {
            client,
            ref,
            channel: sanitizeChannel(sub || path.basename(ctx.cwd)),
            activity: 'idle',
            writing: false,
            readoutRevision: 0,
          };
          await ref.request.on(({ value }) => {
            if (current !== attachment) return;
            const { id, action, payload } = value;
            if (action === 'detach') {
              void changeAttachment(async () => {
                if (current === attachment) {
                  attachment = undefined;
                  await current.client.close();
                  ctx.ui.setStatus('troutline', undefined);
                }
              });
              return;
            }
            void (async () => {
              if (!(await ref.selected(id, current.client.context())) || current !== attachment)
                return;
              let result: ControlResult;
              if (action === 'prompt' && typeof payload === 'string') {
                pi.sendUserMessage(payload, {
                  ...(ctx.isIdle() ? {} : { deliverAs: 'steer' as const }),
                  expandPromptTemplates: false,
                });
                result = { ok: true, disposition: 'submitted' };
              } else if (action === 'stop') {
                ctx.abort();
                result = { ok: true };
              } else {
                const control = parseControl(payload);
                result = control ? await runControl(ctx, control) : failed('unsupported');
              }
              await ref.finish({ id, result }, current.client.context());
            })().catch(() => {
              void ref
                .finish({ id, result: failed('unverified') }, current.client.context())
                .catch(() => {});
            });
          }, background);
          // attach may publish this receiver before its RPC result reaches the terminal.
          attachment = current;
          client.socket.once('close', () => {
            if (current !== attachment) return;
            attachment = undefined;
            void current.client.close();
            ctx.ui.setStatus('troutline', undefined);
            ctx.ui.notify('Troutline disconnected. Run /troutline to attach again.', 'warning');
          });
          await ref.attach(
            {
              channel: current.channel,
              cwd: ctx.cwd,
              ...(nick ? { nick, sessionId: ctx.sessionManager.getSessionId() } : {}),
            },
            client.context(),
          );
          if (attachment !== current) return;
          await publishReadout(ctx);
          if (!ctx.isIdle()) await bridgeStatus('busy');
          ctx.ui.setStatus('troutline', 'IRC #' + current.channel);
          ctx.ui.notify(
            'Attached to #' + current.channel + ' → ' + (await client.browserUrl()),
            'info',
          );
        } catch (error) {
          if (attachment?.client === client) attachment = undefined;
          await client?.close();
          ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
        }
      }),
  });
  pi.on('model_select', (_event, ctx) => {
    void publishReadout(ctx);
  });

  pi.on('thinking_level_select', (_event, ctx) => {
    void publishReadout(ctx);
  });

  pi.on('input', async (event) => {
    if (event.source !== 'extension' && !event.text.startsWith('/')) {
      await bridge({
        author: 'rob',
        assistant: false,
        kind: 'chat',
        message: event.text,
      });
    }
    return { action: 'continue' };
  });

  pi.on('agent_start', () => bridgeStatus('thinking...'));

  pi.on('context', (_event, ctx) => {
    // Pi has saved the input by now. Observe usage without changing the request.
    void publishTurnReadout(ctx);
  });

  pi.on('tool_execution_start', (event, ctx) => {
    if (event.parentToolCallId === undefined) void publishTurnReadout(ctx);
    return bridgeStatus(`tool ${event.toolName}`);
  });

  pi.on('turn_end', (_event, ctx) => {
    void publishTurnReadout(ctx);
  });

  pi.on('message_update', (event) => {
    if (
      event.message.role !== 'assistant' ||
      event.assistantMessageEvent.type !== 'text_delta' ||
      !event.assistantMessageEvent.delta
    )
      return;
    return bridgeStatus(WRITING_STATUS);
  });

  pi.on('message_end', async (event) => {
    if (!attachment || event.message.role !== 'assistant') return;
    attachment.writing = false;
    const text = event.message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text) {
      await bridge({
        author: attachment.channel,
        assistant: true,
        kind: 'chat',
        message: text,
        ...(['error', 'aborted'].includes(event.message.stopReason) && {
          presentation: 'interrupted',
        }),
      });
    }
  });

  pi.on('agent_end', () => {
    // The writing or tool phase ended, but Pi may compact or continue before settling.
    if (attachment) attachment.activity = 'busy';
  });

  pi.on('agent_settled', async (_event, ctx) => {
    // Pi has persisted the turn by this event, unlike message_end.
    void publishReadout(ctx);
    await bridgeStatus('idle');
  });

  pi.on('session_before_compact', () => {
    const current = attachment;
    if (!current) return;
    current.compacting = true;
    void publishActivity(current);
  });
  pi.on('session_compact_failed', finishCompaction);

  pi.on('session_compact', (_event, ctx) => {
    finishCompaction();
    void publishReadout(ctx);
  });

  pi.on('session_tree', (_event, ctx) => {
    void publishReadout(ctx);
  });

  pi.on('session_shutdown', () =>
    changeAttachment(async () => {
      await detach();
    }),
  );
}
