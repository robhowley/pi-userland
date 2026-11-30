import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CheckpointStore } from '../extensions/remembrancer/checkpoints.js';
import { preserveHandoff, type HandoffInput } from '../extensions/remembrancer/capture-handoff.js';
import { CaptureWorkerOwnership } from '../extensions/remembrancer/capture-jobs.js';

const loaded = vi.hoisted(() => ({ sdk: 0, capture: 0, database: '' }));
vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  loaded.sdk++;
  // Even the first expensive module evaluation must happen under ownership.
  expect(() => CaptureWorkerOwnership.claim(loaded.database)).toThrow('already owns');
  return importOriginal();
});
vi.mock('../extensions/remembrancer/capture.js', () => {
  loaded.capture++;
  expect(() => CaptureWorkerOwnership.claim(loaded.database)).toThrow('already owns');
  return {
    reviewPreparedCapture: async (current: {
      page(): { hasMore: boolean };
      completion(records: never[]): void;
    }) => {
      while (current.page().hasMore) {
        /* consume all evidence */
      }
      current.completion([]);
      return [];
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('loads SDK and capture only after evidence, under singleton ownership', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-imports-'));
  dirs.push(dir);
  const database = join(dir, 'db.sqlite');
  loaded.database = database;
  const inbox = join(dir, 'inbox');
  const agentDir = join(dir, 'agent');
  mkdirSync(agentDir);
  const source = join(dir, 'session.jsonl');
  const header = JSON.stringify({ type: 'session', version: 3, id: 'saved', cwd: dir }) + '\n';
  writeFileSync(source, header);
  const input: HandoffInput = {
    id: 'empty',
    inbox,
    source: { file: source, sessionId: 'saved' },
    execution: {
      cwd: dir,
      agentDir,
      authorization: { autoCapture: true, disabled: false },
      runtime: {
        projectTrusted: false,
        thinkingLevel: 'off',
        model: {
          provider: 'offline',
          id: 'fixture',
          name: 'Fixture',
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:1/v1',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 65536,
          maxTokens: 1024,
        },
      },
    },
  };
  const { runCaptureWorker } = await import('../extensions/remembrancer/capture-worker.js');
  expect([loaded.sdk, loaded.capture]).toEqual([0, 0]);
  await runCaptureWorker({ database, inbox });
  await preserveHandoff(input);
  await runCaptureWorker({ database, inbox });
  const store = new CheckpointStore(database);
  try {
    expect(store.captureJob('empty')?.state).toBe('completed');
  } finally {
    store.close();
  }
  // A completed-only repair wake must stay cheap too.
  await runCaptureWorker({ database, inbox });
  expect([loaded.sdk, loaded.capture]).toEqual([0, 0]);
  writeFileSync(
    source,
    header +
      JSON.stringify({
        type: 'message',
        id: 'promise',
        parentId: null,
        timestamp: '2026-11-16T00:00:00.000Z',
        message: { role: 'user', content: 'Send Maya the comparison', timestamp: Date.now() },
      }) +
      '\n',
  );
  await preserveHandoff({ ...input, id: 'evidence' });
  await runCaptureWorker({ database, inbox });
  expect([loaded.sdk, loaded.capture]).toEqual([1, 1]);
  const finished = new CheckpointStore(database);
  try {
    expect(finished.captureJob('evidence')?.state).toBe('completed');
  } finally {
    finished.close();
  }
});
