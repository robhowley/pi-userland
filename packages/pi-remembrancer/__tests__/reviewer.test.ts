import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import type {
  CreateAgentSessionOptions,
  ResourceLoader,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  createAgentSession: vi.fn(),
  createExtensionRuntime: vi.fn(),
  inMemorySession: vi.fn(),
  inMemorySettings: vi.fn(),
}));

// Keep event delivery controlled, but use the originating installation's real
// classifier when exercising the host entry, just like the detached bootstrap.
vi.mock('@earendil-works/pi-ai', async (importOriginal) => {
  const entry = process.env['PI_REMEMBRANCER_TEST_PI_ENTRY'];
  if (!entry) return importOriginal();
  const resolved = realpathSync(entry);
  const { createJiti } = createRequire(resolved)('jiti');
  return import(createJiti(resolved).esmResolve('@earendil-works/pi-ai'));
});

vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const entry = process.env['PI_REMEMBRANCER_TEST_PI_ENTRY'];
  const resolved = entry && realpathSync(entry);
  const actual = resolved
    ? await import(
        createRequire(resolved)('jiti')
          .createJiti(resolved)
          .esmResolve('@earendil-works/pi-coding-agent')
      )
    : await importOriginal<typeof import('@earendil-works/pi-coding-agent')>();
  return {
    ...actual,
    createAgentSession: sdk.createAgentSession,
    createExtensionRuntime: sdk.createExtensionRuntime,
    SessionManager: { inMemory: sdk.inMemorySession },
    SettingsManager: { inMemory: sdk.inMemorySettings },
  };
});

import { CaptureRetryableError } from '../extensions/remembrancer/capture-jobs.js';
import { ReviewerTokenAccounting } from '../extensions/remembrancer/reviewer-budget.js';
import {
  estimateReviewerTokens,
  getReviewerBudget,
  ReviewerBudgetError,
  runReviewer,
  buildOpeningPrompt,
} from '../extensions/remembrancer/reviewer.js';
import { readProposals, type ProposalReadArgs } from '../extensions/remembrancer/proposal-read.js';
import { CaptureReview } from '../extensions/remembrancer/capture-review.js';
import type { CheckpointStore } from '../extensions/remembrancer/checkpoints.js';
import type { PreparedReview } from '../extensions/remembrancer/evidence.js';
import type { Proposal } from '../extensions/remembrancer/proposals.js';

const cwd = '/workspace/project';
const model = {
  provider: 'test-provider',
  id: 'test-model',
  contextWindow: 4_000_000,
  maxTokens: 1024,
} as NonNullable<CreateAgentSessionOptions['model']>;
const sessionId = 'saved-session-123';
const sessionManager = { kind: 'in-memory-session-manager' };
const settingsManager = { kind: 'in-memory-settings-manager' };
const extensionRuntime = { kind: 'empty-extension-runtime' };

type MockSession = {
  agent: { onPayload?: (payload: unknown, requestModel: typeof model) => Promise<unknown> };
  prompt: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
};

let session: MockSession;

function makeTool(name: string, overrides: Record<string, unknown> = {}): ToolDefinition {
  return {
    name,
    label: name,
    description: 'Caller-owned restricted reviewer tool',
    parameters: {} as ToolDefinition['parameters'],
    execute: vi.fn(),
    ...overrides,
  } as ToolDefinition;
}

function input(overrides: Partial<Parameters<typeof runReviewer>[0]> = {}) {
  return {
    cwd,
    model,
    sessionId,
    instruction: buildOpeningPrompt(
      '/package/skills/remembrancer/SKILL.md',
      '/private/review.jsonl',
    ),
    tools: [makeTool('remembrancer_read_evidence'), makeTool('remembrancer_submit')],
    ...overrides,
  };
}

describe('runReviewer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    session = {
      agent: {},
      prompt: vi.fn(async () => {
        session.subscribe.mock.calls[0]![0]({
          type: 'message_end',
          message: {
            role: 'assistant',
            stopReason: 'toolUse',
            content: [
              { type: 'toolCall', name: 'remembrancer_submit', id: 'submit', arguments: {} },
            ],
          },
        });
      }),
      abort: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
      subscribe: vi.fn().mockReturnValue(vi.fn()),
    };
    sdk.createAgentSession.mockResolvedValue({ session });
    sdk.createExtensionRuntime.mockReturnValue(extensionRuntime);
    sdk.inMemorySession.mockReturnValue(sessionManager);
    sdk.inMemorySettings.mockReturnValue(settingsManager);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('runs a fresh SDK session with only caller tools and the outgoing session instructions', async () => {
    const tools = [makeTool('remembrancer_read_evidence'), makeTool('remembrancer_submit')];
    await expect(runReviewer(input({ tools }))).resolves.toBeUndefined();

    expect(sdk.inMemorySession).toHaveBeenCalledOnce();
    expect(sdk.inMemorySession).toHaveBeenCalledWith(cwd);
    expect(sdk.inMemorySettings).toHaveBeenCalledOnce();
    expect(sdk.inMemorySettings).toHaveBeenCalledWith({
      compaction: { enabled: false },
      retry: { enabled: false, provider: { maxRetries: 0 } },
    });

    const options = sdk.createAgentSession.mock.calls[0]?.[0] as CreateAgentSessionOptions;
    expect(options).toMatchObject({
      cwd,
      model,
      sessionManager,
      settingsManager,
      noTools: 'all',
      tools: ['remembrancer_read_evidence', 'remembrancer_submit'],
    });
    expect(options.customTools?.map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name));
    expect(options).not.toHaveProperty('modelRuntime');
    expect(options).not.toHaveProperty('agentDir');

    const resourceLoader = options.resourceLoader as ResourceLoader;
    expect(resourceLoader.getExtensions()).toEqual({
      extensions: [],
      errors: [],
      runtime: extensionRuntime,
    });
    expect(sdk.createExtensionRuntime).toHaveBeenCalledOnce();
    expect(resourceLoader.getSkills()).toEqual({ skills: [], diagnostics: [] });
    expect(resourceLoader.getPrompts()).toEqual({ prompts: [], diagnostics: [] });
    expect(resourceLoader.getThemes()).toEqual({ themes: [], diagnostics: [] });
    expect(resourceLoader.getAgentsFiles()).toEqual({ agentsFiles: [] });
    expect(resourceLoader.getAppendSystemPrompt()).toEqual([]);
    expect(resourceLoader.getAppendSystemPromptSources()).toEqual([]);
    expect(resourceLoader.getSystemPrompt()).toContain('historical evidence');

    expect(session.prompt).toHaveBeenCalledOnce();
    const prompt = session.prompt.mock.calls[0]?.[0] as string;
    expect(prompt).toBe(input().instruction);
    expect(prompt).toContain('SKILL.md` first');
    expect(prompt).toContain('review.jsonl` in order');
    expect(prompt).toContain('once and with no other tool calls in that batch');
    expect(prompt).toContain('Do not write tasks');
    expect(prompt.length).toBeLessThan(650);
    expect(prompt).not.toContain(sessionId);
    expect(prompt).not.toContain(cwd);
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('uses originating settings, agent directory, supplied model and thinking without model lookup or resource discovery', async () => {
    const originating = { applyOverrides: vi.fn() } as unknown as NonNullable<
      Parameters<typeof runReviewer>[0]['settingsManager']
    >;
    await runReviewer(
      input({
        agentDir: '/private/origin-agent',
        thinkingLevel: 'high',
        settingsManager: originating,
      }),
    );
    expect(sdk.inMemorySettings).not.toHaveBeenCalled();
    expect(originating.applyOverrides).toHaveBeenCalledWith({
      compaction: { enabled: false },
      retry: { enabled: false, provider: { maxRetries: 0 } },
    });
    expect(sdk.createAgentSession.mock.calls[0]![0]).toMatchObject({
      model,
      agentDir: '/private/origin-agent',
      thinkingLevel: 'high',
      settingsManager: originating,
    });
  });

  it.each(['error', 'aborted', 'length'])(
    'rejects resolved prompts with assistant %s outcomes',
    async (stopReason) => {
      session.prompt.mockImplementation(async () => {
        const listener = session.subscribe.mock.calls[0]![0];
        listener({
          type: 'message_end',
          message: { role: 'assistant', stopReason, errorMessage: 'context overflow', content: [] },
        });
      });
      await expect(runReviewer(input())).rejects.toThrow('context overflow');
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { stopReason: 'error', errorMessage: '503 service unavailable', retryable: true },
    { stopReason: 'error', errorMessage: '429 too many requests', retryable: true },
    { stopReason: 'error', errorMessage: 'Provider overloaded', retryable: true },
    { stopReason: 'error', errorMessage: 'Connection error: socket hang up', retryable: true },
    { stopReason: 'error', errorMessage: 'Request timed out', retryable: true },
    {
      stopReason: 'error',
      errorMessage: 'Throttling error: Too many tokens, please retry your request',
      retryable: true,
    },
    {
      stopReason: 'error',
      errorMessage: 'Service unavailable: prompt is too long',
      retryable: false,
    },
    ...['400', '401', '402', '403', '404', '413', '422'].flatMap((code) =>
      ['', 'Provider returned error: ', 'The upstream provider returned an error: '].flatMap(
        (prefix) => [
          {
            stopReason: 'error',
            errorMessage: `${prefix}429 rate_limit_error: limit ${code} requests/minute`,
            retryable: true,
          },
          {
            stopReason: 'error',
            errorMessage: `${prefix}${code} upstream failure; service temporarily unavailable`,
            retryable: false,
          },
        ],
      ),
    ),
    ...[
      'HTTP 400',
      'HTTP/1.1 401',
      'status: 402',
      'status code 403',
      'OpenAI API error (404)',
      'Azure OpenAI API error (413)',
      '429 {"error":{"code":422,"message":"Provider returned error"}}',
      '{"status":400}',
    ].map((reason) => ({
      stopReason: 'error',
      errorMessage: `${reason}: service temporarily unavailable`,
      retryable: false,
    })),
    ...[
      '500 internal server error',
      '502 bad gateway',
      '504 gateway timeout',
      '524 timeout',
      '429 rate_limit_error',
      '503 service unavailable',
      'Provider overloaded',
      'Connection error: socket hang up',
      'Request timed out',
      'fetch failed',
      'ECONNRESET: connection lost',
      'Stream ended before message_stop',
    ].flatMap((reason) =>
      ['Provider returned error', 'The upstream provider returned an error'].map((wrapper) => ({
        stopReason: 'error',
        errorMessage: `${wrapper}: ${reason}`,
        retryable: true,
      })),
    ),
    ...[
      'PermissionDenied',
      '402 Payment Required',
      'unsupported model',
      'output limit exceeded',
      'Unrecognized provider failure',
    ].flatMap((errorMessage) =>
      [errorMessage, `Provider returned error: ${errorMessage}`].map((errorMessage) => ({
        stopReason: 'error',
        errorMessage,
        retryable: false,
      })),
    ),
    ...[
      'Provider returned error: 500 prompt is too long',
      'Provider returned error: 503 response truncated',
      'Provider returned an error: prompt is too long; rate limit',
      'The upstream provider returned an error: unknown upstream failure',
    ].map((errorMessage) => ({ stopReason: 'error', errorMessage, retryable: false })),
    ...['Provider returned error', 'Provider returned an error'].flatMap((wrapper) =>
      [
        '',
        ': unknown upstream failure',
        ': PermissionDenied; The service is temporarily unavailable',
        ': 402 Payment Required; The service is temporarily unavailable',
        ...[
          'PermissionDenied',
          '402 Payment Required',
          'unsupported model',
          'model not found',
          'The requested model is not supported',
          'InvalidArgument',
          'Unauthenticated',
          'output limit exceeded',
          'invalid_request_error',
          'Configuration error: request timeout must be positive',
          'missing credentials',
          '401 AuthenticationError',
          '403 access denied',
          'prompt is too long',
          'prompt is too long; rate limit',
          'Input length 100 exceeds maximum allowed input length of 10 tokens; too many requests',
          'response truncated',
          '429 insufficient_quota',
        ].map((reason) => `: ${reason}; 503 service is temporarily unavailable`),
      ].map((suffix) => ({
        stopReason: 'error',
        errorMessage: wrapper + suffix,
        retryable: false,
      })),
    ),
    {
      stopReason: 'error',
      errorMessage: '500 provider error: prompt is too long',
      retryable: false,
    },
    {
      stopReason: 'error',
      errorMessage: 'Provider returned error: 401 invalid_api_key',
      retryable: false,
    },
    {
      stopReason: 'error',
      errorMessage: 'Provider returned error: authentication failed',
      retryable: false,
    },
    {
      stopReason: 'error',
      errorMessage: 'Provider returned error: invalid_request_error',
      retryable: false,
    },
    {
      stopReason: 'error',
      errorMessage: 'Provider returned error: missing credentials',
      retryable: false,
    },
    {
      stopReason: 'error',
      errorMessage: 'Configuration error: request timeout must be positive',
      retryable: false,
    },
    { stopReason: 'error', errorMessage: '429 insufficient_quota', retryable: false },
    {
      stopReason: 'error',
      errorMessage: 'Server error: response truncated',
      retryable: false,
    },
    { stopReason: 'length', errorMessage: '503 service unavailable', retryable: false },
    { stopReason: 'aborted', errorMessage: '503 service unavailable', retryable: false },
    { stopReason: 'error', errorMessage: 'Unrecognized provider failure', retryable: false },
    { stopReason: 'error', errorMessage: undefined, retryable: false },
  ])(
    'classifies $stopReason ($errorMessage), retryable=$retryable',
    async ({ stopReason, errorMessage, retryable }) => {
      session.prompt.mockImplementation(async () => {
        session.subscribe.mock.calls[0]![0]({
          type: 'message_end',
          message: { role: 'assistant', stopReason, errorMessage, content: [] },
        });
      });
      const failure = await runReviewer(input()).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe(errorMessage || 'Reviewer error');
      if (retryable) expect(failure).toBeInstanceOf(CaptureRetryableError);
      else expect((failure as Error).constructor).toBe(Error);
      expect(session.prompt).toHaveBeenCalledOnce();
      expect(sdk.createAgentSession).toHaveBeenCalledOnce();
      expect(session.abort).toHaveBeenCalledOnce();
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it.each(['model', 'tool', 'submission'])(
    'preserves the initial %s failure when cancellation emits an aborted message',
    async (failure) => {
      session.abort.mockImplementation(async () => {
        await Promise.resolve();
        session.subscribe.mock.calls[0]![0]({
          type: 'message_end',
          message: {
            role: 'assistant',
            stopReason: 'aborted',
            errorMessage: 'This operation was aborted',
            content: [],
          },
        });
      });
      session.prompt.mockImplementation(async () => {
        const listener = session.subscribe.mock.calls[0]![0];
        if (failure === 'tool') {
          listener({
            type: 'tool_execution_end',
            toolName: 'remembrancer_tasks',
            isError: true,
            result: { content: [{ type: 'text', text: 'Expected full task UUID' }], details: {} },
          });
        } else {
          listener({
            type: 'message_end',
            message: {
              role: 'assistant',
              stopReason: failure === 'model' ? 'error' : 'toolUse',
              errorMessage: failure === 'model' ? 'provider unavailable' : undefined,
              content:
                failure === 'model'
                  ? []
                  : [
                      { type: 'toolCall', name: 'remembrancer_read_evidence', arguments: {} },
                      { type: 'toolCall', name: 'remembrancer_submit', arguments: {} },
                    ],
            },
          });
        }
      });
      const expected = {
        model: 'provider unavailable',
        tool: 'Expected full task UUID',
        submission: 'Submission must be alone in its tool batch',
      }[failure]!;
      await expect(runReviewer(input())).rejects.toThrow(expected);
      expect(session.abort).toHaveBeenCalledOnce();
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { retryable: false, promptFails: false },
    { retryable: true, promptFails: false },
    { retryable: false, promptFails: true },
    { retryable: true, promptFails: true },
  ])(
    'preserves the original tool error (retryable=$retryable, prompt failure=$promptFails)',
    async ({ retryable, promptFails }) => {
      const failure = retryable
        ? new CaptureRetryableError('Task lookup failed')
        : new Error('Task lookup failed');
      const tool = makeTool('remembrancer_tasks', { execute: vi.fn().mockRejectedValue(failure) });
      session.prompt.mockImplementation(async () => {
        const options = sdk.createAgentSession.mock.calls[0]![0] as CreateAgentSessionOptions;
        await expect(
          options.customTools![0]!.execute(
            'id',
            {},
            undefined,
            undefined,
            {} as Parameters<ToolDefinition['execute']>[4],
          ),
        ).rejects.toBe(failure);
        session.subscribe.mock.calls[0]![0]({
          type: 'tool_execution_end',
          toolName: tool.name,
          isError: true,
          result: { content: [{ type: 'text', text: failure.message }], details: {} },
        });
        if (promptFails) throw new Error('Prompt stopped after tool failure');
      });
      const reviewerInput = input({ tools: [tool] });
      await expect(runReviewer(reviewerInput)).rejects.toBe(failure);
      expect(session.abort).toHaveBeenCalledOnce();
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it.each(
    (['detail', 'evidence'] as const).flatMap((action) =>
      (['stale', 'missing'] as const).flatMap((change) =>
        (['first', 'next'] as const).map((when) => ({ action, change, when })),
      ),
    ),
  )(
    'propagates actual $action $change $when callback failure without in-review retries',
    async ({ action, change, when }) => {
      const proposal: Proposal = {
        id: 'saved',
        revision: 1,
        state: 'pending',
        change: { operation: 'add', fields: { description: 'Send comparison' }, annotations: [] },
        expected: null,
        question: null,
        draft: null,
        explanation: '😀\\"\\n'.repeat(30_000),
        claim: null,
        result: null,
        createdAt: '2026-11-01',
        updatedAt: '2026-11-01',
        sources: [
          {
            file: '/disposable/source.jsonl',
            sessionId: 'session',
            branchId: 'branch',
            entryId: 'entry',
            editId: null,
            offset: 13,
            quote: '😀\\"\\n'.repeat(30_000),
            role: 'user',
            timestamp: '2026-11-01',
            locator: 'session/branch/entry',
          },
        ],
      };
      let exists = true;
      const db = {
        proposals: () => [proposal, { ...proposal, id: 'second' }],
        proposal: () => (exists ? proposal : undefined),
      } as unknown as CheckpointStore;
      const prepared = {
        evidence: [],
        snapshots: [],
        tips: [],
        incomplete: false,
        warnings: [],
        successfulSources: [],
        sourceDefaults: [],
        checkpoints: [],
      } as unknown as PreparedReview;
      const review = new CaptureReview(prepared, () => {});
      const completion = vi.spyOn(review, 'completion');
      let failure: unknown;
      session.prompt.mockImplementation(async () => {
        const options = sdk.createAgentSession.mock.calls[0]![0] as CreateAgentSessionOptions;
        const call = async (name: string, args: object) => {
          const tool = options.customTools!.find((tool) => tool.name === name)!;
          return tool.execute(
            'id',
            args,
            undefined,
            undefined,
            {} as Parameters<ToolDefinition['execute']>[4],
          );
        };
        const read = async (args: object) => {
          const result = await call('remembrancer_proposals', args);
          const block = result.content[0]!;
          if (block.type !== 'text') throw new Error('Expected JSON');
          expect(Buffer.byteLength(block.text)).toBeLessThanOrEqual(51_200);
          return JSON.parse(block.text);
        };
        expect((await read({})).proposals).toHaveLength(2);
        await call('remembrancer_read_evidence', {});
        let request = { action, id: 'saved', revision: 1 };
        if (when === 'next') {
          const first = await read(request);
          expect(first.next).not.toBeNull();
          request = first.next;
          let restored = '';
          for (let page = first; page; page = page.next ? await read(page.next) : null) {
            restored +=
              action === 'detail'
                ? page.json
                : page.entries.map((entry: { quote: string }) => entry.quote).join('');
          }
          if (action === 'detail')
            expect(JSON.parse(restored).explanation).toBe(proposal.explanation);
          else expect(restored).toBe(proposal.sources[0]!.quote);
        }
        if (change === 'stale') proposal.revision++;
        else exists = false;
        try {
          await read(request);
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(CaptureRetryableError);
        exists = false;
        // The SDK may catch tool errors and keep going. The reviewer still rejects
        // further calls and never stages a submission or refreshes within this run.
        await expect(call('remembrancer_submit', { proposals: [] })).rejects.toBe(failure);
      });
      const scoped = (name: string, execute: (args: object) => object) =>
        makeTool(name, {
          async execute(_id: string, args: object) {
            return {
              content: [{ type: 'text', text: JSON.stringify(execute(args)) }],
              details: {},
            };
          },
        });
      const running = runReviewer({
        cwd,
        model,
        sessionId,
        instruction: input().instruction,
        tools: [
          scoped('remembrancer_proposals', (args) => readProposals(db, args as ProposalReadArgs)),
          scoped('remembrancer_read_evidence', () => review.page()),
          scoped('remembrancer_submit', () => review.completion([])),
        ],
      });
      await expect(running).rejects.toThrow(
        change === 'stale' ? /Stale proposal/ : /Missing proposal/,
      );
      await expect(running).rejects.toBe(failure);
      expect(completion).not.toHaveBeenCalled();
      expect(session.abort).toHaveBeenCalledOnce();
      expect(session.prompt).toHaveBeenCalledOnce();
      expect(sdk.createAgentSession).toHaveBeenCalledOnce();
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it('blocks every tool in a mixed submission batch before extraction or staging', async () => {
    const evidence = makeTool('remembrancer_read_evidence');
    const submit = makeTool('remembrancer_submit');
    session.prompt.mockImplementation(async () => {
      const listener = session.subscribe.mock.calls[0]![0];
      listener({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [
            { type: 'toolCall', name: evidence.name, arguments: {} },
            { type: 'toolCall', name: submit.name, arguments: {} },
          ],
        },
      });
      const options = sdk.createAgentSession.mock.calls[0]![0] as CreateAgentSessionOptions;
      for (const tool of options.customTools!) {
        await expect(
          tool.execute(
            'id',
            {},
            undefined,
            undefined,
            {} as Parameters<ToolDefinition['execute']>[4],
          ),
        ).rejects.toThrow('alone');
      }
    });
    await expect(runReviewer(input({ tools: [evidence, submit] }))).rejects.toThrow('alone');
    expect(evidence.execute).not.toHaveBeenCalled();
    expect(submit.execute).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('fails before SDK setup when there is no outgoing model', async () => {
    await expect(runReviewer(input({ model: undefined }))).rejects.toThrow(
      'Remembrancer reviewer requires the outgoing model',
    );

    expect(sdk.createAgentSession).not.toHaveBeenCalled();
    expect(sdk.inMemorySession).not.toHaveBeenCalled();
    expect(sdk.inMemorySettings).not.toHaveBeenCalled();
  });

  it('propagates SDK setup failures and removes its abort listener', async () => {
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const failure = new Error('SDK setup failed');
    sdk.createAgentSession.mockRejectedValue(failure);

    await expect(runReviewer(input({ signal: controller.signal }))).rejects.toBe(failure);
    controller.abort();

    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(session.prompt).not.toHaveBeenCalled();
    expect(session.abort).not.toHaveBeenCalled();
    expect(session.dispose).not.toHaveBeenCalled();
  });

  it('propagates prompt failures and disposes the session', async () => {
    const failure = new Error('review failed');
    session.prompt.mockRejectedValue(failure);

    await expect(runReviewer(input())).rejects.toBe(failure);

    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('handles cancellation during SDK setup without starting a prompt', async () => {
    const controller = new AbortController();
    const reason = new Error('cancel during setup');
    let finishSetup!: (result: { session: MockSession }) => void;
    sdk.createAgentSession.mockReturnValue(
      new Promise((resolve) => {
        finishSetup = resolve;
      }),
    );

    const running = runReviewer(input({ signal: controller.signal }));
    controller.abort(reason);
    finishSetup({ session });

    await expect(running).rejects.toBe(reason);
    expect(session.prompt).not.toHaveBeenCalled();
    expect(session.abort).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('aborts and awaits prompt and abort settlement before disposing', async () => {
    const controller = new AbortController();
    const reason = new Error('cancel review');
    let finishPrompt!: () => void;
    let finishAbort!: () => void;
    session.prompt.mockReturnValue(
      new Promise<void>((resolve) => {
        finishPrompt = resolve;
      }),
    );
    session.abort.mockReturnValue(
      new Promise<void>((resolve) => {
        finishAbort = resolve;
      }),
    );

    const running = runReviewer(input({ signal: controller.signal }));
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
    controller.abort(reason);
    expect(session.abort).toHaveBeenCalledOnce();

    let settled = false;
    void running.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    finishPrompt();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(session.dispose).not.toHaveBeenCalled();

    finishAbort();
    await expect(running).rejects.toBe(reason);
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('rejects pre-cancelled input without SDK setup', async () => {
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));
    await expect(runReviewer(input({ signal: controller.signal }))).rejects.toThrow(
      'already cancelled',
    );
    expect(sdk.createAgentSession).not.toHaveBeenCalled();
  });

  it.each(['resolve', 'reject', 'throw'])(
    'awaits cancellation that will %s before disposal',
    async (outcome) => {
      const controller = new AbortController();
      let finishPrompt!: () => void;
      let finishAbort!: () => void;
      session.prompt.mockReturnValue(
        new Promise<void>((resolve) => {
          finishPrompt = resolve;
        }),
      );
      const failure = new Error('abort failed');
      session.abort.mockImplementation(() => {
        if (outcome === 'throw') throw failure;
        return new Promise<void>((resolve, reject) => {
          finishAbort = () => (outcome === 'reject' ? reject(failure) : resolve());
        });
      });
      const running = runReviewer(input({ signal: controller.signal }));
      const rejected = expect(running).rejects.toThrow(
        outcome === 'resolve' ? 'timeout' : 'abort failed',
      );
      await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledOnce());
      controller.abort(new Error('timeout'));
      if (outcome !== 'throw') finishAbort();
      await Promise.resolve();
      expect(session.dispose).not.toHaveBeenCalled();
      finishPrompt();
      await rejected;
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it.each(['unsubscribe', 'dispose'])(
    'propagates %s cleanup failure and always disposes',
    async (phase) => {
      const failure = new Error('cleanup failed');
      if (phase === 'unsubscribe')
        session.subscribe.mockReturnValue(() => {
          throw failure;
        });
      else session.dispose.mockRejectedValue(failure);
      await expect(runReviewer(input())).rejects.toBe(failure);
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it('awaits disposal before returning normally', async () => {
    let finish!: () => void;
    session.dispose.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    let settled = false;
    const running = runReviewer(input()).then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(session.dispose).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    finish();
    await running;
    expect(settled).toBe(true);
  });

  it('keeps cancellation active through disposal and awaits abort cleanup', async () => {
    const controller = new AbortController();
    let finishDispose!: () => void;
    let finishAbort!: () => void;
    session.dispose.mockReturnValue(
      new Promise<void>((resolve) => {
        finishDispose = resolve;
      }),
    );
    session.abort.mockReturnValue(
      new Promise<void>((resolve) => {
        finishAbort = resolve;
      }),
    );
    let settled = false;
    const running = runReviewer(input({ signal: controller.signal })).finally(() => {
      settled = true;
    });
    const rejected = expect(running).rejects.toThrow('cleanup deadline');
    await vi.waitFor(() => expect(session.dispose).toHaveBeenCalledOnce());
    controller.abort(new Error('cleanup deadline'));
    expect(session.abort).toHaveBeenCalledOnce();
    finishDispose();
    await Promise.resolve();
    expect(settled).toBe(false);
    finishAbort();
    await rejected;
    expect(settled).toBe(true);
  });

  it('aborts on tool failure and rejects even when the prompt resolves', async () => {
    session.prompt.mockImplementation(async () => {
      session.subscribe.mock.calls[0]![0]({ type: 'tool_execution_end', isError: true });
    });
    await expect(runReviewer(input())).rejects.toThrow('Reviewer tool failed');
    expect(session.abort).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it.each([
    { contextWindow: 0, maxTokens: 100 },
    { contextWindow: Number.NaN, maxTokens: 100 },
    { contextWindow: 8192, maxTokens: 0 },
    { contextWindow: 8192, maxTokens: 8192 },
  ])('rejects unusable model budget $contextWindow/$maxTokens before setup', async (limits) => {
    await expect(runReviewer(input({ model: { ...model, ...limits } }))).rejects.toBeInstanceOf(
      ReviewerBudgetError,
    );
    expect(sdk.createAgentSession).not.toHaveBeenCalled();
  });

  it.each(['instruction', 'schema'])(
    'rejects an indivisible oversized %s before setup',
    async (kind) => {
      const small = { ...model, contextWindow: 8192 };
      await expect(
        runReviewer({
          ...input({
            model: small,
            tools:
              kind === 'schema'
                ? [
                    makeTool('lookup', {
                      parameters: {
                        examples: [{ type: 'thinking', thinkingSignature: 'x'.repeat(32_768) }],
                      },
                    }),
                  ]
                : [],
          }),
          instruction: kind === 'instruction' ? '😀'.repeat(16_000) : 'Read this piece',
        }),
      ).rejects.toBeInstanceOf(ReviewerBudgetError);
      expect(sdk.createAgentSession).not.toHaveBeenCalled();
    },
  );

  it('reserves the full model response ceiling, thinking and framing while estimating text with the SDK', () => {
    const budget = getReviewerBudget({ ...model, contextWindow: 8192, maxTokens: 2048 });
    expect(budget).toEqual({
      contextWindow: 8192,
      responseReserve: 2048,
      framingReserve: 1024,
      maxInputTokens: 5120,
    });
    const value = { text: '😀\\"\n' };
    expect(estimateReviewerTokens(value)).toBe(Math.ceil(JSON.stringify(value).length / 4));
    expect(estimateReviewerTokens(value)).toBeLessThan(Buffer.byteLength(JSON.stringify(value)));
  });

  it.each(['system', 'schema', 'assistant', 'tool', 'thinking'])(
    'checks full serialized provider %s before dispatch',
    async (kind) => {
      session.prompt.mockImplementation(async () => {
        const payload = {
          messages: [{ role: 'user', content: 'short evidence' }],
          [kind]: '😀'.repeat(16_000),
        };
        await session.agent.onPayload!(payload, { ...model, contextWindow: 8192 });
        throw new Error('must not dispatch');
      });
      await expect(
        runReviewer({ ...input(), instruction: 'Read one piece' }),
      ).rejects.toBeInstanceOf(ReviewerBudgetError);
      expect(session.abort).toHaveBeenCalledOnce();
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it('budgets the final payload after the SDK hook and uses the request model metadata', async () => {
    const original = vi.fn(async () => ({ expandedSystem: 'x'.repeat(32_768) }));
    session.agent.onPayload = original;
    session.prompt.mockImplementation(async () => {
      await session.agent.onPayload!({ tiny: true }, { ...model, contextWindow: 8192 });
    });
    await expect(runReviewer(input())).rejects.toBeInstanceOf(ReviewerBudgetError);
    expect(original).toHaveBeenCalledWith(
      { tiny: true },
      expect.objectContaining({ contextWindow: 8192 }),
    );
  });

  it.each(['replacement', 'mutation'])(
    'checks post-hook %s additions after measured usage, not stale session input',
    async (kind) => {
      const measuredModel = { ...model, contextWindow: 272000, maxTokens: 128000 };
      let turn = 0;
      const original = vi.fn(async (value: unknown) => {
        if (++turn === 1) return undefined;
        const payload = value as Record<string, unknown>;
        const additions = {
          developer: { type: 'thinking', thinkingSignature: 'x'.repeat(600000) },
        };
        if (kind === 'replacement') return { ...payload, ...additions };
        Object.assign(payload, additions);
        return undefined;
      });
      session.agent.onPayload = original;
      session.prompt.mockImplementation(async () => {
        await session.agent.onPayload!({ input: 'short' }, measuredModel);
        session.subscribe.mock.calls[0]![0]({
          type: 'message_end',
          message: {
            role: 'assistant',
            provider: model.provider,
            model: model.id,
            api: model.api,
            stopReason: 'toolUse',
            usage: { input: 100, cacheRead: 20, cacheWrite: 0, output: 20, totalTokens: 140 },
            content: [{ type: 'toolCall', name: 'lookup', id: 'lookup', arguments: {} }],
          },
        });
        await session.agent.onPayload!({ input: 'retained' }, measuredModel);
        throw new Error('must not dispatch');
      });
      await expect(runReviewer(input({ model: measuredModel }))).rejects.toThrow(
        /^Reviewer complete provider request exceeds context budget/,
      );
      expect(original).toHaveBeenCalledTimes(2);
      expect(session.abort).toHaveBeenCalledOnce();
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it.each(
    [false, true].flatMap((switchModel) =>
      ['replacement', 'mutation', 'removal', 'tail-removal'].map((kind) => ({ switchModel, kind })),
    ),
  )(
    'accepts shorter post-hook $kind input (model switch: $switchModel)',
    async ({ switchModel, kind }) => {
      const preflight = vi.spyOn(ReviewerTokenAccounting.prototype, 'preflight');
      const measuredModel = { ...model, contextWindow: 272000, maxTokens: 128000 };
      const outgoingModel = {
        ...model,
        id: switchModel ? 'different' : model.id,
        contextWindow: 8192,
      };
      const history = { role: 'user', content: 'h'.repeat(kind === 'tail-removal' ? 4000 : 40000) };
      const shortInput = kind === 'tail-removal' ? [history] : [{ role: 'user', content: 'tiny' }];
      let turn = 0;
      session.agent.onPayload = vi.fn(async (value: unknown) => {
        if (++turn === 1) return undefined;
        const payload = value as Record<string, unknown>;
        if (kind === 'replacement') return { input: shortInput };
        if (kind === 'mutation' || kind === 'tail-removal') payload['input'] = shortInput;
        else delete payload['input'];
        return undefined;
      });
      session.prompt.mockImplementation(async () => {
        await session.agent.onPayload!({ input: [history] }, measuredModel);
        const emit = session.subscribe.mock.calls[0]![0];
        const reply = {
          role: 'assistant',
          provider: model.provider,
          model: model.id,
          api: model.api,
          stopReason: 'toolUse',
          usage: { input: 25000, cacheRead: 0, cacheWrite: 0, output: 20, totalTokens: 25020 },
          content: [{ type: 'toolCall', name: 'lookup', id: 'lookup', arguments: {} }],
        };
        emit({ type: 'message_end', message: reply });
        await session.agent.onPayload!({ input: [history, reply.content] }, outgoingModel);
        emit({
          type: 'message_end',
          message: {
            role: 'assistant',
            stopReason: 'toolUse',
            content: [
              { type: 'toolCall', name: 'remembrancer_submit', id: 'submit', arguments: {} },
            ],
          },
        });
      });
      await expect(
        runReviewer(input({ model: measuredModel, instruction: history.content })),
      ).resolves.toBeUndefined();
      expect(preflight).toHaveBeenCalledTimes(2);
      expect(preflight.mock.results[1]!.value).toBe(
        estimateReviewerTokens(kind === 'removal' ? {} : { input: shortInput }),
      );
      expect(session.abort).not.toHaveBeenCalled();
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it('checks output against the dispatched request model, not the opening model', async () => {
    session.prompt.mockImplementation(async () => {
      await session.agent.onPayload!({ input: 'short' }, { ...model, maxTokens: 512 });
      session.subscribe.mock.calls[0]![0]({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'text', text: 'x'.repeat(2500) }],
        },
      });
    });
    await expect(runReviewer(input())).rejects.toThrow('reply exceeds output allowance');
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it.each(['final', 'streamed', 'caught-streamed'])(
    'rejects an oversized %s tool result instead of truncating evidence',
    async (kind) => {
      const commit = vi.spyOn(ReviewerTokenAccounting.prototype, 'commitToolResult');
      const acceptToolResult = vi.fn();
      const large = { content: [{ type: 'text', text: '😀'.repeat(16_000) }], details: {} };
      const update = vi.fn();
      const tool = makeTool('lookup', {
        execute: vi.fn(async (_id, _params, _signal, onUpdate) => {
          if (kind === 'streamed') onUpdate(large);
          if (kind === 'caught-streamed') {
            try {
              onUpdate(large);
            } catch {
              return { content: [{ type: 'text', text: 'small replacement' }], details: {} };
            }
          }
          return large;
        }),
      });
      session.prompt.mockImplementation(async () => {
        const options = sdk.createAgentSession.mock.calls[0]![0] as CreateAgentSessionOptions;
        await options.customTools![0]!.execute(
          'lookup-id',
          {},
          undefined,
          update,
          {} as Parameters<ToolDefinition['execute']>[4],
        );
      });
      await expect(
        runReviewer({
          ...input({ model: { ...model, contextWindow: 8192 }, tools: [tool], acceptToolResult }),
          instruction: 'Lookup this piece',
        }),
      ).rejects.toBeInstanceOf(ReviewerBudgetError);
      expect(update).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      expect(acceptToolResult).not.toHaveBeenCalled();
      expect(session.abort).toHaveBeenCalledOnce();
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it.each(['error', 'nontext', 'oversized', 'cancelled'])(
    'never commits or acknowledges a rejected %s read',
    async (kind) => {
      const commit = vi.spyOn(ReviewerTokenAccounting.prototype, 'commitToolResult');
      const acceptToolResult = vi.fn();
      const controller = new AbortController();
      const result =
        kind === 'nontext'
          ? { content: [{ type: 'image', data: 'fixture', mimeType: 'image/png' }], details: {} }
          : {
              content: [
                { type: 'text', text: kind === 'oversized' ? 'x'.repeat(32_768) : 'complete text' },
              ],
              details: {},
              ...(kind === 'error' ? { isError: true } : {}),
            };
      const tool = makeTool('lookup', {
        execute: vi.fn(async () => {
          if (kind === 'cancelled') controller.abort(new Error('read cancelled'));
          return result;
        }),
      });
      session.prompt.mockImplementation(async () => {
        const options = sdk.createAgentSession.mock.calls[0]![0] as CreateAgentSessionOptions;
        await options.customTools![0]!.execute(
          'read',
          {},
          undefined,
          undefined,
          {} as Parameters<ToolDefinition['execute']>[4],
        );
      });
      await expect(
        runReviewer(
          input({
            model: { ...model, contextWindow: 8192 },
            tools: [tool],
            signal: controller.signal,
            acceptToolResult,
          }),
        ),
      ).rejects.toThrow();
      expect(commit).not.toHaveBeenCalled();
      expect(acceptToolResult).not.toHaveBeenCalled();
      expect(session.dispose).toHaveBeenCalledOnce();
    },
  );

  it('estimates each update and final result once and commits only the accepted final result', async () => {
    const estimate = vi.spyOn(ReviewerTokenAccounting.prototype, 'toolResult');
    const commit = vi.spyOn(ReviewerTokenAccounting.prototype, 'commitToolResult');
    const acceptToolResult = vi.fn(() => {
      expect(commit).toHaveBeenCalledOnce();
    });
    const complete = {
      content: [{ type: 'text' as const, text: 'complete evidence' }],
      details: {},
    };
    const tool = makeTool('lookup', {
      execute: vi.fn(async (_id, _args, _signal, update) => {
        update({ content: [{ type: 'text', text: 'partial evidence' }], details: {} });
        expect(acceptToolResult).not.toHaveBeenCalled();
        expect(commit).not.toHaveBeenCalled();
        return complete;
      }),
    });
    session.prompt.mockImplementation(async () => {
      const options = sdk.createAgentSession.mock.calls[0]![0] as CreateAgentSessionOptions;
      await options.customTools![0]!.execute(
        'read',
        {},
        undefined,
        vi.fn(),
        {} as Parameters<ToolDefinition['execute']>[4],
      );
      session.subscribe.mock.calls[0]![0]({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', name: 'remembrancer_submit', arguments: {} }],
        },
      });
    });
    await runReviewer(input({ tools: [tool], acceptToolResult }));
    expect(acceptToolResult).toHaveBeenCalledOnce();
    expect(acceptToolResult).toHaveBeenCalledWith(complete);
    expect(estimate).toHaveBeenCalledTimes(2);
    expect(estimate).toHaveBeenLastCalledWith('read', 'lookup', complete);
    expect(commit).toHaveBeenCalledExactlyOnceWith(estimate.mock.results[1]!.value);
  });

  it('delivers the 2493-byte final task page after 26518 measured input tokens despite large replay JSON', async () => {
    const preflight = vi.spyOn(ReviewerTokenAccounting.prototype, 'preflight');
    const measuredModel = {
      ...model,
      api: 'openai-responses',
      contextWindow: 272000,
      maxTokens: 128000,
    };
    const payload = {
      instructions: 'Synthetic review',
      tools: [],
      input: [
        { role: 'user', content: '' },
        { type: 'reasoning', encrypted_content: 'r'.repeat(13552), summary: [] },
      ],
    };
    payload.input[0]!.content = 'h'.repeat(129161 - Buffer.byteLength(JSON.stringify(payload)));
    expect(Buffer.byteLength(JSON.stringify(payload))).toBe(129161);
    const complete = { content: [{ type: 'text' as const, text: 't'.repeat(2493) }], details: {} };
    const acceptToolResult = vi.fn();
    const tasks = makeTool('remembrancer_tasks', { execute: vi.fn(async () => complete) });
    session.prompt.mockImplementation(async () => {
      const listener = session.subscribe.mock.calls[0]![0];
      await session.agent.onPayload!(payload, measuredModel);
      const reply = {
        role: 'assistant',
        provider: model.provider,
        model: model.id,
        api: measuredModel.api,
        stopReason: 'toolUse',
        usage: {
          input: 1174,
          cacheRead: 25344,
          cacheWrite: 0,
          output: 20,
          reasoning: 0,
          totalTokens: 26538,
        },
        content: [
          { type: 'thinking', thinking: '', thinkingSignature: JSON.stringify(payload.input[1]) },
          { type: 'toolCall', name: tasks.name, id: 'last-page', arguments: { offset: 160 } },
        ],
      };
      listener({ type: 'message_end', message: reply });
      const options = sdk.createAgentSession.mock.calls[0]![0] as CreateAgentSessionOptions;
      const delivered = await options.customTools![0]!.execute(
        'last-page',
        { offset: 160 },
        undefined,
        undefined,
        {} as Parameters<ToolDefinition['execute']>[4],
      );
      expect(delivered).toBe(complete);
      const next = {
        ...payload,
        input: [
          ...payload.input,
          payload.input[1],
          {
            type: 'function_call',
            name: tasks.name,
            call_id: 'last-page',
            arguments: '{"offset":160}',
          },
          { type: 'function_call_output', call_id: 'last-page', output: complete.content[0]!.text },
        ],
      };
      expect(Buffer.byteLength(JSON.stringify(next))).toBeGreaterThan(130400);
      await session.agent.onPayload!(next, measuredModel);
      listener({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', name: 'remembrancer_submit', id: 'submit', arguments: {} }],
        },
      });
    });
    await expect(
      runReviewer(input({ model: measuredModel, tools: [tasks], acceptToolResult })),
    ).resolves.toBeUndefined();
    expect(acceptToolResult).toHaveBeenCalledExactlyOnceWith(complete);
    expect(preflight).toHaveBeenCalledTimes(2);
    expect(preflight.mock.results[1]!.value).toBeLessThan(28000);
    expect(session.abort).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('bounds accumulated tool history, including separate calls in one batch', async () => {
    const tool = makeTool('lookup', {
      execute: vi.fn(async () => ({
        content: [{ type: 'text', text: 'x'.repeat(8000) }],
        details: {},
      })),
    });
    let accepted = 0;
    session.prompt.mockImplementation(async () => {
      const options = sdk.createAgentSession.mock.calls[0]![0] as CreateAgentSessionOptions;
      for (let i = 0; i < 10; i++) {
        await options.customTools![0]!.execute(
          String(i),
          {},
          undefined,
          undefined,
          {} as Parameters<ToolDefinition['execute']>[4],
        );
        accepted++;
      }
    });
    await expect(
      runReviewer(input({ model: { ...model, contextWindow: 8192 }, tools: [tool] })),
    ).rejects.toBeInstanceOf(ReviewerBudgetError);
    expect(accepted).toBeGreaterThan(0);
    expect(accepted).toBeLessThan(4);
  });

  it('accepts complete tool results without terminating the continuing session', async () => {
    const acceptToolResult = vi.fn();
    const tool = makeTool('lookup', {
      execute: vi.fn(async () => ({
        content: [{ type: 'text', text: 'exact context' }],
        details: {},
      })),
    });
    session.prompt.mockImplementation(async () => {
      const listener = session.subscribe.mock.calls[0]![0];
      const options = sdk.createAgentSession.mock.calls[0]![0] as CreateAgentSessionOptions;
      for (let turn = 0; turn < 3; turn++) {
        listener({
          type: 'message_end',
          message: {
            role: 'assistant',
            stopReason: 'toolUse',
            content: [{ type: 'toolCall', name: 'lookup', id: String(turn), arguments: {} }],
          },
        });
        const result = await options.customTools![0]!.execute(
          String(turn),
          {},
          undefined,
          undefined,
          {} as Parameters<ToolDefinition['execute']>[4],
        );
        expect(result.terminate).not.toBe(true);
      }
      listener({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', name: 'remembrancer_submit', id: 'submit', arguments: {} }],
        },
      });
    });
    await runReviewer(input({ tools: [tool], acceptToolResult }));
    expect(acceptToolResult).toHaveBeenCalledTimes(3);
    expect(sdk.inMemorySession).toHaveBeenCalledOnce();
    expect(session.prompt).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it.each(['prose', 'lookup', 'empty'])('rejects a nonterminal %s response', async (kind) => {
    session.prompt.mockImplementation(async () => {
      session.subscribe.mock.calls[0]![0]({
        type: 'message_end',
        message: {
          role: 'assistant',
          stopReason: 'stop',
          content:
            kind === 'prose'
              ? [{ type: 'text', text: 'Finished reviewing.' }]
              : kind === 'lookup'
                ? [{ type: 'toolCall', name: 'lookup', arguments: {} }]
                : [],
        },
      });
    });
    await expect(runReviewer(input())).rejects.toThrow('did not submit a terminal result');
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('rejects measured over-budget history even when the reply contains opaque thinking signatures', async () => {
    const small = { ...model, contextWindow: 8192 };
    session.prompt.mockImplementation(async () => {
      await session.agent.onPayload!({ instruction: 'short' }, small);
      session.subscribe.mock.calls[0]![0]({
        type: 'message_end',
        message: {
          role: 'assistant',
          provider: model.provider,
          model: model.id,
          api: model.api,
          usage: { input: 7000, output: 20, cacheRead: 0, cacheWrite: 0 },
          stopReason: 'toolUse',
          content: [
            { type: 'thinking', thinking: 'small', thinkingSignature: 'x'.repeat(8192) },
            { type: 'toolCall', name: 'lookup', id: 'id', arguments: {} },
          ],
        },
      });
      const options = sdk.createAgentSession.mock.calls[0]![0] as CreateAgentSessionOptions;
      await expect(
        options.customTools![0]!.execute(
          'id',
          {},
          undefined,
          undefined,
          {} as Parameters<ToolDefinition['execute']>[4],
        ),
      ).rejects.toBeInstanceOf(ReviewerBudgetError);
    });
    const tool = makeTool('lookup');
    await expect(
      runReviewer(input({ model: { ...model, contextWindow: 8192 }, tools: [tool] })),
    ).rejects.toBeInstanceOf(ReviewerBudgetError);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(session.abort).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('rejects retained history over budget after accepting an earlier tool result', async () => {
    const small = { ...model, contextWindow: 8192 };
    const limit = getReviewerBudget(small).maxInputTokens;
    const payload = { evidence: 'x'.repeat(4 * (limit - 200)) };
    const usage = { input: 1234, output: 23, cacheRead: 40, cacheWrite: 0, totalTokens: 1297 };
    const earlier = {
      role: 'assistant',
      stopReason: 'toolUse',
      usage,
      content: [
        {
          type: 'toolCall',
          name: 'lookup',
          id: 'earlier',
          arguments: { query: 'exact earlier args' },
        },
      ],
    };
    const rejected = {
      role: 'assistant',
      stopReason: 'toolUse',
      usage: { ...usage, input: 2400 },
      content: [
        {
          type: 'toolCall',
          name: 'lookup',
          id: 'rejected',
          arguments: { query: 'triggering reply'.repeat(100) },
        },
      ],
    };
    const toolResult = { content: [{ type: 'text', text: 'earlier exact evidence' }], details: {} };
    const tool = makeTool('lookup', { execute: vi.fn(async () => toolResult) });
    session.prompt.mockImplementation(async () => {
      const listener = session.subscribe.mock.calls[0]![0];
      listener({ type: 'message_end', message: earlier });
      const options = sdk.createAgentSession.mock.calls[0]![0] as CreateAgentSessionOptions;
      await options.customTools![0]!.execute(
        'earlier',
        { query: 'exact earlier args' },
        undefined,
        undefined,
        {} as Parameters<ToolDefinition['execute']>[4],
      );
      await session.agent.onPayload!(payload, small);
      listener({ type: 'message_end', message: rejected });
    });
    await expect(runReviewer(input({ model: small, tools: [tool] }))).rejects.toThrow(
      /^Reviewer assistant and retained turn history exceeds context budget/,
    );
    expect(estimateReviewerTokens(rejected.content)).toBeLessThan(small.maxTokens);
    expect(session.abort).toHaveBeenCalledOnce();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('rejects a run with no assistant response', async () => {
    session.prompt.mockResolvedValue(undefined);
    await expect(runReviewer(input())).rejects.toThrow('did not submit a terminal result');
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it('rejects duplicate tools before SDK setup', async () => {
    await expect(
      runReviewer(input({ tools: [makeTool('duplicate'), makeTool('duplicate')] })),
    ).rejects.toThrow('Duplicate');
    expect(sdk.createAgentSession).not.toHaveBeenCalled();
  });

  it('does not keep an abort listener after successful completion', async () => {
    const controller = new AbortController();

    await runReviewer(input({ signal: controller.signal }));
    controller.abort();

    expect(session.abort).not.toHaveBeenCalled();
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it.each(['bash', 'write', 'codemode', 'tool_search', 'mcp__tasks'])(
    'rejects an escape tool named %s before SDK setup',
    async (name) => {
      await expect(runReviewer(input({ tools: [makeTool(name)] }))).rejects.toThrow(
        `Reviewer tool is not allowed: ${name}`,
      );
      expect(sdk.createAgentSession).not.toHaveBeenCalled();
    },
  );

  it('requires plain direct tools that cannot call other tools', async () => {
    await expect(runReviewer(input({ tools: [makeTool('review*')] }))).rejects.toThrow(
      'Invalid reviewer tool name',
    );
    await expect(
      runReviewer(input({ tools: [makeTool('review', { exposure: 'deferred' })] })),
    ).rejects.toThrow('Reviewer tool must use direct exposure');
    await expect(
      runReviewer(input({ tools: [makeTool('review', { reachesTools: () => 'all' })] })),
    ).rejects.toThrow('Reviewer tools cannot call other tools');
    expect(sdk.createAgentSession).not.toHaveBeenCalled();
  });
});
