import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  calculateContextTokens,
  estimateTokens,
  type CreateAgentSessionOptions,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';

export interface ReviewerBudget {
  contextWindow: number;
  responseReserve: number;
  framingReserve: number;
  maxInputTokens: number;
}

export class ReviewerBudgetError extends Error {
  override name = 'ReviewerBudgetError';
}

/** SDK text estimate for schemas and provider envelopes, not a byte count. */
export function estimateReviewerTokens(value: unknown): number {
  const json = JSON.stringify(value);
  if (json === undefined) throw new ReviewerBudgetError('Reviewer input is not serializable');
  return estimateTokens({ role: 'user', content: json, timestamp: 0 });
}

type ReviewerModel = NonNullable<CreateAgentSessionOptions['model']>;
type ToolResult = Awaited<ReturnType<ToolDefinition['execute']>>;

/** Only direct SDK assistant blocks own replay signatures, never their arguments. */
function assistantContentForEstimate(content: unknown[]): unknown {
  return content.map((block) => {
    if (block === null || typeof block !== 'object' || !('type' in block)) return block;
    const copy: Record<string, unknown> = { ...block };
    if (block.type === 'thinking') delete copy['thinkingSignature'];
    if (block.type === 'text') delete copy['textSignature'];
    if (block.type === 'toolCall') delete copy['thoughtSignature'];
    return copy;
  });
}

/** Project only replay locations emitted by the SDK; keep the actual request intact. */
function requestForEstimate(request: unknown, api: ReviewerModel['api']): unknown {
  if (request === null || typeof request !== 'object') return request;
  const copy = { ...request } as Record<string, unknown>;
  if (
    (api === 'openai-responses' ||
      api === 'azure-openai-responses' ||
      api === 'openai-codex-responses') &&
    'input' in request &&
    Array.isArray(request.input)
  ) {
    // convertResponsesMessages replays reasoning items directly in input[].
    copy['input'] = request.input.map((item: unknown) => {
      if (
        item === null ||
        typeof item !== 'object' ||
        !('type' in item) ||
        item.type !== 'reasoning'
      )
        return item;
      const reasoning = { ...item } as Record<string, unknown>;
      delete reasoning['encrypted_content'];
      return reasoning;
    });
    return copy;
  }
  if (api === 'pi-messages' && 'context' in request) {
    const context = request.context;
    if (
      context !== null &&
      typeof context === 'object' &&
      'messages' in context &&
      Array.isArray(context.messages)
    ) {
      // pi-messages sends Context unchanged, including SDK assistant content.
      copy['context'] = {
        ...context,
        messages: context.messages.map((message: unknown) => {
          if (
            message === null ||
            typeof message !== 'object' ||
            !('role' in message) ||
            message.role !== 'assistant' ||
            !('content' in message) ||
            !Array.isArray(message.content)
          )
            return message;
          return { ...message, content: assistantContentForEstimate(message.content) };
        }),
      };
      return copy;
    }
  }
  return request;
}

interface ToolResultEstimate {
  tokens: number;
  textTokens: number;
  overhead: number;
}

/** A request may append history or add fields without discarding measured input. */
function retainsPayload(previous: unknown, next: unknown): boolean {
  if (Array.isArray(previous))
    return (
      Array.isArray(next) &&
      previous.length <= next.length &&
      previous.every((value, index) => retainsPayload(value, next[index]))
    );
  if (previous !== null && typeof previous === 'object')
    return (
      next !== null &&
      typeof next === 'object' &&
      Object.entries(previous).every(
        ([key, value]) =>
          Object.hasOwn(next, key) && retainsPayload(value, (next as Record<string, unknown>)[key]),
      )
    );
  return previous === next;
}

/**
 * Uses the public primitives behind Pi's getContextUsage: calculateContextTokens
 * for measured history and estimateTokens for trailing messages. The SDK's
 * estimateContextTokens is not exported from its package entry. getContextUsage
 * cannot include a tool result before delivery or a provider's post-hook payload.
 */
export class ReviewerTokenAccounting {
  private messageTokens: number;
  private contextTokens: number;
  private overhead: number;
  private measuredOverhead: number | undefined;
  private requestOverhead: number | undefined;
  private requestPayload: unknown;

  constructor(
    private model: ReviewerModel,
    system: string,
    instruction: string,
    tools: unknown,
  ) {
    this.messageTokens = estimateTokens({ role: 'user', content: instruction, timestamp: 0 });
    this.contextTokens = this.messageTokens;
    this.overhead = estimateReviewerTokens({ system, tools });
  }

  get tokens(): number {
    // A measured request already includes its instructions, schemas and framing.
    return this.contextTokens + Math.max(0, this.overhead - (this.measuredOverhead ?? 0));
  }

  preflight(payload: unknown, model: ReviewerModel, beforeHook: unknown = payload): number {
    // Snapshot actual JSON, since hooks can mutate and reuse their payload objects.
    const request = JSON.parse(JSON.stringify(payload)) as unknown;
    const payloadTokens = estimateReviewerTokens(requestForEstimate(request, model.api));
    if (
      model.provider !== this.model.provider ||
      model.id !== this.model.id ||
      model.api !== this.model.api ||
      this.requestPayload === undefined ||
      !retainsPayload(this.requestPayload, request) ||
      (beforeHook !== payload && !retainsPayload(beforeHook, request))
    ) {
      // Usage covers only retained input. Rebase on the outgoing request when
      // history is replaced, including tails omitted by the current hook.
      this.messageTokens = 0;
      this.contextTokens = 0;
      this.measuredOverhead = undefined;
    }
    this.model = model;
    this.requestPayload = request;
    // Compare the COMPLETE post-hook payload to the message-only SDK estimate.
    // This includes generated instructions, schemas, escaping and hook additions.
    this.overhead = Math.max(0, payloadTokens - this.messageTokens);
    this.requestOverhead = this.overhead;
    return this.tokens;
  }

  assistant(message: AssistantMessage): number {
    const textTokens = estimateTokens(message);
    const usage = message.usage;
    const validUsage =
      this.requestOverhead !== undefined &&
      message.provider === this.model.provider &&
      message.model === this.model.id &&
      message.api === this.model.api &&
      message.stopReason !== 'error' &&
      message.stopReason !== 'aborted' &&
      usage &&
      [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(
        (value) => Number.isFinite(value) && value >= 0,
      ) &&
      usage.input + usage.cacheRead + usage.cacheWrite > 0;
    if (validUsage) {
      // Cached input is counted once. Reasoning is already part of output.
      // Derive total from components rather than trusting a stale totalTokens.
      this.contextTokens = calculateContextTokens({ ...usage, totalTokens: 0 });
      this.measuredOverhead = this.requestOverhead;
    } else {
      // Missing/zero/error/stale usage must not replace the previous anchor.
      this.contextTokens += textTokens;
    }
    this.requestOverhead = undefined;
    this.messageTokens += textTokens;
    this.overhead += Math.max(
      0,
      estimateReviewerTokens(assistantContentForEstimate(message.content)) - textTokens,
    );
    return this.tokens;
  }

  toolResult(id: string, name: string, result: ToolResult): ToolResultEstimate {
    const message = {
      role: 'toolResult' as const,
      toolCallId: id,
      toolName: name,
      content: result.content,
      isError: false,
      timestamp: 0,
    };
    const textTokens = estimateTokens(message);
    const overhead = Math.max(0, estimateReviewerTokens(message) - textTokens);
    const tokens =
      this.contextTokens +
      textTokens +
      Math.max(0, this.overhead + overhead - (this.measuredOverhead ?? 0));
    return { tokens, textTokens, overhead };
  }

  commitToolResult({ textTokens, overhead }: ToolResultEstimate): number {
    this.messageTokens += textTokens;
    this.contextTokens += textTokens;
    this.overhead += overhead;
    return this.tokens;
  }
}

export function estimateReviewerOutput(message: AssistantMessage): number {
  // Check visible content even when a provider ignores its output ceiling or
  // returns zero/missing usage. Do not tokenize signatures or add reasoning twice.
  return Math.max(estimateTokens(message), message.usage?.output || 0);
}

export function getReviewerBudget(
  model: NonNullable<CreateAgentSessionOptions['model']>,
): ReviewerBudget {
  const { contextWindow, maxTokens } = model;
  if (
    !Number.isSafeInteger(contextWindow) ||
    contextWindow <= 0 ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens <= 0
  ) {
    throw new ReviewerBudgetError('Reviewer requires positive model contextWindow and maxTokens');
  }
  // Reserve the entire declared response ceiling, including thinking. Do not rely
  // on provider defaults or reduce the reserve to observed output usage.
  const responseReserve = maxTokens;
  // Leave additional room for provider framing and a small host handoff envelope.
  const framingReserve = Math.max(1024, Math.ceil(contextWindow * 0.05));
  const maxInputTokens = contextWindow - responseReserve - framingReserve;
  const budget = { contextWindow, responseReserve, framingReserve, maxInputTokens };
  assertReviewerFits(budget, 1, 'minimum framing and response reserve');
  return budget;
}

export function assertReviewerFits(budget: ReviewerBudget, tokens: number, label: string): void {
  if (tokens > budget.maxInputTokens) {
    throw new ReviewerBudgetError(
      `Reviewer ${label} exceeds context budget (${tokens} estimated input tokens, ` +
        `${budget.maxInputTokens} available after response/thinking and framing reserves). ` +
        'Split the input or hand off host-owned state to a fresh reviewer step.',
    );
  }
}
