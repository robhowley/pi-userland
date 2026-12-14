import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OkfError, OkfPersistentBatchOperation, OkfPersistentWriter } from 'okf-search-native';

type Native = typeof import('okf-search-native');
type Upsert = Extract<OkfPersistentBatchOperation, { type: 'upsert' }>;

export const SECTION_ID_LIMIT = 'sectionId must be nonempty and at most 65530 UTF-8 bytes';

export function isSectionIdRejection(
  api: Native,
  error: unknown,
  indexPath: string,
): error is OkfError {
  // 0.9.0 persistent.rs checks this exact term before staging. CACHE_INVALID
  // alone also covers ownership and index errors and is not safe to replay.
  return (
    error instanceof api.OkfError &&
    error.code === 'ERR_OKF_CACHE_INVALID' &&
    error.path === indexPath &&
    error.field === undefined &&
    error.cause instanceof Error &&
    error.cause.message === `invalid persistent index: ${SECTION_ID_LIMIT}`
  );
}

export async function withScratchIndex(
  api: Native,
  work: (check: (upserts: Upsert[]) => Promise<OkfError | undefined>) => Promise<void>,
): Promise<void> {
  const temp = await mkdtemp(join(tmpdir(), 'chronicles-okf-check-'));
  const indexPath = join(temp, 'index');
  const errors: unknown[] = [];
  let writer: OkfPersistentWriter | undefined;
  try {
    const scratch = await api.createPersistentIndex(indexPath);
    writer = scratch;
    await work(async (batch) => {
      try {
        const { refreshError } = await scratch.applyBatch(batch);
        if (refreshError)
          throw new Error(`OKF scratch check committed but could not refresh: ${refreshError}`);
        return undefined;
      } catch (error) {
        if (isSectionIdRejection(api, error, indexPath)) return error;
        throw error;
      }
    });
  } catch (error) {
    errors.push(error);
  }
  try {
    await writer?.close();
  } catch (error) {
    errors.push(error);
  }
  try {
    await rm(temp, { recursive: true, force: true });
  } catch (error) {
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1)
    throw new AggregateError(errors, `OKF scratch check failed: ${errors.map(String).join('; ')}`);
}

export async function rejectedUpserts(
  api: Native,
  upserts: Upsert[],
  signal?: AbortSignal,
): Promise<Set<Upsert>> {
  // The live preflight already identifies the input if there is only one.
  if (upserts.length <= 1) return new Set(upserts);
  const rejected = new Set<Upsert>();
  await withScratchIndex(api, async (check) => {
    // Split only rejected ranges. Each level checks disjoint inputs and each
    // accepted input is staged once, in scratch only. No source reads here.
    const find = async (batch: Upsert[], alreadyRejected = false): Promise<void> => {
      signal?.throwIfAborted();
      if (!alreadyRejected && !(await check(batch))) return;
      if (batch.length === 1) {
        rejected.add(batch[0]!);
      } else {
        const middle = Math.floor(batch.length / 2);
        await find(batch.slice(0, middle));
        await find(batch.slice(middle));
      }
    };
    await find(upserts, true);
  });
  return rejected;
}
