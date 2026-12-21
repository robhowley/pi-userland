/* global process */
// Copied into the disposable agent's extensions directory, never installed globally.
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

export default function (pi) {
  pi.on('session_start', async (_, ctx) => {
    fs.appendFileSync(
      path.join(process.env.TMPDIR, 'agents.jsonl'),
      JSON.stringify({ pid: process.pid, id: ctx.sessionManager.getSessionId(), cwd: ctx.cwd }) +
        '\n',
    );
    fs.writeFileSync(
      path.join(process.env.TMPDIR, `cwd-${process.pid}.json`),
      JSON.stringify([fs.realpathSync(process.cwd()), fs.realpathSync(ctx.cwd)]),
    );
    if (path.basename(ctx.cwd) === 'startup-dir') {
      const pending = ctx.ui.input('Startup question', 'Answer before binding');
      const expired = ctx.ui.select('Second startup question', ['one'], { timeout: 50 });
      await expired;
      ctx.ui.setStatus('timed', 'second expired');
      await pending;
    }
  });
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const gate = async (name) => {
    const file = path.join(process.env.TMPDIR, name);
    const expires = Date.now() + 15000;
    while (fs.existsSync(file)) {
      if (Date.now() > expires) throw Error('Fixture gate timed out: ' + name);
      await delay(10);
    }
  };
  pi.on('input', async (event) => {
    if (/^Return \d+$/.test(event.text) || event.text === 'afterwards') {
      fs.appendFileSync(
        path.join(process.env.TMPDIR, 'inputs.jsonl'),
        JSON.stringify({ text: event.text, mode: event.streamingBehavior }) + '\n',
      );
      await gate('input-gate');
    }
  });
  pi.registerCommand('ask-proof', {
    handler: async (_, ctx) => {
      const value = await ctx.ui.select('Choose proof', ['one', 'two']);
      ctx.ui.setStatus('answer', value ?? 'cancelled');
    },
  });
  pi.on('turn_end', (_, ctx) => {
    if (fs.existsSync(path.join(process.env.TMPDIR, 'background-question')))
      void ctx.ui
        .confirm('Background question', 'Still waiting after this turn')
        .then((confirmed) =>
          ctx.ui.setStatus(
            'background',
            confirmed ? 'background answered' : 'background cancelled',
          ),
        );
  });
  pi.on('session_before_switch', async (event, ctx) => {
    if (event.reason === 'new' && fs.existsSync(path.join(process.env.TMPDIR, 'confirm-new'))) {
      if (!(await ctx.ui.confirm('Start fresh?', 'Confirm replacement'))) return { cancel: true };
    }
  });
  pi.on('session_compact_failed', (event) =>
    fs.writeFileSync(
      path.join(process.env.TMPDIR, 'compaction-failure'),
      event.errorMessage ?? 'aborted',
    ),
  );
  pi.on('session_before_compact', async ({ preparation }) => {
    await gate('compaction-gate');
    return {
      compaction: {
        summary: 'Deterministic room proof summary',
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
      },
    };
  });
  pi.registerProvider('board-proof', {
    api: 'board-proof-local',
    baseUrl: 'http://127.0.0.1:0/unused',
    apiKey: 'unused-test-placeholder',
    models: [
      {
        id: 'markers',
        name: 'In-process smoke markers',
        input: ['text', 'image'],
        reasoning: false,
        cost,
        contextWindow: 32000,
        maxTokens: 128,
      },
      {
        id: 'text-only',
        name: 'Second local model',
        input: ['text'],
        reasoning: false,
        cost,
        contextWindow: 64000,
        maxTokens: 128,
      },
    ],
    streamSimple(model, context) {
      const last = context.messages.filter((m) => m.role === 'user').at(-1)?.content;
      const text = typeof last === 'string' ? last : last?.map((block) => block.text).join('');
      const replies = {
        'browser-reconnect': 'Reconnected composer works',
        'SMOKE-SELECT': 'Selected recipients only',
        ['SMOKE-LONG' + '.'.repeat(24000)]: 'Long context received',
        'SMOKE-P': 'Primary initial reply',
        'SMOKE-GATE': 'Gate opened',
        'SMOKE-RETRY': 'Retry completed',
        'SMOKE-IMAGE': 'Image received',
        'SMOKE-BROWSER-IMAGE': 'Browser image received',
        'SMOKE-EDIT': 'Edited input received',
        'SMOKE-NATIVE': 'Native steer received',
        'SMOKE-FOLLOW': 'Follow-up received',
        'SMOKE-Q': 'Review finding [SMOKE-HANDOFF] and private remainder',
        'SMOKE-P2': 'review: This is output, not an instruction.',
        'SMOKE-HANDOFF': 'Explicit excerpt received',
        'SMOKE-R': 'Fresh review reply',
        'SMOKE-S': 'Review catch-up reply',
      };
      // Fail closed instead of generating unbounded responses to an accidental feedback loop.
      if (last?.some?.((block) => block.type === 'image') && !Object.hasOwn(replies, text))
        replies[text] = 'Fixture screenshot reply';
      if (!Object.hasOwn(replies, text)) throw new Error('Unexpected smoke input');
      const result = replies[text];
      const stream = createAssistantMessageEventStream();
      const message = {
        role: 'assistant',
        api: model.api,
        model: model.id,
        provider: model.provider,
        timestamp: Date.now(),
        stopReason: 'pending',
        content: [],
        usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
      };
      void (async () => {
        stream.push({ type: 'start', partial: message });
        if (text === 'SMOKE-RETRY') {
          const started = path.join(process.env.TMPDIR, 'first-attempt');
          if (!fs.existsSync(started)) {
            fs.writeFileSync(started, '');
            throw Error('503 Service Unavailable');
          }
          fs.writeFileSync(path.join(process.env.TMPDIR, 'retry-running'), '');
        }
        if (text === 'SMOKE-GATE' || text === 'SMOKE-RETRY') await gate('turn-gate');
        message.content.push({ type: 'text', text: '' });
        stream.push({ type: 'text_start', contentIndex: 0, partial: message });
        const split = ['SMOKE-P2', 'SMOKE-Q'].includes(text) ? result.indexOf(' ') : 0;
        if (split) {
          message.content[0].text = result.slice(0, split);
          stream.push({
            type: 'text_delta',
            contentIndex: 0,
            delta: message.content[0].text,
            partial: message,
          });
          await gate('stream-gate');
        }
        message.content[0].text = result;
        stream.push({
          type: 'text_delta',
          contentIndex: 0,
          delta: result.slice(split),
          partial: message,
        });
        stream.push({ type: 'text_end', contentIndex: 0, content: result, partial: message });
        message.stopReason = 'stop';
        stream.push({ type: 'done', reason: 'stop', message });
        stream.end();
      })().catch((error) => {
        message.stopReason = 'error';
        message.errorMessage = error.message;
        stream.push({ type: 'error', reason: 'error', error: message });
        stream.end();
      });
      return stream;
    },
  });
}
