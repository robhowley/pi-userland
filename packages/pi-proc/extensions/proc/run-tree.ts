import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { deadlineErrorPrefix, parentExitError, type RunRecord } from './ledger.ts';

export type RunTreeRun = {
  runId: string;
  agent?: string;
  mode: 'sync' | 'async' | 'detached';
  status: 'running' | 'failed' | 'finished' | 'stopped' | 'unknown';
  exitCode?: number | null;
  durationMs?: number;
  trackingUnconfirmed?: true;
  resumeRequested?: true;
};

export type RunTree = {
  rows: Array<RunTreeRun & { depth: number }>;
  partial: boolean;
};

type ReadRun = {
  state: RunRecord;
  startedAtMs: number;
  finishedAtMs: number | undefined;
};

export const trackingReadyFile = 'tracking-ready';
export const trackingDisabledFile = 'tracking-disabled';

const batchSize = 256;
const maxProbes = 64;
const probeBudgetMs = 100;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

async function trackingUnconfirmed(dir: string, status: RunTreeRun['status']): Promise<boolean> {
  try {
    return !(await lstat(join(dir, trackingReadyFile))).isFile();
  } catch (error) {
    // Only a missing acknowledgement on a running or successful run can be expected.
    if (!missing(error) || (status !== 'running' && status !== 'finished')) return true;
  }
  const disabled = await lstat(join(dir, trackingDisabledFile)).catch(() => undefined);
  return !disabled?.isFile();
}

export async function readExit(dir: string): Promise<number | undefined> {
  let file;
  try {
    file = await open(
      join(dir, 'exit'),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  try {
    if (!(await file.stat()).isFile()) throw new Error('Exit marker is not a regular file');
    const bytes = Buffer.alloc(4);
    const { bytesRead } = await file.read(bytes);
    const code = bytes.toString('utf8', 0, bytesRead);
    // runner.sh atomically renames a file containing the shell's decimal exit status.
    if (!/^(0|[1-9][0-9]{0,2})$/.test(code) || Number(code) > 255)
      throw new Error('Invalid exit marker');
    return Number(code);
  } finally {
    await file.close();
  }
}

const byStart = (a: ReadRun, b: ReadRun) =>
  a.startedAtMs - b.startedAtMs || a.state.runId.localeCompare(b.state.runId);
const byFinish = (a: ReadRun, b: ReadRun) =>
  (b.finishedAtMs ?? -Infinity) - (a.finishedAtMs ?? -Infinity) || byStart(a, b);

async function sortSiblings<T>(siblings: T[], compare: (a: T, b: T) => number): Promise<T[]> {
  if (siblings.length <= batchSize) return siblings.sort(compare);

  // A wide tree can have an entire archive's worth of siblings. Sort bounded
  // chunks, then merge them with the same limit on work between yields.
  let sorted: T[] = [];
  let merged = siblings;
  const length = siblings.length;
  for (let start = 0; start < length; start += batchSize) {
    sorted.push(...siblings.slice(start, start + batchSize).sort(compare));
    await setImmediate();
  }
  for (let width = batchSize; width < length; width *= 2) {
    for (let start = 0; start < length; start += 2 * width) {
      const middle = Math.min(start + width, length);
      const end = Math.min(middle + width, length);
      let left = start;
      let right = middle;
      for (let i = start; i < end; i++) {
        merged[i] =
          right === end || (left < middle && compare(sorted[left]!, sorted[right]!) <= 0)
            ? sorted[left++]!
            : sorted[right++]!;
        if ((i + 1) % batchSize === 0) await setImmediate();
      }
    }
    [sorted, merged] = [merged, sorted];
  }
  return sorted;
}

export async function projectRunTree(
  runsDir: string,
  launcherSessionId: string,
  discovery: { runs: RunRecord[]; partial: boolean },
  verifyLive: (record: RunRecord) => boolean,
): Promise<RunTree> {
  const tree: RunTree = { rows: [], partial: discovery.partial };
  const launches: ReadRun[] = [];
  const children = new Map<string, ReadRun[]>();
  let entries = 0;
  for (const state of discovery.runs) {
    if (++entries % batchSize === 0) await setImmediate();
    const startedAtMs = Date.parse(state.startedAt);
    const finishedAtMs =
      (state.status === 'completed' || state.status === 'failed') && state.finishedAt !== undefined
        ? Date.parse(state.finishedAt)
        : NaN;
    const run = {
      state,
      startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : Infinity,
      finishedAtMs:
        Number.isFinite(finishedAtMs) && finishedAtMs >= startedAtMs ? finishedAtMs : undefined,
    };
    if (state.launcherSessionId === launcherSessionId) launches.push(run);
    if (state.parentRunId === null) continue;
    const siblings = children.get(state.parentRunId);
    if (siblings) siblings.push(run);
    else children.set(state.parentRunId, [run]);
  }

  // Keep start order when choosing a cycle's root. Finish order is for display only.
  const orderedLaunches = await sortSiblings(launches, byStart);
  const roots = new Set<ReadRun>();
  const visited = new Set<ReadRun>();
  let steps = 0;
  for (const launch of orderedLaunches) {
    if (++steps % batchSize === 0) await setImmediate();
    if (visited.has(launch)) continue;
    roots.add(launch);
    visited.add(launch);
    const pending = [launch];
    while (pending.length) {
      for (const child of children.get(pending.pop()!.state.runId) ?? []) {
        if (++steps % batchSize === 0) await setImmediate();
        // A run has one parent, so a cycle cannot be entered from outside it.
        // Keep this launch as its root; projection will flag the back edge.
        if (child === launch) continue;
        roots.delete(child);
        if (visited.has(child)) continue;
        visited.add(child);
        pending.push(child);
      }
    }
  }

  let probes = 0;
  let probeMs = 0;
  const project = async ({ state, startedAtMs, finishedAtMs }: ReadRun): Promise<RunTreeRun> => {
    const { runId, mode, agent } = state;
    const dir = join(runsDir, runId);
    const row: Omit<RunTreeRun, 'status'> = {
      runId,
      mode,
      ...(agent === undefined ? {} : { agent }),
      ...(state.resumeRequested ? { resumeRequested: true } : {}),
    };
    const timedOut = state.error?.startsWith(deadlineErrorPrefix);
    // Explicit cleanup does not replace the lifecycle after an independent parent exit.
    const stopped = state.stoppedAt && state.error !== parentExitError;
    if (stopped || state.status === 'completed' || state.status === 'failed')
      return {
        ...row,
        status: timedOut
          ? 'failed'
          : stopped
            ? 'stopped'
            : state.status === 'completed'
              ? 'finished'
              : 'failed',
        exitCode: Number.isSafeInteger(state.exitCode) ? state.exitCode! : null,
        // A recorded finish is when the exit was observed, not necessarily when it happened.
        ...(finishedAtMs === undefined ? {} : { durationMs: finishedAtMs - startedAtMs }),
      };
    // Deadline cleanup still needs group exit evidence even if the wrapper wrote an exit code.
    if (!timedOut) {
      try {
        const exitCode = await readExit(dir);
        if (exitCode !== undefined)
          return { ...row, status: exitCode === 0 ? 'finished' : 'failed', exitCode };
      } catch {
        tree.partial = true;
      }
    }
    if (state.processIdentity) {
      if (probes >= maxProbes || probeMs >= probeBudgetMs) tree.partial = true;
      else {
        // Reuse the bounded private-wrapper probe. Yield between calls, and don't
        // start another once the budget is spent. Only reachable records get probed.
        await setImmediate();
        probes++;
        const start = performance.now();
        try {
          if (verifyLive(state)) return { ...row, status: 'running' };
        } catch {
          // An exited wrapper or unavailable OS evidence doesn't establish a status.
        } finally {
          probeMs += performance.now() - start;
        }
      }
    }
    // An exit published during the probe will be visible on the next refresh.
    return { ...row, status: 'unknown' };
  };

  const seen = new Set<ReadRun>();
  const pending: Array<{ run: ReadRun; depth: number }> = [];
  const pushChildren = async (id: string, depth: number) => {
    const siblings = children.get(id);
    if (!siblings) return;
    const ordered = await sortSiblings(siblings, byFinish);
    for (let i = ordered.length - 1; i >= 0; i--) {
      if ((ordered.length - i) % batchSize === 0) await setImmediate();
      pending.push({ run: ordered[i]!, depth });
    }
  };
  const activeBranches: RunTree['rows'][] = [];
  const historyBranches: RunTree['rows'][] = [];
  // Keep projecting in finish order so display priority does not change probe order.
  for (const root of await sortSiblings([...roots], byFinish)) {
    const branch: RunTree['rows'] = [];
    let active = false;
    pending.push({ run: root, depth: 0 });
    while (pending.length) {
      const { run, depth } = pending.pop()!;
      if (seen.has(run)) {
        tree.partial = true;
        continue;
      }
      seen.add(run);
      const row = await project(run);
      if (await trackingUnconfirmed(join(runsDir, row.runId), row.status))
        row.trackingUnconfirmed = true;
      active ||= row.status === 'running';
      branch.push({ ...row, depth });
      await pushChildren(run.state.runId, depth + 1);
    }
    (active ? activeBranches : historyBranches).push(branch);
  }
  for (const branches of [activeBranches, historyBranches]) {
    for (const branch of branches) {
      for (const row of branch) {
        tree.rows.push(row);
        if (tree.rows.length % batchSize === 0) await setImmediate();
      }
    }
  }
  return tree;
}
