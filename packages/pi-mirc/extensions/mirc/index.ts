import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

const USAGE = '/mirc [channel] to start the board and attach; /mirc detach (or off) to disconnect.';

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
  const port = process.env['PI_BOARD_PORT'] || '8787';
  const baseUrl = `http://127.0.0.1:${port}`;
  const boardScript =
    process.env['PI_BOARD_SCRIPT'] ||
    fileURLToPath(new URL('../../server/board.mjs', import.meta.url));
  let attachedChannel: string | null = null;
  let sseAbort: AbortController | null = null;

  async function health(): Promise<string | undefined> {
    try {
      const res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(250) });
      if (res.ok) {
        const body = (await res.json()) as { ok?: boolean; lanUrl?: string };
        if (body.ok === true) return body.lanUrl || baseUrl;
      } else {
        await res.body?.cancel();
      }
    } catch {
      // No healthy board listening yet.
    }
    return undefined;
  }

  async function ensureServerRunning(cwd: string): Promise<string> {
    const existing = await health();
    if (existing) return existing;

    const child = spawn(process.execPath, [boardScript], {
      cwd,
      detached: true,
      env: { ...process.env, PI_BOARD_HOST_CLI: hostCli() },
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
        const url = await health();
        if (url) {
          ready = true;
          return url;
        }
      }
      const reason = failure || `no healthy board at ${baseUrl} after 5 seconds`;
      throw new Error(
        `mPiRC board did not start (${reason})${stderr.trim() ? `: ${stderr.trim()}` : ''}. Fix the cause and retry /mirc.`,
      );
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
    const channel = attachedChannel;
    attachedChannel = null;
    sseAbort?.abort();
    sseAbort = null;
    return channel;
  }

  async function detach() {
    const channel = clearAttachment();
    if (channel) await postUpdate('/api/detach', { channel });
    return channel;
  }

  async function startEventStream(channel: string, ctx: ExtensionContext) {
    sseAbort?.abort();
    const controller = new AbortController();
    sseAbort = controller;
    const timer = setTimeout(() => controller.abort(), 1500);
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/api/events`, { signal: controller.signal });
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
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done || controller.signal.aborted) break;
          buf += decoder.decode(value, { stream: true });
          let split;
          while ((split = buf.indexOf('\n\n')) !== -1) {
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
            if (
              event === 'message' &&
              payload.kind === 'chat' &&
              payload.author === 'rob' &&
              !payload.fromTerminal
            ) {
              pi.sendUserMessage(payload.text, ctx.isIdle() ? undefined : { deliverAs: 'steer' });
            } else if (event === 'control' && payload.action === 'abort') {
              ctx.abort();
            } else if (event === 'control' && payload.action === 'close') {
              // The board already closed this channel. A detach request could hit its replacement.
              clearAttachment();
              ctx.ui.setStatus('mirc', undefined);
              ctx.ui.notify(`Closed #${channel} on the board. Run /mirc to attach again.`, 'info');
              return;
            }
          }
        }
      } catch {
        // Report unexpected stream closure below; an explicit detach is silent.
      } finally {
        await reader.cancel().catch(() => {});
        if (sseAbort === controller && !controller.signal.aborted) {
          await detach();
          ctx.ui.setStatus('mirc', undefined);
          ctx.ui.notify('mPiRC disconnected. Run /mirc to attach again.', 'warning');
        }
      }
    })();
  }

  pi.registerCommand('mirc', {
    description: USAGE,
    handler: async (args, ctx) => {
      const sub = args.trim();
      if (sub === 'help') {
        ctx.ui.notify(USAGE, 'info');
        return;
      }
      if (sub === 'off' || sub === 'detach') {
        const channel = await detach();
        ctx.ui.setStatus('mirc', undefined);
        ctx.ui.notify(channel ? `Detached from #${channel}` : 'No mPiRC channel attached.', 'info');
        return;
      }

      try {
        const lanUrl = await ensureServerRunning(ctx.cwd);
        const channel = sub || path.basename(ctx.cwd);
        await detach();
        const res = await postJson('/api/attach', {
          channel,
          cwd: ctx.cwd,
          topic: `Terminal session in ${ctx.cwd}`,
        });
        const info = (await res.json()) as { channel?: string; lanUrl?: string };
        if (!info.channel) throw new Error('Board did not return an attached channel.');
        attachedChannel = info.channel;
        await startEventStream(info.channel, ctx);
        ctx.ui.setStatus('mirc', `IRC #${info.channel}`);
        ctx.ui.notify(`Attached to #${info.channel} → ${info.lanUrl || lanUrl}`, 'info');
      } catch (err) {
        await detach();
        ctx.ui.setStatus('mirc', undefined);
        ctx.ui.notify(err instanceof Error ? err.message : String(err), 'error');
      }
    },
  });

  pi.on('input', async (event) => {
    if (attachedChannel && event.source !== 'extension' && !event.text.startsWith('/')) {
      await postUpdate('/api/bridge', {
        channel: attachedChannel,
        author: 'rob',
        kind: 'chat',
        message: event.text,
      });
    }
    return { action: 'continue' };
  });

  pi.on('agent_start', async () => {
    if (attachedChannel)
      await postUpdate('/api/bridge', {
        channel: attachedChannel,
        status: 'thinking...',
        busy: true,
      });
  });

  pi.on('tool_execution_start', async (event) => {
    if (!attachedChannel) return;
    const args = event.args as Record<string, unknown> | undefined;
    const hint = String(args?.['path'] || args?.['command'] || '').slice(0, 48);
    await postUpdate('/api/bridge', {
      channel: attachedChannel,
      status: `running ${event.toolName}${hint ? ` (${hint})` : ''}...`,
      busy: true,
    });
  });

  pi.on('message_end', async (event) => {
    if (!attachedChannel || event.message.role !== 'assistant') return;
    const text = event.message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text) {
      await postUpdate('/api/bridge', {
        channel: attachedChannel,
        author: `pi-${attachedChannel}`,
        kind: 'chat',
        message: text,
      });
    }
  });

  pi.on('agent_settled', async () => {
    if (attachedChannel)
      await postUpdate('/api/bridge', { channel: attachedChannel, status: 'idle', busy: false });
  });

  pi.on('session_shutdown', async () => {
    await detach();
  });
}
