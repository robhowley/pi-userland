import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { MergeReadyAutoContext } from './auto-repair.js';
import { formatMergeReadyStatusLines, showMergeReadyStackPopup } from './stack-ui.js';
import {
  createMergeReadyUrlStatusReader,
  getMergeReadyStatus,
  type MergeReadyStatusReader,
  type MergeReadyUrlStatusReaderFactory,
} from './merge-ready.js';
import {
  claimMergeReadyStatusBarOwnership,
  syncMergeReadyStatusBar,
  toggleMergeReadyAutoRepair,
} from './status-bar.js';
import { selectMergeReadyBadgeId } from './status.js';
import { MERGE_READY_PULL_REQUEST_URL_EXAMPLE } from './target.js';
import type { MergeReadyExec, MergeReadyExecOptions, MergeReadyExecResult } from './git.js';
import { getErrorMessage } from './internal.js';
import type { MergeReadyBadgeId, MergeReadyStatus } from './types.js';

export const MERGE_READY_COMMAND_NAME = 'merge-ready';
export const MERGE_READY_COMMAND_TIMEOUT_MS = 20_000;

export type MergeReadyCommandNotificationLevel = 'info' | 'warning' | 'error';

export type MergeReadyCommandCompactOptions = {
  customInstructions?: string;
  onComplete?: () => void;
  onError?: (error: Error) => void;
};

export type MergeReadyCommandContext = MergeReadyAutoContext & {
  mode?: 'tui' | 'rpc' | 'json' | 'print';
  isIdle?: () => boolean;
  isProjectTrusted?: () => boolean;
  hasUI?: boolean;
  hasPendingMessages?: () => boolean;
  ui: {
    notify: (message: string, type?: MergeReadyCommandNotificationLevel) => void;
    setStatus?: (key: string, status?: string) => void;
    custom?: ExtensionContext['ui']['custom'];
    theme?: {
      fg: (color: string, text: string) => string;
    };
  };
  // Callback-style compaction from ExtensionContext
  compact?: (options?: MergeReadyCommandCompactOptions) => void;
};

export type MergeReadyCommandRegistration = {
  description?: string;
  getArgumentCompletions?: (
    argumentPrefix: string,
  ) =>
    | Array<{ value: string; label: string }>
    | null
    | Promise<Array<{ value: string; label: string }> | null>;
  handler: (args: string, ctx: MergeReadyCommandContext) => Promise<void>;
};

export type MergeReadyCommandAPI = {
  on?: (event: 'session_shutdown', handler: () => void) => void;
  registerCommand: (name: string, options: MergeReadyCommandRegistration) => void;
  exec: (
    command: string,
    args: string[],
    options?: { cwd?: string; timeout?: number },
  ) => Promise<{ stdout: string; stderr: string; code: number; killed: boolean }>;
};

const AUTO_SUBCOMMAND = 'auto';
const STACK_SUBCOMMAND = 'stack';
const JSON_FLAG = '--json';
const URL_FLAG = '--url';

export const MERGE_READY_COMMAND_STATUS_USAGE = `Usage: /${MERGE_READY_COMMAND_NAME} [${URL_FLAG} <${MERGE_READY_PULL_REQUEST_URL_EXAMPLE}>] [${JSON_FLAG}]`;
export const MERGE_READY_COMMAND_AUTO_USAGE = `Usage: /${MERGE_READY_COMMAND_NAME} auto`;
export const MERGE_READY_COMMAND_USAGE = `${MERGE_READY_COMMAND_STATUS_USAGE}\n${MERGE_READY_COMMAND_AUTO_USAGE}\nUsage: /${MERGE_READY_COMMAND_NAME} stack`;

const BADGE_LEVEL_BY_ID = {
  draft: 'warning',
  merge_conflicts: 'error',
  branch_out_of_date: 'warning',
  merge_blocked: 'error',
  ci_failing: 'error',
  changes_requested: 'error',
  unresolved_conversations: 'error',
  ci_running: 'warning',
  ci_missing: 'warning',
  review_pending: 'warning',
  ready: 'info',
  merged: 'info',
  closed: 'warning',
  unknown: 'warning',
} as const satisfies Record<MergeReadyBadgeId, MergeReadyCommandNotificationLevel>;

export type MergeReadyCommandDependencies = {
  getStatus?: MergeReadyStatusReader;
  createUrlStatusReader?: MergeReadyUrlStatusReaderFactory;
};

export function registerMergeReadyCommand(
  pi: MergeReadyCommandAPI,
  dependencies: MergeReadyCommandDependencies = {},
): void {
  let activePopup: AbortController | undefined;
  pi.on?.('session_shutdown', () => {
    const previous = activePopup;
    activePopup = undefined;
    previous?.abort();
  });

  pi.registerCommand(MERGE_READY_COMMAND_NAME, {
    description:
      'Show merge readiness for the current pull request or an explicit pull request URL',
    getArgumentCompletions: getMergeReadyCommandArgumentCompletions,
    handler: async (args, ctx) => {
      const parsedArgs = parseMergeReadyCommandArgs(args);
      if (!parsedArgs.ok) {
        ctx.ui.notify(parsedArgs.message, 'error');
        return;
      }

      if (parsedArgs.mode === 'stack') {
        if (
          (ctx.mode !== undefined && ctx.mode !== 'tui') ||
          (ctx.mode === undefined ? ctx.hasUI !== true : ctx.hasUI === false) ||
          !ctx.ui.custom
        ) {
          ctx.ui.notify(
            'The stack view requires interactive Pi. Use /merge-ready or /merge-ready --url <PR URL> for a single PR.',
            'warning',
          );
          return;
        }

        const previous = activePopup;
        const controller = new AbortController();
        activePopup = controller;
        previous?.abort();
        try {
          if (controller.signal.aborted) return;
          const result = await showMergeReadyStackPopup({
            ui: { custom: ctx.ui.custom.bind(ctx.ui) },
            exec: createCommandExec(pi, ctx),
            cwd: ctx.cwd,
            getStatus: dependencies.getStatus ?? getMergeReadyStatus,
            createUrlStatusReader:
              dependencies.createUrlStatusReader ?? createMergeReadyUrlStatusReader,
            controller,
          });
          if (result === 'unavailable' && activePopup === controller) {
            ctx.ui.notify(
              'The stack view requires interactive Pi. Use /merge-ready or /merge-ready --url <PR URL> for a single PR.',
              'warning',
            );
          }
        } finally {
          controller.abort();
          if (activePopup === controller) activePopup = undefined;
        }
        return;
      }

      if (parsedArgs.mode === 'auto') {
        await toggleMergeReadyAutoRepair(pi, {
          ...ctx,
          get model() {
            return ctx.model;
          },
          ui: { ...ctx.ui, setStatus: ctx.ui.setStatus ?? (() => {}) },
        });
        return;
      }

      const url = 'url' in parsedArgs ? parsedArgs.url : undefined;
      const exec = createCommandExec(pi, ctx);
      const ambientGetStatus = dependencies.getStatus ?? getMergeReadyStatus;
      let getStatus = ambientGetStatus;

      if (url !== undefined) {
        try {
          const getUrlStatus = (
            dependencies.createUrlStatusReader ?? createMergeReadyUrlStatusReader
          )({ exec, url });
          getStatus = (options) =>
            options.url === undefined ? ambientGetStatus(options) : getUrlStatus(options);
        } catch (error) {
          ctx.ui.notify(getErrorMessage(error), 'error');
          return;
        }
      }

      const ownership =
        url === undefined
          ? claimMergeReadyStatusBarOwnership({
              owner: pi,
              exec,
              ctx,
            })
          : undefined;
      const status = await getStatus({
        exec,
        cwd: ctx.cwd,
        ...(url === undefined ? {} : { url }),
        timeout: MERGE_READY_COMMAND_TIMEOUT_MS,
      });

      syncMergeReadyStatusBar({
        owner: pi,
        ctx,
        status,
        projectTrusted: ctx.isProjectTrusted?.() ?? false,
        ...(ownership === undefined ? {} : { ownership }),
      });

      if (parsedArgs.json) {
        ctx.ui.notify(JSON.stringify(status, null, 2), 'info');
        return;
      }

      const rendered = renderMergeReadyStatus(status);
      ctx.ui.notify(rendered.message, rendered.level);
    },
  });
}

export function renderMergeReadyStatus(status: MergeReadyStatus): {
  message: string;
  level: MergeReadyCommandNotificationLevel;
} {
  const badgeId = selectMergeReadyBadgeId(status);
  return {
    message: formatMergeReadyStatusLines(status).join('\n'),
    level: BADGE_LEVEL_BY_ID[badgeId],
  };
}

function getMergeReadyCommandArgumentCompletions(prefix: string) {
  return [AUTO_SUBCOMMAND, STACK_SUBCOMMAND, URL_FLAG, JSON_FLAG]
    .filter((flag) => flag.startsWith(prefix))
    .map((flag) => ({ value: flag, label: flag }));
}

export type MergeReadyParsedCommandArgs =
  | {
      ok: true;
      mode: 'status';
      json: boolean;
      url?: string;
    }
  | { ok: true; mode: 'auto' }
  | { ok: true; mode: 'stack' }
  | {
      ok: false;
      message: string;
    };

export function parseMergeReadyCommandArgs(args: string): MergeReadyParsedCommandArgs {
  const tokens = args
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);

  if (tokens.length === 1 && tokens[0] === AUTO_SUBCOMMAND) return { ok: true, mode: 'auto' };
  if (tokens.length === 1 && tokens[0] === STACK_SUBCOMMAND) return { ok: true, mode: 'stack' };
  if (tokens.includes(STACK_SUBCOMMAND)) {
    return createCommandUsageError('stack accepts no flags or operands');
  }

  return parseMergeReadyStatusCommandArgs(tokens);
}

function parseMergeReadyStatusCommandArgs(tokens: string[]): MergeReadyParsedCommandArgs {
  let json = false;
  let url: string | undefined;
  const unsupported: string[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) {
      continue;
    }

    if (token === JSON_FLAG) {
      if (json) {
        return createCommandUsageError(`Duplicate ${JSON_FLAG}`);
      }

      json = true;
      continue;
    }

    if (token === URL_FLAG) {
      if (url !== undefined) {
        return createCommandUsageError(`Duplicate ${URL_FLAG}`);
      }

      const value = tokens[index + 1];
      if (!value || value.startsWith('--')) {
        return createCommandUsageError(`Missing value for ${URL_FLAG}`);
      }

      url = value;
      index += 1;
      continue;
    }

    unsupported.push(token);
  }

  if (unsupported.length > 0) {
    return createCommandUsageError(`Unsupported arguments: ${unsupported.join(' ')}`);
  }

  return { ok: true, mode: 'status', json, ...(url === undefined ? {} : { url }) };
}

function createCommandUsageError(message: string): MergeReadyParsedCommandArgs {
  return {
    ok: false,
    message: `${message}. ${MERGE_READY_COMMAND_USAGE}`,
  };
}

function createCommandExec(
  pi: MergeReadyCommandAPI,
  ctx: MergeReadyCommandContext,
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
