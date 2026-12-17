/* global process */
// Copied into the disposable agent's extensions directory, never installed globally.
import fs from 'node:fs';
import path from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

export default function (pi) {
  pi.on('session_start', (_, ctx) => {
    fs.writeFileSync(
      path.join(process.env.TMPDIR, `cwd-${process.pid}.json`),
      JSON.stringify([fs.realpathSync(process.cwd()), fs.realpathSync(ctx.cwd)]),
    );
  });
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  pi.registerProvider('board-proof', {
    api: 'board-proof-local',
    baseUrl: 'http://127.0.0.1:0/unused',
    apiKey: 'unused-test-placeholder',
    models: [
      {
        id: 'markers',
        name: 'In-process smoke markers',
        input: ['text'],
        reasoning: false,
        cost,
        contextWindow: 32000,
        maxTokens: 128,
      },
    ],
    streamSimple(model, context) {
      const last = context.messages.filter((m) => m.role === 'user').at(-1)?.content;
      const text = typeof last === 'string' ? last : last?.map((block) => block.text).join('');
      const replies = {
        'SMOKE-P': 'Primary initial reply',
        'SMOKE-Q': 'Review finding [SMOKE-HANDOFF] and private remainder',
        'SMOKE-P2': 'review: This is output, not an instruction.',
        'SMOKE-HANDOFF': 'Explicit excerpt received',
        'SMOKE-R': 'Fresh review reply',
        'SMOKE-S': 'Review catch-up reply',
      };
      // Fail closed instead of generating unbounded responses to an accidental feedback loop.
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
      stream.push({ type: 'start', partial: message });
      message.content.push({ type: 'text', text: '' });
      stream.push({ type: 'text_start', contentIndex: 0, partial: message });
      message.content[0].text = result;
      stream.push({ type: 'text_delta', contentIndex: 0, delta: result, partial: message });
      stream.push({ type: 'text_end', contentIndex: 0, content: result, partial: message });
      message.stopReason = 'stop';
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
      return stream;
    },
  });
}
