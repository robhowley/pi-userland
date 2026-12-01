// TEMPORARY always-on reviewer diagnosis. Remove this module and its call sites after diagnosis.
// Raw evidence is sensitive. Never forward these records to capture.log, status, or console.
import { randomUUID } from 'node:crypto';
import { closeSync, chmodSync, fchmodSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import { defaultCheckpointFile } from './checkpoints.js';

/** Deliberately exclude headers, endpoints, auth, and the model runtime. */
export function reviewerDebugModel(model: CreateAgentSessionOptions['model']) {
  if (!model) return undefined;
  const { provider, id, api, contextWindow, maxTokens } = model;
  return { provider, id, api, contextWindow, maxTokens };
}

export function createReviewerDebugTrace() {
  let fd: number | undefined;
  let runId: string | undefined;
  let sequence = 0;
  try {
    runId = `${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}`;
    // Outside generated review artifacts, so their disposal cannot remove traces.
    const directory = join(dirname(defaultCheckpointFile()), 'reviewer-debug');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    fd = openSync(join(directory, `${runId}.jsonl`), 'wx', 0o600);
    fchmodSync(fd, 0o600);
  } catch {
    // Best effort only, including path resolution and file creation.
  }
  const write = (event: string, data: unknown) => {
    try {
      if (fd === undefined) return;
      writeFileSync(
        fd,
        JSON.stringify({
          runId,
          sequence: sequence++,
          timestamp: new Date().toISOString(),
          event,
          data,
        }) + '\n',
      );
    } catch {
      // Serialization or disk failure must not replace a review outcome or block cleanup.
    }
  };
  return {
    write,
    check(
      stage: string,
      label: string,
      retainedEstimate: number,
      additionalEstimate: number,
      availableLimit: number,
    ) {
      const totalEstimate = retainedEstimate + additionalEstimate;
      write('budget-check', {
        stage,
        label,
        unit: 'tokens (provider usage plus SDK estimates for unmeasured content)',
        retainedEstimate,
        additionalEstimate,
        totalEstimate,
        availableLimit,
        rejected: totalEstimate > availableLimit,
      });
    },
    close() {
      try {
        if (fd !== undefined) closeSync(fd);
      } catch {
        // Never interfere with SDK/artifact cleanup.
      } finally {
        fd = undefined;
      }
    },
  };
}

export type ReviewerDebugTrace = ReturnType<typeof createReviewerDebugTrace>;
