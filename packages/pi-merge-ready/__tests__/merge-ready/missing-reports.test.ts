import { describe, expect, it, vi } from 'vitest';
import {
  classifyMergeReadyWatchStatus,
  createMergeReadyStatus,
  createMergeReadyWatchRepairPrompt,
  isMergeReadyRepairGuidanceId,
  normalizeMergeReadySignals,
  renderMergeReadyStatus,
  renderMergeReadyStatusBar,
  runMergeReadyWatchLoop,
  selectMergeReadyBadgeId,
  type MergeReadyChecksSignal,
  type MergeReadySignalsInput,
} from '../../extensions/merge-ready/index.js';
import { classifyMergeReadyAttention } from '../../extensions/merge-ready/cmux-status.js';

const PR = {
  lifecycle: 'open' as const,
  number: 42,
  title: 'Missing reports',
  url: 'https://github.com/owner/repo/pull/42',
  headRefName: 'feature',
  baseRefName: 'main',
};
const MISSING = [{ label: 'required-unit', status: 'missing' as const }];

function statusWithMissing(
  checks: MergeReadyChecksSignal = 'missing',
  signals: MergeReadySignalsInput = {},
) {
  return createMergeReadyStatus({
    generatedAt: '2026-12-02T00:00:00.000Z',
    pr: PR,
    signals: {
      mergeability: 'blocked',
      checks,
      checkDetails: {
        failing: checks === 'failing' ? [{ label: 'lint', status: 'failing' }] : [],
        running: checks === 'running' ? [{ label: 'build', status: 'running' }] : [],
        missing: MISSING,
        unknown: [],
      },
      review: 'approved',
      unresolvedConversationRequirement: 'optional',
      ...signals,
    },
  });
}

describe('missing required reports', () => {
  it.each([
    {
      checks: 'missing',
      state: 'blocked',
      badge: 'ci_missing',
      text: '📭 #42 Checks not reported',
      summary: 'Required checks have not reported',
      action: 'stop',
      attention: 'quiet_blocked',
    },
    {
      checks: 'running',
      state: 'pending',
      badge: 'ci_running',
      text: '⏳ #42 Checks running',
      summary: 'Checks are still running',
      action: 'wait',
      attention: 'waiting',
    },
    {
      checks: 'failing',
      state: 'blocked',
      badge: 'ci_failing',
      text: '❌ #42 Checks failing',
      summary: 'Required checks are failing',
      action: 'repair',
      attention: 'action_required',
    },
  ] as const)('keeps $checks state, display, details, and watch behavior consistent', (fixture) => {
    const status = statusWithMissing(fixture.checks);
    const classification = classifyMergeReadyWatchStatus(status);

    expect(status.state).toBe(fixture.state);
    expect(status.summary).toBe(fixture.summary);
    expect(selectMergeReadyBadgeId(status)).toBe(fixture.badge);
    expect(renderMergeReadyStatusBar(status)).toBe(fixture.text);
    expect(status.openItems.map(({ id }) => id)).toEqual(
      fixture.checks === 'missing' ? ['ci_missing'] : [fixture.badge, 'ci_missing'],
    );
    expect(status.openItems.find(({ id }) => id === 'ci_missing')?.details).toEqual(MISSING);
    expect(status.signals.checkDetails?.missing).toEqual(MISSING);
    expect(classification.actionability).toBe(fixture.action);
    expect(classification.repairItems.map(({ id }) => id)).toEqual(
      fixture.checks === 'failing' ? ['ci_failing'] : [],
    );
    expect(classification.unknownItems).toBeUndefined();
    expect(classifyMergeReadyAttention(status).bucket).toBe(fixture.attention);
    expect(renderMergeReadyStatus(status).message).toContain('  - required-unit 📭');
  });

  it('renders missing-only details without a fabricated run URL', () => {
    const rendered = renderMergeReadyStatus(statusWithMissing());

    expect(rendered.level).toBe('warning');
    expect(rendered.message.split('\n')[0]).toBe('📭 Required checks have not reported');
    expect(rendered.message).toContain('- Required checks have not reported\n  - required-unit 📭');
    expect(rendered.message).not.toContain('/actions/');
    expect(isMergeReadyRepairGuidanceId('ci_missing')).toBe(false);
  });

  it('keeps unrelated ambiguity and suppresses only the explained generic block', () => {
    const status = statusWithMissing('missing', { review: 'unknown' });

    expect(status.openItems.map(({ id }) => id)).toEqual(['status_ambiguous', 'ci_missing']);
    expect(classifyMergeReadyWatchStatus(status).actionability).toBe('stop');
    expect(status.openItems.some(({ id }) => id === 'merge_blocked')).toBe(false);
  });

  it.each(['conflicting', 'behind'] as const)(
    'retains %s behavior alongside missing reports',
    (mergeability) => {
      const status = statusWithMissing('missing', { mergeability });
      expect(status.openItems[0]?.id).toBe(
        mergeability === 'behind' ? 'branch_out_of_date' : 'merge_conflicts',
      );
      expect(classifyMergeReadyWatchStatus(status).actionability).toBe('repair');
    },
  );

  it('does not treat missing reports plus pending review as running work', () => {
    const status = statusWithMissing('missing', { review: 'pending' });
    expect(status.state).toBe('blocked');
    expect(classifyMergeReadyWatchStatus(status).actionability).toBe('stop');
    expect(classifyMergeReadyAttention(status).bucket).toBe('quiet_blocked');
  });

  it.each(['merged', 'closed'] as const)('leaves %s PRs terminal', (lifecycle) => {
    const status = createMergeReadyStatus({
      generatedAt: '2026-12-02T00:00:00.000Z',
      pr: { ...PR, lifecycle },
      signals: statusWithMissing().signals,
    });
    expect(status.openItems).toEqual([]);
    expect(status.state).toBe('unknown');
    expect(classifyMergeReadyWatchStatus(status).reason).toBe('terminal_pull_request');
  });

  it('normalizes missing names beside the selected observed category', () => {
    const signals = normalizeMergeReadySignals(
      {
        checks: 'failing',
        checkDetails: {
          failing: [{ label: ' lint ', status: 'failing' }],
          running: [{ label: 'build', status: 'running' }],
          missing: [{ label: ' required-unit ', status: 'missing' }],
          unknown: [],
        },
      },
      true,
    );
    expect(signals.checkDetails).toEqual({
      failing: [{ label: 'lint', status: 'failing' }],
      running: [],
      missing: MISSING,
      unknown: [],
    });
  });

  it('keeps missing reports out of the repair handoff authorization', () => {
    const status = statusWithMissing('failing');
    const classification = classifyMergeReadyWatchStatus(status);
    const prompt = createMergeReadyWatchRepairPrompt(status, classification.repairItems);

    expect(prompt).toContain(
      'Make one bounded repair attempt for the actionable item(s): ci_failing.',
    );
    expect(prompt).toContain(
      'Missing reports (ci_missing) do not authorize repairs, reruns, or workflow/rule/token changes.',
    );
    expect(prompt).toContain('required-unit');
  });

  it.each([false, true])(
    'stops missing-only without repair, after running=%s',
    async (wasRunning) => {
      const missing = statusWithMissing();
      const getStatus = vi.fn().mockResolvedValue(missing);
      if (wasRunning) getStatus.mockResolvedValueOnce(statusWithMissing('running'));
      const sendUserMessage = vi.fn();
      const sleep = vi.fn(async () => undefined);
      const dirtyCheck = vi.fn(async () => ({ ok: true as const, dirty: false }));
      const exec = vi.fn();
      const result = await runMergeReadyWatchLoop({
        exec,
        api: { sendUserMessage },
        ctx: { cwd: '/repo', ui: { notify: vi.fn(), setStatus: vi.fn() } },
        intervalSeconds: 30,
        signal: new AbortController().signal,
        dependencies: {
          getStatus,
          sleep,
          checkDirtyWorkingTree: dirtyCheck,
          syncStatusBar: vi.fn(),
          maxIterations: 3,
        },
      });

      expect(result).toEqual({ kind: 'stopped', reason: 'ci_missing', status: missing });
      expect(getStatus).toHaveBeenCalledTimes(wasRunning ? 2 : 1);
      expect(sleep).toHaveBeenCalledTimes(wasRunning ? 1 : 0);
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(dirtyCheck).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
    },
  );
});
