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
};

export type RunTree = {
  root?: RunTreeRun;
  rows: Array<RunTreeRun & { depth: number }>;
  partial: boolean;
  trackingAvailable: boolean;
};

type RunRecord = Omit<RunTreeRun, 'status'> & {
  status: 'starting' | 'running' | 'completed' | 'failed';
  startedAt: string;
  parentRunId?: string | null;
  processIdentity?: string;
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

async function sortSiblings<State extends RunRecord>(siblings: State[]): Promise<State[]> {
  const compare = (a: State, b: State) =>
    Date.parse(a.startedAt) - Date.parse(b.startedAt) || a.runId.localeCompare(b.runId);
  if (siblings.length <= batchSize) return siblings.sort(compare);

  // A wide tree can have an entire archive's worth of siblings. Sort bounded
  // chunks, then merge them with the same limit on work between yields.
  let sorted: State[] = [];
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
  rootId: string,
  readState: (id: string) => State,
  verifyLive: (state: State) => boolean,
): Promise<RunTree> {
  const tree: RunTree = { rows: [], partial: false, trackingAvailable: false };
  if (!runIdPattern.test(rootId)) return tree;

  const readRecord = async (id: string) => {
    // The writer only replaces status.json with regular files via rename. Skip malformed
    // entries (including FIFOs and oversized records) before the shared synchronous reader.
    const file = await lstat(join(runsDir, id, 'status.json'));
    if (!file.isFile() || file.size > maxStatusBytes) throw new Error('Invalid status file');
    return readState(id);
  };

  let root: State;
  try {
    if (!(await lstat(join(runsDir, rootId))).isDirectory())
      throw new Error('Invalid run directory');
  } catch (error) {
    tree.partial = !missing(error);
    return tree;
  }
  try {
    root = await readRecord(rootId);
  } catch {
    tree.partial = true;
    return tree;
  }
  tree.trackingAvailable = root.parentRunId !== undefined;

  const readIds = new Set<string>();
  const children = new Map<string, State[]>();
  const addRecord = (record: State) => {
    readIds.add(record.runId);
    const parent = record.parentRunId;
    if (parent === undefined || parent === null) return;
    const siblings = children.get(parent);
    if (siblings) siblings.push(record);
    else children.set(parent, [record]);
  };
  addRecord(root);
  try {
    let entries = 0;
    // Keep advancing this directory stream past unrelated records without taking
    // over the event loop, even in batches with no status reads.
    for await (const entry of await opendir(runsDir)) {
      if (++entries % batchSize === 0) await setImmediate();
      if (entry.name === rootId || !runIdPattern.test(entry.name)) continue;
      try {
        if (!entry.isDirectory()) throw new Error('Invalid run directory');
        addRecord(await readRecord(entry.name));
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

  let probes = 0;
  let probeMs = 0;
  const project = async (state: State): Promise<RunTreeRun> => {
    const { runId, mode, agent } = state;
    const dir = join(runsDir, runId);
    if (state.parentRunId !== undefined) {
      try {
        if (!(await lstat(join(dir, trackingReadyFile))).isFile()) tree.partial = true;
      } catch {
        // A missing or unreadable acknowledgement leaves a coverage gap, not a status change.
        tree.partial = true;
      }
    }
    const row = { runId, mode, ...(agent === undefined ? {} : { agent }) };
    if (state.status === 'completed' || state.status === 'failed')
      return {
        ...row,
        status: state.status === 'completed' ? 'finished' : 'failed',
        exitCode: Number.isSafeInteger(state.exitCode) ? state.exitCode! : null,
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

  tree.root = await project(root);
  const seen = new Set([rootId]);
  const pending: Array<{ state: State; depth: number }> = [];
  const pushChildren = async (id: string, depth: number) => {
    const siblings = children.get(id);
    if (!siblings) return;
    const ordered = await sortSiblings(siblings);
    for (let i = ordered.length - 1; i >= 0; i--) {
      if ((ordered.length - i) % batchSize === 0) await setImmediate();
      pending.push({ state: ordered[i]!, depth });
    }
  };
  await pushChildren(rootId, 0);
  while (pending.length) {
    const { state, depth } = pending.pop()!;
    if (seen.has(state.runId)) {
      tree.partial = true;
      continue;
    }
    seen.add(state.runId);
    tree.rows.push({ ...(await project(state)), depth });
    await pushChildren(state.runId, depth + 1);
  }
  return tree;
}
