import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { discoverSources } from '../extensions/remembrancer/discovery.js';
import {
  prepareReview,
  readSession,
  ReviewBudget,
  ReviewLimitError,
} from '../extensions/remembrancer/evidence.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const message = (id: string, parentId: string | null, text = id) => ({
  type: 'message',
  id,
  parentId,
  timestamp: '2026-01-30',
  message: { role: 'user', content: text },
});
const lines = (...records: unknown[]) =>
  records.map((record) => JSON.stringify(record)).join('\n') + '\n';
function fixture() {
  const dir = fs.mkdtempSync(join(tmpdir(), 'remembrancer-limits-'));
  dirs.push(dir);
  const source = { file: join(dir, 'session.jsonl'), sessionId: 'session', seedSince: null };
  fs.writeFileSync(
    source.file,
    lines({ type: 'session', id: 'session' }, message('old', null), message('new', 'old')),
  );
  return source;
}

it.each([
  { recordBytes: 1 },
  { sourceEntries: 1 },
  { sourceTextBytes: 1 },
  { sourceBytes: 1 },
  { sourceBranches: 0 },
  { sourceBranchEntries: 1 },
])(
  'leaves failed source coverage and enrollment untouched and retries from its checkpoint: %j',
  (limits) => {
    const source = fixture();
    const checkpoint = { ...source, entryId: 'old', since: null };
    const discovery = discoverSources(
      dirname(source.file),
      [],
      '2026-01-01',
      false,
      new ReviewBudget(limits),
    );
    expect(discovery).toMatchObject({
      incomplete: true,
      sources: [],
      newSources: [],
      snapshots: [],
    });
    expect(discovery.warnings.map((warning) => warning.message).join()).toMatch(/limit exceeded/);
    const enrolled = discoverSources(
      dirname(source.file),
      [source],
      null,
      false,
      new ReviewBudget(limits),
    );
    expect(enrolled.sources).toEqual([]);
    const failed = prepareReview(
      [source],
      [checkpoint],
      { requestedSince: '2026-01-01' },
      [],
      new ReviewBudget(limits),
    );
    expect(failed).toMatchObject({
      incomplete: true,
      evidence: [],
      checkpoints: [],
      sourceDefaults: [],
      successfulSources: [],
      snapshots: [],
    });
    expect(failed.warnings.map((warning) => warning.message).join()).toMatch(/limit exceeded/);
    const retry = prepareReview([source], [checkpoint]);
    expect(retry.evidence.map((item) => item.entryId)).toEqual(['new']);
    expect(retry.checkpoints.map((item) => item.entryId)).toEqual(['new']);
  },
);

it.each([{ sources: 0 }, { totalEntries: 0 }, { totalBytes: 0 }, { totalTextBytes: 0 }])(
  'propagates aggregate exhaustion from discovery and preparation: %j',
  (limits) => {
    const source = fixture();
    expect(() =>
      discoverSources(dirname(source.file), [], null, false, new ReviewBudget(limits)),
    ).toThrow(ReviewLimitError);
    expect(() => prepareReview([source], [], undefined, [], new ReviewBudget(limits))).toThrow(
      ReviewLimitError,
    );
  },
);
it('propagates aggregate fanout exhaustion with discovery snapshots', () => {
  const source = fixture();
  const budget = new ReviewBudget({ totalBranchEntries: 0 });
  const discovery = discoverSources(dirname(source.file), [], null, false, budget);
  expect(() =>
    prepareReview(discovery.sources, [], undefined, discovery.snapshots, budget),
  ).toThrow(ReviewLimitError);
});

// The reader now owns file descriptors in Rust. Deterministic append, truncate,
// rewrite, replace and prefix-mutation cases live in native/session-reader's
// filesystem tests, using Rust-only hooks around the same production read loop.

it('reserves unique ordinary fallback paths instead of repeating failed reads', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'remembrancer-ordinary-paths-'));
  dirs.push(dir);
  const missing = { file: join(dir, 'missing.jsonl'), sessionId: 'missing' };
  const repeated = prepareReview(
    [missing, { ...missing, sessionId: 'same-path' }],
    [],
    undefined,
    [],
    new ReviewBudget({ sources: 1 }),
  );
  expect(repeated.incomplete).toBe(true);
  expect(repeated.warnings).toHaveLength(2);
  expect(repeated.checkpoints).toEqual([]);

  expect(() =>
    prepareReview(
      [missing, { file: join(dir, 'other.jsonl'), sessionId: 'other' }],
      [],
      undefined,
      [],
      new ReviewBudget({ sources: 1 }),
    ),
  ).toThrow(ReviewLimitError);
});

it('reuses one discovery snapshot reservation during preparation', () => {
  const source = fixture();
  const budget = new ReviewBudget({ sources: 1 });
  const discovery = discoverSources(
    dirname(source.file),
    [{ ...source, seedSince: null }],
    '2026-01-01',
    false,
    budget,
  );
  expect(discovery.snapshots).toHaveLength(1);
  const review = prepareReview(
    discovery.sources,
    [],
    { requestedSince: '2026-01-01' },
    discovery.snapshots,
    budget,
  );
  expect(review.incomplete).toBe(false);
  expect(review.evidence.map((item) => item.text)).toEqual(['old', 'new']);
});

it('does not charge a failed discovery path again when discovery is retried', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'remembrancer-discovery-repeat-'));
  dirs.push(dir);
  fs.writeFileSync(join(dir, 'broken.jsonl'), '{broken\n');
  const budget = new ReviewBudget({ sources: 1 });
  const first = discoverSources(dir, [], null, false, budget);
  const second = discoverSources(dir, [], null, false, budget);
  expect(first.warnings).toHaveLength(1);
  expect(second.warnings).toHaveLength(1);
  expect(first.incomplete).toBe(true);
  expect(second.incomplete).toBe(true);
});

it('fails after unique discovery candidates consume the source cap', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'remembrancer-discovery-paths-'));
  dirs.push(dir);
  fs.writeFileSync(join(dir, 'first.jsonl'), '{broken\n');
  fs.writeFileSync(join(dir, 'second.jsonl'), '{also broken\n');
  expect(() => discoverSources(dir, [], null, false, new ReviewBudget({ sources: 1 }))).toThrow(
    ReviewLimitError,
  );
});

it('keeps unknown cwd and timestamps without retaining non-string metadata', () => {
  const source = fixture();
  fs.writeFileSync(
    source.file,
    lines({ type: 'session', id: 'session', cwd: {} }, { ...message('old', null), timestamp: {} }),
  );
  expect(readSession(source.file).cwd).toBe('(unknown)');
  const review = prepareReview([source], []);
  expect(review.evidence[0]?.timestamp).toBe('');
  expect(review.warnings.map((warning) => warning.message).join()).toMatch(/timestamp unknown/);
});
