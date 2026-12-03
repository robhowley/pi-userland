import { describe, expect, it } from 'vitest';
import {
  classifyMergeReadyAutoStatus,
  createMergeReadyAutoBlockerSignature,
  createMergeReadyAutoRepairPrompt,
  type MergeReadyStatus,
  type MergeReadyOpenItem,
  type MergeReadyPullRequest,
  type MergeReadyTarget,
  type MergeReadySignals,
} from '../../extensions/merge-ready/index.js';
const GENERATED_AT = '2026-06-05T00:00:00.000Z';

const OPEN_PR: MergeReadyPullRequest = {
  lifecycle: 'open',
  number: 42,
  title: 'Add merge-ready auto helpers',
  url: 'https://github.com/robhowley/pi-userland/pull/42',
  headRefName: 'feat/merge-ready-auto',
  baseRefName: 'main',
};

const HELPER_CURRENT_BRANCH_TARGET: MergeReadyTarget = {
  mode: 'current_branch',
  owner: 'robhowley',
  repo: 'pi-userland',
  branch: 'feat/merge-ready-auto',
};

const HELPER_URL_TARGET: MergeReadyTarget = {
  mode: 'url',
  url: OPEN_PR.url,
  owner: 'robhowley',
  repo: 'pi-userland',
  prNumber: OPEN_PR.number,
};

const BASE_SIGNALS: MergeReadySignals = {
  draft: false,
  mergeability: 'mergeable',
  checks: 'passing',
  review: 'approved',
  unresolvedConversations: false,
  unresolvedConversationRequirement: 'optional',
};
function buildOpenItem(
  id: MergeReadyOpenItem['id'],
  overrides: Partial<MergeReadyOpenItem> = {},
): MergeReadyOpenItem {
  return {
    id,
    summary: overrides.summary ?? id,
    ...(overrides.details === undefined ? {} : { details: overrides.details }),
  };
}

function buildStatus(
  overrides: Partial<MergeReadyStatus> & {
    openItems?: MergeReadyOpenItem[];
    pr?: MergeReadyPullRequest | null;
    target?: MergeReadyTarget;
  } = {},
): MergeReadyStatus {
  return {
    state: overrides.state ?? 'ready',
    target: overrides.target ?? HELPER_CURRENT_BRANCH_TARGET,
    pr: overrides.pr === undefined ? OPEN_PR : overrides.pr,
    summary: overrides.summary ?? 'Ready to merge',
    openItems: overrides.openItems ?? [],
    signals: overrides.signals ?? BASE_SIGNALS,
    generatedAt: overrides.generatedAt ?? GENERATED_AT,
  };
}

describe('merge-ready auto repair safety helpers', () => {
  describe('classifyMergeReadyAutoStatus', () => {
    it.each([
      {
        name: 'waits while ready with no open items',
        status: buildStatus(),
        expected: {
          actionability: 'wait',
          reason: 'ready',
          repairItems: [],
          waitItems: [],
          stopItems: [],
        },
      },
      {
        name: 'waits for running checks',
        status: buildStatus({
          state: 'pending',
          summary: 'Checks are still running',
          openItems: [buildOpenItem('ci_running')],
        }),
        expected: {
          actionability: 'wait',
          reason: 'wait_only_open_items',
          repairItems: [],
          waitItems: ['ci_running'],
          stopItems: [],
        },
      },
      {
        name: 'waits for pending review',
        status: buildStatus({
          state: 'pending',
          summary: 'Waiting for review',
          openItems: [buildOpenItem('review_pending')],
        }),
        expected: {
          actionability: 'wait',
          reason: 'wait_only_open_items',
          repairItems: [],
          waitItems: ['review_pending'],
          stopItems: [],
        },
      },
      {
        name: 'repairs locally actionable blockers',
        status: buildStatus({
          state: 'blocked',
          summary: 'Branch is out of date with base',
          openItems: [buildOpenItem('branch_out_of_date')],
        }),
        expected: {
          actionability: 'repair',
          reason: 'repairable_open_items',
          repairItems: ['branch_out_of_date'],
          waitItems: [],
          stopItems: [],
        },
      },
      {
        name: 'repairs actionable blockers before wait-only items',
        status: buildStatus({
          state: 'blocked',
          summary: 'Required checks are failing',
          openItems: [buildOpenItem('ci_failing'), buildOpenItem('ci_running')],
        }),
        expected: {
          actionability: 'repair',
          reason: 'repairable_open_items',
          repairItems: ['ci_failing'],
          waitItems: ['ci_running'],
          stopItems: [],
        },
      },
      {
        name: 'stops for external-only blockers',
        status: buildStatus({
          state: 'blocked',
          summary: 'GitHub reports merge is blocked',
          openItems: [buildOpenItem('merge_blocked')],
        }),
        expected: {
          actionability: 'stop',
          reason: 'non_actionable_open_items',
          repairItems: [],
          waitItems: [],
          stopItems: ['merge_blocked'],
        },
      },
      {
        name: 'stop beats repair when a non-actionable blocker is present',
        status: buildStatus({
          state: 'blocked',
          summary: 'Required checks are failing',
          openItems: [buildOpenItem('changes_requested'), buildOpenItem('ci_failing')],
        }),
        expected: {
          actionability: 'stop',
          reason: 'non_actionable_open_items',
          repairItems: ['ci_failing'],
          waitItems: [],
          stopItems: ['changes_requested'],
        },
      },
      {
        name: 'stops when there is no pull request',
        status: buildStatus({
          state: 'unknown',
          pr: null,
          summary: 'No pull request found',
          openItems: [buildOpenItem('no_pull_request')],
        }),
        expected: {
          actionability: 'stop',
          reason: 'no_pull_request',
          repairItems: [],
          waitItems: [],
          stopItems: ['no_pull_request'],
        },
      },
      {
        name: 'preserves ambiguous status when PR discovery failed',
        status: buildStatus({
          state: 'unknown',
          pr: null,
          summary: 'Merge readiness is ambiguous',
          openItems: [buildOpenItem('status_ambiguous')],
        }),
        expected: {
          actionability: 'stop',
          reason: 'non_actionable_open_items',
          repairItems: [],
          waitItems: [],
          stopItems: ['status_ambiguous'],
        },
      },
      {
        name: 'stops for terminal pull request lifecycles',
        status: buildStatus({
          state: 'unknown',
          pr: { ...OPEN_PR, lifecycle: 'closed' },
          openItems: [],
          summary: 'PR is closed',
        }),
        expected: {
          actionability: 'stop',
          reason: 'terminal_pull_request',
          repairItems: [],
          waitItems: [],
          stopItems: [],
        },
      },
      {
        name: 'stops for unknown empty open states',
        status: buildStatus({
          state: 'unknown',
          openItems: [],
          summary: 'Merge readiness is ambiguous',
        }),
        expected: {
          actionability: 'stop',
          reason: 'non_actionable_open_items',
          repairItems: [],
          waitItems: [],
          stopItems: [],
        },
      },
    ])('$name', ({ status, expected }) => {
      const classification = classifyMergeReadyAutoStatus(status);

      expect(classification.actionability).toBe(expected.actionability);
      expect(classification.reason).toBe(expected.reason);
      expect(classification.repairItems.map((openItem) => openItem.id)).toEqual(
        expected.repairItems,
      );
      expect(classification.waitItems.map((openItem) => openItem.id)).toEqual(expected.waitItems);
      expect(classification.stopItems.map((openItem) => openItem.id)).toEqual(expected.stopItems);
    });
  });

  describe('createMergeReadyAutoBlockerSignature', () => {
    it('ignores generatedAt, actionable item ordering, and detail ordering', () => {
      const firstStatus = buildStatus({
        generatedAt: GENERATED_AT,
        target: HELPER_URL_TARGET,
        state: 'blocked',
      });
      const secondStatus = buildStatus({
        generatedAt: '2026-06-05T00:05:00.000Z',
        target: HELPER_URL_TARGET,
        state: 'blocked',
      });

      const firstItems = [
        buildOpenItem('ci_failing', {
          summary: 'Required checks are failing',
          details: [
            { label: 'unit', status: 'failing', url: 'https://ci.example/unit' },
            { label: 'lint', status: 'failing', url: 'https://ci.example/lint' },
          ],
        }),
        buildOpenItem('branch_out_of_date', {
          summary: 'Branch is out of date with base',
        }),
      ];
      const secondItems = [
        buildOpenItem('branch_out_of_date', {
          summary: 'Branch is out of date with base',
        }),
        buildOpenItem('ci_failing', {
          summary: 'Required checks are failing',
          details: [
            { label: 'lint', status: 'failing', url: 'https://ci.example/lint' },
            { label: 'unit', status: 'failing', url: 'https://ci.example/unit' },
          ],
        }),
      ];

      expect(createMergeReadyAutoBlockerSignature(firstStatus, firstItems)).toBe(
        createMergeReadyAutoBlockerSignature(secondStatus, secondItems),
      );
    });

    it('changes when actionable item content changes', () => {
      const status = buildStatus({ target: HELPER_URL_TARGET, state: 'blocked' });
      const firstItems = [
        buildOpenItem('ci_failing', {
          summary: 'Required checks are failing',
          details: [{ label: 'lint', status: 'failing', url: 'https://ci.example/lint' }],
        }),
      ];
      const secondItems = [
        buildOpenItem('ci_failing', {
          summary: 'Required checks are failing',
          details: [{ label: 'test', status: 'failing', url: 'https://ci.example/lint' }],
        }),
      ];

      expect(createMergeReadyAutoBlockerSignature(status, firstItems)).not.toBe(
        createMergeReadyAutoBlockerSignature(status, secondItems),
      );
    });

    it('includes target and pull request identity', () => {
      const firstStatus = buildStatus({ target: HELPER_URL_TARGET, state: 'blocked' });
      const secondStatus = buildStatus({
        target: {
          mode: 'url',
          url: 'https://github.com/robhowley/pi-userland/pull/43',
          owner: 'robhowley',
          repo: 'pi-userland',
          prNumber: 43,
        },
        pr: {
          ...OPEN_PR,
          number: 43,
          url: 'https://github.com/robhowley/pi-userland/pull/43',
        },
        state: 'blocked',
      });
      const items = [buildOpenItem('merge_conflicts', { summary: 'Merge conflicts detected' })];

      expect(createMergeReadyAutoBlockerSignature(firstStatus, items)).not.toBe(
        createMergeReadyAutoBlockerSignature(secondStatus, items),
      );
    });
  });

  describe('createMergeReadyAutoRepairPrompt', () => {
    it('builds a bounded merge-ready-loop prompt from the current snapshot when no guidance matches', () => {
      const status = buildStatus({
        state: 'blocked',
        summary: 'Required checks are failing',
        openItems: [
          buildOpenItem('ci_failing', {
            summary: 'Required checks are failing',
            details: [{ label: 'lint', status: 'failing', url: 'https://ci.example/lint' }],
          }),
          buildOpenItem('ci_running', {
            summary: 'Checks are still running',
          }),
        ],
      });
      const prompt = createMergeReadyAutoRepairPrompt(status, [status.openItems[0]!]);

      expect(prompt).toContain('Use the merge-ready-loop skill for the current branch PR.');
      expect(prompt).toContain('This was triggered by /merge-ready auto.');
      expect(prompt).toContain(
        'If your environment supports isolated worker/session/agent contexts, prefer using one for this bounded repair',
      );
      expect(prompt).toContain('Do not assume any specific subagent framework.');
      expect(prompt).toContain('Work only from the openItems returned by merge_ready_status.');
      expect(prompt).toContain('Treat openItems[].details[] as supporting provenance only.');
      expect(prompt).not.toContain('Configured repair guidance for the actionable item(s):');
      expect(prompt).toContain('Current snapshot:');
      expect(prompt).toContain('"id": "ci_failing"');
      expect(prompt).toContain(
        'Make one bounded repair attempt for the actionable item(s): ci_failing.',
      );
      expect(prompt).toContain('Run the strongest relevant local validation you reasonably can.');
      expect(prompt).toContain('Do not wait indefinitely for remote CI/review/GitHub to clear.');
      expect(prompt).toContain('Do not enable another automatic repair loop.');
      expect(prompt).not.toContain('isolated git worktree');
      expect(prompt).not.toContain('Do this URL-targeted repair');
      expect(prompt).toContain(`"generatedAt": "${GENERATED_AT}"`);
    });

    it('renders matching repair guidance in first-seen actionable order', () => {
      const status = buildStatus({
        state: 'blocked',
        summary: 'Actionable blockers are present',
        openItems: [
          buildOpenItem('merge_conflicts', {
            summary: 'Merge conflicts detected',
          }),
          buildOpenItem('ci_running', {
            summary: 'Checks are still running',
          }),
          buildOpenItem('ci_failing', {
            summary: 'Required checks are failing',
          }),
        ],
      });
      const prompt = createMergeReadyAutoRepairPrompt(
        status,
        [status.openItems[0]!, status.openItems[2]!, status.openItems[0]!],
        {
          merge_conflicts: 'Rebase onto main before touching unrelated files.',
          ci_failing: 'Run the focused vitest file first.',
        },
      );

      expect(prompt).toContain('Configured repair guidance for the actionable item(s):');
      expect(prompt).toContain(
        '- merge_conflicts: Rebase onto main before touching unrelated files.',
      );
      expect(prompt).toContain('- ci_failing: Run the focused vitest file first.');
      expect(prompt).not.toContain('ci_running:');
      expect(prompt).not.toContain('unresolved_conversations:');
      expect(prompt.indexOf('- merge_conflicts:')).toBeLessThan(prompt.indexOf('- ci_failing:'));
      expect(prompt.match(/- merge_conflicts:/gu)).toHaveLength(1);
    });
  });
});
