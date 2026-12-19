import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { VERSION, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { boardStoreId, resolveBoardDir } from '../../server/board-location.mjs';
import {
  CONTROL_PROTOCOL,
  failed,
  isControlId,
  isThinkingLevel,
  parseControl,
  sessionReadout,
  supportsSessionSettings,
  type Control,
  type ControlResult,
} from '../../server/control-protocol.mjs';
import { cwdSuggestions } from '../../server/cwd-suggestions.mjs';
import { requestWatch } from '../../server/watch-control.mjs';

const USAGE =
  '/troutline [channel] to start and attach; /troutline detach (or off) to disconnect; /troutline stop to stop the board.';
const WRITING_STATUS = 'writing response...';

type BoardHealth = {
  ok?: unknown;
  lanUrl?: unknown;
  troutlineStoreId?: unknown;
  troutlineHostStop?: unknown;
};

type Attachment = {
  channel: string;
  attachmentId: string;
  controller: AbortController;
  readoutRevision: number;
  pendingTurnReadout?: ExtensionContext;
  postingTurnReadout?: boolean;
  activity: string;
  compacting?: boolean;
  writing: boolean;
  lastStatusPost?: Promise<void>;
};

function hostCli() {
  if (process.env['PI_CODING_AGENT'] !== 'true' || !process.argv[1]) return undefined;
  try {
    // Reuse the actual Pi entry point, not a terminal shim on the child process's PATH.
    const entry = realpathSync(process.argv[1]);
    if (/\.[cm]?js$/.test(entry)) return entry;
  } catch {
    // A non-Node/embedded host may not have a reusable CLI entry point.
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  const port = process.env['PI_TROUTLINE_PORT'] || '8787';
  const baseUrl = `http://127.0.0.1:${port}`;
  const scriptOverride = process.env['PI_TROUTLINE_SCRIPT'];
  const boardScript =
    scriptOverride || fileURLToPath(new URL('../../server/board.mjs', import.meta.url));
  let attachment: Attachment | undefined;
  let pendingChange = Promise.resolve();

  function changeAttachment(change: () => Promise<void>) {
    const result = pendingChange.then(change);
    pendingChange = result.catch(() => {});
    return result;
  }

  function checkStore(actual: unknown, expected: string) {
    if (typeof actual !== 'string' || !actual) {
      throw new Error(
        `The listener at ${baseUrl} did not identify its troutline store. Check the listener before retrying.`,
      );
    }
    if (actual !== expected) {
      throw new Error(
        `The listener at ${baseUrl} uses a different troutline store. Check PI_TROUTLINE_DIR.`,
      );
    }
  }

  async function health(expected: string): Promise<string | undefined> {
    let body: BoardHealth | null = null;
    try {
      const res = await fetch(`${baseUrl}/api/health`, {
        redirect: 'error',
        signal: AbortSignal.timeout(250),
      });
      if (res.ok) body = (await res.json()) as BoardHealth | null;
      else await res.body?.cancel();
    } catch {
      // No healthy board listening yet.
    }
    if (body?.ok !== true) return undefined;
    checkStore(body.troutlineStoreId, expected);
    return typeof body.lanUrl === 'string' ? body.lanUrl : baseUrl;
  }

  function reportStopped(ctx: ExtensionContext) {
    clearAttachment();
    ctx.ui.setStatus('troutline', undefined);
    ctx.ui.notify('Stopped the troutline board. Run /troutline to start it again.', 'info');
  }

  async function stopBoard(ctx: ExtensionContext) {
    try {
      const dir = resolveBoardDir();
      let storeId: string | undefined;
      try {
        storeId = boardStoreId(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (storeId && (await requestWatch(dir, Number(port), storeId, true))) {
        reportStopped(ctx);
        return;
      }
      const probe = await fetch(`${baseUrl}/api/health`, {
        redirect: 'error',
        signal: AbortSignal.timeout(1000),
      }).catch((err: NodeJS.ErrnoException & { cause?: NodeJS.ErrnoException }) => {
        if (err.code === 'ECONNREFUSED' || err.cause?.code === 'ECONNREFUSED') return undefined;
        throw err;
      });
      if (!probe) {
        ctx.ui.notify(`No troutline board is running at ${baseUrl}.`, 'info');
        return;
      }
      if (!probe.ok) {
        await probe.body?.cancel();
        throw new Error(`health check returned HTTP ${probe.status}`);
      }
      const health = (await probe.json()) as BoardHealth | null;
      if (health?.ok !== true) throw new Error('the listener did not report a healthy board');
      const capability = health.troutlineHostStop;
      if (typeof capability !== 'string' || !/^troutline-stop-v1:[a-f0-9-]{36}$/.test(capability)) {
        ctx.ui.notify(
          `The listener at ${baseUrl} does not support /troutline stop. If this is your old board, stop it in its launch terminal (Ctrl+C) or stop the known board process on this host.`,
          'warning',
        );
        return;
      }

      checkStore(health.troutlineStoreId, storeId ?? boardStoreId(dir));
      const response = await fetch(`${baseUrl}/api/host/stop`, {
        method: 'POST',
        headers: { 'X-Troutline-Host-Stop': capability },
        redirect: 'error',
        signal: AbortSignal.timeout(3500),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`stop request returned HTTP ${response.status}`);
      }
      const receipt = (await response.json()) as { stopped?: unknown } | null;
      if (receipt?.stopped !== capability) throw new Error('invalid stop confirmation');
      reportStopped(ctx);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      ctx.ui.notify(
        `Could not confirm troutline stopped at ${baseUrl}: ${reason}. Check the board on this host before retrying.`,
        'error',
      );
    }
  }

  async function ensureServerRunning(cwd: string, dir: string, expected: string): Promise<string> {
    const existing = await health(expected);
    if (existing) return existing;
    const waiting = 'troutline hot reload is waiting for a source edit or for the board to start.';
    if (await requestWatch(dir, Number(port), expected)) throw new Error(waiting);

    const settings = pi.getSettings?.() as
      | {
          'pi-troutline'?: {
            hotReload?: unknown;
            cwdSuggestions?: unknown;
          };
        }
      | undefined;
    const troutlineSettings = settings?.['pi-troutline'];
    const watch = !scriptOverride && troutlineSettings?.hotReload === true;
    const script = watch
      ? fileURLToPath(new URL('../../server/board-watch.mjs', import.meta.url))
      : boardScript;
    const child = spawn(process.execPath, [script], {
      cwd,
      detached: true,
      env: {
        ...process.env,
        PI_TROUTLINE_HOST_CLI: hostCli(),
        PI_TROUTLINE_CWD_SUGGESTIONS:
          settings === undefined
            ? undefined
            : JSON.stringify(cwdSuggestions(troutlineSettings?.cwdSuggestions)),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    let failure: string | undefined;
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.on('error', (err) => {
      failure = err.message;
    });
    child.on('close', (code, signal) => {
      failure ??= signal || `exit ${code}`;
    });

    let ready = false;
    try {
      const deadline = Date.now() + 5000;
      while (!failure && Date.now() < deadline) {
        await delay(100);
        const url = await health(expected);
        if (url) {
          ready = true;
          return url;
        }
      }
      const reason = failure || `no healthy board at ${baseUrl} after 5 seconds`;
      const diagnostic = `troutline board did not start (${reason})${stderr.trim() ? `: ${stderr.trim()}` : ''}.`;
      if (watch && !failure && (await requestWatch(dir, Number(port), expected))) {
        ready = true; // Keep the owner running so the next source edit can recover.
        throw new Error(`${diagnostic} ${waiting}`);
      }
      throw new Error(`${diagnostic} Fix the cause and retry /troutline.`);
    } finally {
      if (!ready) child.kill();
      // The board is shared and stays running after this Pi session exits.
      child.stderr.destroy();
      child.unref();
    }
  }

  async function postJson(endpoint: string, payload: Record<string, unknown>) {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
      throw new Error(
        typeof body?.error === 'string'
          ? body.error
          : `Board request ${endpoint} failed (HTTP ${res.status}).`,
      );
    }
    return res;
  }

  async function postUpdate(endpoint: string, payload: Record<string, unknown>) {
    try {
      const res = await postJson(endpoint, payload);
      await res.body?.cancel();
    } catch {
      // Session activity should continue if the shared board has stopped.
    }
  }

  function clearAttachment() {
    const current = attachment;
    attachment = undefined;
    current?.controller.abort();
    return current;
  }

  async function detach() {
    const current = clearAttachment();
    if (!current) return;
    const { channel, attachmentId } = current;
    await postUpdate('/api/detach', { channel, attachmentId });
    return channel;
  }

  function bridge(update: Record<string, unknown>) {
    if (!attachment) return;
    const { channel, attachmentId } = attachment;
    return postUpdate('/api/bridge', { ...update, channel, attachmentId });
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

  async function checkSelectedStream(eventsUrl: string) {
    try {
      const res = await fetch(eventsUrl, {
        method: 'HEAD',
        headers: { 'Cache-Control': 'no-cache' },
        redirect: 'error',
        signal: AbortSignal.timeout(1000),
      });
      if (res.status === 409) return 'unselected';
      if (res.status === 200 && res.headers.get('X-Troutline-Stream') === 'selected')
        return 'selected';
    } catch {
      // A request failure does not tell us whether the board released the attachment.
    }
    return 'unverified';
  }

  async function runControl(
    ctx: ExtensionContext,
    control: Control,
    reload = false,
  ): Promise<ControlResult> {
    if (ctx.mode !== 'tui' && ctx.mode !== 'rpc') return failed('unsupported');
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
              ...(reload ? { reloadIdle: !busy && !ctx.hasPendingMessages() } : {}),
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

  async function startEventStream(current: Attachment, ctx: ExtensionContext) {
    const { channel, attachmentId, controller } = current;
    const eventsUrl = `${baseUrl}/api/events?${new URLSearchParams({ channel, attachmentId })}`;
    const timer = setTimeout(() => controller.abort(), 1500);
    let res: Response;
    try {
      res = await fetch(eventsUrl, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`Board event stream failed (HTTP ${res.status}).`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      let buf = '';
      try {
        while (attachment === current) {
          const { done, value } = await reader.read();
          if (done || attachment !== current) break;
          buf += decoder.decode(value, { stream: true });
          let split;
          while (attachment === current && (split = buf.indexOf('\n\n')) !== -1) {
            const frame = buf.slice(0, split).split('\n');
            buf = buf.slice(split + 2);
            const event = frame
              .find((line) => line.startsWith('event:'))
              ?.slice(6)
              .trim();
            const data = frame
              .find((line) => line.startsWith('data:'))
              ?.slice(5)
              .trim();
            if (!event || !data) continue;
            const payload = JSON.parse(data);
            if (payload.channel !== channel) continue;
            const isPrompt =
              event === 'message' &&
              payload.kind === 'chat' &&
              payload.author === 'rob' &&
              !payload.fromTerminal;
            const isAbort = event === 'control' && payload.action === 'abort';
            if (event === 'session-control') {
              const control = parseControl(payload.control);
              const id: unknown = payload.id;
              if (!control || !isControlId(id)) continue;
              const selection = await checkSelectedStream(
                `${eventsUrl}&controlId=${encodeURIComponent(id)}`,
              );
              if (attachment !== current || selection === 'unselected') continue;
              void (async () => {
                const result =
                  selection === 'selected'
                    ? await runControl(ctx, control, payload.reload === true).catch(() =>
                        failed('failed'),
                      )
                    : failed('unverified');
                if (attachment === current) {
                  await postUpdate('/api/control-result', {
                    channel,
                    attachmentId,
                    id,
                    action: control.action,
                    result,
                  });
                }
              })();
            } else if (isPrompt || isAbort) {
              // Buffered frames may have been written before the board released this attachment.
              const selection = await checkSelectedStream(eventsUrl);
              if (attachment !== current || selection === 'unselected') continue;
              if (selection === 'unverified') {
                const requestId = payload.id;
                const hasRequestId = typeof requestId === 'string' && requestId.trim() !== '';
                const action = isPrompt ? 'prompt' : 'abort';
                const reference = hasRequestId ? ` for request ${requestId}` : '';
                const next = isPrompt
                  ? 'Enter the prompt here if still needed.'
                  : 'Stop the turn from this terminal if still needed.';
                ctx.ui.notify(
                  `troutline ignored a browser ${action} for #${channel}: could not verify the attachment${reference}. ${next}`,
                  'warning',
                );
                if (hasRequestId) {
                  void postUpdate('/api/bridge', {
                    channel,
                    attachmentId,
                    unverifiedAction: action,
                    requestId,
                  });
                }
                continue;
              }
              if (isPrompt) {
                pi.sendUserMessage(payload.text, ctx.isIdle() ? undefined : { deliverAs: 'steer' });
              } else {
                ctx.abort();
              }
            } else if (event === 'control' && payload.action === 'close') {
              // The board already released this attachment.
              clearAttachment();
              ctx.ui.setStatus('troutline', undefined);
              ctx.ui.notify(
                `Closed #${channel} on the board. Run /troutline to attach again.`,
                'info',
              );
              return;
            }
          }
        }
      } catch {
        // Report unexpected stream closure below; an explicit detach is silent.
      } finally {
        await reader.cancel().catch(() => {});
        if (attachment === current) {
          // Keep a reattach from racing the detach request if the server has not seen EOF yet.
          void changeAttachment(async () => {
            if (attachment !== current) return;
            const detached = detach();
            ctx.ui.setStatus('troutline', undefined);
            ctx.ui.notify('troutline disconnected. Run /troutline to attach again.', 'warning');
            await detached;
          });
        }
      }
    })();
  }

  pi.registerCommand('troutline', {
    description: USAGE,
    handler: (args, ctx) =>
      changeAttachment(async () => {
        const sub = args.trim();
        if (sub === 'help') {
          ctx.ui.notify(USAGE, 'info');
          return;
        }
        if (sub === 'stop') {
          await stopBoard(ctx);
          return;
        }
        if (sub === 'off' || sub === 'detach') {
          const channel = await detach();
          ctx.ui.setStatus('troutline', undefined);
          ctx.ui.notify(
            channel ? `Detached from #${channel}` : 'No troutline channel attached.',
            'info',
          );
          return;
        }

        const previous = attachment;
        try {
          const dir = resolveBoardDir();
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          const troutlineStoreId = boardStoreId(dir);
          const lanUrl = await ensureServerRunning(ctx.cwd, dir, troutlineStoreId);
          const channel = sub || path.basename(ctx.cwd);
          await detach();
          const res = await postJson('/api/attach', {
            troutlineStoreId,
            channel,
            cwd: ctx.cwd,
            topic: `Terminal session in ${ctx.cwd}`,
            controls: CONTROL_PROTOCOL,
            sessionSettings:
              (ctx.mode === 'tui' || ctx.mode === 'rpc') && supportsSessionSettings(VERSION),
          });
          const info = (await res.json()) as {
            channel?: string;
            attachmentId?: string;
            lanUrl?: string;
            bonjourUrl?: string;
          };
          if (!info.channel || !info.attachmentId) {
            throw new Error(
              'Board did not return an attachment ID. Restart the board and retry /troutline.',
            );
          }
          const current: Attachment = {
            channel: info.channel,
            attachmentId: info.attachmentId,
            controller: new AbortController(),
            readoutRevision: 0,
            activity: 'idle',
            writing: false,
          };
          attachment = current;
          await startEventStream(current, ctx);
          if (attachment === current) await publishReadout(ctx);
          if (attachment === current && !current.lastStatusPost && !ctx.isIdle())
            await bridgeStatus('busy');
          if (attachment !== current) return;
          ctx.ui.setStatus('troutline', `IRC #${info.channel}`);
          ctx.ui.notify(
            `Attached to #${info.channel} → ${info.bonjourUrl || info.lanUrl || lanUrl}`,
            'info',
          );
        } catch (err) {
          if (attachment !== previous) await detach();
          if (!attachment) ctx.ui.setStatus('troutline', undefined);
          ctx.ui.notify(err instanceof Error ? err.message : String(err), 'error');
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

  // Older 0.x hosts may start compaction without an event to clear it on failure.
  if (/^[1-9]\d*\./.test(VERSION)) {
    pi.on('session_before_compact', () => {
      const current = attachment;
      if (!current) return;
      current.compacting = true;
      void publishActivity(current);
    });
    pi.on('session_compact_failed', finishCompaction);
  }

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
