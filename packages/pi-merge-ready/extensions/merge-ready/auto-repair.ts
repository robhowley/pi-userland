import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { getErrorMessage, runNormalizedExecCommand } from './internal.js';
import {
  DEFAULT_MERGE_READY_CONFIG,
  loadMergeReadyConfigAsync,
  type MergeReadyConfig,
} from './config.js';
import type { MergeReadyExec } from './git.js';
import {
  isMergeReadyRepairGuidanceId,
  MERGE_READY_REPAIR_GUIDANCE_IDS,
  type MergeReadyOpenItem,
  type MergeReadyOpenItemDetail,
  type MergeReadyOpenItemId,
  type MergeReadyPullRequest,
  type MergeReadyRepairGuidanceMap,
  type MergeReadyStatus,
  type MergeReadyTarget,
} from './types.js';

export const MERGE_READY_AUTO_REPAIR_OPEN_ITEM_IDS =
  MERGE_READY_REPAIR_GUIDANCE_IDS satisfies ReadonlyArray<MergeReadyOpenItemId>;

const DIRTY_WORKTREE_WARNING =
  'local Git changes are present. No repair was started. Save your work and run /merge-ready auto again from a clean checkout.';

const MERGE_READY_AUTO_REPAIR_REASON_ORDER = [
  'merge_conflicts',
  'branch_out_of_date',
  'ci_failing',
] as const satisfies ReadonlyArray<MergeReadyAutoRepairOpenItemId>;

export const MERGE_READY_AUTO_WAIT_OPEN_ITEM_IDS = [
  'ci_running',
  'review_pending',
] as const satisfies ReadonlyArray<MergeReadyOpenItemId>;

export const MERGE_READY_AUTO_STOP_OPEN_ITEM_IDS = [
  'ci_missing',
  'no_pull_request',
  'status_ambiguous',
  'draft',
  'changes_requested',
  'unresolved_conversations',
  'merge_blocked',
] as const satisfies ReadonlyArray<MergeReadyOpenItemId>;

export type MergeReadyAutoRepairOpenItemId = (typeof MERGE_READY_AUTO_REPAIR_OPEN_ITEM_IDS)[number];
export type MergeReadyAutoWaitOpenItemId = (typeof MERGE_READY_AUTO_WAIT_OPEN_ITEM_IDS)[number];
export type MergeReadyAutoStopOpenItemId = (typeof MERGE_READY_AUTO_STOP_OPEN_ITEM_IDS)[number];

export type MergeReadyAutoActionability = 'repair' | 'wait' | 'stop';

export type MergeReadyAutoClassificationReason =
  | 'no_pull_request'
  | 'terminal_pull_request'
  | 'repairable_open_items'
  | 'stack_merge_route'
  | 'ready'
  | 'wait_only_open_items'
  | 'unknown_open_items_present'
  | 'unknown_status'
  | 'non_actionable_open_items';

export type MergeReadyAutoClassification = {
  actionability: MergeReadyAutoActionability;
  reason: MergeReadyAutoClassificationReason;
  repairItems: MergeReadyOpenItem[];
};
const REPAIR_OPEN_ITEM_ID_SET = new Set<string>(MERGE_READY_AUTO_REPAIR_OPEN_ITEM_IDS);
const WAIT_OPEN_ITEM_ID_SET = new Set<string>(MERGE_READY_AUTO_WAIT_OPEN_ITEM_IDS);
const STOP_OPEN_ITEM_ID_SET = new Set<string>(MERGE_READY_AUTO_STOP_OPEN_ITEM_IDS);
export function classifyMergeReadyAutoStatus(
  status: Pick<MergeReadyStatus, 'openItems' | 'pr' | 'state'>,
): MergeReadyAutoClassification {
  // Missing reports do not imply scheduled work or authorize repairs. Existing
  // running checks and repairable items can still proceed alongside them.
  const canProceedWithMissing = status.openItems.some(
    (item) => item.id === 'ci_running' || REPAIR_OPEN_ITEM_ID_SET.has(item.id),
  );
  const hasStopItems = status.openItems.some(
    (item) =>
      STOP_OPEN_ITEM_ID_SET.has(item.id) && !(item.id === 'ci_missing' && canProceedWithMissing),
  );

  if (
    status.openItems.some((item) => item.id === 'no_pull_request') ||
    (status.pr === null && status.openItems.length === 0)
  ) {
    return { actionability: 'stop', reason: 'no_pull_request', repairItems: [] };
  }
  if (status.pr !== null && status.pr.lifecycle !== 'open') {
    return { actionability: 'stop', reason: 'terminal_pull_request', repairItems: [] };
  }

  const repairItems = status.openItems.filter((item) => REPAIR_OPEN_ITEM_ID_SET.has(item.id));
  const hasUnknownItems = status.openItems.some(
    (item) =>
      !REPAIR_OPEN_ITEM_ID_SET.has(item.id) &&
      !WAIT_OPEN_ITEM_ID_SET.has(item.id) &&
      !STOP_OPEN_ITEM_ID_SET.has(item.id),
  );
  if (hasStopItems) {
    return { actionability: 'stop', reason: 'non_actionable_open_items', repairItems };
  }
  if (hasUnknownItems || status.state === 'unknown') {
    return {
      actionability: 'wait',
      reason: hasUnknownItems ? 'unknown_open_items_present' : 'unknown_status',
      repairItems,
    };
  }
  if (repairItems.length > 0) {
    if (status.pr?.mergeRoute === 'stack') {
      return { actionability: 'stop', reason: 'stack_merge_route', repairItems: [] };
    }
    return { actionability: 'repair', reason: 'repairable_open_items', repairItems };
  }
  if (status.openItems.length === 0 && status.state === 'ready') {
    return { actionability: 'wait', reason: 'ready', repairItems };
  }
  if (
    status.openItems.some((item) => WAIT_OPEN_ITEM_ID_SET.has(item.id)) &&
    status.openItems.every((item) => WAIT_OPEN_ITEM_ID_SET.has(item.id) || item.id === 'ci_missing')
  ) {
    return { actionability: 'wait', reason: 'wait_only_open_items', repairItems };
  }
  return { actionability: 'stop', reason: 'non_actionable_open_items', repairItems };
}
export function createMergeReadyAutoBlockerSignature(
  status: Pick<MergeReadyStatus, 'target' | 'pr'>,
  actionableItems: ReadonlyArray<MergeReadyOpenItem>,
): string {
  return JSON.stringify({
    target: normalizeMergeReadyAutoSignatureTarget(status.target),
    pr: normalizeMergeReadyAutoSignaturePullRequest(status.pr),
    items: normalizeMergeReadyAutoSignatureItems(actionableItems),
  });
}

function resolveMergeReadyAutoRepairGuidanceLines(
  actionableItems: ReadonlyArray<MergeReadyOpenItem>,
  repairGuidance: MergeReadyRepairGuidanceMap | undefined,
): string[] {
  if (repairGuidance === undefined) {
    return [];
  }

  const seen = new Set<MergeReadyOpenItemId>();
  const guidanceLines: string[] = [];

  for (const openItem of actionableItems) {
    if (seen.has(openItem.id)) {
      continue;
    }
    seen.add(openItem.id);

    if (!isMergeReadyRepairGuidanceId(openItem.id)) {
      continue;
    }

    const guidance = repairGuidance[openItem.id];
    if (typeof guidance !== 'string' || guidance.length === 0) {
      continue;
    }

    guidanceLines.push(`- ${openItem.id}: ${guidance}`);
  }

  return guidanceLines;
}

export function createMergeReadyAutoRepairPrompt(
  status: Pick<
    MergeReadyStatus,
    'generatedAt' | 'openItems' | 'pr' | 'signals' | 'state' | 'summary' | 'target'
  >,
  actionableItems: ReadonlyArray<MergeReadyOpenItem>,
  repairGuidance?: MergeReadyRepairGuidanceMap,
): string {
  const actionableIds = actionableItems.map((openItem) => openItem.id).join(', ');
  const guidanceLines = resolveMergeReadyAutoRepairGuidanceLines(actionableItems, repairGuidance);
  const guidanceSection =
    guidanceLines.length === 0
      ? []
      : ['', 'Configured repair guidance for the actionable item(s):', ...guidanceLines, ''];
  const snapshot = JSON.stringify(
    {
      state: status.state,
      target: status.target,
      pr: status.pr,
      summary: status.summary,
      openItems: status.openItems,
      signals: status.signals,
      generatedAt: status.generatedAt,
    },
    null,
    2,
  );

  return [
    'Use the merge-ready-loop skill for the current branch PR.',
    'This was triggered by /merge-ready auto.',
    '',
    'If your environment supports isolated worker/session/agent contexts, prefer using one for this bounded repair and return only a compact result to this coordinating turn. Do not assume any specific subagent framework.',
    '',
    'Work only from the openItems returned by merge_ready_status. Do not invent additional blockers. Treat openItems[].details[] as supporting provenance only.',
    'Missing reports (ci_missing) do not authorize repairs, reruns, or workflow/rule/token changes.',
    ...guidanceSection,
    'Current snapshot:',
    snapshot,
    '',
    `Make one bounded repair attempt for the actionable item(s): ${actionableIds}.`,
    'Run the strongest relevant local validation you reasonably can.',
    'After the attempt, report whether each item is addressed locally, cleared remotely, skipped, or waiting on external confirmation.',
    'Do not wait indefinitely for remote CI/review/GitHub to clear.',
    'Do not enable another automatic repair loop.',
  ].join('\n');
}

export async function getMergeReadyAutoDirtyWorktreeState(options: {
  exec: MergeReadyExec;
  cwd: string;
  timeout?: number;
}): Promise<
  | {
      ok: true;
      dirty: boolean;
    }
  | {
      ok: false;
      message: string;
    }
> {
  const result = await runNormalizedExecCommand(
    options.exec,
    'git',
    ['status', '--porcelain=v1', '--untracked-files=normal'],
    options.cwd,
    options.timeout,
  );

  if (!result.ok) {
    return {
      ok: false,
      message: 'unable to inspect the local git working tree with git status --porcelain=v1',
    };
  }

  return {
    ok: true,
    dirty: result.stdout.trim().length > 0,
  };
}

async function getMergeReadyAutoCheckout(exec: MergeReadyExec, cwd: string) {
  const [root, branch, remotes] = await Promise.all(
    [
      ['rev-parse', '--show-toplevel'],
      ['branch', '--show-current'],
      ['remote', '-v'],
    ].map((args) => runNormalizedExecCommand(exec, 'git', args, cwd, 8_000)),
  );
  if (!root?.ok || !branch?.ok || !remotes?.ok) return null;
  if (!root.stdout.trim() || !branch.stdout.trim() || !remotes.stdout.trim()) return null;
  return {
    branch: branch.stdout.trim(),
    repository: JSON.stringify({
      root: root.stdout.trim(),
      remotes: remotes.stdout.trim().split(/\r?\n/u).sort(),
    }),
  };
}

function normalizeMergeReadyAutoSignatureTarget(target: MergeReadyTarget) {
  if (target.mode === 'url') {
    return {
      mode: target.mode,
      url: target.url,
      owner: target.owner,
      repo: target.repo,
      prNumber: target.prNumber,
    };
  }

  return {
    mode: target.mode,
    ...(target.owner === undefined ? {} : { owner: target.owner }),
    ...(target.repo === undefined ? {} : { repo: target.repo }),
    ...(target.branch === undefined ? {} : { branch: target.branch }),
  };
}

function normalizeMergeReadyAutoSignaturePullRequest(pr: MergeReadyPullRequest | null) {
  if (pr === null) {
    return null;
  }

  return {
    lifecycle: pr.lifecycle,
    number: pr.number,
    url: pr.url,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    ...(pr.headRepository === undefined
      ? {}
      : { headRepository: normalizeMergeReadyAutoRepository(pr.headRepository) }),
  };
}

function normalizeMergeReadyAutoSignatureItems(actionableItems: ReadonlyArray<MergeReadyOpenItem>) {
  return [...actionableItems]
    .map((openItem) => {
      const details = normalizeMergeReadyAutoSignatureDetails(openItem.details ?? []);

      return {
        id: openItem.id,
        summary: openItem.summary,
        ...(details.length === 0 ? {} : { details }),
      };
    })
    .sort((left, right) => compareMergeReadyAutoSignatureValues(left, right));
}

function normalizeMergeReadyAutoSignatureDetails(details: ReadonlyArray<MergeReadyOpenItemDetail>) {
  return [...details]
    .map((detail) => ({
      label: detail.label,
      ...(detail.status === undefined ? {} : { status: detail.status }),
      ...(detail.url === undefined ? {} : { url: detail.url }),
    }))
    .sort((left, right) => compareMergeReadyAutoSignatureValues(left, right));
}

function compareMergeReadyAutoSignatureValues(left: unknown, right: unknown): number {
  const leftText = JSON.stringify(left);
  const rightText = JSON.stringify(right);
  return leftText.localeCompare(rightText);
}

function normalizeMergeReadyAutoRepository(repository: { owner: string; repo: string }) {
  return { owner: repository.owner, repo: repository.repo };
}

export type MergeReadyAutoContext = {
  cwd: string;
  model?: ExtensionContext['model'];
  modelRegistry?: Pick<
    ExtensionContext['modelRegistry'],
    'getApiKeyAndHeaders' | 'hasConfiguredAuth'
  >;
  hasUI?: boolean;
  isIdle?: () => boolean;
  hasPendingMessages?: () => boolean;
  isProjectTrusted?: () => boolean;
  compact?: (options?: {
    customInstructions?: string;
    onComplete?: () => void;
    onError?: (error: Error) => void;
  }) => void;
  ui?: { notify?: (message: string, level?: 'info' | 'warning' | 'error') => void };
};

export type MergeReadyAutoObservation = {
  status: MergeReadyStatus;
  isCurrent: () => boolean;
};

type RepairOperation = {
  generation: number;
  token: number;
  cwd: string;
  identity: string;
  phase: 'preparing' | 'dispatched' | 'starting' | 'running' | 'completing';
  items: MergeReadyOpenItem[];
  prompt: string;
  config: MergeReadyConfig | null;
};

export function createMergeReadyAutoRepair(options: {
  exec: MergeReadyExec;
  sendUserMessage?: (content: string) => void;
  refresh: (ctx: MergeReadyAutoContext) => Promise<MergeReadyAutoObservation | null>;
  repaint: () => void;
  loadConfig?: typeof loadMergeReadyConfigAsync;
}) {
  let enabled = false;
  let bindOnNextObservation = false;
  let generation = 0;
  let token = 0;
  let identity: string | null = null;
  let target: { cwd: string; branch?: string; owner?: string; repo?: string } | null = null;
  let operation: RepairOperation | null = null;
  const attempts = new Set<string>();

  const idle = (ctx: MergeReadyAutoContext) =>
    ctx.isIdle?.() === true && ctx.hasPendingMessages?.() === false;
  const owns = (op: RepairOperation) => operation === op && op.generation === generation;
  const canPrepare = (op: RepairOperation) =>
    owns(op) && enabled && token === op.token && identity === op.identity;
  const notify = (ctx: MergeReadyAutoContext, message: string) =>
    ctx.ui?.notify?.(message, 'warning');

  function disable(ctx: MergeReadyAutoContext, reason: string) {
    if (!enabled) return;
    enabled = false;
    bindOnNextObservation = false;
    token++;
    options.repaint();
    notify(ctx, `Auto-repair disabled: ${reason}`);
  }

  function acceptIdentity(ctx: MergeReadyAutoContext, status: MergeReadyStatus): boolean {
    if (status.target.mode !== 'current_branch') return false;
    const binding = bindOnNextObservation;
    bindOnNextObservation = false;
    const previous = target;
    const nextIdentity = getMergeReadyAutoIdentity(ctx.cwd, status);
    const changed =
      (previous !== null &&
        (ctx.cwd !== previous.cwd ||
          (status.target.branch !== undefined && status.target.branch !== previous.branch) ||
          (status.target.owner !== undefined && status.target.owner !== previous.owner) ||
          (status.target.repo !== undefined && status.target.repo !== previous.repo))) ||
      (nextIdentity !== null && identity !== null && nextIdentity !== identity);
    if (changed) {
      attempts.clear();
      identity = nextIdentity;
      target = { cwd: ctx.cwd, ...status.target };
      if (!binding) {
        disable(ctx, 'the current PR target changed.');
        return false;
      }
    }
    if (status.pr && status.pr.lifecycle !== 'open') {
      disable(ctx, `the PR is ${status.pr.lifecycle}.`);
      return false;
    }
    if (nextIdentity === null) return false;
    identity = nextIdentity;
    target = { cwd: ctx.cwd, ...status.target };
    return true;
  }

  function observe(ctx: MergeReadyAutoContext, observation: MergeReadyAutoObservation) {
    if (!observation.isCurrent() || !acceptIdentity(ctx, observation.status)) return;
    if (operation !== null) return;
    const classification = classifyMergeReadyAutoStatus(observation.status);
    if (isKnownRecovery(classification)) attempts.clear();
    if (!enabled || classification.actionability !== 'repair') return;
    if (
      attempts.has(
        createMergeReadyAutoBlockerSignature(observation.status, classification.repairItems),
      )
    ) {
      disable(ctx, 'the same actionable blocker is still present after one attempt.');
      return;
    }
    if (!idle(ctx)) return; // Only a later fresh read may authorize a deferred repair.
    const op: RepairOperation = {
      generation,
      token,
      cwd: ctx.cwd,
      identity: identity!,
      phase: 'preparing',
      items: classification.repairItems,
      prompt: '',
      config: null,
    };
    operation = op; // Reserve before any asynchronous preparation.
    void prepare(ctx, op);
  }

  async function prepare(ctx: MergeReadyAutoContext, op: RepairOperation) {
    let fresh: MergeReadyAutoObservation | null = null;
    const canContinue = () =>
      canPrepare(op) && ctx.cwd === op.cwd && idle(ctx) && (fresh === null || fresh.isCurrent());
    try {
      const dirty = await getMergeReadyAutoDirtyWorktreeState({
        exec: options.exec,
        cwd: ctx.cwd,
        timeout: 8_000,
      });
      if (!canContinue()) return;
      if (!dirty.ok || dirty.dirty) {
        disable(ctx, dirty.ok ? DIRTY_WORKTREE_WARNING : dirty.message);
        return;
      }
      let config = DEFAULT_MERGE_READY_CONFIG;
      try {
        config = await (options.loadConfig ?? loadMergeReadyConfigAsync)(
          ctx.cwd,
          ctx.isProjectTrusted?.() ?? false,
          { repairGuidanceProjectTrusted: ctx.isProjectTrusted?.() ?? false },
        );
        if (canContinue()) op.config = config;
      } catch {
        // Preserve default dispatch, but never compact without successfully loaded config.
      }
      if (!canContinue()) return;
      // Bind the provider read to this local repository, including custom-provider remotes.
      const checkout = await getMergeReadyAutoCheckout(options.exec, ctx.cwd);
      if (!canContinue()) return;
      if (!checkout || checkout.branch !== target?.branch) {
        disable(ctx, 'the local git checkout changed or could not be inspected.');
        return;
      }
      fresh = await options.refresh(ctx);
      if (!fresh || !canContinue()) return;
      const status = fresh.status;
      if (!acceptIdentity(ctx, status) || !canContinue()) return;
      const classification = classifyMergeReadyAutoStatus(status);
      if (classification.actionability !== 'repair') return;
      const signature = createMergeReadyAutoBlockerSignature(status, classification.repairItems);
      if (attempts.has(signature)) {
        disable(ctx, 'the same actionable blocker is still present after one attempt.');
        return;
      }
      const model = ctx.model;
      if (
        !model ||
        !ctx.modelRegistry?.getApiKeyAndHeaders ||
        !ctx.modelRegistry.hasConfiguredAuth
      ) {
        disable(ctx, 'a selected model and native model authentication support are required.');
        return;
      }
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!canContinue() || ctx.model !== model) return;
      if (!auth.ok || (!auth.apiKey && !ctx.modelRegistry.hasConfiguredAuth(model))) {
        disable(
          ctx,
          `model authentication failed: ${auth.ok ? 'no credentials are configured.' : auth.error}`,
        );
        return;
      }
      const currentCheckout = await getMergeReadyAutoCheckout(options.exec, ctx.cwd);
      if (!canContinue() || ctx.model !== model) return;
      if (
        !currentCheckout ||
        currentCheckout.branch !== target?.branch ||
        currentCheckout.repository !== checkout.repository
      ) {
        disable(ctx, 'the local git checkout changed or could not be inspected.');
        return;
      }
      const finalDirty = await getMergeReadyAutoDirtyWorktreeState({
        exec: options.exec,
        cwd: ctx.cwd,
        timeout: 8_000,
      });
      if (!canContinue() || ctx.model !== model) return;
      if (!finalDirty.ok || finalDirty.dirty) {
        disable(ctx, finalDirty.ok ? DIRTY_WORKTREE_WARNING : finalDirty.message);
        return;
      }
      op.items = classification.repairItems;
      op.prompt = createMergeReadyAutoRepairPrompt(status, op.items, config.repairGuidance);
      // No await between the final ownership/target/idle guard and the native void send.
      if (!canContinue() || getMergeReadyAutoIdentity(ctx.cwd, status) !== op.identity) return;
      op.phase = 'dispatched';
      attempts.add(signature);
      options.sendUserMessage!(op.prompt);
      options.repaint();
    } catch (error) {
      if (canContinue()) {
        disable(ctx, `repair dispatch failed: ${getErrorMessage(error)}`);
        operation = null;
        options.repaint();
      }
    } finally {
      if (owns(op) && op.phase === 'preparing') {
        operation = null;
        options.repaint();
      }
    }
  }

  async function settled(ctx: MergeReadyAutoContext) {
    const op = operation;
    if (!op || op.phase !== 'running') {
      if (enabled && op === null) await options.refresh(ctx);
      return;
    }
    op.phase = 'completing';
    try {
      const fresh = await options.refresh(ctx); // Completion still refreshes after manual off.
      if (!owns(op) || !fresh?.isCurrent()) return;
      const classification = classifyMergeReadyAutoStatus(fresh.status);
      if (
        !acceptIdentity(ctx, fresh.status) ||
        getMergeReadyAutoIdentity(ctx.cwd, fresh.status) !== op.identity
      )
        return;
      if (isKnownRecovery(classification)) {
        attempts.clear();
        if (op.config?.autoCompactRepair && ctx.compact && idle(ctx)) {
          await new Promise<void>((resolve) => {
            const onError = (error: Error) => {
              if (owns(op))
                notify(ctx, `Compaction failed after repair: ${getErrorMessage(error)}`);
              resolve();
            };
            try {
              ctx.compact!({
                customInstructions:
                  'Compaction triggered after successful merge-ready repair loop completion',
                onComplete: () => resolve(),
                onError,
              });
            } catch (error) {
              onError(error instanceof Error ? error : new Error(String(error)));
            }
          });
        }
      } else if (
        classification.actionability === 'repair' &&
        attempts.has(createMergeReadyAutoBlockerSignature(fresh.status, classification.repairItems))
      ) {
        disable(ctx, 'the same actionable blocker is still present after one attempt.');
      }
    } finally {
      if (owns(op)) {
        operation = null;
        options.repaint();
      }
    }
  }

  return {
    observe,
    settled,
    beforeStart(event: { messageType?: string; prompt?: string }) {
      if (
        operation?.phase === 'dispatched' &&
        event.messageType === 'user' &&
        event.prompt === operation.prompt
      )
        operation.phase = 'starting';
    },
    started() {
      if (operation?.phase === 'starting') operation.phase = 'running';
    },
    toggle(ctx: MergeReadyAutoContext) {
      if (ctx.hasUI === false) {
        notify(ctx, 'Auto-repair requires interactive status polling.');
        return;
      }
      if (!options.sendUserMessage || !ctx.isIdle || !ctx.hasPendingMessages) {
        notify(ctx, 'Auto-repair requires Pi idle, pending-message and repair dispatch support.');
        return;
      }
      enabled = !enabled;
      bindOnNextObservation = enabled;
      token++;
      options.repaint();
      const text = `Auto-repair ${enabled ? 'enabled' : 'disabled'}`;
      // Dim styling is applied by the command, leaving warning notifications unchanged.
      return { enabled, text };
    },
    presentation(status?: MergeReadyStatus) {
      const active =
        operation !== null &&
        operation.phase !== 'preparing' &&
        (status === undefined ||
          getMergeReadyAutoIdentity(operation.cwd, status) === operation.identity);
      return {
        enabled,
        repairing: active,
        reason: active ? formatMergeReadyAutoRepairReason(operation!.items) : '',
      };
    },
    reset() {
      generation++;
      token++;
      enabled = false;
      bindOnNextObservation = false;
      identity = null;
      target = null;
      operation = null;
      attempts.clear();
    },
  };
}

function isKnownRecovery(classification: MergeReadyAutoClassification) {
  return (
    classification.repairItems.length === 0 &&
    (classification.reason === 'ready' || classification.reason === 'wait_only_open_items')
  );
}

function getMergeReadyAutoIdentity(cwd: string, status: MergeReadyStatus): string | null {
  if (
    status.target.mode !== 'current_branch' ||
    !status.pr ||
    !status.target.owner ||
    !status.target.repo ||
    !status.target.branch ||
    !status.pr.url ||
    !status.pr.number ||
    !status.pr.headRefName
  )
    return null;
  return JSON.stringify({
    cwd,
    owner: status.target.owner,
    repo: status.target.repo,
    branch: status.target.branch,
    url: status.pr.url,
    number: status.pr.number,
    head: status.pr.headRefName,
    headRepository: status.pr.headRepository
      ? normalizeMergeReadyAutoRepository(status.pr.headRepository)
      : undefined,
  });
}

function formatMergeReadyAutoRepairReason(items: ReadonlyArray<MergeReadyOpenItem>): string {
  const labels = {
    merge_conflicts: 'Conflicts',
    branch_out_of_date: 'Out of date',
    ci_failing: 'CI',
  };
  return MERGE_READY_AUTO_REPAIR_REASON_ORDER.filter((id) => items.some((item) => item.id === id))
    .map((id) => labels[id])
    .join(', ');
}
