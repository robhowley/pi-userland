import { describe, expect, it } from 'vitest';
import {
  createLifecycleState,
  deriveLifecycleSnapshot,
  LIFECYCLE_TIMINGS,
  LIFECYCLE_UI_WAIT_KINDS,
  reduceLifecycle,
  sanitizeToolName,
  sanitizeInputTitle,
  type LifecycleEvent,
  type LifecycleReducerState,
  type LifecycleSnapshot,
} from '../extensions/cmux-junction/activity.js';

const START = Date.parse('2026-08-18T12:00:00.000Z');

function freshState(): LifecycleReducerState {
  const initial = createLifecycleState({ runtimeId: 'runtime-1', now: START });
  return reduce(initial, { type: 'session_start', sessionId: 'session-1' }, START).state;
}

function reduce(
  state: LifecycleReducerState,
  event: LifecycleEvent,
  at: number,
): ReturnType<typeof reduceLifecycle> {
  return reduceLifecycle(state, { ...event, at }, at);
}

function snapshotAt(state: LifecycleReducerState, at: number): LifecycleSnapshot {
  return deriveLifecycleSnapshot(state, at);
}

describe('Junction lifecycle reducer', () => {
  it('derives the trusted idle/thinking/tool path', () => {
    const initial = createLifecycleState({ runtimeId: 'runtime-1', now: START });
    expect(snapshotAt(initial, START).state).toBe('unknown');

    let state = reduce(initial, { type: 'session_start', sessionId: 'session-1' }, START).state;
    expect(snapshotAt(state, START)).toMatchObject({
      state: 'idle',
      toolName: null,
    });

    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 1_000).state;
    expect(snapshotAt(state, START + 1_000).state).toBe('thinking');

    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read_file' },
      START + 2_000,
    ).state;
    expect(snapshotAt(state, START + 2_000)).toMatchObject({
      state: 'tool-running',
      toolName: 'read_file',
    });

    state = reduce(
      state,
      { type: 'tool_execution_end', toolCallId: 'tool-1' },
      START + 3_000,
    ).state;
    expect(snapshotAt(state, START + 3_000).state).toBe('thinking');

    state = reduce(state, { type: 'turn_end', turnIndex: 0 }, START + 4_000).state;
    expect(snapshotAt(state, START + 4_000).state).toBe('unknown');
    state = reduce(state, { type: 'agent_settled', isIdle: true }, START + 5_000).state;
    expect(snapshotAt(state, START + 5_000).state).toBe('idle');
  });

  it('applies compacting, error, wait, tool, thinking, idle precedence', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 1).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash' },
      START + 2,
    ).state;
    state = reduce(
      state,
      { type: 'ui_wait_start', waitId: 'wait-1', kind: 'confirm' },
      START + 3,
    ).state;
    expect(snapshotAt(state, START + 3).state).toBe('awaiting-input');

    state = reduce(state, { type: 'session_before_compact' }, START + 4).state;
    expect(snapshotAt(state, START + 4).state).toBe('compacting');

    state = reduce(
      state,
      { type: 'message_end', role: 'assistant', stopReason: 'aborted' },
      START + 5,
    ).state;
    expect(snapshotAt(state, START + 5).state).toBe('compacting');

    state = reduce(state, { type: 'session_compact' }, START + 6).state;
    expect(snapshotAt(state, START + 6).state).toBe('error');

    state = reduce(state, { type: 'turn_start', turnIndex: 1 }, START + 7).state;
    expect(snapshotAt(state, START + 7).state).toBe('awaiting-input');

    state = reduce(state, { type: 'ui_wait_end', waitId: 'wait-1' }, START + 8).state;
    expect(snapshotAt(state, START + 8).state).toBe('thinking');
  });

  it('keeps awaiting input above tools and tool running above thinking', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 1).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash' },
      START + 2,
    ).state;
    expect(snapshotAt(state, START + 2).state).toBe('tool-running');

    state = reduce(
      state,
      { type: 'ui_wait_start', waitId: 'wait-2', kind: 'input' },
      START + 3,
    ).state;
    expect(snapshotAt(state, START + 3).state).toBe('awaiting-input');

    state = reduce(state, { type: 'ui_wait_end', waitId: 'wait-2' }, START + 4).state;
    expect(snapshotAt(state, START + 4).state).toBe('tool-running');
  });

  it('tracks overlapping ordered tools and ignores unknown or ended ids', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 1).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read' },
      START + 2,
    ).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'bash-1', toolName: 'bash' },
      START + 3,
    ).state;
    expect(snapshotAt(state, START + 3).toolName).toBe('bash');

    let transition = reduce(
      state,
      { type: 'tool_execution_update', toolCallId: 'unknown', meaningful: true },
      START + 4,
    );
    expect(transition.accepted).toBe(false);
    expect(transition.state).toBe(state);

    state = reduce(state, { type: 'tool_execution_end', toolCallId: 'bash-1' }, START + 5).state;
    expect(snapshotAt(state, START + 5)).toMatchObject({
      state: 'tool-running',
      toolName: 'read',
    });

    state = reduce(state, { type: 'tool_execution_end', toolCallId: 'read-1' }, START + 6).state;
    expect(snapshotAt(state, START + 6).state).toBe('thinking');

    transition = reduce(
      state,
      { type: 'tool_execution_update', toolCallId: 'read-1', meaningful: true },
      START + 7,
    );
    expect(transition.accepted).toBe(false);
    expect(transition.state).toBe(state);
  });

  it('replaces an active tool id without duplicating it and keeps the newest order', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 1).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'a', toolName: 'read' },
      START + 2,
    ).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'b', toolName: 'bash' },
      START + 3,
    ).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'a', toolName: 'write' },
      START + 4,
    ).state;

    expect(state.activeTools.map((tool) => tool.toolCallId)).toEqual(['b', 'a']);
    expect(snapshotAt(state, START + 4).toolName).toBe('write');
  });

  it('accepts only meaningful known-tool updates and coalesces their publications', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash' },
      START + 1,
    ).state;

    let transition = reduce(
      state,
      { type: 'tool_execution_update', toolCallId: 'tool-1', meaningful: false },
      START + 2,
    );
    expect(transition.accepted).toBe(false);
    expect(transition.state.lastEventAt).toBe(START + 1);

    transition = reduce(
      state,
      { type: 'tool_execution_update', toolCallId: 'tool-1', meaningful: true },
      START + 3,
    );
    expect(transition.accepted).toBe(true);
    expect(transition.shouldPublish).toBe(true);
    state = transition.state;

    transition = reduce(
      state,
      { type: 'tool_execution_update', toolCallId: 'tool-1', meaningful: true },
      START + 4,
    );
    expect(transition.accepted).toBe(true);
    expect(transition.shouldPublish).toBe(false);
    expect(transition.state.lastEventAt).toBe(START + 4);
    state = transition.state;

    transition = reduce(
      state,
      { type: 'tool_execution_update', toolCallId: 'tool-1', meaningful: true },
      START + 3 + LIFECYCLE_TIMINGS.toolPublishCoalesceMs,
    );
    expect(transition.shouldPublish).toBe(true);
  });

  it('treats maintenance as fresh snapshot evidence without proving tool progress', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash' },
      START + 1,
    ).state;
    const lastEventAt = state.lastEventAt;

    state = reduce(
      state,
      { type: 'maintenance' },
      START + LIFECYCLE_TIMINGS.activityStaleAfterMs,
    ).state;
    expect(state.lastEventAt).toBe(lastEventAt);
    expect(state.activityUpdatedAt).toBe(START + LIFECYCLE_TIMINGS.activityStaleAfterMs);
    expect(snapshotAt(state, START + LIFECYCLE_TIMINGS.activityStaleAfterMs).state).toBe(
      'tool-running',
    );

    const stuckBoundary = START + 1 + LIFECYCLE_TIMINGS.toolStuckAfterMs;
    state = reduce(state, { type: 'maintenance' }, stuckBoundary).state;
    expect(snapshotAt(state, stuckBoundary).state).toBe('tool-running');

    state = reduce(state, { type: 'maintenance' }, stuckBoundary + 1).state;
    expect(snapshotAt(state, stuckBoundary + 1).state).toBe('unknown');

    state = reduce(
      state,
      { type: 'tool_execution_update', toolCallId: 'tool-1', meaningful: true },
      stuckBoundary + 2,
    ).state;
    expect(state.lastEventAt).toBe(stuckBoundary + 2);
    expect(snapshotAt(state, stuckBoundary + 2).state).toBe('tool-running');
  });

  it('marks active evidence stale after two minutes and accepts the exact boundary', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START).state;
    expect(snapshotAt(state, START + LIFECYCLE_TIMINGS.activityStaleAfterMs).state).toBe(
      'thinking',
    );
    expect(snapshotAt(state, START + LIFECYCLE_TIMINGS.activityStaleAfterMs + 1).state).toBe(
      'unknown',
    );
  });

  it('rejects evidence more than five seconds in the future', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 5_001).state;
    expect(snapshotAt(state, START).state).toBe('unknown');

    state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 5_000).state;
    expect(snapshotAt(state, START).state).toBe('thinking');
  });

  it('resets turn-index fencing for each agent run', () => {
    let state = freshState();
    state = reduce(state, { type: 'agent_start' }, START + 1).state;
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 2).state;
    state = reduce(state, { type: 'turn_end', turnIndex: 0 }, START + 3).state;
    state = reduce(state, { type: 'agent_settled', isIdle: true }, START + 4).state;

    state = reduce(state, { type: 'agent_start' }, START + 5).state;
    expect(state.lastTurnIndex).toBeNull();
    const secondPrompt = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 6);
    expect(secondPrompt.accepted).toBe(true);

    state = reduce(secondPrompt.state, { type: 'session_before_compact' }, START + 7).state;
    state = reduce(state, { type: 'session_compact' }, START + 8).state;
    state = reduce(state, { type: 'agent_start' }, START + 9).state;
    const retry = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 10);
    expect(retry.accepted).toBe(true);
    expect(retry.state.lastTurnIndex).toBe(0);
  });

  it('requires an active turn and matching turn index before settling idle', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 4 }, START + 1).state;

    let transition = reduce(state, { type: 'turn_start', turnIndex: 4 }, START + 2);
    expect(transition.accepted).toBe(false);
    expect(transition.state).toBe(state);

    transition = reduce(state, { type: 'turn_start', turnIndex: 3 }, START + 2);
    expect(transition.accepted).toBe(false);

    transition = reduce(state, { type: 'turn_end', turnIndex: 3 }, START + 3);
    expect(transition.accepted).toBe(false);
    expect(transition.state.activeTurn?.turnIndex).toBe(4);

    state = reduce(state, { type: 'turn_end', turnIndex: 4 }, START + 4).state;
    expect(state.settlementRequired).toBe(true);
    expect(snapshotAt(state, START + 4).state).toBe('unknown');
    expect(reduce(state, { type: 'agent_settled', isIdle: false }, START + 5).accepted).toBe(false);

    state = reduce(state, { type: 'agent_settled', isIdle: true }, START + 6).state;
    expect(state.settlementRequired).toBe(false);
    expect(snapshotAt(state, START + 6).state).toBe('idle');
  });

  it('keeps assistant errors sticky through turn end and settlement', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 1).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash' },
      START + 2,
    ).state;
    state = reduce(
      state,
      { type: 'message_end', role: 'assistant', stopReason: 'error' },
      START + 3,
    ).state;
    expect(state.activeTools).toHaveLength(0);
    expect(snapshotAt(state, START + 3).state).toBe('error');

    state = reduce(state, { type: 'turn_end', turnIndex: 0 }, START + 4).state;
    state = reduce(state, { type: 'agent_settled', isIdle: true }, START + 5).state;
    expect(snapshotAt(state, START + 5).state).toBe('error');

    state = reduce(state, { type: 'turn_start', turnIndex: 1 }, START + 6).state;
    expect(state.assistantError).toBeNull();
    expect(snapshotAt(state, START + 6).state).toBe('thinking');
  });

  it('does not turn tool failures into assistant errors', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 1).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash' },
      START + 2,
    ).state;
    state = reduce(state, { type: 'tool_execution_end', toolCallId: 'tool-1' }, START + 3).state;
    expect(state.assistantError).toBeNull();
    expect(snapshotAt(state, START + 3).state).toBe('thinking');
  });

  it('tracks explicit UI wait ids, supports overlap, and returns to the underlying state', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 1).state;
    let transition = reduce(
      state,
      { type: 'ui_wait_start', waitId: 'input-1', kind: 'input' },
      START + 2,
    );
    expect(transition.state.uiWaits).toHaveLength(1);
    expect(transition.state.uiWaits[0]?.waitId).toBe('input-1');
    expect(snapshotAt(transition.state, START + 2).state).toBe('awaiting-input');
    state = transition.state;

    transition = reduce(
      state,
      { type: 'ui_wait_start', waitId: 'input-2', kind: 'input' },
      START + 3,
    );
    state = transition.state;
    expect(state.uiWaits.map((wait) => wait.waitId)).toEqual(['input-1', 'input-2']);

    state = reduce(state, { type: 'ui_wait_end', waitId: 'input-1' }, START + 4).state;
    expect(snapshotAt(state, START + 4).state).toBe('awaiting-input');
    state = reduce(state, { type: 'ui_wait_end', waitId: 'input-2' }, START + 5).state;
    expect(snapshotAt(state, START + 5).state).toBe('thinking');

    const unknownEnd = reduce(state, { type: 'ui_wait_end', waitId: 'input-2' }, START + 6);
    expect(unknownEnd.accepted).toBe(false);
  });

  it.each(LIFECYCLE_UI_WAIT_KINDS)('tracks explicit %s waits', (kind) => {
    let state = freshState();
    const waitId = `junction-${kind}-1`;
    const started = reduce(state, { type: 'ui_wait_start', waitId, kind }, START + 1);
    expect(started.snapshot.state).toBe('awaiting-input');

    state = reduce(started.state, { type: 'ui_wait_end', waitId }, START + 2).state;
    expect(snapshotAt(state, START + 2).state).toBe('idle');
  });

  it('publishes the newest pending title, including untitled masking, without resetting transition time', () => {
    let state = freshState();
    let nextAt = START;
    const start = (waitId: string, inputTitle?: string) => {
      const result = reduce(
        state,
        {
          type: 'ui_wait_start',
          waitId,
          kind: inputTitle ? 'confirm' : 'custom',
          ...(inputTitle === undefined ? {} : { inputTitle }),
        },
        ++nextAt,
      );
      state = result.state;
      return result;
    };
    const end = (waitId: string) => {
      const result = reduce(state, { type: 'ui_wait_end', waitId }, ++nextAt);
      state = result.state;
      return result;
    };

    const first = start('first', 'First?');
    const second = start('second', 'Second?');
    expect(second.shouldPublish).toBe(true);
    expect(second.snapshot).toEqual({
      ...first.snapshot,
      inputTitle: 'Second?',
      lastEventAt: START + 2,
    });
    expect(end('missing').shouldPublish).toBe(false);
    expect(end('first').snapshot.inputTitle).toBe('Second?');
    expect(start('untitled').snapshot).not.toHaveProperty('inputTitle');
    const revealed = end('untitled');
    expect(revealed.shouldPublish).toBe(true);
    expect(revealed.snapshot.inputTitle).toBe('Second?');
    expect(revealed.snapshot.transitionAt).toBe(first.snapshot.transitionAt);
    const complete = end('second');
    expect(complete.snapshot.state).toBe('idle');
    expect(complete.snapshot).not.toHaveProperty('inputTitle');
  });

  it('omits titles when compaction, error, unknown or session reset wins', () => {
    const waiting = reduce(
      freshState(),
      {
        type: 'ui_wait_start',
        waitId: 'wait',
        kind: 'input',
        inputTitle: 'Question?',
      },
      START,
    ).state;
    const compacting = reduce(waiting, { type: 'session_before_compact' }, START + 1);
    const error = reduce(
      waiting,
      { type: 'message_end', role: 'assistant', stopReason: 'error' },
      START + 1,
    );
    const reset = reduce(waiting, { type: 'session_start', sessionId: 'new-session' }, START + 1);
    const unknown = snapshotAt({ ...waiting, sessionId: null }, START + 1);
    for (const snapshot of [compacting.snapshot, error.snapshot, reset.snapshot, unknown]) {
      expect(snapshot).not.toHaveProperty('inputTitle');
    }
    const restored = reduce(compacting.state, { type: 'session_compact' }, START + 2);
    expect(restored.snapshot.inputTitle).toBe('Question?');
  });

  it.each([
    [undefined, undefined],
    [42, undefined],
    ['', undefined],
    ['  \t\u0000\u009f ', undefined],
    ['\nprivate second line', undefined],
    [' Title?\r\nprivate body', 'Title?'],
    ['Title?\u2028private body', 'Title?'],
    ['Title?\u2029private body', 'Title?'],
    ['\u001b[31m Red? \u001b[0m', 'Red?'],
    ['\u001b]8;;https://private.test\u0007Question?\u001b]8;;\u0007', 'Question?'],
    ['\u001b]0;private title\u001b\\ Question?', 'Question?'],
    ['\u001b]8;;https://private.test\u001b\\Question?\u001b]8;;\u001b\\', 'Question?'],
    ['Q\u0000\t\u007f\u0085?', 'Q?'],
    ['a'.repeat(161), 'a'.repeat(160)],
    ['é'.repeat(81), 'é'.repeat(80)],
    ['界'.repeat(54), '界'.repeat(53)],
    ['😀'.repeat(41), '😀'.repeat(40)],
    ['a'.repeat(159) + '😀', 'a'.repeat(159)],
  ])('sanitizes only the first title line (%j)', (input, expected) => {
    const title = sanitizeInputTitle(input);
    expect(title).toBe(expected);
    if (title !== undefined) expect(Buffer.byteLength(title, 'utf8')).toBeLessThanOrEqual(160);
  });

  it('accepts custom waits explicitly', () => {
    const state = freshState();
    const started = reduce(
      state,
      { type: 'ui_wait_start', waitId: 'custom-1', kind: 'custom' },
      START + 1,
    );

    expect(started.accepted).toBe(true);
    expect(started.snapshot.state).toBe('awaiting-input');
  });

  it('fences compaction abort callbacks by generation and clears current completion in order', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 1).state;
    state = reduce(state, { type: 'session_before_compact' }, START + 2).state;
    const firstGeneration = state.compaction?.generation;
    expect(firstGeneration).toBe(1);
    expect(snapshotAt(state, START + 2).state).toBe('compacting');

    state = reduce(
      state,
      { type: 'compaction_abort', generation: firstGeneration! + 1 },
      START + 3,
    ).state;
    expect(state.compaction?.generation).toBe(firstGeneration);

    state = reduce(state, { type: 'session_before_compact' }, START + 4).state;
    const secondGeneration = state.compaction?.generation;
    expect(secondGeneration).toBe(2);

    state = reduce(
      state,
      { type: 'compaction_abort', generation: firstGeneration! },
      START + 5,
    ).state;
    expect(state.compaction?.generation).toBe(secondGeneration);

    state = reduce(state, { type: 'session_compact' }, START + 6).state;
    expect(state.compaction).toBeNull();
    expect(snapshotAt(state, START + 6).state).toBe('thinking');
    expect(reduce(state, { type: 'session_compact' }, START + 7).accepted).toBe(false);
  });

  it('demotes stale compaction, expires it after ten minutes, and never refreshes it generically', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START).state;
    state = reduce(state, { type: 'session_before_compact' }, START + 1).state;
    const compactionAt = state.compaction?.at;

    state = reduce(state, { type: 'input', source: 'extension' }, START + 60_000).state;
    expect(state.compaction?.at).toBe(compactionAt);
    expect(snapshotAt(state, START + 60_000).state).toBe('compacting');

    const demoteBoundary = START + 1 + LIFECYCLE_TIMINGS.compactionDemoteAfterMs;
    expect(snapshotAt(state, demoteBoundary).state).toBe('compacting');
    expect(snapshotAt(state, demoteBoundary + 1).state).toBe('thinking');

    const expireBoundary = START + 1 + LIFECYCLE_TIMINGS.compactionExpireAfterMs;
    expect(snapshotAt(state, expireBoundary).compaction).not.toBeNull();
    state = reduce(state, { type: 'maintenance' }, expireBoundary + 1).state;
    expect(state.compaction).toBeNull();
    expect(snapshotAt(state, expireBoundary + 1).state).toBe('thinking');
  });

  it('returns direct to idle when waits or compaction never belonged to a turn', () => {
    let state = freshState();
    state = reduce(
      state,
      { type: 'ui_wait_start', waitId: 'select-1', kind: 'select' },
      START + 1,
    ).state;
    expect(snapshotAt(state, START + 1).state).toBe('awaiting-input');
    state = reduce(state, { type: 'ui_wait_end', waitId: 'select-1' }, START + 2).state;
    expect(snapshotAt(state, START + 2).state).toBe('idle');

    state = reduce(state, { type: 'session_before_compact' }, START + 3).state;
    expect(snapshotAt(state, START + 3).state).toBe('compacting');
    state = reduce(state, { type: 'session_compact' }, START + 4).state;
    expect(snapshotAt(state, START + 4).state).toBe('idle');
  });

  it('treats malformed stored timestamps as unknown evidence', () => {
    const state = {
      ...freshState(),
      activityUpdatedAt: Number.NaN,
    };
    expect(snapshotAt(state, START).state).toBe('unknown');

    const active = reduce(freshState(), { type: 'turn_start', turnIndex: 0 }, START + 1).state;
    expect(snapshotAt({ ...active, lastEventAt: Number.NaN }, START + 1).state).toBe('unknown');
    expect(snapshotAt({ ...active, activityUpdatedAt: Number.NaN }, START + 1).state).toBe(
      'unknown',
    );
  });

  it('resets all transient lifecycle facts when the session changes', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 3 }, START + 1).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'bash' },
      START + 2,
    ).state;
    state = reduce(
      state,
      { type: 'ui_wait_start', waitId: 'confirm-1', kind: 'confirm' },
      START + 3,
    ).state;
    state = reduce(
      state,
      { type: 'message_end', role: 'assistant', stopReason: 'aborted' },
      START + 4,
    ).state;
    state = reduce(state, { type: 'session_before_compact' }, START + 5).state;

    state = reduce(
      state,
      { type: 'session_start', sessionId: 'session-2', runtimeId: 'runtime-2' },
      START + 6,
    ).state;
    expect(state).toMatchObject({
      runtimeId: 'runtime-2',
      sessionId: 'session-2',
      activeTurn: null,
      lastTurnIndex: null,
      settlementRequired: false,
      activeTools: [],
      uiWaits: [],
      assistantError: null,
      compaction: null,
      idleTrusted: true,
    });
    expect(snapshotAt(state, START + 6).state).toBe('idle');
  });

  it('handles maintenance session rollover as a reset and not as activity progress', () => {
    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 1).state;
    state = reduce(state, { type: 'maintenance', sessionId: 'session-new' }, START + 2).state;
    expect(state.sessionId).toBe('session-new');
    expect(state.activeTurn).toBeNull();
    expect(snapshotAt(state, START + 2).state).toBe('idle');
  });

  it('sanitizes tool names and keeps snapshots free of ids and payloads', () => {
    expect(sanitizeToolName('  bash\t--command "secret" ')).toBe('bash');
    expect(sanitizeToolName('read\u0000_file')).toBe('read');
    expect(sanitizeToolName('\u001b[31mbash\u001b[0m')).toBe('bash');
    expect(sanitizeToolName('unsafe;rm')).toBeNull();
    expect(sanitizeToolName('x'.repeat(100))).toHaveLength(64);

    let state = freshState();
    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 1).state;
    state = reduce(
      state,
      {
        type: 'tool_execution_start',
        toolCallId: 'private-tool-id',
        toolName: 'bash --prompt secret',
      },
      START + 2,
    ).state;
    const snapshot = snapshotAt(state, START + 2);
    expect(snapshot).toMatchObject({ state: 'tool-running', toolName: 'bash' });
    expect(JSON.stringify(snapshot)).not.toContain('private-tool-id');
    expect(JSON.stringify(snapshot)).not.toContain('secret');
    expect(JSON.stringify(snapshot)).not.toContain('prompt');
    expect(JSON.stringify(snapshot)).not.toContain('session-1');
  });

  it('makes duplicate and malformed events no-ops', () => {
    let state = freshState();
    const duplicateStart = reduce(
      state,
      { type: 'session_start', sessionId: 'session-1' },
      START + 1,
    );
    expect(duplicateStart.accepted).toBe(false);

    state = reduce(state, { type: 'turn_start', turnIndex: 0 }, START + 2).state;
    state = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read' },
      START + 3,
    ).state;
    const duplicateTool = reduce(
      state,
      { type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read' },
      START + 4,
    );
    expect(duplicateTool.accepted).toBe(false);
    expect(duplicateTool.state).toBe(state);

    const malformed = reduce(
      state,
      { type: 'tool_execution_end', toolCallId: '\u0000bad' },
      START + 5,
    );
    expect(malformed.accepted).toBe(false);
    expect(malformed.state).toBe(state);

    const unknownSource = reduce(
      state,
      { type: 'input', source: 'prompt' } as unknown as LifecycleEvent,
      START + 6,
    );
    expect(unknownSource.accepted).toBe(false);
  });

  it('does not publish ordinary metadata-only events but publishes a heartbeat maintenance snapshot', () => {
    let state = freshState();
    const input = reduce(state, { type: 'input', source: 'rpc' }, START + 1);
    expect(input.accepted).toBe(true);
    expect(input.shouldPublish).toBe(false);
    state = input.state;

    const maintenance = reduce(state, { type: 'maintenance' }, START + 2);
    expect(maintenance.shouldPublish).toBe(true);
    expect(maintenance.state.lastSnapshot?.lastEventAt).toBe(START + 1);
  });
});
