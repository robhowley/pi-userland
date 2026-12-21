import { appendFileSync, mkdirSync } from 'node:fs';
import {
  createMergeReadyAutoRepair,
  type MergeReadyAutoContext,
  type MergeReadyAutoObservation,
} from './auto-repair.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type MergeReadyCommandAPI } from './commands.js';
import {
  createMergeReadyCmuxAction,
  createMergeReadyCmuxPublisher,
  type MergeReadyCmuxEventEmitter,
} from './cmux-status.js';
import { type MergeReadyConfig, loadMergeReadyConfig } from './config.js';
import {
  type MergeReadyExec,
  type MergeReadyExecOptions,
  type MergeReadyExecResult,
} from './git.js';
import { BADGE_ICON_BY_ID } from './badge-icon.js';
import { verifyGitHubStackRoute } from './github-stack-route.js';
import { getMergeReadyStatus, type MergeReadyStatusReader } from './merge-ready.js';
import { deriveMergeReadySummary, selectMergeReadyBadgeId } from './status.js';
import type { MergeReadyBadgeId, MergeReadyOpenItemId, MergeReadyStatus } from './types.js';

export const MERGE_READY_STATUS_BAR_KEY = 'merge-ready';
export const MERGE_READY_STATUS_BAR_TIMEOUT_MS = 8_000;
export const MERGE_READY_STATUS_BAR_TTL_MS = 60_000;
const GITHUB_STACK_ROUTE_TIMEOUT_MS = 1_500;

export type MergeReadyStatusBarEventName =
  | 'session_start'
  | 'turn_end'
  | 'session_shutdown'
  | 'before_agent_start'
  | 'agent_start'
  | 'agent_settled';

export type MergeReadyStatusBarContext = MergeReadyAutoContext & {
  cwd: string;
  hasUI?: boolean;
  isProjectTrusted?: () => boolean;
  mode?: string;
  ui?: {
    setStatus: (key: string, status?: string) => void;
    notify?: (message: string, level?: 'info' | 'warning' | 'error') => void;
    theme?: {
      fg: (color: string, text: string) => string;
    };
  };
};

export type MergeReadyStatusBarAPI = Pick<MergeReadyCommandAPI, 'exec'> & {
  events?: MergeReadyCmuxEventEmitter;
  sendUserMessage?: (content: string) => void;
  on: (
    event: MergeReadyStatusBarEventName,
    handler: (event: unknown, ctx: MergeReadyStatusBarContext) => void | Promise<void>,
  ) => void;
};

export type MergeReadyStatusBarRefreshOptions = {
  owner?: object;
  exec: MergeReadyExec;
  getStatus?: MergeReadyStatusReader;
  ctx: MergeReadyStatusBarContext;
  force?: boolean;
  now?: number | Date;
  timeout?: number;
  projectTrusted?: boolean;
};

export type MergeReadyStatusBarRefreshResult = {
  text: string;
  cached: boolean;
  observation?: MergeReadyAutoObservation;
};

export type MergeReadyStatusBarSyncContext = MergeReadyAutoContext & {
  cwd: string;
  ui?: {
    setStatus?: (key: string, status?: string) => void;
    theme?: {
      fg: (color: string, text: string) => string;
    };
  };
};

export type MergeReadyStatusBarSyncOptions = {
  owner?: object;
  ctx: MergeReadyStatusBarSyncContext;
  status: MergeReadyStatus;
  now?: number | Date;
  projectTrusted?: boolean;
  ownership?: MergeReadyStatusBarAmbientOwnership;
};

type MergeReadyStatusBarCacheEntry = {
  cwd: string;
  text: string;
  branchIdentity: string | null;
  gitHubStackRoute?: true;
  ownerSeq: number;
  branchProbe?: { ownerSeq: number; stackRouteExpiresAtMs?: number };
  refreshedAtMs: number;
  ttlMs: number;
};

type MergeReadyStatusBarAmbientSnapshot = MergeReadyStatusBarSyncContext & {
  cwd: string;
  hasUI?: boolean;
  setStatus?: (key: string, status?: string) => void;
  theme?: {
    fg: (color: string, text: string) => string;
  };
};

export type MergeReadyStatusBarAmbientOwnership = {
  owner?: object;
  generation: number;
  ownerSeq: number;
};

type MergeReadyStatusBarRuntime = {
  owner: object | undefined;
  cache: MergeReadyStatusBarCacheEntry | null;
  exec: MergeReadyExec | null;
  ctx: MergeReadyStatusBarAmbientSnapshot | null;
  cmuxPublisher: ReturnType<typeof createMergeReadyCmuxPublisher>;
  timer: ReturnType<typeof setTimeout> | null;
  dueAtMs: number | null;
  generation: number;
  ownerSeq: number;
  diagnosticsEnabled: boolean;
  getStatus: MergeReadyStatusReader;
  onAmbientStatus: MergeReadyStatusBarDependencies['onAmbientStatus'];
  auto: ReturnType<typeof createMergeReadyAutoRepair> | null;
  lastStatus: MergeReadyStatus | null;
  unknown: boolean;
};

type MergeReadyStatusBarAttentionObservation =
  | { kind: 'attention'; status: MergeReadyStatus }
  | { kind: 'unknown' }
  | null;

type MergeReadyStatusBarInternalRefreshOptions = MergeReadyStatusBarRefreshOptions & {
  ownership?: MergeReadyStatusBarAmbientOwnership;
  ttlMs?: number;
  diagnosticsEnabled?: boolean;
};

type MergeReadyStatusBarRuntimeSettings = {
  ttlMs: number;
  diagnosticsEnabled: MergeReadyConfig['enableStatusBarDiagnostics'];
};

const MERGE_READY_STATUS_BAR_DEBUG_DIR_ENV = 'PI_MERGE_READY_DEBUG_DIR';
const MERGE_READY_STATUS_BAR_DEBUG_FILE_NAME = 'status-bar-debug.jsonl';

const BADGE_TEXT_BY_ID = {
  draft: 'Draft',
  merge_conflicts: 'Conflicts',
  branch_out_of_date: 'Out of date',
  merge_blocked: 'Merge blocked',
  ci_failing: 'Checks failing',
  changes_requested: 'Changes requested',
  unresolved_conversations: 'Conversations open',
  ci_running: 'Checks running',
  ci_missing: 'Checks not reported',
  review_pending: 'Review pending',
  ready: 'Ready',
  merged: 'Merged',
  closed: 'Closed',
  unknown: 'Unknown',
} as const satisfies Record<MergeReadyBadgeId, string>;
const UNKNOWN_STATUS_BAR_TEXT = `${BADGE_ICON_BY_ID.unknown} ${BADGE_TEXT_BY_ID.unknown}`;
const STATUS_BAR_TEXT_OVERRIDE_BY_OPEN_ITEM_ID: Partial<Record<MergeReadyOpenItemId, string>> = {
  no_pull_request: 'No PR',
};

let defaultStatusBarRuntime = createMergeReadyStatusBarRuntime();
const statusBarRuntimes = new WeakMap<object, MergeReadyStatusBarRuntime>();

function getMergeReadyStatusBarRuntime(owner?: object): MergeReadyStatusBarRuntime {
  if (owner === undefined) return defaultStatusBarRuntime;
  let runtime = statusBarRuntimes.get(owner);
  if (!runtime) {
    runtime = createMergeReadyStatusBarRuntime(owner);
    statusBarRuntimes.set(owner, runtime);
  }
  return runtime;
}

export type MergeReadyStatusBarDependencies = {
  getStatus?: MergeReadyStatusReader;
  onAmbientStatus?: (status: MergeReadyStatus | null) => void;
  loadConfig?: Parameters<typeof createMergeReadyAutoRepair>[0]['loadConfig'];
};

export function registerMergeReadyStatusBar(
  pi: MergeReadyStatusBarAPI,
  dependencies: MergeReadyStatusBarDependencies = {},
): void {
  const runtime = getMergeReadyStatusBarRuntime(pi);
  runtime.onAmbientStatus = dependencies.onAmbientStatus;
  runtime.auto = createMergeReadyAutoRepair({
    exec: (command, args, options) => pi.exec(command, args, options),
    ...(pi.sendUserMessage === undefined
      ? {}
      : { sendUserMessage: (content) => pi.sendUserMessage!(content) }),
    ...(dependencies.loadConfig === undefined ? {} : { loadConfig: dependencies.loadConfig }),
    refresh: async (ctx) => {
      const result = await refreshMergeReadyStatusBar({
        owner: pi,
        exec: createStatusBarExec(pi, ctx as MergeReadyStatusBarContext),
        ctx: ctx as MergeReadyStatusBarContext,
        ...(dependencies.getStatus === undefined ? {} : { getStatus: dependencies.getStatus }),
        force: true,
        projectTrusted: ctx.isProjectTrusted?.() ?? false,
      });
      return result?.observation ?? null;
    },
    repaint: () => repaintMergeReadyStatusBar(runtime),
  });

  pi.on('before_agent_start', (event) => {
    runtime.auto?.beforeStart(event as { messageType?: string; prompt?: string });
  });
  pi.on('agent_start', () => runtime.auto?.started());
  pi.on('agent_settled', async (_event, ctx) => {
    await runtime.auto?.settled(ctx);
  });

  pi.on('session_shutdown', async () => {
    const publisher = invalidateMergeReadyStatusBarRuntime(runtime);
    await publisher?.shutdown();
  });

  pi.on('session_start', async (_event, ctx) => {
    const publisher = invalidateMergeReadyStatusBarRuntime(runtime);
    const generation = runtime.generation;
    await publisher?.shutdown();
    if (generation !== runtime.generation) return;
    const projectTrusted = ctx.isProjectTrusted?.() ?? false;
    const mode = ctx.mode;
    let events: MergeReadyCmuxEventEmitter | undefined;
    try {
      events = pi.events;
    } catch {
      // The optional event bus must not prevent footer refreshes.
    }
    runtime.cmuxPublisher = createMergeReadyCmuxPublisher({
      cwd: ctx.cwd,
      ...(mode === undefined ? {} : { mode }),
      projectTrusted,
      ...(events === undefined ? {} : { events }),
    });

    await refreshMergeReadyStatusBar({
      owner: pi,
      exec: createStatusBarExec(pi, ctx),
      ...(dependencies.getStatus === undefined ? {} : { getStatus: dependencies.getStatus }),
      ctx,
      force: true,
      projectTrusted,
    });
  });

  pi.on('turn_end', async (_event, ctx) => {
    await refreshMergeReadyStatusBar({
      owner: pi,
      exec: createStatusBarExec(pi, ctx),
      ...(dependencies.getStatus === undefined ? {} : { getStatus: dependencies.getStatus }),
      ctx,
      projectTrusted: ctx.isProjectTrusted?.() ?? false,
    });
  });
}

export async function refreshMergeReadyStatusBar(
  options: MergeReadyStatusBarRefreshOptions,
): Promise<MergeReadyStatusBarRefreshResult | null> {
  const runtime = getMergeReadyStatusBarRuntime(options.owner);
  if (options.ctx.hasUI === false) {
    return null;
  }

  const ownership = claimMergeReadyStatusBarOwnership({
    ...(runtime.owner === undefined ? {} : { owner: runtime.owner }),
    exec: options.exec,
    ctx: options.ctx,
    ...(options.getStatus === undefined ? {} : { getStatus: options.getStatus }),
  });
  return refreshMergeReadyStatusBarInternal(runtime, {
    ...options,
    ownership,
  });
}

export function claimMergeReadyStatusBarOwnership(options: {
  owner?: object;
  ctx: MergeReadyStatusBarContext | MergeReadyStatusBarSyncContext;
  exec?: MergeReadyExec;
  getStatus?: MergeReadyStatusReader;
}): MergeReadyStatusBarAmbientOwnership {
  const runtime = getMergeReadyStatusBarRuntime(options.owner);
  runtime.ownerSeq += 1;
  if (options.exec !== undefined) {
    runtime.exec = options.exec;
  }
  if (options.getStatus !== undefined) {
    runtime.getStatus = options.getStatus;
  }
  runtime.ctx = createMergeReadyStatusBarAmbientSnapshot(options.ctx);

  return {
    ...(runtime.owner === undefined ? {} : { owner: runtime.owner }),
    generation: runtime.generation,
    ownerSeq: runtime.ownerSeq,
  };
}

export function syncMergeReadyStatusBar(
  options: MergeReadyStatusBarSyncOptions,
): MergeReadyStatusBarRefreshResult {
  const runtime = getMergeReadyStatusBarRuntime(options.owner ?? options.ownership?.owner);
  const text = renderMergeReadyStatusBar(options.status, runtime.owner);

  if (options.status.target.mode === 'url') {
    return {
      text,
      cached: false,
    };
  }

  const { diagnosticsEnabled, ttlMs } = resolveMergeReadyStatusBarRuntimeSettings({
    cwd: options.ctx.cwd,
    ...(options.projectTrusted === undefined ? {} : { projectTrusted: options.projectTrusted }),
  });
  const ownership =
    options.ownership ??
    claimMergeReadyStatusBarOwnership({
      ...(runtime.owner === undefined ? {} : { owner: runtime.owner }),
      ctx: options.ctx,
    });

  if (!isMergeReadyStatusBarOwnershipCurrent(runtime, ownership)) {
    return {
      text,
      cached: false,
    };
  }

  runtime.lastStatus = options.status;
  runtime.unknown = false;
  applyMergeReadyStatusBarText(runtime, {
    ctx: options.ctx,
    text,
    branchIdentity: resolveAmbientBranchIdentity(options.status),
    now: options.now,
    ttlMs,
    diagnosticsEnabled,
  });
  const cmuxAction = createMergeReadyCmuxAction(options.status, text);
  runtime.cmuxPublisher?.enqueue(cmuxAction);
  runtime.cmuxPublisher?.observeAttention(options.status);

  return {
    text,
    cached: false,
  };
}

export function getMergeReadyStatusBarLabel(badgeId: MergeReadyBadgeId): string {
  return BADGE_TEXT_BY_ID[badgeId];
}

export function renderMergeReadyStatusBar(status: MergeReadyStatus, owner?: object): string {
  return renderStatusBar(status, getMergeReadyStatusBarRuntime(owner));
}

function renderStatusBar(
  status: MergeReadyStatus,
  runtime: MergeReadyStatusBarRuntime,
  gitHubStackRoute = false,
): string {
  const auto =
    status.target.mode === 'current_branch' ? runtime.auto?.presentation(status) : undefined;
  if (auto?.repairing) return `🟠 ${formatStatusPrPrefix(status)}Repairing · ${auto.reason}`;
  return `${renderMergeReadyBadge(status, gitHubStackRoute)}${auto?.enabled ? ' · Auto' : ''}`;
}

export function renderMergeReadyBadge(
  status: MergeReadyStatus | null,
  gitHubStackRoute = false,
): string {
  if (!status) return UNKNOWN_STATUS_BAR_TEXT;
  const badgeId = selectMergeReadyBadgeId(status);
  let stackCaption = status.pr?.mergeRoute === 'stack' ? status.summary : undefined;
  if (gitHubStackRoute && badgeId === 'ready' && status.pr) {
    stackCaption = deriveMergeReadySummary({
      pr: { ...status.pr, mergeRoute: 'stack' },
      openItems: status.openItems,
    });
  }
  const specialCase = renderStatusBarSpecialCase(status, badgeId, stackCaption);
  const icon = specialCase?.icon ?? BADGE_ICON_BY_ID[badgeId];
  const caption = specialCase?.caption ?? renderStatusBarText(status, badgeId, stackCaption);
  return `${icon} ${formatStatusPrPrefix(status)}${caption}`;
}

function formatStatusPrPrefix(status: MergeReadyStatus): string {
  return status.pr ? `#${String(status.pr.number)} ` : '';
}

function renderStatusBarSpecialCase(
  status: MergeReadyStatus,
  badgeId: MergeReadyBadgeId,
  stackCaption: string | undefined,
): { icon: string; caption: string } | null {
  if (badgeId === 'unresolved_conversations') {
    return {
      icon: '❌',
      caption: `💬 ${formatRequiredUnresolvedConversationText(status)}`,
    };
  }

  if (
    badgeId === 'ready' &&
    status.signals.unresolvedConversations &&
    status.signals.unresolvedConversationRequirement === 'optional'
  ) {
    return {
      icon: BADGE_ICON_BY_ID.ready,
      caption: `${stackCaption ?? 'Mergeable'} · 💬 ${formatOptionalUnresolvedConversationText(status)}`,
    };
  }

  return null;
}

function renderStatusBarText(
  status: MergeReadyStatus,
  badgeId: MergeReadyBadgeId,
  stackCaption: string | undefined,
): string {
  const topOpenItemId = status.openItems[0]?.id;
  if (topOpenItemId) {
    return (
      STATUS_BAR_TEXT_OVERRIDE_BY_OPEN_ITEM_ID[topOpenItemId] ??
      getMergeReadyStatusBarLabel(badgeId)
    );
  }

  if (badgeId === 'ready' && stackCaption !== undefined) return stackCaption;
  return getMergeReadyStatusBarLabel(badgeId);
}

function formatRequiredUnresolvedConversationText(status: MergeReadyStatus): string {
  const count = status.signals.unresolvedConversationCount;

  if (count !== undefined && count > 0) {
    return `${String(count)} unresolved`;
  }

  return 'Unresolved';
}

function formatOptionalUnresolvedConversationText(status: MergeReadyStatus): string {
  const count = status.signals.unresolvedConversationCount;

  if (count !== undefined && count > 0) {
    return `${String(count)} ${count === 1 ? 'comment' : 'comments'}`;
  }

  return 'Comments';
}

export async function toggleMergeReadyAutoRepair(
  owner: object,
  ctx: MergeReadyStatusBarContext,
): Promise<void> {
  const runtime = getMergeReadyStatusBarRuntime(owner);
  const result = runtime.auto?.toggle(ctx);
  if (!result) return;
  ctx.ui?.notify?.(ctx.ui.theme?.fg('dim', result.text) ?? result.text, 'info');
  if (result.enabled) {
    const exec = runtime.exec;
    if (exec)
      await refreshMergeReadyStatusBar({
        owner,
        exec,
        ctx,
        force: true,
        projectTrusted: ctx.isProjectTrusted?.() ?? false,
      });
  }
}

function renderMergeReadyUnknownStatus(runtime: MergeReadyStatusBarRuntime): string {
  const auto = runtime.auto?.presentation();
  if (auto?.repairing && runtime.lastStatus)
    return renderMergeReadyStatusBar(runtime.lastStatus, runtime.owner);
  return `${UNKNOWN_STATUS_BAR_TEXT}${auto?.enabled ? ' · Auto' : ''}`;
}

function repaintMergeReadyStatusBar(runtime: MergeReadyStatusBarRuntime): void {
  const status = runtime.lastStatus;
  const ctx = runtime.ctx;
  if (!ctx) return;
  const text =
    runtime.unknown || !status
      ? renderMergeReadyUnknownStatus(runtime)
      : renderStatusBar(status, runtime, runtime.cache?.gitHubStackRoute);
  if (runtime.cache) runtime.cache.text = text;
  renderMergeReadyStatusBarKey(createMergeReadyStatusBarContext(ctx), text);
  runtime.cmuxPublisher?.enqueue(
    runtime.unknown || !status
      ? { kind: 'set', value: text }
      : createMergeReadyCmuxAction(status, text),
  );
}

export function resetMergeReadyStatusBarCache(owner?: object): void {
  const runtime = getMergeReadyStatusBarRuntime(owner);
  void invalidateMergeReadyStatusBarRuntime(runtime)?.shutdown();
  if (owner === undefined) defaultStatusBarRuntime = createMergeReadyStatusBarRuntime();
}

function applyMergeReadyStatusBarText(
  runtime: MergeReadyStatusBarRuntime,
  options: {
    ctx: MergeReadyStatusBarSyncContext;
    text: string;
    branchIdentity: string | null;
    now?: number | Date | undefined;
    ttlMs: number;
    diagnosticsEnabled: boolean;
  },
): void {
  const refreshedAtMs = resolveNowMs(options.now);

  runtime.cache = {
    cwd: options.ctx.cwd,
    text: options.text,
    branchIdentity: options.branchIdentity,
    ownerSeq: runtime.ownerSeq,
    refreshedAtMs,
    ttlMs: options.ttlMs,
  };
  runtime.diagnosticsEnabled = options.diagnosticsEnabled;

  renderMergeReadyStatusBarKey(options.ctx, options.text);
  rearmMergeReadyStatusBarTimer(runtime);
  runtime.onAmbientStatus?.(runtime.unknown ? null : runtime.lastStatus);
}

function renderMergeReadyStatusBarKey(ctx: MergeReadyStatusBarSyncContext, text?: string): void {
  ctx.ui?.setStatus?.(
    MERGE_READY_STATUS_BAR_KEY,
    text === undefined ? undefined : (ctx.ui?.theme?.fg('dim', text) ?? text),
  );
}

async function refreshMergeReadyStatusBarInternal(
  runtime: MergeReadyStatusBarRuntime,
  options: MergeReadyStatusBarInternalRefreshOptions,
): Promise<MergeReadyStatusBarRefreshResult | null> {
  const nowMs = resolveNowMs(options.now);
  const timeout = options.timeout ?? MERGE_READY_STATUS_BAR_TIMEOUT_MS;
  const cachedEntry = runtime.cache;
  if (
    !options.force &&
    cachedEntry &&
    cachedEntry.cwd === options.ctx.cwd &&
    cachedEntry.branchIdentity !== null &&
    nowMs - cachedEntry.refreshedAtMs < cachedEntry.ttlMs
  ) {
    const branchProbe: NonNullable<MergeReadyStatusBarCacheEntry['branchProbe']> = {
      ownerSeq: runtime.ownerSeq,
    };
    cachedEntry.branchProbe = branchProbe;
    const currentBranch = await probeCurrentBranchIdentity({
      exec: options.exec,
      cwd: options.ctx.cwd,
      timeout,
    });
    if (cachedEntry.branchProbe === branchProbe) delete cachedEntry.branchProbe;

    if (currentBranch === cachedEntry.branchIdentity) {
      if (
        !isMergeReadyStatusBarOwnershipCurrent(runtime, options.ownership) ||
        runtime.cache !== cachedEntry
      ) {
        return null;
      }

      // Only a confirmed hit transfers the same baseline to the new owner.
      cachedEntry.ownerSeq = runtime.ownerSeq;
      if (
        branchProbe.stackRouteExpiresAtMs !== undefined &&
        Date.now() < branchProbe.stackRouteExpiresAtMs
      ) {
        cachedEntry.gitHubStackRoute = true;
        repaintMergeReadyStatusBar(runtime);
      } else {
        renderMergeReadyStatusBarKey(options.ctx, cachedEntry.text);
      }
      return { text: cachedEntry.text, cached: true };
    }
  }

  const runtimeSettings =
    options.ttlMs === undefined || options.diagnosticsEnabled === undefined
      ? resolveMergeReadyStatusBarRuntimeSettings({
          cwd: options.ctx.cwd,
          ...(options.projectTrusted === undefined
            ? {}
            : { projectTrusted: options.projectTrusted }),
        })
      : null;
  const ttlMs = options.ttlMs ?? runtimeSettings!.ttlMs;
  const diagnosticsEnabled = options.diagnosticsEnabled ?? runtimeSettings!.diagnosticsEnabled;
  const deadline = Date.now() + timeout;
  const entry = await loadMergeReadyStatusBarEntry({
    exec: options.exec,
    getStatus: options.getStatus ?? runtime.getStatus,
    cwd: options.ctx.cwd,
    timeout,
    diagnosticsEnabled,
  });

  if (!isMergeReadyStatusBarOwnershipCurrent(runtime, options.ownership)) {
    return null;
  }

  if (entry.status) runtime.lastStatus = entry.status;
  runtime.unknown = entry.status === null;
  const text = entry.status
    ? renderMergeReadyStatusBar(entry.status, runtime.owner)
    : renderMergeReadyUnknownStatus(runtime);
  applyMergeReadyStatusBarText(runtime, {
    ctx: options.ctx,
    text,
    branchIdentity: entry.branchIdentity,
    now: nowMs,
    ttlMs,
    diagnosticsEnabled,
  });
  runtime.cmuxPublisher?.enqueue(
    entry.status ? createMergeReadyCmuxAction(entry.status, text) : { kind: 'set', value: text },
  );
  observeMergeReadyStatusBarAttention(runtime, entry.observation);
  const observation =
    entry.status?.target.mode === 'current_branch'
      ? {
          status: entry.status,
          isCurrent: () => isMergeReadyStatusBarOwnershipCurrent(runtime, options.ownership),
        }
      : undefined;
  if (observation) runtime.auto?.observe(options.ctx, observation);

  // Baseline publication and Auto never wait for the optional route lookup.
  const cache = runtime.cache;
  if (cache && observation?.isCurrent()) {
    const startedAt = Date.now();
    const timeout = Math.min(GITHUB_STACK_ROUTE_TIMEOUT_MS, deadline - startedAt);
    void verifyGitHubStackRoute(observation.status, options.exec, timeout)
      .then((verified) => {
        const expiresAtMs = startedAt + timeout;
        if (!verified || Date.now() >= expiresAtMs || runtime.cache !== cache) return;
        if (cache.ownerSeq === runtime.ownerSeq) {
          cache.gitHubStackRoute = true;
          repaintMergeReadyStatusBar(runtime);
        } else if (cache.branchProbe?.ownerSeq === runtime.ownerSeq) {
          // The branch check can still reject this exact cache entry. Don't paint yet.
          cache.branchProbe.stackRouteExpiresAtMs = expiresAtMs;
        }
      })
      .catch(() => {});
  }

  return {
    text,
    cached: false,
    ...(observation === undefined ? {} : { observation }),
  };
}

function observeMergeReadyStatusBarAttention(
  runtime: MergeReadyStatusBarRuntime,
  observation: MergeReadyStatusBarAttentionObservation,
): void {
  if (observation?.kind === 'attention') {
    runtime.cmuxPublisher?.observeAttention(observation.status);
  } else if (observation?.kind === 'unknown') {
    runtime.cmuxPublisher?.observeUnknown();
  }
}

async function loadMergeReadyStatusBarEntry(options: {
  exec: MergeReadyExec;
  getStatus: MergeReadyStatusReader;
  cwd: string;
  timeout: number;
  diagnosticsEnabled: boolean;
}): Promise<{
  branchIdentity: string | null;
  observation: MergeReadyStatusBarAttentionObservation;
  status: MergeReadyStatus | null;
}> {
  try {
    const status = await options.getStatus({
      exec: options.exec,
      cwd: options.cwd,
      timeout: options.timeout,
    });

    return {
      status,
      branchIdentity: resolveAmbientBranchIdentity(status),
      observation: status.target.mode === 'current_branch' ? { kind: 'attention', status } : null,
    };
  } catch (error) {
    logMergeReadyStatusBarCaughtError({
      stage: 'load_merge_ready_status_bar_entry',
      cwd: options.cwd,
      error,
      diagnosticsEnabled: options.diagnosticsEnabled,
    });
    return {
      status: null,
      branchIdentity: null,
      observation: isMergeReadyStatusBarAbortError(error) ? null : { kind: 'unknown' },
    };
  }
}

function resolveAmbientBranchIdentity(status: MergeReadyStatus): string | null {
  if (status.target.mode === 'url') {
    return null;
  }

  const targetBranch = status.target.branch?.trim();
  if (targetBranch) {
    return targetBranch;
  }

  const prHeadBranch = status.pr?.headRefName.trim();
  return prHeadBranch ? prHeadBranch : null;
}

async function probeCurrentBranchIdentity(options: {
  exec: MergeReadyExec;
  cwd: string;
  timeout: number;
}): Promise<string | null> {
  try {
    const result = await options.exec('git', ['branch', '--show-current'], {
      cwd: options.cwd,
      timeout: options.timeout,
    });
    const branch = result.stdout?.trim();

    return branch ? branch : null;
  } catch {
    return null;
  }
}

function createStatusBarExec(
  pi: Pick<MergeReadyCommandAPI, 'exec'>,
  ctx: MergeReadyStatusBarContext,
): MergeReadyExec {
  return async (
    command: string,
    args: string[],
    options?: MergeReadyExecOptions,
  ): Promise<MergeReadyExecResult> => {
    const execOptions: { cwd?: string; timeout?: number } = {
      cwd: options?.cwd ?? ctx.cwd,
    };

    if (options?.timeout !== undefined) {
      execOptions.timeout = options.timeout;
    }

    return pi.exec(command, args, execOptions);
  };
}

function resolveMergeReadyStatusBarRuntimeSettings(options: {
  cwd: string;
  projectTrusted?: boolean;
}): MergeReadyStatusBarRuntimeSettings {
  const config = loadMergeReadyConfig(options.cwd, options.projectTrusted ?? false);

  return {
    ttlMs: config.cacheTTLSeconds * 1_000,
    diagnosticsEnabled: config.enableStatusBarDiagnostics,
  };
}

function resolveNowMs(value: number | Date | undefined): number {
  if (typeof value === 'number') {
    return value;
  }

  return value?.getTime() ?? Date.now();
}

function appendMergeReadyStatusBarDebugLogIfEnabled(
  diagnosticsEnabled: boolean,
  entry: { event: string } & Record<string, unknown>,
): void {
  if (!diagnosticsEnabled) {
    return;
  }

  appendMergeReadyStatusBarDebugLog(entry);
}

function appendMergeReadyStatusBarDebugLog(
  entry: { event: string } & Record<string, unknown>,
): void {
  const debugDir = resolveMergeReadyStatusBarDebugDir();
  if (debugDir === null) {
    return;
  }

  try {
    mkdirSync(debugDir, { recursive: true, mode: 0o700 });
    appendFileSync(
      join(debugDir, MERGE_READY_STATUS_BAR_DEBUG_FILE_NAME),
      `${JSON.stringify({
        ts: new Date(resolveNowMs(undefined)).toISOString(),
        pid: process.pid,
        ...entry,
      })}\n`,
      'utf8',
    );
  } catch {
    // Ignore best-effort diagnostics failures.
  }
}

function resolveMergeReadyStatusBarDebugDir(): string | null {
  const override = process.env[MERGE_READY_STATUS_BAR_DEBUG_DIR_ENV]?.trim();
  if (override) {
    return override;
  }

  if (process.env['VITEST'] === 'true' || process.env['NODE_ENV'] === 'test') {
    return null;
  }

  return join(homedir(), '.pi', 'merge-ready');
}

function logMergeReadyStatusBarCaughtError(options: {
  stage: string;
  error: unknown;
  cwd?: string;
  generation?: number;
  dueAtMs?: number | null;
  diagnosticsEnabled: boolean;
}): void {
  appendMergeReadyStatusBarDebugLogIfEnabled(options.diagnosticsEnabled, {
    event: 'caught_error',
    stage: options.stage,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.generation === undefined ? {} : { generation: options.generation }),
    ...(options.dueAtMs === undefined ? {} : { dueAtMs: options.dueAtMs }),
    ...formatMergeReadyStatusBarDebugError(options.error),
  });
}

function isMergeReadyStatusBarAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

function formatMergeReadyStatusBarDebugError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      errorName: error.name,
      errorMessage: error.message,
      ...(error.stack === undefined ? {} : { errorStack: error.stack }),
    };
  }

  return {
    errorMessage: typeof error === 'string' ? error : String(error),
  };
}

function createMergeReadyStatusBarRuntime(owner?: object): MergeReadyStatusBarRuntime {
  return {
    owner,
    cache: null,
    exec: null,
    ctx: null,
    cmuxPublisher: null,
    timer: null,
    dueAtMs: null,
    generation: 0,
    ownerSeq: 0,
    diagnosticsEnabled: false,
    getStatus: getMergeReadyStatus,
    onAmbientStatus: undefined,
    auto: null,
    lastStatus: null,
    unknown: false,
  };
}

function invalidateMergeReadyStatusBarRuntime(
  runtime: MergeReadyStatusBarRuntime,
): ReturnType<typeof createMergeReadyCmuxPublisher> {
  const publisher = runtime.cmuxPublisher;
  runtime.auto?.reset();
  runtime.lastStatus = null;
  runtime.unknown = false;
  runtime.cache = null;
  clearMergeReadyStatusBarTimer(runtime);
  runtime.exec = null;
  runtime.ctx = null;
  runtime.cmuxPublisher = null;
  runtime.dueAtMs = null;
  runtime.diagnosticsEnabled = false;
  runtime.getStatus = getMergeReadyStatus;
  runtime.generation += 1;
  return publisher;
}

function clearMergeReadyStatusBarTimer(runtime: MergeReadyStatusBarRuntime): void {
  if (runtime.timer !== null) {
    clearTimeout(runtime.timer);
    runtime.timer = null;
  }
}

function createMergeReadyStatusBarAmbientSnapshot(
  ctx: MergeReadyStatusBarContext | MergeReadyStatusBarSyncContext,
): MergeReadyStatusBarAmbientSnapshot {
  const snapshot: MergeReadyStatusBarAmbientSnapshot = {
    cwd: ctx.cwd,
    ...(ctx.modelRegistry === undefined ? {} : { modelRegistry: ctx.modelRegistry }),
    ...(ctx.isIdle === undefined ? {} : { isIdle: ctx.isIdle }),
    ...(ctx.hasPendingMessages === undefined ? {} : { hasPendingMessages: ctx.hasPendingMessages }),
    ...(ctx.isProjectTrusted === undefined ? {} : { isProjectTrusted: ctx.isProjectTrusted }),
    ...(ctx.compact === undefined ? {} : { compact: ctx.compact }),
    ...(ctx.ui?.notify === undefined ? {} : { ui: { notify: ctx.ui.notify.bind(ctx.ui) } }),
    ...('hasUI' in ctx && ctx.hasUI !== undefined ? { hasUI: ctx.hasUI } : {}),
    ...(ctx.ui?.setStatus === undefined ? {} : { setStatus: ctx.ui.setStatus }),
    ...(ctx.ui?.theme === undefined ? {} : { theme: { fg: ctx.ui.theme.fg.bind(ctx.ui.theme) } }),
  };
  return Object.defineProperty(
    snapshot,
    'model',
    Object.getOwnPropertyDescriptor(ctx, 'model') ?? { get: () => ctx.model },
  );
}

function isMergeReadyStatusBarOwnershipCurrent(
  runtime: MergeReadyStatusBarRuntime,
  ownership: MergeReadyStatusBarAmbientOwnership | undefined,
): boolean {
  return (
    ownership === undefined ||
    (ownership.owner === runtime.owner &&
      ownership.generation === runtime.generation &&
      ownership.ownerSeq === runtime.ownerSeq)
  );
}

function rearmMergeReadyStatusBarTimer(runtime: MergeReadyStatusBarRuntime): void {
  const cachedEntry = runtime.cache;
  if (!cachedEntry || runtime.exec === null || runtime.ctx === null) {
    return;
  }

  const ttlMs = cachedEntry.ttlMs;
  const diagnosticsEnabled = runtime.diagnosticsEnabled;
  const armedAtMs = resolveNowMs(undefined);
  const dueAtMs = cachedEntry.refreshedAtMs + ttlMs;
  const delayMs = Math.max(0, dueAtMs - armedAtMs);
  const generation = runtime.generation;

  clearMergeReadyStatusBarTimer(runtime);
  runtime.dueAtMs = dueAtMs;
  const timer = setTimeout(() => {
    const snapshot = runtime.ctx;
    const exec = runtime.exec;

    if (
      snapshot === null ||
      exec === null ||
      runtime.timer !== timer ||
      runtime.generation !== generation ||
      runtime.dueAtMs !== dueAtMs
    ) {
      return;
    }

    runtime.timer = null;
    const ctx = createMergeReadyStatusBarContext(snapshot);
    const ownership = claimMergeReadyStatusBarOwnership({
      ...(runtime.owner === undefined ? {} : { owner: runtime.owner }),
      exec,
      ctx,
    });
    appendMergeReadyStatusBarDebugLogIfEnabled(diagnosticsEnabled, {
      event: 'timer_fired',
      cwd: snapshot.cwd,
      generation,
      dueAtMs,
      firedAtMs: resolveNowMs(undefined),
    });
    void refreshMergeReadyStatusBarInternal(runtime, {
      exec,
      ctx,
      force: true,
      ownership,
      ttlMs,
      diagnosticsEnabled,
    })
      .then((result) => {
        appendMergeReadyStatusBarDebugLogIfEnabled(diagnosticsEnabled, {
          event: 'refresh_result',
          cwd: snapshot.cwd,
          generation,
          dueAtMs,
          text: result?.text ?? null,
          cached: result?.cached ?? null,
        });
      })
      .catch((error) => {
        logMergeReadyStatusBarCaughtError({
          stage: 'timer_refresh',
          cwd: snapshot.cwd,
          generation,
          dueAtMs,
          error,
          diagnosticsEnabled,
        });
      });
  }, delayMs);
  runtime.timer = timer;
  timer.unref?.();
  appendMergeReadyStatusBarDebugLogIfEnabled(diagnosticsEnabled, {
    event: 'timer_armed',
    cwd: cachedEntry.cwd,
    generation,
    armedAtMs,
    dueAtMs,
    delayMs,
    ttlMs,
  });
}

function createMergeReadyStatusBarContext(
  snapshot: MergeReadyStatusBarAmbientSnapshot,
): MergeReadyStatusBarContext {
  const { ui: originalUI, ...context } = snapshot;
  const ctx: MergeReadyStatusBarContext = {
    ...context,
    cwd: snapshot.cwd,
    ...(snapshot.hasUI === undefined ? {} : { hasUI: snapshot.hasUI }),
    ...(snapshot.setStatus === undefined
      ? {}
      : {
          ui: {
            ...originalUI,
            setStatus: snapshot.setStatus,
            ...(snapshot.theme === undefined ? {} : { theme: snapshot.theme }),
          },
        }),
  };
  return Object.defineProperty(ctx, 'model', Object.getOwnPropertyDescriptor(snapshot, 'model')!);
}
