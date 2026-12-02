import type { AssistantMessage } from '@earendil-works/pi-ai';
import { estimateTokens, type CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import { describe, expect, it } from 'vitest';
import {
  assertReviewerFits,
  estimateReviewerOutput,
  estimateReviewerTokens,
  getReviewerBudget,
  ReviewerBudgetError,
  ReviewerTokenAccounting,
} from '../extensions/remembrancer/reviewer-budget.js';

const model = {
  provider: 'fixture',
  id: 'fixture',
  api: 'openai-responses',
  contextWindow: 272000,
  maxTokens: 128000,
} as NonNullable<CreateAgentSessionOptions['model']>;
const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });
function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    provider: model.provider,
    model: model.id,
    api: model.api,
    stopReason: 'toolUse',
    timestamp: 0,
    content: [{ type: 'toolCall', name: 'lookup', id: 'lookup', arguments: {} }],
    usage: {
      input: 1174,
      cacheRead: 25344,
      cacheWrite: 0,
      output: 20,
      reasoning: 10,
      totalTokens: 26538,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...overrides,
  };
}

function accounting() {
  return new ReviewerTokenAccounting(model, 'system', 'opening', [
    { name: 'lookup', parameters: {} },
  ]);
}

describe('reviewer token accounting with real SDK primitives', () => {
  const ordinaryData = [
    { type: 'reasoning', encrypted_content: 'x'.repeat(8000) },
    { type: 'thinking', thinkingSignature: 'x'.repeat(8000) },
    { type: 'text', textSignature: 'x'.repeat(8000) },
    { type: 'toolCall', thoughtSignature: 'x'.repeat(8000) },
  ];

  it.each(ordinaryData)(
    'counts signature-shaped $type data without recursive omissions',
    (data) => {
      const value = { tools: [{ examples: [data] }], arguments: data, hookData: data };
      const expected = estimateTokens({
        role: 'user',
        content: JSON.stringify(value),
        timestamp: 0,
      });
      expect(estimateReviewerTokens(value)).toBe(expected);
      expect(accounting().preflight(value, model)).toBe(expected);
      expect(new ReviewerTokenAccounting(model, '', '', value).tokens).toBe(
        estimateReviewerTokens({ system: '', tools: value }),
      );
    },
  );

  it.each(['openai-responses', 'azure-openai-responses', 'openai-codex-responses'])(
    'discounts only direct %s reasoning replay, not nested ordinary data',
    (api) => {
      const reasoning = {
        type: 'reasoning',
        encrypted_content: 'r'.repeat(8000),
        summary: ordinaryData,
      };
      const payload = {
        input: [reasoning, { type: 'function_call', arguments: JSON.stringify(ordinaryData) }],
        tools: [{ examples: ordinaryData }],
        hookData: reasoning,
      };
      const projected = {
        ...payload,
        input: [{ ...reasoning, encrypted_content: undefined }, payload.input[1]],
      };
      const serialized = JSON.stringify(payload);
      expect(accounting().preflight(payload, { ...model, api })).toBe(
        estimateReviewerTokens(projected),
      );
      expect(accounting().preflight(payload, { ...model, api: 'openai-completions' })).toBe(
        estimateReviewerTokens(payload),
      );
      expect(JSON.stringify(payload)).toBe(serialized);
    },
  );

  it('discounts SDK replay only on direct assistant blocks, including pi-messages context', () => {
    const content: AssistantMessage['content'] = [
      { type: 'thinking', thinking: 'visible', thinkingSignature: 's'.repeat(8000) },
      { type: 'text', text: 'visible', textSignature: 's'.repeat(8000) },
      {
        type: 'toolCall',
        id: 'read',
        name: 'lookup',
        arguments: { examples: ordinaryData },
        thoughtSignature: 's'.repeat(8000),
      },
    ];
    const unsigned = content.map((block) => {
      const copy = { ...block };
      if ('thinkingSignature' in copy) delete copy.thinkingSignature;
      if ('textSignature' in copy) delete copy.textSignature;
      if ('thoughtSignature' in copy) delete copy.thoughtSignature;
      return copy;
    });
    const message = assistant({ content });
    const payload = {
      context: { messages: [message, { role: 'user', content: ordinaryData }] },
      hookData: ordinaryData,
    };
    const projected = {
      ...payload,
      context: { messages: [{ ...message, content: unsigned }, payload.context.messages[1]] },
    };
    expect(accounting().preflight(payload, { ...model, api: 'pi-messages' })).toBe(
      estimateReviewerTokens(projected),
    );
    const signedCounter = accounting();
    const unsignedCounter = accounting();
    expect(signedCounter.assistant(message)).toBe(
      unsignedCounter.assistant(assistant({ content: unsigned })),
    );
    expect(signedCounter.tokens).toBeGreaterThan(estimateReviewerTokens(ordinaryData));
  });

  it('leaves measured history unchanged until an accepted estimate is committed', () => {
    const counter = accounting();
    counter.preflight({ instructions: 'system', tools: [{ name: 'lookup' }] }, model);
    counter.assistant(assistant());
    const before = counter.tokens;
    const update = counter.toolResult('read', 'lookup', result('partial'.repeat(1000)));
    expect(update.tokens).toBeGreaterThan(before);
    expect(counter.tokens).toBe(before);
    const final = counter.toolResult('read', 'lookup', result('complete'));
    expect(counter.tokens).toBe(before);
    expect(counter.commitToolResult(final)).toBe(final.tokens);
    expect(counter.tokens).toBe(final.tokens);
  });

  it('accepts the measured 26518-input boundary plus a 2493-byte result, not retained JSON bytes', () => {
    const counter = accounting();
    const history = result('Synthetic history. '.repeat(6500));
    counter.commitToolResult(counter.toolResult('history', 'lookup', history));
    const opaque = { type: 'reasoning', encrypted_content: 'r'.repeat(13552), summary: [] };
    const payload = {
      instructions: 'system',
      tools: [{ name: 'lookup' }],
      input: [history, opaque],
    };
    counter.preflight(payload, model);
    const reply = assistant({
      content: [
        { type: 'thinking', thinking: '', thinkingSignature: JSON.stringify(opaque) },
        { type: 'toolCall', name: 'lookup', id: 'last-page', arguments: { offset: 160 } },
      ],
    });
    counter.assistant(reply);
    expect(counter.tokens).toBeGreaterThanOrEqual(26538);
    const finalResult = result('t'.repeat(2493));
    const estimate = counter.toolResult('last-page', 'lookup', finalResult);
    const total = counter.commitToolResult(estimate);
    expect(total).toBe(estimate.tokens);
    expect(total).toBeLessThan(28000);
    expect(() => assertReviewerFits(getReviewerBudget(model), total, 'last page')).not.toThrow();
    const next = {
      ...payload,
      input: [
        ...payload.input,
        opaque,
        {
          type: 'function_call',
          name: 'lookup',
          call_id: 'last-page',
          arguments: '{"offset":160}',
        },
        {
          type: 'function_call_output',
          call_id: 'last-page',
          output: finalResult.content[0]!.text,
        },
      ],
    };
    expect(Buffer.byteLength(JSON.stringify(next))).toBeGreaterThan(130400);
    expect(counter.preflight(next, model)).toBeLessThan(28000);
  });

  it('counts cached input once and reasoning as part of output, without adding schema overhead twice', () => {
    const counter = accounting();
    counter.preflight({ instructions: 's'.repeat(20000), tools: 'schema'.repeat(2000) }, model);
    const reply = assistant({ content: [] });
    expect(counter.assistant(reply)).toBe(26539); // SDK usage total plus empty-content envelope.
    expect(estimateReviewerOutput(reply)).toBe(20);
    expect(counter.tokens).toBeLessThan(26518 + 20 + 10);
    const written = accounting();
    written.preflight({}, model);
    expect(
      written.assistant(
        assistant({
          content: [],
          usage: {
            ...reply.usage,
            input: 100,
            cacheRead: 200,
            cacheWrite: 300,
            output: 40,
            reasoning: 35,
            totalTokens: 999999,
          },
        }),
      ),
    ).toBe(641);
  });

  it.each(['missing', 'zero', 'error', 'aborted', 'stale-model', 'stale-api', 'no-request'])(
    'retains the prior anchor and every trailing result with %s usage',
    (kind) => {
      const counter = accounting();
      counter.preflight({}, model);
      counter.assistant(assistant());
      counter.commitToolResult(counter.toolResult('one', 'lookup', result('a'.repeat(4000))));
      const before = counter.commitToolResult(
        counter.toolResult('two', 'lookup', result('b'.repeat(4000))),
      );
      if (kind !== 'no-request') counter.preflight({ input: 'history'.repeat(2000) }, model);
      const reply = assistant({ content: [{ type: 'text', text: 'tail'.repeat(1000) }] });
      if (kind === 'missing') delete (reply as Partial<AssistantMessage>).usage;
      if (kind === 'zero')
        reply.usage = { ...reply.usage, input: 0, cacheRead: 0, output: 0, totalTokens: 0 };
      if (kind === 'error' || kind === 'aborted') reply.stopReason = kind;
      if (kind === 'stale-model') reply.model = 'old-model';
      if (kind === 'stale-api') reply.api = 'openai-completions';
      expect(counter.assistant(reply)).toBeGreaterThanOrEqual(before + estimateTokens(reply));
      expect(
        counter.commitToolResult(counter.toolResult('three', 'lookup', result('c'.repeat(4000)))),
      ).toBeGreaterThan(before + 2000);
    },
  );

  it.each([false, true])(
    'uses only a shorter outgoing payload after measured history (model switch: %s)',
    (switchModel) => {
      const counter = accounting();
      const history = result('h'.repeat(80000));
      counter.commitToolResult(counter.toolResult('history', 'lookup', history));
      counter.preflight({ input: [history] }, model);
      counter.assistant(assistant());
      const outgoingModel = {
        ...model,
        id: switchModel ? 'different' : model.id,
        contextWindow: 8192,
        maxTokens: 1024,
      };
      const replacement = { input: [{ role: 'user', content: 'tiny' }] };
      const tokens = counter.preflight(replacement, outgoingModel);
      expect(() =>
        assertReviewerFits(getReviewerBudget(outgoingModel), tokens, 'post-hook'),
      ).not.toThrow();
      expect(tokens).toBe(estimateReviewerTokens(replacement));
    },
  );

  it('retains measured history when unmodified payloads contain undefined optional fields', () => {
    const counter = accounting();
    const payload = { input: [result('h'.repeat(200000))], optional: undefined };
    counter.preflight(payload, model);
    const reply = assistant();
    counter.assistant(reply);
    const next = { ...payload, input: [...payload.input, reply.content] };
    expect(estimateReviewerTokens(next)).toBeGreaterThan(50000);
    expect(counter.preflight(next, model)).toBeLessThan(28000);
  });

  it('drops the anchor when a hook keeps old input but omits the trailing reply and tool results', () => {
    const counter = accounting();
    const payload = { input: [{ role: 'user', content: 'history' }] };
    counter.preflight(payload, model);
    const reply = assistant();
    counter.assistant(reply);
    const tail = result('tail'.repeat(1000));
    counter.commitToolResult(counter.toolResult('tail', 'lookup', tail));
    const beforeHook = { input: [...payload.input, reply.content, tail] };
    expect(counter.preflight(payload, model, beforeHook)).toBe(estimateReviewerTokens(payload));
    // Missing usage must fall back to this request, not resurrect removed history.
    const unmeasured = assistant({ usage: { ...reply.usage, input: 0, cacheRead: 0, output: 0 } });
    expect(counter.assistant(unmeasured)).toBeLessThan(1000);
  });

  it('budgets complete post-hook additions after an anchor and keeps genuine oversized input guarded', () => {
    const counter = accounting();
    const payload = { input: 'small', tools: 'schema' };
    counter.preflight(payload, model);
    counter.assistant(assistant());
    const tokens = counter.preflight({ ...payload, developer: 'x'.repeat(600000) }, model);
    expect(() => assertReviewerFits(getReviewerBudget(model), tokens, 'post-hook')).toThrow(
      ReviewerBudgetError,
    );
  });

  it('estimates the opening instructions and schemas and invalidates usage on model change', () => {
    const counter = new ReviewerTokenAccounting(
      model,
      's'.repeat(4000),
      'i'.repeat(4000),
      'schema'.repeat(4000),
    );
    expect(counter.tokens).toBeGreaterThanOrEqual(8000);
    const small = { ...model, contextWindow: 8192, maxTokens: 2048 };
    expect(() => assertReviewerFits(getReviewerBudget(small), counter.tokens, 'opening')).toThrow(
      ReviewerBudgetError,
    );
    counter.preflight({ input: 'short' }, model);
    counter.assistant(assistant());
    const changed = { ...model, id: 'different', maxTokens: 1024 };
    const tokens = counter.preflight({ input: 'new tokenizer'.repeat(2000) }, changed);
    expect(tokens).toBe(estimateReviewerTokens({ input: 'new tokenizer'.repeat(2000) }));
  });

  it('rejects real oversized output, including reported reasoning, but not opaque signatures', () => {
    expect(
      estimateReviewerOutput(
        assistant({
          content: [{ type: 'thinking', thinking: '', thinkingSignature: 'opaque'.repeat(100000) }],
        }),
      ),
    ).toBe(20);
    expect(
      estimateReviewerOutput(assistant({ content: [{ type: 'text', text: 'x'.repeat(8000) }] })),
    ).toBe(2000);
    expect(
      estimateReviewerOutput(
        assistant({ usage: { ...assistant().usage, output: 2000, reasoning: 1900 } }),
      ),
    ).toBe(2000);
    const unicode = { text: '😀\\"\n'.repeat(1000) };
    expect(estimateReviewerTokens(unicode)).toBe(
      estimateTokens({ role: 'user', content: JSON.stringify(unicode), timestamp: 0 }),
    );
    // A similarly named key in ordinary data is still text, not replay metadata.
    expect(estimateReviewerTokens({ encrypted_content: 'x'.repeat(8000) })).toBeGreaterThan(2000);
  });
});
