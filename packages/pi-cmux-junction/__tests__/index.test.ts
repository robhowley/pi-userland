import { describe, expect, it, vi } from 'vitest';
import cmuxJunction from '../extensions/cmux-junction/index.js';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

describe('pi-cmux-junction', () => {
  it('registers the command and lifecycle hooks without requiring an event bus', () => {
    const registerCommand = vi.fn();
    const on = vi.fn();
    const pi = { registerCommand, on } as unknown as ExtensionAPI;

    cmuxJunction(pi);

    expect(registerCommand).toHaveBeenCalledTimes(1);
    expect(registerCommand).toHaveBeenCalledWith(
      'junction',
      expect.objectContaining({
        description: expect.any(String),
        getArgumentCompletions: expect.any(Function),
        handler: expect.any(Function),
      }),
    );
    const lifecycleEvents = on.mock.calls.map(([event]) => event as string);
    expect(lifecycleEvents).toEqual(
      expect.arrayContaining([
        'session_start',
        'input',
        'message_end',
        'agent_start',
        'turn_start',
        'tool_execution_start',
        'tool_execution_update',
        'tool_execution_end',
        'turn_end',
        'session_before_compact',
        'session_compact',
        'agent_settled',
        'session_shutdown',
      ]),
    );
    expect(lifecycleEvents).not.toContain('agent_end');
  });
});
