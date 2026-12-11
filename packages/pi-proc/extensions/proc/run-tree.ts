import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

export type RunTreeRun = {
  runId: string;
  agent?: string;
  mode: 'sync' | 'async' | 'detached';
  status: 'running' | 'failed' | 'finished' | 'unknown';
  exitCode?: number | null;
  durationMs?: number;
};

export type RunTree = {
  rows: Array<RunTreeRun & { depth: number }>;
  partial: boolean;
};

type RunRecord = Omit<RunTreeRun, 'status' | 'durationMs'> & {
  status: 'starting' | 'running' | 'completed' | 'failed';
  startedAt: string;
  finishedAt?: string;
  parentRunId?: string | null;
  launcherSessionId?: unknown;
  processIdentity?: string;
};

type ReadRun<State extends RunRecord = RunRecord> = {
  state: State;
  startedAtMs: number;
  finishedAtMs: number | undefined;
};

export const trackingReadyFile = 'tracking-ready';

const runIdPattern = /^[0-9a-f-]{36}$/;
const batchSize = 256;
const maxStatusBytes = 64 * 1024;
const maxProbes = 64;
const probeBudgetMs = 100;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

async function readExit(dir: string): Promise<number | undefined> {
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

export async function scanRunTree<State extends RunRecord>(
  runsDir: string,
  launcherSessionId: string,
  readState: (id: string) => State,
  verifyLive: (state: State) => boolean,
): Promise<RunTree> {
  const tree: RunTree = { rows: [], partial: false };

  const readRecord = async (id: string) => {
    // The writer only replaces status.json with regular files via rename. Skip malformed
    // entries (including FIFOs and oversized records) before the shared synchronous reader.
    const file = await lstat(join(runsDir, id, 'status.json'));
    if (!file.isFile() || file.size > maxStatusBytes) throw new Error('Invalid status file');
    const state = readState(id);
    const startedAtMs = typeof state.startedAt === 'string' ? Date.parse(state.startedAt) : NaN;
    const finishedAtMs =
      (state.status === 'completed' || state.status === 'failed') &&
      typeof state.finishedAt === 'string'
        ? Date.parse(state.finishedAt)
        : NaN;
    return {
      state,
      startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : Infinity,
      finishedAtMs:
        Number.isFinite(finishedAtMs) && finishedAtMs >= startedAtMs ? finishedAtMs : undefined,
    };
  };

  let dir;
  try {
    dir = await opendir(runsDir);
  } catch (error) {
    tree.partial = !missing(error);
    return tree;
  }

  const readIds = new Set<string>();
  const launches: ReadRun<State>[] = [];
  const children = new Map<string, ReadRun<State>[]>();
  try {
    let entries = 0;
    // Keep advancing this directory stream past unrelated records without taking
    // over the event loop, even in batches with no status reads.
    for await (const entry of dir) {
      if (++entries % batchSize === 0) await setImmediate();
      if (!runIdPattern.test(entry.name)) continue;
      try {
        if (!entry.isDirectory()) throw new Error('Invalid run directory');
        const run = await readRecord(entry.name);
        const { runId, launcherSessionId: launcher, parentRunId: parent } = run.state;
        readIds.add(runId);
        if (launcher !== undefined) {
          if (typeof launcher !== 'string' || !launcher.trim()) tree.partial = true;
          else if (launcher === launcherSessionId) launches.push(run);
        }
        if (parent === undefined || parent === null) continue;
        const siblings = children.get(parent);
        if (siblings) siblings.push(run);
        else children.set(parent, [run]);
      } catch {
        tree.partial = true;
      }
    }
  } catch {
    tree.partial = true;
  }

  let parents = 0;
  for (const parent of children.keys()) {
    if (++parents % batchSize === 0) await setImmediate();
    if (!readIds.has(parent)) tree.partial = true;
  }

  // Keep start order when choosing a cycle's root. Finish order is for display only.
  const orderedLaunches = await sortSiblings(launches, byStart);
  const roots = new Set(orderedLaunches);
  const visited = new Set<ReadRun<State>>();
  let steps = 0;
  for (const launch of orderedLaunches) {
    if (++steps % batchSize === 0) await setImmediate();
    if (visited.has(launch)) continue;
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
  const project = async ({
    state,
    startedAtMs,
    finishedAtMs,
  }: ReadRun<State>): Promise<RunTreeRun> => {
    const { runId, mode, agent } = state;
    const dir = join(runsDir, runId);
    try {
      if (state.parentRunId === undefined || !(await lstat(join(dir, trackingReadyFile))).isFile())
        tree.partial = true;
    } catch {
      // A missing or unreadable acknowledgement leaves a coverage gap, not a status change.
      tree.partial = true;
    }
    const row = { runId, mode, ...(agent === undefined ? {} : { agent }) };
    if (state.status === 'completed' || state.status === 'failed')
      return {
        ...row,
        status: state.status === 'completed' ? 'finished' : 'failed',
        exitCode: Number.isSafeInteger(state.exitCode) ? state.exitCode! : null,
        // A recorded finish is when the exit was observed, not necessarily when it happened.
        ...(finishedAtMs === undefined ? {} : { durationMs: finishedAtMs - startedAtMs }),
      };
    try {
      const exitCode = await readExit(dir);
      if (exitCode !== undefined)
        return { ...row, status: exitCode === 0 ? 'finished' : 'failed', exitCode };
    } catch {
      tree.partial = true;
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

  const seen = new Set<ReadRun<State>>();
  const pending: Array<{ run: ReadRun<State>; depth: number }> = [];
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
