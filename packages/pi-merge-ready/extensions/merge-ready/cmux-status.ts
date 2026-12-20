import { SettingsManager } from '@earendil-works/pi-coding-agent';
import { selectMergeReadyBadgeId } from './status.js';
import { parseGitHubPullRequestUrl } from './target.js';
import type { MergeReadyStatus } from './types.js';

const STATUS_EVENT = 'pi-cmux-junction:status';
const NOTIFY_EVENT = 'pi-cmux-junction:notify';
const PRODUCER = 'pi-merge-ready';
const STATUS_KEY = 'current-branch';
const MAX_STATUS_BYTES = 1_024;
// Reject characters URL parsing would silently strip or replace.
// eslint-disable-next-line no-control-regex
const URL_CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u;

type MergeReadyCmuxSetAction = {
  kind: 'set';
  value: string;
  format?: 'markdown';
};
type MergeReadyCmuxAction = MergeReadyCmuxSetAction | { kind: 'clear' };

export type MergeReadyAttentionBucket =
  | 'unknown'
  | 'ready'
  | 'waiting'
  | 'action_required'
  | 'quiet_blocked';

type MergeReadyActionReason =
  | 'merge_conflicts'
  | 'branch_out_of_date'
  | 'merge_blocked'
  | 'ci_failing'
  | 'changes_requested';

type MergeReadyPullRequestIdentity = {
  owner: string;
  repo: string;
  prNumber: number;
};

export type MergeReadyAttention =
  | { bucket: 'unknown' }
  | {
      bucket: Exclude<MergeReadyAttentionBucket, 'unknown'>;
      identity: MergeReadyPullRequestIdentity;
      reason: MergeReadyActionReason | null;
    };

type MergeReadyNotification = {
  title: 'Merge Ready';
  subtitle: string;
  body: string;
};

type MergeReadyCmuxPublisher = {
  enqueue: (action: MergeReadyCmuxAction | null) => void;
  observeAttention: (status: MergeReadyStatus) => void;
  observeUnknown: () => void;
  shutdown: () => Promise<void>;
};

export type MergeReadyCmuxEventEmitter = {
  emit(channel: string, data: unknown): void | Promise<void>;
};

type CreateMergeReadyCmuxPublisherOptions = {
  cwd: string;
  mode?: string;
  projectTrusted: boolean;
  target?: { producer: string; label: string };
  env?: NodeJS.ProcessEnv;
  events?: MergeReadyCmuxEventEmitter;
};

export function createMergeReadyCmuxAction(
  status: MergeReadyStatus,
  renderedStatus: string,
): MergeReadyCmuxAction | null {
  if (status.target.mode !== 'current_branch') {
    return null;
  }
  if (status.openItems.some((item) => item.id === 'no_pull_request')) {
    return { kind: 'clear' };
  }

  const linkedStatus = createLinkedCmuxStatus(status, renderedStatus);
  return linkedStatus === null
    ? { kind: 'set', value: truncateUtf8(renderedStatus, MAX_STATUS_BYTES) }
    : { kind: 'set', value: linkedStatus, format: 'markdown' };
}

function createLinkedCmuxStatus(status: MergeReadyStatus, renderedStatus: string): string | null {
  const pr = status.pr;
  if (
    !pr ||
    selectMergeReadyBadgeId(status) === 'unknown' ||
    URL_CONTROL_PATTERN.test(pr.url) ||
    hasLoneSurrogate(pr.url)
  ) {
    return null;
  }

  let destination: string;
  try {
    const url = new URL(pr.url);
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      !url.hostname ||
      url.username ||
      url.password ||
      pr.url
        .slice(pr.url.indexOf('://') + 3)
        .split(/[/?#]/u)[0]!
        .includes('@')
    ) {
      return null;
    }
    destination = url.href.replace(/[\\()]/gu, (character) => `\\${character}`);
  } catch {
    return null;
  }

  const token = ` #${String(pr.number)} `;
  const replacement = ` [PR #${String(pr.number)}](${destination}) `;
  const linkedStatus = renderedStatus.replace(token, () => replacement);
  return linkedStatus === renderedStatus ||
    Buffer.byteLength(linkedStatus, 'utf8') > MAX_STATUS_BYTES
    ? null
    : linkedStatus;
}

function truncateUtf8(value: string, maximumBytes: number): string {
  let bytes = 0;
  let result = '';
  for (const character of value) {
    bytes += Buffer.byteLength(character, 'utf8');
    if (bytes > maximumBytes) break;
    result += character;
  }
  return result;
}

function hasLoneSurrogate(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) return true;
  }
  return false;
}

const ACTION_REASON_PRECEDENCE: readonly MergeReadyActionReason[] = [
  'merge_conflicts',
  'branch_out_of_date',
  'merge_blocked',
  'ci_failing',
  'changes_requested',
];

export function classifyMergeReadyAttention(status: MergeReadyStatus): MergeReadyAttention {
  const pr = status.pr;
  if (status.target.mode !== 'current_branch' || !pr || pr.lifecycle !== 'open') {
    return { bucket: 'unknown' };
  }

  const { number, url } = pr;
  if (!Number.isSafeInteger(number) || number <= 0) {
    return { bucket: 'unknown' };
  }

  const target = parseGitHubPullRequestUrl(url);
  if (!target || target.prNumber !== number) {
    return { bucket: 'unknown' };
  }

  const ids = new Set(status.openItems.map((item) => item.id));
  let bucket: Exclude<MergeReadyAttentionBucket, 'unknown'>;
  const reason = ACTION_REASON_PRECEDENCE.find((candidate) => ids.has(candidate)) ?? null;
  if (reason !== null) {
    bucket = 'action_required';
  } else if (ids.has('draft') || ids.has('unresolved_conversations')) {
    bucket = 'quiet_blocked';
  } else if (ids.has('no_pull_request') || ids.has('status_ambiguous')) {
    return { bucket: 'unknown' };
  } else if (ids.has('ci_missing') && !ids.has('ci_running')) {
    bucket = 'quiet_blocked';
  } else if (ids.has('ci_running') || ids.has('review_pending')) {
    bucket = 'waiting';
  } else {
    bucket = 'ready';
  }

  return {
    bucket,
    identity: { owner: target.owner, repo: target.repo, prNumber: target.prNumber },
    reason,
  };
}

export function createMergeReadyCmuxPublisher(
  options: CreateMergeReadyCmuxPublisherOptions,
): MergeReadyCmuxPublisher | null {
  const env = options.env ?? process.env;
  const workspace = env['CMUX_WORKSPACE_ID']?.trim() ?? '';
  const socket = env['CMUX_SOCKET_PATH']?.trim() ?? '';

  if (
    options.mode !== 'tui' ||
    !workspace ||
    !socket ||
    (env['CI']?.trim() ?? '') !== '' ||
    !loadCmuxEnabled(options.cwd, options.projectTrusted)
  ) {
    return null;
  }

  const producer = options.target?.producer ?? PRODUCER;
  let lastRequested: string | null = null;
  let attention: MergeReadyAttention | null = null;
  let closed = false;
  let shutdownPromise: Promise<void> | null = null;

  const emit = (channel: string, data: unknown) => {
    try {
      void Promise.resolve(options.events?.emit(channel, data)).catch(() => undefined);
    } catch {
      // Junction is optional presentation. Never fall back to a direct cmux writer.
    }
  };
  const publishStatus = (action: MergeReadyCmuxAction) => {
    emit(STATUS_EVENT, {
      producer,
      statuses:
        action.kind === 'clear'
          ? []
          : [
              {
                key: STATUS_KEY,
                value: action.value,
                ...(action.format === undefined ? {} : { format: action.format }),
              },
            ],
    });
  };
  const observe = (next: MergeReadyAttention) => {
    if (closed) return;
    const previous = attention;
    attention = next;
    if (previous === null || !samePullRequest(previous, next)) return;
    const notification = createAttentionNotification(previous, next);
    if (notification === null) return;
    if (options.target) {
      const { label } = options.target;
      notification.subtitle = `${label} · ${notification.subtitle}`;
      notification.body = `${label} · ${notification.body}`;
    }
    emit(NOTIFY_EVENT, { producer, ...notification });
  };

  return {
    enqueue(action) {
      if (closed || action === null || serializeAction(action) === lastRequested) return;
      lastRequested = serializeAction(action);
      publishStatus(action);
    },
    observeAttention(status) {
      if (status.target.mode === 'current_branch') observe(classifyMergeReadyAttention(status));
    },
    observeUnknown() {
      observe({ bucket: 'unknown' });
    },
    shutdown() {
      if (shutdownPromise !== null) return shutdownPromise;
      closed = true;
      shutdownPromise = Promise.resolve();
      publishStatus({ kind: 'clear' });
      return shutdownPromise;
    },
  };
}

function samePullRequest(previous: MergeReadyAttention, next: MergeReadyAttention): boolean {
  if (previous.bucket === 'unknown' || next.bucket === 'unknown') {
    return true;
  }

  return (
    previous.identity.owner === next.identity.owner &&
    previous.identity.repo === next.identity.repo &&
    previous.identity.prNumber === next.identity.prNumber
  );
}

function createAttentionNotification(
  previous: MergeReadyAttention,
  next: MergeReadyAttention,
): MergeReadyNotification | null {
  if (previous.bucket === 'unknown' || next.bucket === 'unknown') {
    return null;
  }

  const shouldNotify =
    (previous.bucket === 'ready' && next.bucket === 'action_required') ||
    (previous.bucket === 'waiting' &&
      (next.bucket === 'ready' || next.bucket === 'action_required')) ||
    (previous.bucket === 'action_required' && next.bucket === 'ready') ||
    (previous.bucket === 'quiet_blocked' && next.bucket === 'ready');
  if (!shouldNotify) {
    return null;
  }

  const identity = `${next.identity.owner}/${next.identity.repo} PR #${String(next.identity.prNumber)}`;
  return {
    title: 'Merge Ready',
    subtitle: identity,
    body: `${identity} · ${notificationBody(next)}`,
  };
}

function notificationBody(attention: Exclude<MergeReadyAttention, { bucket: 'unknown' }>): string {
  if (attention.bucket === 'ready') {
    return '✅ Ready to merge';
  }

  switch (attention.reason) {
    case 'merge_conflicts':
      return '❌ Merge conflicts need attention';
    case 'branch_out_of_date':
      return '🔄 Branch is out of date';
    case 'merge_blocked':
      return '❌ GitHub reports merge is blocked';
    case 'ci_failing':
      return '❌ Required checks are failing';
    case 'changes_requested':
      return '❌ Changes requested by reviewers';
    default:
      throw new Error('Action notification requires a reason');
  }
}

function serializeAction(action: MergeReadyCmuxAction): string {
  return action.kind === 'clear' ? 'clear' : `set:${action.format ?? 'plain'}:${action.value}`;
}

function loadCmuxEnabled(cwd: string, projectTrusted: boolean): boolean {
  try {
    const settings = SettingsManager.create(cwd);
    const project = projectTrusted ? readCmuxEnabled(settings.getProjectSettings()) : undefined;
    const global = readCmuxEnabled(settings.getGlobalSettings());
    return project ?? global ?? true;
  } catch {
    return true;
  }
}

function readCmuxEnabled(settings: unknown): boolean | undefined {
  if (!isRecord(settings)) {
    return undefined;
  }

  const mergeReady = settings['pi-merge-ready'];
  if (!isRecord(mergeReady)) {
    return undefined;
  }

  const cmux = mergeReady['cmux'];
  if (!isRecord(cmux)) {
    return undefined;
  }

  return typeof cmux['enabled'] === 'boolean' ? cmux['enabled'] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
