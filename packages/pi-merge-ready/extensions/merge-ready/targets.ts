import { truncateHead } from '@earendil-works/pi-coding-agent';
import { realpath, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { createMergeReadyCmuxAction, createMergeReadyCmuxPublisher } from './cmux-status.js';
import { loadMergeReadyConfig } from './config.js';
import { getCurrentBranchStatus } from './merge-ready.js';
import type { MergeReadyProvider } from './provider-api.js';
import {
  MERGE_READY_STATUS_BAR_TIMEOUT_MS,
  MERGE_READY_STATUS_BAR_TTL_MS,
  renderMergeReadyBadge,
  type MergeReadyStatusBarAPI,
  type MergeReadyStatusBarContext,
} from './status-bar.js';
import { parseGitHubPullRequestUrl } from './target.js';
import type { MergeReadyStatus } from './types.js';

export type MergeReadyTargetsParams =
  | { action: 'add'; cwd: string }
  | { action: 'remove'; cwd: string }
  | { action: 'list' }
  | { action: 'clear' };

const MAX_TARGETS = 8;
const MAX_RESERVATIONS = 16;
const RESERVATIONS_KEY = Symbol.for('pi-merge-ready:target-reservations');
const POLL_TIMEOUT_MS = MERGE_READY_STATUS_BAR_TIMEOUT_MS;
const TOOL_NAME = 'merge_ready_targets';
const cwdProperty = { type: 'string', description: 'Directory, absolute or relative to Pi cwd' };
const parameters = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['add', 'remove', 'list', 'clear'] },
    cwd: cwdProperty,
  },
  required: ['action'],
  additionalProperties: false,
  anyOf: [
    {
      type: 'object',
      properties: { action: { enum: ['add', 'remove'] }, cwd: cwdProperty },
      required: ['action', 'cwd'],
      additionalProperties: false,
    },
    {
      type: 'object',
      properties: { action: { enum: ['list', 'clear'] } },
      required: ['action'],
      additionalProperties: false,
    },
  ],
};

type TargetsToolRegistration = {
  name: typeof TOOL_NAME;
  label: string;
  description: string;
  parameters: typeof parameters;
  prepareArguments: (raw: unknown) => MergeReadyTargetsParams;
  executionMode: 'sequential';
  execute: (
    toolCallId: string,
    params: MergeReadyTargetsParams,
    signal: AbortSignal | undefined,
  ) => Promise<{
    content: Array<{ type: 'text'; text: string }>;
    details: { ambientCwd: string; targets: Array<{ cwd: string; label: string }> };
  }>;
};

export type MergeReadyTargetsAPI = {
  registerTool: (tool: TargetsToolRegistration) => void;
};

type Target = {
  cwd: string;
  key: string;
  label: string;
  reservation: symbol;
  timer?: ReturnType<typeof setTimeout>;
  controller?: AbortController;
  status?: MergeReadyStatus | null;
  lastText?: string;
  cmux: ReturnType<typeof createMergeReadyCmuxPublisher>;
};

type Session = {
  ctx: MergeReadyStatusBarContext;
  targets: Map<string, Target>;
  ambientStatus?: MergeReadyStatus | null;
  ttlMs?: number;
};

function prepareTargetsArguments(raw: unknown): MergeReadyTargetsParams {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const input = raw as Record<string, unknown>;
    const keys = Reflect.ownKeys(input);
    const action = input['action'];
    if (Object.hasOwn(input, 'action')) {
      if ((action === 'list' || action === 'clear') && keys.length === 1) return { action };
      if (
        (action === 'add' || action === 'remove') &&
        keys.length === 2 &&
        Object.hasOwn(input, 'cwd') &&
        typeof input['cwd'] === 'string'
      ) {
        return { action, cwd: input['cwd'] };
      }
    }
  }
  throw new Error('Expected add or remove with a string cwd, or list or clear without cwd.');
}

function pullRequestRepo(status: MergeReadyStatus | null | undefined): string | undefined {
  if (!status?.pr) return undefined;
  const { owner, repo } = parseGitHubPullRequestUrl(status.pr.url) ?? status.target;
  return owner && repo ? `${owner}/${repo}` : undefined;
}

export function registerMergeReadyTargets(
  pi: MergeReadyTargetsAPI & MergeReadyStatusBarAPI,
  providers: () => readonly MergeReadyProvider[],
): (status: MergeReadyStatus | null) => void {
  let session: Session | undefined;
  let nextId = 0;
  // Pi reloads the module on session replacement. Only capacity tokens survive, never the list.
  const host = globalThis as typeof globalThis & { [RESERVATIONS_KEY]?: Set<symbol> };
  const reservations = (host[RESERVATIONS_KEY] ??= new Set<symbol>());

  function setFooter(ctx: MergeReadyStatusBarContext, target: Target, text?: string): void {
    try {
      ctx.ui?.setStatus(
        target.key,
        text === undefined ? undefined : (ctx.ui.theme?.fg('dim', text) ?? text),
      );
    } catch {
      // One presentation surface must not stop polling or prevent Junction cleanup.
    }
  }

  function remove(active: Session, target: Target): void {
    active.targets.delete(target.cwd);
    clearTimeout(target.timer);
    if (target.controller) target.controller.abort();
    else reservations.delete(target.reservation);
    if (target.lastText !== undefined) setFooter(active.ctx, target);
    void target.cmux?.shutdown();
  }

  function stop(): void {
    const active = session;
    session = undefined;
    if (!active) return;
    for (const target of active.targets.values()) remove(active, target);
  }

  function isCurrent(active: Session, target: Target): boolean {
    return session === active && active.targets.get(target.cwd) === target;
  }

  async function poll(active: Session, target: Target): Promise<void> {
    if (!isCurrent(active, target)) return;
    delete target.timer;
    const controller = new AbortController();
    target.controller = controller;
    const { signal } = controller;
    const began = Date.now();
    const deadline = setTimeout(() => controller.abort(), POLL_TIMEOUT_MS);
    deadline.unref?.();
    const stopped = new Promise<null>((done) => {
      signal.addEventListener('abort', () => done(null), { once: true });
    });
    const read = (async () => {
      if (!(await stat(target.cwd)).isDirectory()) return null;
      signal.throwIfAborted();
      return getCurrentBranchStatus(
        {
          cwd: target.cwd,
          timeout: POLL_TIMEOUT_MS,
          providers: providers(),
          exec: (command, args, options) => {
            signal.throwIfAborted();
            const execOptions = { ...options, cwd: options?.cwd ?? target.cwd, signal };
            return pi.exec(command, args, execOptions);
          },
        },
        signal,
      );
    })().catch(() => null);

    const status = await Promise.race([read, stopped]);
    clearTimeout(deadline);
    try {
      if (isCurrent(active, target)) {
        target.status = status;
        repaint(active);
        if (status) target.cmux?.observeAttention(status);
        else target.cmux?.observeUnknown();
      }
    } finally {
      // The display deadline doesn't stop a non-cooperative read or free its reservation.
      await read;
      delete target.controller;
      if (!isCurrent(active, target)) {
        reservations.delete(target.reservation);
      } else {
        const delay = began + (active.ttlMs ?? MERGE_READY_STATUS_BAR_TTL_MS) - Date.now();
        target.timer = setTimeout(
          () => void poll(active, target).catch(() => undefined),
          Math.min(Math.max(0, delay), 2_147_483_647),
        );
        target.timer.unref?.();
      }
    }
  }

  function repaint(active: Session): void {
    const targets = [...active.targets.values()];
    const statuses = [active.ambientStatus, ...targets.map(({ status }) => status)];
    for (const target of targets) {
      const { status } = target;
      if (status === undefined) continue;
      const repo = pullRequestRepo(status);
      const number = status?.pr?.number;
      const collision =
        repo &&
        statuses.some((other) => {
          if (other?.pr?.number !== number) return false;
          const otherRepo = pullRequestRepo(other);
          return otherRepo && otherRepo.toLowerCase() !== repo.toLowerCase();
        });
      const label = number === undefined ? target.label : collision ? repo : undefined;
      const badge = renderMergeReadyBadge(status);
      const text = label ? `${badge} · ${label}` : badge;
      if (target.lastText !== text) {
        target.lastText = text;
        setFooter(active.ctx, target, text);
      }
      target.cmux?.enqueue(
        status ? createMergeReadyCmuxAction(status, text) : { kind: 'set', value: text },
      );
    }
  }

  pi.on('session_start', (_event, ctx) => {
    stop();
    session = { ctx, targets: new Map() };
  });
  pi.on('session_shutdown', stop);

  pi.registerTool({
    name: TOOL_NAME,
    label: 'Merge Ready Targets',
    description: `Add, remove, list, or clear session-local directories to monitor merge readiness (up to ${MAX_TARGETS}). The Pi cwd is always implicit. Pass cwd only for add or remove.`,
    parameters,
    prepareArguments: prepareTargetsArguments,
    executionMode: 'sequential',
    async execute(_toolCallId, params, signal) {
      const active = session;
      if (!active) throw new Error('No active merge-ready session');
      const ambientCwd = active.ctx.cwd;
      let message: string;
      if (params.action === 'list') {
        message = `Pi cwd (implicit): ${ambientCwd}\n${
          [...active.targets.values()].map(({ label, cwd }) => `${label}: ${cwd}`).join('\n') ||
          'No extra targets.'
        }`;
      } else if (params.action === 'clear') {
        const count = active.targets.size;
        for (const target of active.targets.values()) remove(active, target);
        message = `Cleared ${count} extra target(s).`;
      } else {
        const path = params.cwd.replace(/^@/u, '');
        if (!path) throw new Error('Pass a directory for cwd');
        const absolute = resolve(ambientCwd, path);
        const physical = await realpath(absolute).catch(() => undefined);
        const cwd = active.targets.has(absolute) ? absolute : (physical ?? absolute);
        const ambient =
          cwd === ambientCwd || cwd === (await realpath(ambientCwd).catch(() => ambientCwd));
        const directory =
          params.action === 'add' &&
          physical !== undefined &&
          (await stat(cwd).catch(() => null))?.isDirectory();
        if (session !== active) throw new Error('The merge-ready session changed');
        signal?.throwIfAborted();
        const target = active.targets.get(cwd);
        if (ambient) {
          message = `Pi cwd is always monitored implicitly: ${ambientCwd}`;
        } else if (params.action === 'remove') {
          if (target) {
            remove(active, target);
            repaint(active);
          }
          message = target ? `Removed ${cwd}` : `Not monitoring ${cwd}`;
        } else if (target) {
          message = `Already monitoring ${target.label}: ${cwd}`;
        } else {
          if (!directory) throw new Error(`Not an accessible directory: ${cwd}`);
          if (active.targets.size >= MAX_TARGETS) {
            throw new Error(`At most ${MAX_TARGETS} extra directories can be monitored`);
          }
          if (reservations.size >= MAX_RESERVATIONS) {
            throw new Error(
              `Monitoring capacity is full (${MAX_RESERVATIONS} reserved slots). Remove an idle target or retry after an unfinished read settles.`,
            );
          }
          const id = ++nextId;
          const key = `merge-ready-target-${id}`;
          const name =
            basename(cwd)
              .slice(0, 24)
              .replace(/[^\p{L}\p{N}. -]/gu, '_') || 'root';
          const label = `${name}@${id}`;
          const projectTrusted = active.ctx.isProjectTrusted?.() ?? false;
          active.ttlMs ??= loadMergeReadyConfig(ambientCwd, projectTrusted).cacheTTLSeconds * 1_000;
          let events: MergeReadyStatusBarAPI['events'];
          try {
            events = pi.events;
          } catch {
            // The optional event bus must not prevent footer refreshes.
          }
          const added: Target = {
            cwd,
            key,
            label,
            reservation: Symbol(),
            cmux: createMergeReadyCmuxPublisher({
              cwd: ambientCwd,
              ...(active.ctx.mode === undefined ? {} : { mode: active.ctx.mode }),
              projectTrusted,
              // Each Junction snapshot replaces everything for its producer.
              producer: `pi-${key}`,
              ...(events === undefined ? {} : { events }),
            }),
          };
          reservations.add(added.reservation);
          active.targets.set(cwd, added);
          if (active.ctx.hasUI !== false && active.ctx.ui) {
            void poll(active, added).catch(() => undefined);
          }
          message = `Monitoring ${label}: ${cwd}`;
        }
      }
      const output = truncateHead(message);
      return {
        content: [
          {
            type: 'text',
            text: output.truncated ? `${output.content}\n(List text truncated.)` : output.content,
          },
        ],
        details: {
          ambientCwd,
          targets: [...active.targets.values()].map(({ cwd, label }) => ({ cwd, label })),
        },
      };
    },
  });

  return (status) => {
    if (!session) return;
    session.ambientStatus = status;
    repaint(session);
  };
}
