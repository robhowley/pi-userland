import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { getKeybindings, type Terminal, TuiMainScreen, visibleWidth } from '@earendil-works/pi-tui';
import { openProposals, previewText, sourceText } from '../extensions/remembrancer/proposal-ui.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CheckpointStore } from '../extensions/remembrancer/checkpoints.js';
import { captureJob } from './fixtures/capture-job.js';
import type { Evidence } from '../extensions/remembrancer/evidence.js';
import * as evidenceModule from '../extensions/remembrancer/evidence.js';
import {
  REVIEW_RESPONSE_MAX_BYTES,
  serializedResponse,
} from '../extensions/remembrancer/review-pages.js';
import type { Proposal, ProposalDraft } from '../extensions/remembrancer/proposals.js';
import { readProposal } from '../extensions/remembrancer/proposal-read.js';
import { CaptureRetryableError } from '../extensions/remembrancer/capture-jobs.js';
import {
  applyProposal,
  lookupTasks,
  previewProposal,
  resolveProposal,
  snapshot,
  writeTaskChange,
  type TaskExecutor,
  type TaskRecord,
} from '../extensions/remembrancer/taskwarrior.js';

const uuid = '00000000-0000-0000-0000-000000000001';
const record: TaskRecord = {
  uuid,
  status: 'pending',
  description: 'Before',
  project: 'work',
  annotations: [],
};
const evidence: Evidence = {
  file: '/missing/session.jsonl',
  sessionId: 'session',
  branchId: 'leaf',
  entryId: 'leaf',
  editId: null,
  role: 'user',
  text: 'Send comparison',
  cwd: '/work',
  timestamp: '2026-01-01',
  reviewedThrough: null,
};
const stores: CheckpointStore[] = [];
const sourceDirs: string[] = [];
afterEach(() => {
  stores.forEach((s) => s.close());
  stores.length = 0;
  sourceDirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  vi.restoreAllMocks();
});
function seed(
  store: CheckpointStore,
  draft: ProposalDraft = {
    change: {
      operation: 'add',
      fields: { description: 'Send comparison', project: 'work' },
      annotations: ['Saved context'],
    },
    expected: null,
    question: null,
  },
  saved: { explanation?: string; quote?: string } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-task-proposal-'));
  sourceDirs.push(dir);
  const file = join(dir, 'session.jsonl');
  const sessionId = store.sources().length ? `session-${store.sources().length}` : 'session';
  writeFileSync(
    file,
    [
      { type: 'session', id: sessionId, cwd: '/work' },
      {
        type: 'message',
        id: 'leaf',
        parentId: null,
        timestamp: evidence.timestamp,
        message: { role: 'user', content: saved.quote ?? evidence.text },
      },
    ]
      .map((item) => JSON.stringify(item))
      .join('\n'),
  );
  const { owner, attempt, review } = captureJob(store, { file, sessionId });
  while (review.page()['hasMore']) {
    /* deliver all evidence */
  }
  const proposal = store.finishCaptureJob(owner, attempt, [
    {
      ...draft,
      explanation: saved.explanation ?? 'Promised',
      references: [
        {
          sessionId,
          branchId: 'leaf',
          entryId: 'leaf',
          editId: null,
          offset: 0,
          quote: saved.quote ?? 'Send comparison',
        },
      ],
    },
  ])[0]!;
  owner.release();
  rmSync(file);
  return proposal;
}
function durableStore() {
  const dir = mkdtempSync(join(tmpdir(), 'task-proposals-'));
  sourceDirs.push(dir);
  return new CheckpointStore(join(dir, 'index.sqlite'));
}
function setup(draft?: ProposalDraft) {
  const store = durableStore();
  stores.push(store);
  const proposal = seed(store, draft);
  let actual: TaskRecord | null = draft?.expected ? structuredClone(record) : null;
  const execute = vi.fn<TaskExecutor>(async (args, input) => {
    if (args[0] === 'import') {
      actual = JSON.parse(input!)[0];
      return '';
    }
    return JSON.stringify(actual ? [actual] : []);
  });
  return {
    store,
    proposal,
    execute,
    set: (value: TaskRecord | null) => {
      actual = value;
    },
  };
}
it('reads typed complete proposals from a temporary store and rejects stale or missing rows', () => {
  const f = setup();
  const before = f.store.contextGeneration();
  const typed = readProposal(f.store, f.proposal.id, f.proposal.revision);
  expect(typed).toEqual(f.proposal);
  expect(typed.sources[0]!.quote).toBe('Send comparison');
  const edited = f.store.editProposal(f.proposal.id, f.proposal.revision, {
    change: { operation: 'add', fields: { description: 'Renamed deliverable' }, annotations: [] },
    expected: null,
    question: 'Keep the changed name?',
  });
  expect(f.store.contextGeneration()).toBeGreaterThan(before);
  expect(() => readProposal(f.store, f.proposal.id, f.proposal.revision)).toThrow(
    CaptureRetryableError,
  );
  expect(readProposal(f.store, edited.id, edited.revision)).toEqual(edited);
  expect(() => readProposal(f.store, 'missing', 1)).toThrow(CaptureRetryableError);
});

const update: ProposalDraft = {
  change: {
    operation: 'update',
    targetUuid: uuid,
    fields: { description: 'After', project: null },
    annotations: ['Quote'],
  },
  expected: snapshot(record),
  question: null,
};
it.each(['rpc', 'json', 'print', undefined])(
  'independently refuses writes in %s mode before executor',
  async (mode) => {
    const execute = vi.fn<TaskExecutor>();
    await expect(writeTaskChange(() => mode, update.change, record, uuid, execute)).rejects.toThrow(
      /TUI/,
    );
    expect(execute).not.toHaveBeenCalled();
  },
);
it('rechecks mode immediately before the executor boundary', async () => {
  const mode = vi.fn().mockReturnValueOnce('tui').mockReturnValue('rpc');
  const execute = vi.fn<TaskExecutor>();
  await expect(writeTaskChange(mode, update.change, record, uuid, execute)).rejects.toThrow(/TUI/);
  expect(execute).not.toHaveBeenCalled();
});
it('two SQLite connections claim one proposal and retain the approved task snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'proposal-two-writers-'));
  const file = join(dir, 'proposals.db');
  const first = new CheckpointStore(file);
  const second = new CheckpointStore(file);
  const proposal = seed(first, update);
  let actual: TaskRecord = structuredClone(record);
  const execute = vi.fn<TaskExecutor>(async (_args, input) => {
    if (input) {
      actual = JSON.parse(input)[0];
      return '';
    }
    return JSON.stringify([actual]);
  });
  try {
    const preview = await previewProposal(first, proposal.id, execute);
    const results = await Promise.allSettled([
      applyProposal(first, preview, () => 'tui', execute),
      applyProposal(second, preview, () => 'tui', execute),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(execute.mock.calls.filter(([, input]) => input)).toHaveLength(1);
    expect(second.proposal(proposal.id)?.applicationBefore).toEqual(snapshot(record));
  } finally {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
it('writes typed JSON only and verifies full actual record', async () => {
  const f = setup(update);
  const preview = await previewProposal(f.store, f.proposal.id, f.execute);
  const result = await applyProposal(f.store, preview, () => 'tui', f.execute);
  expect(result.state).toBe('applied');
  expect(result.result?.actual).toMatchObject({ description: 'After', project: '' });
  expect(f.execute.mock.calls.filter(([args]) => args[0] === 'import')).toHaveLength(1);
});
it('requires fresh approval for changed task or draft', async () => {
  const f = setup(update);
  const preview = await previewProposal(f.store, f.proposal.id, f.execute);
  f.set({ ...record, description: 'Concurrent change' });
  await expect(applyProposal(f.store, preview, () => 'tui', f.execute)).rejects.toThrow(
    /Preview changed/,
  );
  f.set(record);
  f.store.editProposal(f.proposal.id, 1, { ...update, question: 'Which task?' });
  await expect(applyProposal(f.store, preview, () => 'tui', f.execute)).rejects.toThrow(
    /Preview changed/,
  );
  expect(f.execute.mock.calls.every(([args]) => args.at(-1) === 'export')).toBe(true);
});
it('claims concurrently with only one writer', async () => {
  const f = setup();
  const preview = await previewProposal(f.store, f.proposal.id, f.execute);
  const results = await Promise.allSettled([
    applyProposal(f.store, preview, () => 'tui', f.execute),
    applyProposal(f.store, preview, () => 'tui', f.execute),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(f.execute.mock.calls.filter(([args]) => args[0] === 'import')).toHaveLength(1);
});
it('resolves already satisfied without writing', async () => {
  const f = setup(update);
  f.set({
    ...record,
    description: 'After',
    project: '',
    annotations: [{ entry: '20260101T000000Z', description: 'Quote' }],
  });
  const result = await applyProposal(
    f.store,
    await previewProposal(f.store, f.proposal.id, f.execute),
    () => 'tui',
    f.execute,
  );
  expect(result.state).toBe('already_satisfied');
  expect(f.execute.mock.calls.every(([args]) => args.at(-1) === 'export')).toBe(true);
});
it('preserves partial failure and prevents replay', async () => {
  const f = setup(update);
  const execute: TaskExecutor = async (args, input) => {
    if (input) {
      f.set({ ...record, description: 'After' });
      throw new Error('disk failure after partial write');
    }
    return f.execute(args);
  };
  const result = await applyProposal(
    f.store,
    await previewProposal(f.store, f.proposal.id, execute),
    () => 'tui',
    execute,
  );
  expect(result.state).toBe('uncertain');
  expect(result.result).toMatchObject({
    error: expect.stringContaining('disk failure'),
    actual: { description: 'After', project: 'work' },
  });
  await expect(
    applyProposal(
      f.store,
      await previewProposal(f.store, f.proposal.id, execute),
      () => 'tui',
      execute,
    ),
  ).rejects.toThrow(/cannot be replayed/);
});
it('successful external write plus failed local outcome retains claim; explicit resolution only reads', async () => {
  const f = setup();
  const persist = vi.spyOn(f.store, 'recordProposalResult').mockImplementationOnce(() => {
    throw new Error('local disk full');
  });
  await expect(
    applyProposal(
      f.store,
      await previewProposal(f.store, f.proposal.id, f.execute),
      () => 'tui',
      f.execute,
    ),
  ).rejects.toThrow(/disk full/);
  expect(f.store.proposal(f.proposal.id)?.state).toBe('applying');
  persist.mockRestore();
  const reopened = await previewProposal(f.store, f.proposal.id, f.execute);
  await expect(applyProposal(f.store, reopened, () => 'tui', f.execute)).rejects.toThrow(
    /cannot be replayed/,
  );
  const result = await resolveProposal(f.store, reopened, () => 'tui', f.execute);
  expect(result.state).toBe('already_satisfied');
  expect(f.execute.mock.calls.filter(([args]) => args[0] === 'import')).toHaveLength(1);
});
it.each(['rpc', 'json', 'print', undefined])(
  'UI refuses %s without task or UI calls',
  async (mode) => {
    const f = setup();
    const custom = vi.fn();
    await expect(
      openProposals({ mode, ui: { custom } } as unknown as ExtensionContext, f.store, f.execute),
    ).rejects.toThrow(/TUI/);
    expect(custom).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
  },
);
it('complete preview and missing-source view preserve all exact values', async () => {
  const f = setup(update);
  const text = previewText(await previewProposal(f.store, f.proposal.id, f.execute));
  for (const value of [
    uuid,
    'Before',
    'After',
    'work',
    'null',
    'Quote',
    'Promised',
    'Send comparison',
  ])
    expect(text).toContain(value);
  expect(sourceText(f.proposal)).toContain(f.proposal.sources[0]!.file);
  expect(sourceText(f.proposal)).toContain('Send comparison');
  expect(sourceText(f.proposal)).toContain('Extra file context is unavailable');
});
it('expanded evidence stays bounded with many huge sources while proposed writes remain exact', async () => {
  const f = setup(update);
  const readSource = vi.spyOn(evidenceModule, 'readSession');
  const preview = await previewProposal(f.store, f.proposal.id, f.execute);
  const original = previewText(preview);
  const supportingQuote = 'Supporting passage '.repeat(20_000);
  const laterQuote = 'HIDDEN_LATER_QUOTE'.repeat(20_000);
  const sources = Array.from({ length: 10_000 }, (_, index) => ({
    ...f.proposal.sources[0]!,
    entryId: `entry-${index}`,
    quote: index === 0 ? supportingQuote : laterQuote,
  }));
  const text = previewText({ ...preview, proposal: { ...preview.proposal, sources } });
  expect(text).toContain('Evidence: 10000 saved reference(s)');
  expect(text).toContain('Supporting quote (shortened)');
  expect(text).toContain('…');
  expect(text).not.toContain('HIDDEN_LATER_QUOTE');
  expect(text.length).toBeLessThan(original.length + 500);
  expect(text.split('Evidence:')[0]).toBe(original.split('Evidence:')[0]);
  expect(readSource).not.toHaveBeenCalled();
});

it('saved huge quote fragments reconstruct exact Unicode and controls without the original transcript', () => {
  const f = setup();
  const quote = 'x'.repeat(2047) + '😀' + '中é\n"\\\u0000\u001b\u009b'.repeat(12_000);
  const proposal = {
    ...f.proposal,
    sources: [{ ...f.proposal.sources[0]!, offset: 17, quote }],
  };
  const fragments: string[] = [];
  let end = 0;
  for (let page = 0; end < quote.length; page++) {
    const text = sourceText(proposal, 0, page);
    expect(terminalControls(text)).toEqual([]);
    expect(text).toContain('Extra file context is unavailable');
    expect(text).toContain('Excerpt offset: 17');
    const range = text.match(/quote units (\d+)-(\d+)\//)!;
    expect(Number(range[1])).toBe(end);
    end = Number(range[2]);
    const fragment = JSON.parse(
      text.split('Saved quote fragment (JSON, exact):\n')[1]!.split('\n')[0]!,
    ) as string;
    expect(fragment.length).toBeLessThanOrEqual(2049);
    expect(fragment.charCodeAt(0) >= 0xdc00 && fragment.charCodeAt(0) <= 0xdfff).toBe(false);
    expect(
      fragment.charCodeAt(fragment.length - 1) >= 0xd800 &&
        fragment.charCodeAt(fragment.length - 1) <= 0xdbff,
    ).toBe(false);
    expect(fragment).toBe(quote.slice(Number(range[1]), end));
    fragments.push(fragment);
    expect(text.length).toBeLessThan(15_000);
  }
  expect(fragments.join('')).toBe(quote);
  expect(f.execute).not.toHaveBeenCalled();
});

function sourceFixture(before = 'Earlier context', quote = evidence.text) {
  const f = setup();
  const dir = mkdtempSync(join(tmpdir(), 'remembrancer-source-'));
  sourceDirs.push(dir);
  const file = join(dir, 'session.jsonl');
  const records: unknown[] = [{ type: 'session', id: 'session', cwd: '/work' }];
  let parentId: string | null = null;
  for (const [id, text] of [
    ['outside-before', 'Outside preceding window'],
    ['before', before],
    ['reply', 'Supporting reply'],
    ['leaf', quote],
    ['after', 'Following context'],
    ['boundary', 'Saved branch boundary'],
    ['outside-after', 'Outside saved branch'],
  ]) {
    records.push({
      type: 'message',
      id,
      parentId,
      timestamp: evidence.timestamp,
      message: { role: id === 'reply' ? 'assistant' : 'user', content: text },
    });
    parentId = id!;
  }
  records.push(
    {
      type: 'context_edit',
      id: 'new-edit',
      parentId,
      targetId: 'leaf',
      timestamp: evidence.timestamp,
      replacement: { content: 'Newer replacement' },
    },
    {
      type: 'message',
      id: 'other-branch',
      parentId: null,
      message: { role: 'user', content: 'Wrong branch content' },
    },
  );
  writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n'));
  Object.assign(f.proposal.sources[0]!, { file, branchId: 'boundary', quote });
  return { ...f, file };
}
it('Source shows bounded surrounding messages on the saved branch, not a newer edit', () => {
  const hostile = 'Earlier context\u001b[31m\u009b31m\u009dtitle\u0007\r\t\b';
  const f = sourceFixture(hostile);
  const text = sourceText(f.proposal);
  expect(terminalControls(text)).toEqual([]);
  expect(text).toContain('Earlier context\\u001b[31m\\u009b31m\\u009dtitle\\u0007\\r\\t\\b');
  for (const value of [
    'Send comparison',
    'Earlier context',
    'Supporting reply',
    'Following context',
    'Saved branch boundary',
    'assistant',
    'Session: "session"',
    'Branch: "boundary"',
    'Entry: "leaf"',
    'Edit: null',
  ])
    expect(text).toContain(value);
  for (const value of [
    'Outside preceding window',
    'Outside saved branch',
    'Wrong branch content',
    'Newer replacement',
    'unavailable',
  ])
    expect(text).not.toContain(value);
  expect(f.execute).not.toHaveBeenCalled();
});
it('optional transcript context includes only the displayed fragment of a huge saved quote', () => {
  const quote = 'FIRST_PAGE' + 'x'.repeat(2048 - 'FIRST_PAGE'.length) + 'SECOND_PAGE';
  const f = sourceFixture('Earlier context', quote);
  const reads = vi.spyOn(evidenceModule, 'readSession');
  const text = sourceText(f.proposal, 0, 1);
  expect(text).toContain('SECOND_PAGE');
  expect(text).not.toContain('FIRST_PAGE');
  expect(text).toContain('Earlier context');
  expect(text).toContain('Local context');
  expect(reads).toHaveBeenCalledOnce();
});

it('Source caps additional context while always retaining the saved exact quote', () => {
  const f = sourceFixture('x'.repeat(100_000));
  const text = sourceText(f.proposal);
  expect(text).toContain('Send comparison');
  expect(text).toContain('Additional context omitted at the display limit');
  expect(Buffer.byteLength(text)).toBeLessThan(REVIEW_RESPONSE_MAX_BYTES + 1024);
});
it.each([
  'missing',
  'corrupt',
  'session',
  'branch',
  'entry',
  'edit',
  'quote',
  'offset',
  'unreadable',
  'limits',
])('Source retains saved quote and identifiers when %s prevents matching context', (failure) => {
  const f = sourceFixture();
  const source = f.proposal.sources[0]!;
  if (failure === 'missing') rmSync(f.file);
  if (failure === 'corrupt') writeFileSync(f.file, '{bad json');
  if (failure === 'session') source.sessionId = 'different';
  if (failure === 'branch') source.branchId = 'other-branch';
  if (failure === 'entry') source.entryId = 'gone';
  if (failure === 'edit') source.branchId = 'new-edit';
  if (failure === 'quote') source.quote = 'Original saved quote';
  if (failure === 'offset') source.offset = 1;
  if (failure === 'unreadable' || failure === 'limits')
    vi.spyOn(evidenceModule, 'readSession').mockImplementation(() => {
      throw new Error(failure);
    });
  const text = sourceText(f.proposal);
  expect(text).toContain(JSON.stringify(source.quote));
  expect(text).toContain(`Session: ${JSON.stringify(source.sessionId)}`);
  expect(text).toContain(`Branch: ${JSON.stringify(source.branchId)}`);
  expect(text).toContain(`Entry: ${JSON.stringify(source.entryId)}`);
  expect(text).toContain('Extra file context is unavailable');
  expect(text).not.toContain('Local context');
  expect(f.execute).not.toHaveBeenCalled();
});
it('Source accepts the exact saved edit but rejects an edit from another branch', () => {
  const f = sourceFixture();
  Object.assign(f.proposal.sources[0]!, {
    branchId: 'new-edit',
    editId: 'new-edit',
    quote: 'Newer replacement',
  });
  expect(sourceText(f.proposal)).toContain('Local context');
  f.proposal.sources[0]!.branchId = 'boundary';
  expect(sourceText(f.proposal)).toContain('Extra file context is unavailable');
});
it('Enter, Source, paging, edit, navigation and closing never authorize task writes', async () => {
  const f = setup();
  seed(f.store);
  const readSource = vi.spyOn(evidenceModule, 'readSession');
  const editor = vi.fn(async () =>
    JSON.stringify({
      change: { operation: 'add', fields: { description: 'Edited' }, annotations: ['Link'] },
      expected: null,
      question: null,
    }),
  );
  await driveUI(
    f.store,
    f.execute,
    async (screen) => {
      expect(readSource).not.toHaveBeenCalled();
      await screen.press(keys.enter);
      expect(readSource).not.toHaveBeenCalled();
      await screen.press('s');
      expect(readSource).toHaveBeenCalledOnce();
      await screen.press(keys.pageDown);
      await screen.press(keys.pageUp);
      await screen.press(keys.escape);
      await screen.press('e');
      expect(editor).toHaveBeenCalledOnce();
      await screen.press(keys.down);
      await screen.press(keys.enter);
      expect(readSource).toHaveBeenCalledOnce();
    },
    { editor },
  );
  expect(
    f.store
      .proposals()
      .some(
        (p) =>
          p.draft?.change.operation === 'add' && p.draft.change.fields.description === 'Edited',
      ),
  ).toBe(true);
  expect(f.execute).not.toHaveBeenCalled();
});

it('a failed task preview retains saved rationale and quotes without reading sources', async () => {
  const f = setup(update);
  const readSource = vi.spyOn(evidenceModule, 'readSession');
  const execute = vi.fn<TaskExecutor>(async () => {
    throw new Error('Task unavailable');
  });
  await driveUI(f.store, execute, async (screen) => {
    await screen.press(keys.enter);
    const text = await screen.pages();
    for (const value of ['Task unavailable', 'Send comparison', 'Promised'])
      expect(text).toContain(value);
    expect(readSource).not.toHaveBeenCalled();
    for (let page = 0; page < 20; page++) await screen.press(keys.pageUp);
    await screen.press(keys.apply);
    expect(await screen.pages()).toContain('Task unavailable');
    expect(f.store.proposal(f.proposal.id)?.state).toBe('pending');
  });
  expect(execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
  expect(readSource).not.toHaveBeenCalled();
});

it('retains unexpected actual output when verification cannot validate a snapshot', async () => {
  const f = setup(update);
  const execute: TaskExecutor = async (args, input) => {
    if (input) {
      f.set({ ...record, description: 'After', priority: 'unexpected' });
      return '';
    }
    return f.execute(args);
  };
  const result = await applyProposal(
    f.store,
    await previewProposal(f.store, f.proposal.id, execute),
    () => 'tui',
    execute,
  );
  expect(result.result).toMatchObject({
    state: 'uncertain',
    verified: null,
    actual: { priority: 'unexpected' },
    error: expect.stringContaining('Invalid priority'),
  });
});
it.each(['short', 'unicode', 'escaped'])(
  'paginates %s task records within the byte limit without dropping data',
  async (kind) => {
    const description =
      kind === 'short' ? 'Note' : kind === 'unicode' ? '🙂'.repeat(2000) : '"\\\n'.repeat(1500);
    const records = Array.from({ length: 53 }, (_, index) => ({
      ...record,
      uuid: `00000000-0000-0000-0000-${String(index + 1).padStart(12, '0')}`,
      annotations: [{ entry: '20261101T000000Z', description }],
      custom: 'Preserve unknown fields',
    }));
    const execute = vi.fn<TaskExecutor>().mockResolvedValue(JSON.stringify(records));
    const restored: TaskRecord[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await lookupTasks({ status: 'pending', offset }, execute);
      expect(Buffer.byteLength(serializedResponse(page), 'utf8')).toBeLessThanOrEqual(
        REVIEW_RESPONSE_MAX_BYTES,
      );
      expect(page.tasks.length).toBeGreaterThan(0);
      expect(page.tasks.length).toBeLessThanOrEqual(50);
      if (offset === 0) {
        if (kind === 'short') expect(page.tasks).toHaveLength(50);
        else expect(page.tasks.length).toBeLessThan(50);
      }
      restored.push(...page.tasks);
      expect(page.nextOffset).toBe(restored.length < records.length ? restored.length : null);
      offset = page.nextOffset;
    }
    expect(restored).toEqual(records);
    expect(execute).toHaveBeenCalledWith(['status:pending', 'export']);
    expect(await lookupTasks({ offset: records.length }, execute)).toEqual({
      tasks: [],
      nextOffset: null,
    });
  },
);

it('identifies a single task that cannot fit rather than truncating or skipping it', async () => {
  const oversized = {
    ...record,
    uuid: '00000000-0000-0000-0000-000000000002',
    description: 'x'.repeat(REVIEW_RESPONSE_MAX_BYTES),
  };
  const execute = vi.fn<TaskExecutor>().mockResolvedValue(JSON.stringify([record, oversized]));
  expect(await lookupTasks({}, execute)).toEqual({ tasks: [record], nextOffset: 1 });
  await expect(lookupTasks({ offset: 1 }, execute)).rejects.toThrow(
    `Task ${oversized.uuid} cannot fit within the ${REVIEW_RESPONSE_MAX_BYTES}-byte response limit`,
  );
});

it('fixed read-only lookup rejects command/filter injection', async () => {
  const execute = vi.fn<TaskExecutor>();
  await expect(lookupTasks({ uuid: 'all delete' }, execute)).rejects.toThrow(/UUID/);
  expect(execute).not.toHaveBeenCalled();
});
it('unresolved questions block claims and writes until an edited draft resolves them', async () => {
  const f = setup({ ...update, question: 'Which obligation?' });
  const preview = await previewProposal(f.store, f.proposal.id, f.execute);
  await expect(applyProposal(f.store, preview, () => 'tui', f.execute)).rejects.toThrow(/question/);
  expect(f.store.proposal(f.proposal.id)?.state).toBe('pending');
  expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
  f.store.editProposal(f.proposal.id, 1, update);
  await expect(applyProposal(f.store, preview, () => 'tui', f.execute)).rejects.toThrow(
    /Preview changed/,
  );
  const fresh = await previewProposal(f.store, f.proposal.id, f.execute);
  expect((await applyProposal(f.store, fresh, () => 'tui', f.execute)).state).toBe('applied');
});

it('persists the claim and approved snapshot before sending literal typed JSON', async () => {
  const f = setup(update);
  const literal = 'rc.hooks=on +tag "quotes" $(touch nope)';
  f.store.editProposal(f.proposal.id, 1, {
    ...update,
    change: {
      ...update.change,
      operation: 'update',
      targetUuid: uuid,
      fields: { description: literal, tags: ['one', 'two'], depends: [uuid] },
      annotations: ['Quote', 'Quote'],
    },
  });
  f.set({ ...record, custom: 'Retain unknown attributes' });
  const execute: TaskExecutor = async (args, input) => {
    if (input) {
      const claimed = f.store.proposal(f.proposal.id)!;
      expect(claimed.state).toBe('applying');
      expect(claimed.claim).toBeTruthy();
      expect(claimed.applicationBefore).toEqual(snapshot(record));
      expect(args).toEqual(['import', '-']);
      expect(JSON.parse(input)).toMatchObject([
        {
          uuid,
          description: literal,
          custom: 'Retain unknown attributes',
          tags: ['one', 'two'],
          depends: [uuid],
          annotations: [{ description: 'Quote' }],
        },
      ]);
      expect(JSON.parse(input)[0].annotations).toHaveLength(1);
    }
    return f.execute(args, input);
  };
  const result = await applyProposal(
    f.store,
    await previewProposal(f.store, f.proposal.id, execute),
    () => 'tui',
    execute,
  );
  expect(result.state).toBe('applied');
  expect(result.result?.actual?.['custom']).toBe('Retain unknown attributes');
});

it.each(['wrong record', 'missing result', 'verification error'])(
  'records uncertainty on %s without trusting import success',
  async (failure) => {
    const f = setup(update);
    let written = false;
    const execute: TaskExecutor = async (args, input) => {
      if (input) {
        written = true;
        return '';
      }
      if (written && failure === 'verification error') throw new Error('export unavailable');
      if (written && failure === 'missing result') return '[]';
      return f.execute(args);
    };
    const result = await applyProposal(
      f.store,
      await previewProposal(f.store, f.proposal.id, execute),
      () => 'tui',
      execute,
    );
    expect(result.state).toBe('uncertain');
    expect(result.result?.error).toBeTruthy();
    await expect(
      applyProposal(
        f.store,
        await previewProposal(f.store, f.proposal.id, f.execute),
        () => 'tui',
        f.execute,
      ),
    ).rejects.toThrow(/cannot be replayed/);
    await expect(
      resolveProposal(
        f.store,
        await previewProposal(f.store, f.proposal.id, f.execute),
        () => 'tui',
        f.execute,
      ),
    ).rejects.toThrow(/No retry performed.*manually/);
    expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
  },
);

it('an import error remains uncertain even when export matches, until explicit read-only resolution', async () => {
  const f = setup(update);
  const execute: TaskExecutor = async (args, input) => {
    const output = await f.execute(args, input);
    if (input) throw new Error('lost success acknowledgement');
    return output;
  };
  const uncertain = await applyProposal(
    f.store,
    await previewProposal(f.store, f.proposal.id, execute),
    () => 'tui',
    execute,
  );
  expect(uncertain.state).toBe('uncertain');
  expect(uncertain.result?.actual).toMatchObject({ description: 'After' });
  await expect(
    applyProposal(
      f.store,
      await previewProposal(f.store, f.proposal.id, execute),
      () => 'tui',
      execute,
    ),
  ).rejects.toThrow(/cannot be replayed/);
  const result = await resolveProposal(
    f.store,
    await previewProposal(f.store, f.proposal.id, execute),
    () => 'tui',
    execute,
  );
  expect(result.state).toBe('already_satisfied');
  expect(f.execute.mock.calls.filter(([, input]) => input)).toHaveLength(1);
});

it('explicit resolution rechecks the displayed record and never retries an interrupted write', async () => {
  const f = setup(update);
  const claim = f.store.claimProposal(f.proposal.id, 1, snapshot(record));
  expect(claim.state).toBe('applying');
  const preview = await previewProposal(f.store, f.proposal.id, f.execute);
  f.set({
    ...record,
    description: 'After',
    project: '',
    annotations: [{ entry: '20260101T000000Z', description: 'Quote' }],
  });
  await expect(resolveProposal(f.store, preview, () => 'tui', f.execute)).rejects.toThrow(
    /Preview changed/,
  );
  const resolved = await resolveProposal(
    f.store,
    await previewProposal(f.store, f.proposal.id, f.execute),
    () => 'tui',
    f.execute,
  );
  expect(resolved.state).toBe('already_satisfied');
  expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
});

it('completes the exact target while retaining existing annotations and attributes', async () => {
  const f = setup({
    change: { operation: 'complete', targetUuid: uuid, annotations: ['Quote'] },
    expected: snapshot(record),
    question: null,
  });
  f.set({
    ...record,
    custom: 'Keep',
    annotations: [{ entry: '20260101T000000Z', description: 'Existing' }],
  });
  const result = await applyProposal(
    f.store,
    await previewProposal(f.store, f.proposal.id, f.execute),
    () => 'tui',
    f.execute,
  );
  expect(result.state).toBe('applied');
  expect(result.result?.actual).toMatchObject({
    uuid,
    status: 'completed',
    custom: 'Keep',
    annotations: [{ description: 'Existing' }, { description: 'Quote' }],
  });
});

it('preview shows the actual target and changed project, not the old extraction snapshot', async () => {
  const f = setup({
    ...update,
    change: { operation: 'update', targetUuid: uuid, fields: { waitingon: null }, annotations: [] },
  });
  f.set({
    ...record,
    project: 'Current project',
    description: 'Actual description',
    waitingon: 'Actual prerequisite',
    custom: 'Unchanged custom attribute',
    annotations: [{ entry: '20260101T000000Z', description: 'Unchanged annotation' }],
  });
  await driveUI(f.store, f.execute, async (screen) => {
    await screen.press(keys.enter);
    const text = (await screen.pages()).replace(/[\s│█]/gu, '');
    for (const line of [
      'Actual description',
      'project "Current project" (current)',
      'Saved fallback description (not current): "Before"',
      'Saved fallback project (not current): "work"',
      'waitingon: "Actual prerequisite" → null',
    ])
      expect(text).toContain(line.replace(/\s/gu, ''));
    for (const omitted of [
      'Unchanged annotation',
      'Unchanged custom attribute',
      '"uuid":',
      '"annotations":',
    ])
      expect(text).not.toContain(omitted.replace(/\s/gu, ''));
  });
});

const keys = {
  enter: '\r',
  escape: '\u001b',
  up: '\u001b[A',
  down: '\u001b[B',
  pageDown: '\u001b[6~',
  pageUp: '\u001b[5~',
  left: '\u001b[D',
  right: '\u001b[C',
  apply: '\u0001',
};
type UIFactory = Parameters<ExtensionContext['ui']['custom']>[0];
type UIComponent = Awaited<ReturnType<UIFactory>>;

// Model custom() ownership, including done -> editor -> a fresh custom instance.
// Use Pi's overlay layout with a no-op terminal, never a Taskwarrior process or personal store.
async function driveUI(
  store: CheckpointStore,
  execute: TaskExecutor,
  actions: (screen: {
    lines(): string[];
    text(): string;
    press(key: string, paint?: boolean): Promise<void>;
    pressSync(key: string): void;
    pages(): Promise<string>;
    resize(columns: number, rows: number): void;
    active(): boolean;
    custom: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
  options: {
    columns?: number;
    rows?: number;
    editor?: (title: string, initial: string) => Promise<string | undefined>;
  } = {},
) {
  const terminal = {
    columns: options.columns ?? 80,
    rows: options.rows ?? 32,
    write() {},
    hideCursor() {},
  };
  const tui = new TuiMainScreen(terminal as unknown as Terminal);
  vi.spyOn(tui, 'requestRender').mockImplementation(() => {});
  let rendered: string[] = [];
  let active: UIComponent | undefined;
  let finished = false;
  const custom = vi.fn(
    async (factory: UIFactory, _options?: Parameters<ExtensionContext['ui']['custom']>[1]) => {
      let complete!: (value: unknown) => void;
      const result = new Promise((resolve) => {
        complete = resolve;
      });
      active = await factory(
        tui,
        {
          fg: (_color: string, text: string) => text,
          bg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        } as Parameters<UIFactory>[1],
        getKeybindings() as Parameters<UIFactory>[2],
        (value) => {
          handle.hide();
          active = undefined;
          complete(value);
        },
      );
      const component = active;
      const handle = tui.showOverlay(
        {
          render(width) {
            rendered = component.render(width);
            return rendered;
          },
          invalidate: () => component.invalidate(),
        },
        typeof _options?.overlayOptions === 'function'
          ? _options.overlayOptions()
          : _options?.overlayOptions,
      );
      return result;
    },
  );
  const ctx = {
    mode: 'tui',
    ui: { custom, editor: options.editor ?? vi.fn(async () => undefined), notify: vi.fn() },
  } as unknown as ExtensionContext;
  const running = openProposals(ctx, store, execute).finally(() => {
    finished = true;
  });
  // Attach immediately so a failed asynchronous service does not become unhandled.
  void running.catch(() => {});
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const screen = {
    lines() {
      expect(active, 'an overlay must own input').toBeDefined();
      tui.renderNow();
      return rendered;
    },
    text() {
      return this.lines().join('\n');
    },
    async press(key: string, paint = true) {
      expect(active, 'keys must be delivered only to the active custom component').toBeDefined();
      if (paint) tui.renderNow();
      active!.handleInput?.(key);
      await settle();
      if (active) tui.renderNow();
    },
    // Dispatch only, without waiting or painting. Use only for known synchronous input.
    pressSync(key: string) {
      expect(active, 'keys must be delivered only to the active custom component').toBeDefined();
      active!.handleInput?.(key);
    },
    async pages() {
      const pages = [this.text()];
      // Stop at the observable lower endpoint, not at a guessed content length.
      for (let page = 0; page < 200; page++) {
        await this.press(keys.pageDown);
        const next = this.text();
        if (next === pages.at(-1)) return pages.join('\n');
        pages.push(next);
      }
      throw new Error('Paging did not reach a stable lower endpoint');
    },
    resize(columns: number, rows: number) {
      Object.assign(terminal, { columns, rows });
      active?.invalidate();
    },
    active: () => active !== undefined,
    custom,
  };
  await settle();
  try {
    await actions(screen);
  } finally {
    // Escape unwinds inspection, Source/History and expansion before closing Inbox.
    for (let level = 0; level < 8 && !finished; level++) {
      if (active) await screen.press(keys.escape);
      else await settle();
    }
    await vi.waitFor(() => expect(finished, 'all custom interactions must close').toBe(true));
    await running;
  }
}

it('formats only visible collapsed summaries in a large Inbox', async () => {
  const f = setup();
  let formatted = 0;
  const rows = Array.from(
    { length: 2000 },
    (_, index): Proposal => ({
      ...f.proposal,
      id: String(index).padStart(4, '0'),
      change: {
        operation: 'add',
        fields: {
          project: 'work',
          get description() {
            formatted++;
            return `Task ${String(index).padStart(4, '0')}`;
          },
        },
        annotations: [],
      },
    }),
  );
  vi.spyOn(f.store, 'proposals').mockImplementation((_state, offset = 0, limit = 50) =>
    rows.slice(offset, offset + limit),
  );
  await driveUI(f.store, f.execute, async (screen) => {
    const paint = () => {
      formatted = 0;
      const text = screen.text();
      expect(formatted).toBeLessThanOrEqual(32);
      expect(text).toContain('Inbox (2000)');
      expect(text).toContain('/2001');
      return text;
    };
    expect(paint()).toContain(' > ▸ Task 0000');
    await screen.press(keys.pageDown);
    expect(paint()).not.toContain('Task 0000');
    await screen.press(keys.down);
    expect(paint()).toContain(' > ▸ Task 0001');
    await screen.press(keys.pageDown);
    await screen.press(keys.pageUp);
    expect(paint()).toContain('Task 0001');
    screen.resize(48, 24);
    expect(paint()).toContain(' > ▸ Task 0001');
    screen.resize(20, 10);
    formatted = 0;
    expect(screen.text()).toContain('Resize terminal');
    expect(formatted).toBe(0);
    screen.resize(100, 40);
    expect(paint()).toContain(' > ▸ Task 0001');
    await screen.press(keys.enter);
    expect(screen.text()).toContain('Proposed changes');
    expect(screen.text()).toContain('Task 0001');
    expect(screen.text()).not.toContain('Task 0002');
    await screen.press(keys.enter);
    expect(paint()).toContain(' > ▸ Task 0001');
  });
});

it.each([
  [80, 68],
  [120, 80],
])('sparse Inbox uses an 18-row floor and content-fit review at %ix%i', async (columns, rows) => {
  const f = setup();
  await driveUI(
    f.store,
    f.execute,
    async (screen) => {
      const collapsed = screen.lines();
      expect(collapsed).toHaveLength(18);
      expect(collapsed.join('\n')).not.toContain('█');
      expect(collapsed.join('\n')).toContain('Rows 1-2/2');
      await screen.press(keys.enter);
      const expanded = screen.lines();
      expect(expanded.length).toBeGreaterThanOrEqual(collapsed.length);
      expect(expanded.length).toBeLessThan(42);
      expect(expanded.join('\n')).not.toContain('█');
      const range = expanded.join('\n').match(/Rows (\d+)-(\d+)\/(\d+)/)!;
      expect(range[1]).toBe('1');
      expect(range[2]).toBe(range[3]);
      const detailRows = expanded.filter((line) => line.slice(1, 8) === '     │ ');
      expect(detailRows).toHaveLength(Number(range[3]));
      for (const key of [keys.pageDown, keys.down, keys.up, keys.right]) {
        await screen.press(key);
        expect(screen.lines()).toEqual(expanded);
      }
      await screen.press(keys.enter);
      expect(screen.lines()).toEqual(collapsed);
    },
    { columns, rows },
  );
  expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
});

it.each([
  [80, 68],
  [48, 100],
])(
  'long Inbox review caps at 42 rows and survives short resize at %ix%i',
  async (columns, rows) => {
    const f = setup({
      change: {
        operation: 'add',
        fields: { description: 'Long review', project: 'work' },
        annotations: Array.from({ length: 90 }, (_, index) => `Review detail ${index}`),
      },
      expected: null,
      question: null,
    });
    await driveUI(
      f.store,
      f.execute,
      async (screen) => {
        await screen.press(keys.enter);
        const first = screen.lines();
        expect(first).toHaveLength(42);
        expect(first.join('\n')).toContain('█');
        const pin = first.findIndex((line) => line.includes(' > ▾ Long review'));
        expect(pin).toBeGreaterThan(0);
        const cue = first.findIndex((line) => line.startsWith('│Rows '));
        const pageSize = cue - pin - 1;
        await screen.press(keys.pageDown);
        const second = screen.lines();
        expect(second).toHaveLength(42);
        expect(second.slice(pin - 1, pin + 1)).toEqual(first.slice(pin - 1, pin + 1));
        expect(second.slice(cue + 1)).toEqual(first.slice(cue + 1));
        expect(Number(second.join('\n').match(/Rows (\d+)-/)![1])).toBe(pageSize + 1);
        expect(second.every((line) => visibleWidth(line) <= columns)).toBe(true);
        for (const [width, height] of [
          [80, 24],
          [48, 32],
        ]) {
          screen.resize(width!, height!);
          await screen.press(keys.pageDown, false);
          const frame = screen.lines();
          expect(frame.length).toBeLessThanOrEqual(height! - 2);
          expect(frame.join('\n')).not.toContain('Resize terminal');
          expect(frame.join('\n')).toContain(' > ▾ Long review');
          expect(frame.join('\n')).toContain('Enter never applies.');
          expect(frame.every((line) => visibleWidth(line) <= width!)).toBe(true);
        }
        expect(await screen.pages()).toContain('Review detail 89');
      },
      { columns, rows },
    );
    expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
  },
);

it.each([
  [80, 24],
  [48, 32],
])('grouped Inbox aligns columns and pins the selected draft at %ix%i', async (columns, rows) => {
  const f = setup(update);
  const savedDraft: ProposalDraft = {
    ...update,
    change: {
      operation: 'update',
      targetUuid: uuid,
      fields: {
        description: 'Send the ranking scorecard',
        project: 'work.ranking',
        due: '20261210T170000Z',
      },
      annotations: ['Include the results.'],
    },
  };
  const queue: Proposal[] = [
    { ...f.proposal, id: 'a', draft: savedDraft },
    {
      ...f.proposal,
      id: 'b',
      change: { operation: 'complete', targetUuid: uuid, annotations: [] },
      expected: snapshot({
        ...record,
        description: 'Close the parity follow-up',
        project: 'work.ranking',
      }),
    },
    {
      ...f.proposal,
      id: 'c',
      change: {
        operation: 'add',
        fields: { description: '界😀 Audit capture retries', project: 'work.remembrancer' },
        annotations: [],
      },
    },
    {
      ...f.proposal,
      id: 'd',
      state: 'uncertain',
      change: {
        operation: 'update',
        targetUuid: uuid,
        fields: { tags: ['verified'] },
        annotations: [],
      },
      expected: snapshot({
        ...record,
        description: 'Check the task export',
        project: 'work.remembrancer',
      }),
    },
  ];
  vi.spyOn(f.store, 'proposals').mockImplementation((_state, offset = 0, limit = 50) =>
    queue.slice(offset, offset + limit),
  );
  vi.spyOn(f.store, 'proposal').mockImplementation((id) => queue.find((item) => item.id === id));
  f.set({
    ...record,
    id: 42,
    description: 'Send the ranking scorecard',
    project: 'work.ranking',
    due: '20261208T170000Z',
  });
  await driveUI(
    f.store,
    f.execute,
    async (screen) => {
      const lines = screen.lines();
      const inside = lines.map((line) => line.slice(1, -1).trimEnd());
      const heading = inside.findIndex(
        (line) => line.includes('Proposal') && line.includes('Change'),
      );
      const attentionHeading = inside.findIndex((line) => line.includes('Attention'));
      const group = attentionHeading + 2;
      expect(inside[heading - 1]).toContain('Task proposals');
      expect(inside[attentionHeading + 1]).toBe('');
      expect(inside[group]).toBe('   work.ranking');
      expect(inside[group + 1]).toMatch(/^ > ▸ /u);
      expect(inside[group + 2]).toMatch(/^ {3}▸ /u);
      expect(inside[group + 3]).toBe('');
      expect(inside[group + 4]).toBe('   work.remembrancer');
      expect(inside.filter((line) => line.includes('work.ranking'))).toHaveLength(1);
      expect(inside.filter((line) => line.includes('work.remembrancer'))).toHaveLength(1);
      for (const [offset, label] of [
        [1, 'Update'],
        [2, 'Complete'],
        [5, 'Add'],
        [6, 'Update'],
      ] as const) {
        const line = inside[group + offset]!;
        expect(visibleWidth(line.slice(0, line.indexOf(label)))).toBe(
          visibleWidth(inside[heading]!.split('Change')[0]!),
        );
      }
      const attention = inside[group + (columns === 80 ? 6 : 7)]!;
      expect(visibleWidth(attention.split('Verify only')[0]!)).toBe(
        visibleWidth(inside[attentionHeading]!.split('Attention')[0]!),
      );
      expect(inside[group + 1]).toContain(' > ▸ Send the ranking scorecard');
      expect(inside[group + 2]).toContain('   ▸ Close the parity follow-up');
      expect(lines.length).toBeLessThan(rows - 2);
      expect(lines.every((line) => visibleWidth(line) <= columns)).toBe(true);
      expect(lines.join('\n')).not.toMatch(
        /█|annotation\(s\)|20261210T170000Z|"pending"|"uncertain"/u,
      );
      expect(f.execute).not.toHaveBeenCalled();
      const nav = inside.findIndex((line) => line.includes('↑/↓ Select'));
      const actions = inside.findIndex((line) => line.includes('Ctrl+A Review'));
      expect(actions).toBeGreaterThan(nav);
      expect(inside.slice(nav, actions).join(' ')).toContain('Esc Close');
      expect(inside.at(-2)).toBe('Enter never applies.');

      await screen.press(keys.enter);
      const expanded = screen.lines();
      const pinned = expanded.findIndex((line) => line.includes(' > ▾ '));
      expect(expanded[pinned - 1]?.slice(1, -1).trimEnd()).toBe('   work.ranking');
      expect(expanded[pinned]?.replace('▾', '▸')).toBe(lines[group + 1]);
      for (let page = 0; page < 3; page++) {
        const frame = screen.lines();
        expect(frame[pinned]).toBe(expanded[pinned]);
        expect(frame[pinned - 1]).toBe(expanded[pinned - 1]);
        expect(frame.join('\n')).not.toMatch(
          /work.remembrancer|Audit|Close the parity|Check the task|▸/u,
        );
        expect(
          frame
            .filter((line) => /[█│]│$/u.test(line))
            .every((line) => line.slice(1, 8) === '     │ '),
        ).toBe(true);
        expect(frame.length).toBeLessThanOrEqual(rows - 2);
        expect(frame.every((line) => visibleWidth(line) <= columns)).toBe(true);
        await screen.press(keys.pageDown);
      }
      await screen.press(keys.enter);
      expect(screen.lines()).toEqual(lines);
    },
    { columns, rows },
  );
  expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
});

it.each([
  { fields: { project: null }, label: '(no project)', beforeAnchor: true },
  { fields: {}, label: 'work', beforeAnchor: false },
  { fields: { project: 'home' }, label: 'home', beforeAnchor: true },
])('Inbox groups project $label without falling back on explicit null', async (test) => {
  for (const edited of [false, true]) {
    const draft: ProposalDraft = {
      ...update,
      change: { operation: 'update', targetUuid: uuid, fields: test.fields, annotations: [] },
    };
    const f = setup(edited ? update : draft);
    if (edited) f.store.editProposal(f.proposal.id, f.proposal.revision, draft);
    seed(f.store, {
      change: {
        operation: 'add',
        fields: { description: 'Grouping anchor', project: 'review' },
        annotations: [],
      },
      expected: null,
      question: null,
    });
    await driveUI(f.store, f.execute, async (screen) => {
      const text = screen.text();
      const updateIndex = text.indexOf(test.label);
      const anchorIndex = text.indexOf('review');
      expect(updateIndex, text).toBeGreaterThanOrEqual(0);
      expect(anchorIndex, text).toBeGreaterThanOrEqual(0);
      expect(updateIndex < anchorIndex).toBe(test.beforeAnchor);
    });
    expect(f.execute).not.toHaveBeenCalled();
  }
});

it('empty Inbox still opens an overlay with History and Close', async () => {
  const store = durableStore();
  stores.push(store);
  const execute = vi.fn<TaskExecutor>();
  await driveUI(store, execute, async (screen) => {
    expect(screen.custom.mock.calls[0]?.[1]).toMatchObject({ overlay: true });
    expect(screen.text()).toMatch(/inbox/i);
    expect(screen.text()).toMatch(/history/i);
    expect(screen.text()).toMatch(/close/i);
    const empty = screen.text();
    await screen.press(keys.left);
    await screen.press(keys.right);
    expect(screen.text()).toBe(empty);
    await screen.press('h');
    expect(screen.text()).toMatch(/history/i);
    await screen.press(keys.left);
    expect(screen.active()).toBe(true);
  });
  expect(execute).not.toHaveBeenCalled();
});

it('one item opens collapsed; collapsed Ctrl+A reviews and only another Ctrl+A authorizes', async () => {
  const f = setup(update);
  await driveUI(f.store, f.execute, async (screen) => {
    expect(screen.custom.mock.calls[0]?.[1]).toMatchObject({ overlay: true });
    expect(f.execute).not.toHaveBeenCalled();
    expect(screen.text()).not.toContain(uuid);
    const collapsed = screen.text();
    await screen.press(keys.left);
    await screen.press(keys.up);
    await screen.press(keys.down);
    expect(screen.text()).toBe(collapsed);
    expect(f.execute).not.toHaveBeenCalled();
    await screen.press(keys.apply);
    expect(await screen.pages()).toContain(uuid);
    expect(f.execute.mock.calls.filter(([, input]) => input)).toHaveLength(0);
    // Reopen the review and approve at its top. Scrolling is not authorization.
    await screen.press(keys.escape);
    await screen.press(keys.enter);
    await screen.press(keys.apply);
    expect(f.store.proposal(f.proposal.id)?.state).toBe('applied');
    expect(screen.text()).toMatch(/applied/i);
    expect(screen.text()).toMatch(/history/i);
    expect(screen.text()).toMatch(/close/i);
  });
  expect(f.execute.mock.calls.filter(([, input]) => input)).toHaveLength(1);
});

it('review arrows scroll exactly one visual row without changing the pin, preview or selection', async () => {
  const f = setup({
    change: {
      operation: 'add',
      fields: { description: 'First review', project: 'a' },
      annotations: Array.from(
        { length: 60 },
        (_, index) => `Detail ${index} with enough text to wrap across narrow review lines.`,
      ),
    },
    expected: null,
    question: null,
  });
  seed(f.store, {
    change: {
      operation: 'add',
      fields: { description: 'Second review', project: 'b' },
      annotations: [],
    },
    expected: null,
    question: null,
  });
  const before = f.store.proposals();
  await driveUI(
    f.store,
    f.execute,
    async (screen) => {
      await screen.press(keys.right);
      const first = screen.lines();
      const reads = f.execute.mock.calls.length;
      const pin = first.findIndex((line) => line.includes(' > ▾ First review'));
      const cue = first.findIndex((line) => line.startsWith('│Rows '));
      expect(pin).toBeGreaterThan(0);
      await screen.press(keys.up);
      await screen.press(keys.right);
      expect(screen.lines()).toEqual(first);
      await screen.press(keys.down);
      const next = screen.lines();
      expect(next).toHaveLength(first.length);
      expect(next.slice(0, pin + 1)).toEqual(first.slice(0, pin + 1));
      expect(next.slice(pin + 1, cue - 1).map((line) => line.slice(0, -2))).toEqual(
        first.slice(pin + 2, cue).map((line) => line.slice(0, -2)),
      );
      expect(next.slice(cue + 1)).toEqual(first.slice(cue + 1));
      expect(next[cue]).toContain('Rows 2-');
      await screen.press(keys.up);
      expect(screen.lines()).toEqual(first);
      await screen.pages();
      const end = screen.lines();
      await screen.press(keys.down);
      await screen.press(keys.right);
      expect(screen.lines()).toEqual(end);
      expect(end.slice(0, pin + 1)).toEqual(first.slice(0, pin + 1));
      expect(f.execute).toHaveBeenCalledTimes(reads);
      await screen.press(keys.left);
      expect(screen.text()).toContain(' > ▸ First review');
      await screen.press(keys.down);
      expect(screen.text()).toContain(' > ▸ Second review');
    },
    { columns: 48, rows: 32 },
  );
  expect(f.store.proposals()).toEqual(before);
  expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
});

it.each([false, true])(
  'History and inspection arrows return to their caller (expanded=%s)',
  async (expanded) => {
    const f = setup(update);
    for (const description of ['History first', 'History second']) {
      const proposal = seed(f.store, {
        change: { operation: 'add', fields: { description, project: 'history' }, annotations: [] },
        expected: null,
        question: null,
      });
      f.store.dismissProposal(proposal.id, proposal.revision);
    }
    const before = f.store.proposals();
    await driveUI(
      f.store,
      f.execute,
      async (screen) => {
        if (expanded) await screen.press(keys.right);
        const inbox = screen.lines();
        await screen.press('h');
        await screen.press(keys.down);
        const history = screen.lines();
        expect(history.join('\n')).toMatch(/> revision .*History second/u);
        await screen.press(keys.right);
        const inspection = screen.lines();
        expect(inspection.join('\n')).toContain('Proposal inspection');
        const cue = inspection.findIndex((line) => line.startsWith('│Rows '));
        await screen.press(keys.up);
        await screen.press(keys.right);
        expect(screen.lines()).toEqual(inspection);
        await screen.press(keys.down);
        const next = screen.lines();
        expect(next[cue]).toContain('Rows 2-');
        expect(next.slice(2, cue - 1).map((line) => line.slice(0, -2))).toEqual(
          inspection.slice(3, cue).map((line) => line.slice(0, -2)),
        );
        await screen.press(keys.up);
        expect(screen.lines()).toEqual(inspection);
        await screen.pages();
        const end = screen.lines();
        await screen.press(keys.down);
        expect(screen.lines()).toEqual(end);
        await screen.press(keys.left);
        expect(screen.lines()).toEqual(history);
        await screen.press(keys.left);
        expect(screen.lines()).toEqual(inbox);
        await screen.press('i');
        await screen.press(keys.left);
        expect(screen.lines()).toEqual(inbox);
      },
      { rows: 24 },
    );
    expect(f.store.proposals()).toEqual(before);
    expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
  },
);

it('Left collapses before selection changes and resets paging, with selection boundaries clamped', async () => {
  const f = setup({
    ...update,
    change: {
      ...update.change,
      operation: 'update',
      targetUuid: uuid,
      fields: { description: 'First', project: 'a' },
    },
  });
  seed(f.store, {
    ...update,
    change: {
      operation: 'update',
      targetUuid: uuid,
      fields: { description: 'Second', project: 'b' },
      annotations: [],
    },
  });
  await driveUI(f.store, f.execute, async (screen) => {
    await screen.press(keys.enter);
    const first = screen.text();
    const reads = f.execute.mock.calls.length;
    await screen.press(keys.up);
    expect(screen.text()).toBe(first);
    expect(f.execute).toHaveBeenCalledTimes(reads);
    await screen.press(keys.pageDown);
    await screen.press(keys.left);
    await screen.press(keys.down);
    expect(screen.text()).not.toContain(uuid);
    expect(f.execute).toHaveBeenCalledTimes(reads);
    await screen.press(keys.enter);
    const second = screen.text();
    expect(await screen.pages()).toContain('Second');
    // Return to the top without changing focus, then test the lower boundary.
    for (let n = 0; n < 20; n++) await screen.press(keys.pageUp);
    expect(screen.text()).toBe(second);
    const secondReads = f.execute.mock.calls.length;
    await screen.press(keys.left);
    const collapsedSecond = screen.text();
    await screen.press(keys.down);
    expect(screen.text()).toBe(collapsedSecond);
    expect(f.execute).toHaveBeenCalledTimes(secondReads);
    await screen.press(keys.up);
    expect(screen.text()).not.toContain(uuid);
    await screen.press(keys.enter);
    expect(screen.text()).toBe(first);
  });
  expect(f.execute.mock.calls.filter(([, input]) => input)).toHaveLength(0);
});

it('Inbox partitions every durable state from History and reserves attention for unresolved writes', async () => {
  const draft = (state: string): ProposalDraft => ({
    change: {
      operation: 'add',
      fields: { description: 'TITLE_' + state, project: 'work' },
      annotations: [],
    },
    expected: null,
    question: null,
  });
  const f = setup(draft('pending'));
  const pending = f.proposal;
  const applying = f.store.claimProposal(seed(f.store, draft('applying')).id, 1, null);
  const uncertain = f.store.claimProposal(seed(f.store, draft('uncertain')).id, 1, null);
  f.store.recordProposalResult(uncertain.id, uncertain.revision, uncertain.claim!, {
    state: 'uncertain',
    verified: null,
    actual: null,
    error: 'Saved unresolved failure',
  });
  const dismissed = seed(f.store, draft('dismissed'));
  f.store.dismissProposal(dismissed.id, 1);
  for (const state of ['applied', 'already_satisfied'] as const) {
    const claimed = f.store.claimProposal(seed(f.store, draft(state)).id, 1, null);
    f.store.recordProposalResult(claimed.id, claimed.revision, claimed.claim!, {
      state,
      verified: snapshot({ ...record, uuid: claimed.claim! }),
      error: null,
    });
  }
  await driveUI(f.store, f.execute, async (screen) => {
    const lines = screen.lines();
    for (const state of ['pending', 'applying', 'uncertain']) {
      const row = lines.findIndex((line) => line.includes('TITLE_' + state));
      expect(row, lines.join('\n')).toBeGreaterThanOrEqual(0);
      expect(lines[row]).toContain('Add');
      expect(lines[row]?.includes('Verify only')).toBe(state !== 'pending');
    }
    expect(lines.filter((line) => line.includes('work'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('TITLE_'))).toHaveLength(3);
    expect(screen.text()).not.toContain('annotation(s)');
    for (const state of ['dismissed', 'applied', 'already_satisfied'])
      expect(screen.text()).not.toContain('TITLE_' + state);
    await screen.press('h');
    const history = await screen.pages();
    expect(history).toMatch(/decided/i);
    for (const state of ['dismissed', 'applied', 'already_satisfied'])
      expect(history).toContain('TITLE_' + state);
  });
  expect(f.execute).not.toHaveBeenCalled();
  expect(pending.state).toBe('pending');
  expect(applying.state).toBe('applying');
});

it('collapsed ordering is project, creation time, then ID, independent of provider order', async () => {
  const f = setup();
  const make = (id: string, project: string, createdAt: string): Proposal => ({
    ...f.proposal,
    id,
    createdAt,
    change: { operation: 'add', fields: { description: 'ROW_' + id, project }, annotations: [] },
  });
  const ordered = [
    make('a', 'alpha', '2026-01-01'),
    make('b', 'alpha', '2026-01-01'),
    make('c', 'alpha', '2026-01-02'),
    make('d', 'beta', '2025-01-01'),
  ];
  vi.spyOn(f.store, 'proposals').mockImplementation((_state, offset = 0, limit = 100) =>
    [...ordered].reverse().slice(offset, offset + limit),
  );
  await driveUI(f.store, f.execute, async (screen) => {
    const text = screen.text();
    const positions = ordered.map((p) => text.indexOf('ROW_' + p.id));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    for (let i = 0; i < 10; i++) await screen.press(keys.down);
    for (let i = 0; i < 10; i++) await screen.press(keys.up);
  });
  expect(f.execute).not.toHaveBeenCalled();
});

it('collapsed navigation reveals the focused row in a queue taller than the overlay', async () => {
  const f = setup(update);
  const proposals: Proposal[] = Array.from({ length: 24 }, (_, index) => ({
    ...f.proposal,
    id: 'queue-' + index.toString().padStart(2, '0'),
    change: {
      operation: 'update',
      targetUuid: uuid,
      fields: {
        description: 'QUEUE_' + index.toString().padStart(2, '0'),
        project: 'work',
      },
      annotations: [],
    },
  }));
  vi.spyOn(f.store, 'proposals').mockImplementation((_state, offset = 0, limit = 100) =>
    proposals.slice(offset, offset + limit),
  );
  await driveUI(
    f.store,
    f.execute,
    async (screen) => {
      for (let index = 0; index < proposals.length; index++) {
        const lines = screen.lines();
        expect(lines.join('\n')).toContain('QUEUE_' + index.toString().padStart(2, '0'));
        expect(lines.length).toBeLessThanOrEqual(22);
        expect(lines.every((line) => visibleWidth(line) <= 48)).toBe(true);
        expect(lines.join('\n')).toMatch(/history/i);
        if (index < proposals.length - 1) await screen.press(keys.down);
      }
      const last = screen.text();
      await screen.press(keys.down);
      expect(screen.text()).toBe(last);
      for (let index = 1; index < proposals.length; index++) await screen.press(keys.up);
      expect(screen.text()).toContain('QUEUE_00');
    },
    { columns: 48, rows: 24 },
  );
  expect(f.execute).not.toHaveBeenCalled();
});

it('narrow Inbox reveals the complete Verify only continuation when focus crosses project gaps', async () => {
  const f = setup();
  const queue: Proposal[] = Array.from({ length: 24 }, (_, index) => ({
    ...f.proposal,
    id: String(index).padStart(2, '0'),
    state: index % 2 ? 'applying' : 'uncertain',
    change: {
      operation: 'add',
      fields: {
        description: 'ROW_' + String(index).padStart(2, '0'),
        project: 'group-' + Math.floor(index / 3),
      },
      annotations: [],
    },
  }));
  vi.spyOn(f.store, 'proposals').mockImplementation((_state, offset = 0, limit = 50) =>
    queue.slice(offset, offset + limit),
  );
  await driveUI(
    f.store,
    f.execute,
    async (screen) => {
      for (const [index, item] of queue.entries()) {
        const lines = screen.lines();
        const row = lines.findIndex((line) => line.includes(' > ▸ ROW_' + item.id));
        expect(row).toBeGreaterThanOrEqual(0);
        expect(lines[row + 1]?.slice(1, -2).trimEnd()).toBe('     Verify only');
        expect(lines.every((line) => visibleWidth(line) <= 40)).toBe(true);
        expect(lines.length).toBeLessThanOrEqual(22);
        expect(lines.join('\n')).not.toMatch(/e Edit|d Dismiss/u);
        if (index < queue.length - 1) await screen.press(keys.down);
      }
      const last = screen.text();
      await screen.press(keys.down);
      expect(screen.text()).toBe(last);
    },
    { columns: 40, rows: 24 },
  );
  expect(f.execute).not.toHaveBeenCalled();
});

it.each([
  {
    position: 'above viewport',
    columns: 48,
    selectedIndex: 0,
    page: keys.pageDown,
    resize: null,
    reveal: true,
  },
  {
    position: 'below viewport',
    columns: 48,
    selectedIndex: 23,
    page: keys.pageUp,
    resize: null,
    reveal: true,
  },
  {
    position: 'hidden by resize',
    columns: 48,
    selectedIndex: 6,
    page: null,
    resize: { columns: 40, rows: 20 },
    reveal: true,
  },
  {
    position: 'visible after resize',
    columns: 48,
    selectedIndex: 0,
    page: keys.pageDown,
    resize: { columns: 48, rows: 100 },
    reveal: false,
  },
  {
    position: 'visible after widening',
    columns: 40,
    selectedIndex: 3,
    page: keys.pageUp,
    resize: { columns: 100, rows: 24 },
    reveal: false,
  },
])('collapsed d uses current visibility for selection $position', async (test) => {
  const draft = (index: number): ProposalDraft => ({
    ...update,
    change: {
      operation: 'update',
      targetUuid: uuid,
      fields: {
        description: 'Q' + index.toString().padStart(2, '0'),
        project: 'queue-' + index.toString().padStart(2, '0'),
      },
      annotations: [],
    },
  });
  const f = setup(draft(0));
  const proposals = [
    f.proposal,
    ...Array.from({ length: 23 }, (_, index) => seed(f.store, draft(index + 1))),
  ];
  const selected = proposals[test.selectedIndex]!;
  const before = f.store.proposals();
  const title = 'Q' + test.selectedIndex.toString().padStart(2, '0');
  const dismiss = vi.spyOn(f.store, 'dismissProposal');
  await driveUI(
    f.store,
    f.execute,
    async (screen) => {
      for (let index = 0; index < test.selectedIndex; index++) await screen.press(keys.down);
      expect(screen.text()).toContain(title);
      if (test.page) {
        await screen.press(test.page);
        expect(screen.text()).not.toContain(title);
      }
      if (test.resize) screen.resize(test.resize.columns, test.resize.rows);
      expect(f.execute).not.toHaveBeenCalled();

      // A resize may reach input before the next paint.
      await screen.press('d', false);
      if (test.reveal) {
        expect(dismiss, 'first d must only reveal the offscreen selection').not.toHaveBeenCalled();
        expect(f.store.proposals()).toEqual(before);
        const lines = screen.lines();
        const row = lines.findIndex((line) => line.includes(title));
        expect(row).toBeGreaterThanOrEqual(0);
        expect(lines[row]).toContain(' > ▸ ' + title);
        expect(lines[row]).toMatch(/[█│]│$/u);
        expect(f.store.proposal(selected.id)?.state).toBe('pending');
        expect(f.execute).not.toHaveBeenCalled();

        await screen.press('d');
      }
      expect(dismiss.mock.calls).toEqual([[selected.id, selected.revision]]);
      expect(f.store.proposals('dismissed').map((proposal) => proposal.id)).toEqual([selected.id]);
      expect(f.store.proposals('pending')).toHaveLength(proposals.length - 1);
      expect(f.execute).not.toHaveBeenCalled();
    },
    { columns: test.columns, rows: 24 },
  );
});

it.each(['different item', 'same item, newer expansion'])(
  'ignores an obsolete asynchronous preview for %s',
  async (target) => {
    const f = setup({
      ...update,
      change: {
        operation: 'update',
        targetUuid: uuid,
        fields: { description: 'First', project: 'a' },
        annotations: [],
      },
    });
    seed(f.store, {
      ...update,
      change: {
        operation: 'update',
        targetUuid: uuid,
        fields: { description: 'Second', project: 'b' },
        annotations: [],
      },
    });
    let release!: (value: string) => void;
    const late = new Promise<string>((resolve) => {
      release = resolve;
    });
    const execute = vi
      .fn<TaskExecutor>()
      .mockImplementationOnce(() => late)
      .mockResolvedValue(JSON.stringify([{ ...record, description: 'FRESH_CURRENT_TASK' }]));
    await driveUI(f.store, execute, async (screen) => {
      try {
        await screen.press(keys.enter);
        expect(execute).toHaveBeenCalledOnce();
        await screen.press(keys.down);
        await screen.press(keys.right);
        await screen.press(keys.up);
        expect(screen.text()).toContain('Loading current target');
        expect(screen.text()).toContain(' > ▾ First');
        expect(execute).toHaveBeenCalledOnce();
        await screen.press(keys.left);
        if (target === 'different item') await screen.press(keys.down);
        await screen.press(keys.enter);
        expect(await screen.pages()).toContain('FRESH_CURRENT_TASK');
      } finally {
        release(JSON.stringify([{ ...record, description: 'OBSOLETE_CURRENT_TASK' }]));
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (let i = 0; i < 20; i++) await screen.press(keys.pageUp);
      const current = await screen.pages();
      expect(current).not.toContain('OBSOLETE_CURRENT_TASK');
      expect(current).toContain('FRESH_CURRENT_TASK');
    });
    expect(execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
  },
);

it('saved rationale and exact quotes are reachable before Source, even with missing files', async () => {
  const f = setup(update);
  const readSource = vi.spyOn(evidenceModule, 'readSession');
  await driveUI(f.store, f.execute, async (screen) => {
    await screen.press(keys.enter);
    const review = await screen.pages();
    expect(review).toContain('Promised');
    expect(review).toContain('Send comparison');
    expect(readSource).not.toHaveBeenCalled();
    await screen.press('s');
    const source = await screen.pages();
    expect(source).toContain('Send comparison');
    expect(source).toMatch(/unavailable/i);
    expect(readSource).toHaveBeenCalledOnce();
  });
});

it.each([false, true])(
  'pending dismissal (expanded=%s) changes no task and selects a collapsed successor',
  async (expanded) => {
    const f = setup({
      change: { operation: 'add', fields: { description: 'First', project: 'a' }, annotations: [] },
      expected: null,
      question: null,
    });
    const next = seed(f.store, {
      change: {
        operation: 'add',
        fields: { description: 'Successor', project: 'b' },
        annotations: [],
      },
      expected: null,
      question: null,
    });
    const dismiss = vi.spyOn(f.store, 'dismissProposal');
    await driveUI(f.store, f.execute, async (screen) => {
      if (expanded) {
        screen.resize(80, 24);
        await screen.press(keys.enter);
        expect(screen.text()).toContain(' > ▾ First');
        expect(screen.text()).toContain('description: "First"');
        expect(screen.text()).not.toContain('Successor');
        const before = screen.text();
        await screen.press(keys.pageDown);
        expect(screen.text()).not.toBe(before);
        expect(screen.text()).toContain('Task proposals');
      }
      expect(screen.text()).toMatch(/d\b[^\n]*dismiss/i);
      await screen.press('d');
      expect(dismiss).toHaveBeenCalledWith(f.proposal.id, f.proposal.revision);
      expect(f.store.proposal(f.proposal.id)?.state).toBe('dismissed');
      expect(screen.text()).toMatch(/dismissed/i);
      expect(screen.text()).toMatch(/unchanged|no task/i);
      expect(f.execute).not.toHaveBeenCalled();
      await screen.press(keys.apply);
      expect(f.store.proposal(next.id)?.state).toBe('pending');
      expect(f.execute).not.toHaveBeenCalled();
      await screen.press(keys.apply);
      expect(f.store.proposal(next.id)?.state).toBe('applied');
      expect(f.store.proposals('pending')).toHaveLength(0);
    });
    expect(f.execute.mock.calls.filter(([, input]) => input)).toHaveLength(1);
  },
);

it.each([1, 2])(
  'dismissal of the final row in a %i-item queue keeps feedback and chooses the preceding row when present',
  async (count) => {
    const f = setup({
      change: {
        operation: 'add',
        fields: { description: 'Predecessor', project: 'a' },
        annotations: [],
      },
      expected: null,
      question: null,
    });
    const last =
      count === 2
        ? seed(f.store, {
            change: {
              operation: 'add',
              fields: { description: 'Final item', project: 'b' },
              annotations: [],
            },
            expected: null,
            question: null,
          })
        : f.proposal;
    await driveUI(f.store, f.execute, async (screen) => {
      if (count === 2) await screen.press(keys.down);
      await screen.press('d');
      expect(f.store.proposal(last.id)?.state).toBe('dismissed');
      expect(screen.text()).toMatch(/dismissed/i);
      expect(screen.text()).toMatch(/unchanged|no task/i);
      expect(screen.text()).toMatch(/history/i);
      expect(screen.text()).toMatch(/close/i);
      if (count === 2) {
        await screen.press(keys.apply);
        expect(f.store.proposal(f.proposal.id)?.state).toBe('pending');
        expect(f.execute).not.toHaveBeenCalled();
        expect(await screen.pages()).toContain('Predecessor');
      } else {
        await screen.press('h');
        expect(await screen.pages()).toMatch(/dismissed/i);
      }
    });
    expect(f.execute).not.toHaveBeenCalled();
  },
);

it.each(['applying', 'uncertain'] as const)(
  'unresolved %s has no dismissal or editing and Ctrl+A is verification only',
  async (state) => {
    const f = setup();
    const claim = f.store.claimProposal(f.proposal.id, 1, null);
    if (state === 'uncertain')
      f.store.recordProposalResult(claim.id, claim.revision, claim.claim!, {
        state: 'uncertain',
        verified: null,
        actual: null,
        error: 'Still unresolved',
      });
    const dismiss = vi.spyOn(f.store, 'dismissProposal');
    const editor = vi.fn(async () => undefined);
    await driveUI(
      f.store,
      f.execute,
      async (screen) => {
        await screen.press('d');
        await screen.press('e');
        await screen.press(keys.enter);
        expect(screen.text()).toMatch(/verif/i);
        expect(screen.text()).not.toMatch(/d\b[^\n]*dismiss/i);
        await screen.press('d');
        await screen.press('e');
        const beforeVerification = f.store.proposal(f.proposal.id);
        await screen.press(keys.apply);
        expect(await screen.pages()).toMatch(/uncertain|unresolved/i);
        // A failed read-only resolution preserves the existing claim and durable state.
        expect(f.store.proposal(f.proposal.id)?.state).toBe(state);
        expect(f.store.proposal(f.proposal.id)).toEqual(beforeVerification);
        expect(screen.active()).toBe(true);
      },
      { editor },
    );
    expect(editor).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
    expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
  },
);

it.each(['completion', 'interrupted update', 'unresolved question'] as const)(
  'review displays the effect of %s',
  async (kind) => {
    const f = setup(
      kind === 'completion'
        ? {
            ...update,
            change: { operation: 'complete', targetUuid: uuid, annotations: [] },
          }
        : { ...update, question: kind === 'unresolved question' ? 'Which delivery date?' : null },
    );
    if (kind === 'interrupted update') {
      f.store.claimProposal(f.proposal.id, 1, snapshot(record));
      f.set({ ...record, status: 'completed' });
    }
    await driveUI(f.store, f.execute, async (screen) => {
      await screen.press(keys.enter);
      const review = (await screen.pages()).replace(/[\s│█]/gu, '');
      expect(review).toContain(
        (kind === 'completion'
          ? 'status: "pending" → "completed"'
          : kind === 'interrupted update'
            ? 'Verification requires status: "pending" (current: "completed")'
            : 'Needs an answer before applying: "Which delivery date?"'
        ).replace(/\s/gu, ''),
      );
      if (kind === 'unresolved question') {
        await screen.press(keys.apply);
        expect(f.store.proposal(f.proposal.id)?.state).toBe('pending');
      }
    });
    expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
  },
);

it('only explicit per-item Ctrl+A applies, never Enter, History, Source or accept-all', async () => {
  const f = setup();
  seed(f.store);
  const reads = vi.spyOn(evidenceModule, 'readSession');
  await driveUI(f.store, f.execute, async (screen) => {
    await screen.press(keys.enter);
    await screen.press('a');
    await screen.press('h');
    await screen.press(keys.apply);
    await screen.press(keys.escape);
    await screen.press('i');
    await screen.press(keys.apply);
    await screen.press(keys.enter);
    await screen.press(keys.apply);
    await screen.press(keys.escape);
    await screen.press('s');
    await screen.press(keys.apply);
    await screen.press(keys.enter);
    expect(f.execute).not.toHaveBeenCalled();
    await screen.press(keys.escape);
    await screen.press(keys.apply);
    expect(f.store.proposals('applied')).toHaveLength(1);
    expect(f.store.proposals('pending')).toHaveLength(1);
    expect(screen.text()).not.toContain('Target:');
  });
  expect(f.execute.mock.calls.filter(([, input]) => input)).toHaveLength(1);
  expect(reads).toHaveBeenCalledOnce();
});

it.each(['task', 'draft'])(
  'stale %s approval refreshes the preview and requires another Ctrl+A',
  async (changed) => {
    const f = setup(update);
    await driveUI(f.store, f.execute, async (screen) => {
      await screen.press(keys.enter);
      if (changed === 'task') f.set({ ...record, description: 'Changed outside Pi' });
      else
        f.store.editProposal(f.proposal.id, f.proposal.revision, {
          ...update,
          change: {
            operation: 'update',
            targetUuid: uuid,
            fields: { description: 'Changed outside Pi' },
            annotations: [],
          },
        });
      await screen.press(keys.apply);
      const refreshed = await screen.pages();
      expect(refreshed).toContain('Changed outside Pi');
      expect(refreshed).toMatch(/preview changed|review.*again|renewed|fresh.*approval/i);
      expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
      expect(f.store.proposal(f.proposal.id)?.state).toBe('pending');
      await screen.press(keys.apply);
      expect(f.store.proposal(f.proposal.id)?.state).toBe('applied');
    });
    expect(f.execute.mock.calls.filter(([, input]) => input)).toHaveLength(1);
  },
);

it.each(['d', keys.apply].flatMap((action) => [false, true].map((last) => ({ action, last }))))(
  'error reload after $action collapses when the reviewed ID leaves Inbox (last=$last)',
  async ({ action, last }) => {
    const f = setup();
    const next = seed(f.store, {
      change: {
        operation: 'add',
        fields: { description: 'Successor', project: last ? 'a' : 'z' },
        annotations: [],
      },
      expected: null,
      question: null,
    });
    await driveUI(f.store, f.execute, async (screen) => {
      if (last) await screen.press(keys.down);
      await screen.press(keys.enter);
      f.store.dismissProposal(f.proposal.id, 1);
      await screen.press(action);
      expect(screen.text()).toContain('Successor');
      expect(screen.text()).toContain('→ Expand');
      await screen.press(keys.apply);
      expect(f.store.proposal(next.id)?.state).toBe('pending');
      expect(f.execute).not.toHaveBeenCalled();
    });
  },
);

it('preview refresh supplies the latest revision to inspection and the editor', async () => {
  const f = setup();
  const edited: ProposalDraft = {
    change: { operation: 'add', fields: { description: 'External revision' }, annotations: [] },
    expected: null,
    question: null,
  };
  const editor = vi.fn(async (_title: string, initial: string) => {
    expect(JSON.parse(initial)).toEqual(edited);
    return initial;
  });
  await driveUI(
    f.store,
    f.execute,
    async (screen) => {
      f.store.editProposal(f.proposal.id, 1, edited);
      await screen.press(keys.enter);
      expect(await screen.pages()).toContain('External revision');
      await screen.press('i');
      expect((await screen.pages()).replace(/[\s│█]/gu, '')).toContain('"revision":2');
      await screen.press(keys.escape);
      await screen.press('e');
      expect(editor).toHaveBeenCalledOnce();
      expect(f.store.proposal(f.proposal.id)?.draft).toEqual(edited);
      expect(await screen.pages()).toContain('Draft saved.');
    },
    { editor },
  );
  expect(f.execute).not.toHaveBeenCalled();
});

it('preview refresh reorders changed projects while retaining the focused expanded ID', async () => {
  const f = setup();
  const make = (id: string, project: string, createdAt: string): Proposal => ({
    ...f.proposal,
    id,
    createdAt,
    change: { operation: 'add', fields: { description: 'ROW_' + id, project }, annotations: [] },
  });
  const rows = [
    make('a', 'alpha', '2026-01-01'),
    make('b', 'alpha', '2026-01-01'),
    make('c', 'alpha', '2026-01-02'),
    make('d', 'beta', '2025-01-01'),
    make('e', 'zeta', '2026-01-01'),
  ];
  vi.spyOn(f.store, 'proposals').mockImplementation((_state, offset = 0, limit = 100) =>
    [...rows].reverse().slice(offset, offset + limit),
  );
  vi.spyOn(f.store, 'proposal').mockImplementation((id) => rows.find((item) => item.id === id));
  await driveUI(f.store, f.execute, async (screen) => {
    for (let index = 0; index < 4; index++) await screen.press(keys.down);
    rows[4] = make('e', 'alpha', '2026-01-01');
    await screen.press(keys.enter);
    const review = await screen.pages();
    expect(review).toContain('ROW_e');
    expect(review).toContain('Proposal ID: "e"');
    expect(review).toContain('← Back');
    await screen.press(keys.escape);
    const text = screen.text();
    const order = ['a', 'b', 'e', 'c', 'd'];
    const positions = order.map((id) => text.indexOf('ROW_' + id));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(text).toContain(' > ▸ ROW_e');
    await screen.press(keys.down);
    expect(screen.text()).toContain(' > ▸ ROW_c');
  });
  expect(f.execute).not.toHaveBeenCalled();
});

it.each(['edit', 'claim', 'dismiss'] as const)(
  'editor save conflict refreshes an external %s made while the editor owns input',
  async (change) => {
    const f = setup();
    const successor = seed(f.store, {
      change: {
        operation: 'add',
        fields: { description: 'Successor', project: 'z' },
        annotations: [],
      },
      expected: null,
      question: null,
    });
    const draft: ProposalDraft = {
      change: { operation: 'add', fields: { description: 'Latest draft' }, annotations: [] },
      expected: null,
      question: null,
    };
    let complete!: (text: string) => void;
    const pending = new Promise<string>((resolve) => {
      complete = resolve;
    });
    const editor = vi.fn(async (_title: string, initial: string) =>
      editor.mock.calls.length === 1 ? pending : initial,
    );
    const dismiss = vi.spyOn(f.store, 'dismissProposal');
    await driveUI(
      f.store,
      f.execute,
      async (screen) => {
        await screen.press(keys.enter);
        await screen.press('e');
        try {
          expect(screen.active()).toBe(false);
          expect(editor).toHaveBeenCalledOnce();
          if (change === 'edit') f.store.editProposal(f.proposal.id, 1, draft);
          else if (change === 'claim') f.store.claimProposal(f.proposal.id, 1, null);
          else f.store.dismissProposal(f.proposal.id, 1);
        } finally {
          complete(JSON.stringify(draft));
        }
        await vi.waitFor(() => expect(screen.active()).toBe(true));
        expect(await screen.pages()).toContain('Proposal revision conflict');
        expect(f.store.proposal(f.proposal.id)?.revision).toBe(2);
        expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
        if (change === 'edit') {
          expect(await screen.pages()).toContain('Latest draft');
          await screen.press('e');
          expect(JSON.parse(editor.mock.calls[1]![1])).toEqual(draft);
          expect(f.store.proposal(f.proposal.id)?.revision).toBe(2);
          expect(await screen.pages()).toContain('Draft saved.');
        } else if (change === 'claim') {
          expect(screen.text()).toContain('Verify only (no replay)');
          expect(screen.text()).not.toMatch(/e Edit|d Dismiss/);
          await screen.press('e');
          await screen.press('d');
          expect(editor).toHaveBeenCalledOnce();
          expect(dismiss).not.toHaveBeenCalled();
        } else {
          expect(screen.text()).toContain(' > ▸ Successor');
          expect(screen.text()).toContain('→ Expand');
          await screen.press(keys.apply);
          expect(f.store.proposal(successor.id)?.state).toBe('pending');
          expect(f.execute).not.toHaveBeenCalled();
        }
      },
      { editor },
    );
    expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
  },
);

it('preview refresh disables edit and dismiss after an external claim', async () => {
  const f = setup();
  const editor = vi.fn(async () => undefined);
  const dismiss = vi.spyOn(f.store, 'dismissProposal');
  await driveUI(
    f.store,
    f.execute,
    async (screen) => {
      f.store.claimProposal(f.proposal.id, 1, null);
      await screen.press(keys.enter);
      expect(screen.text()).toContain('Verify only (no replay)');
      expect(screen.text()).not.toMatch(/e Edit|d Dismiss/);
      await screen.press('e');
      await screen.press('d');
      expect(editor).not.toHaveBeenCalled();
      expect(dismiss).not.toHaveBeenCalled();
    },
    { editor },
  );
  expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
});

it('missing target remains in Inbox after deliberate expanded approval', async () => {
  const f = setup(update);
  f.set(null);
  await driveUI(f.store, f.execute, async (screen) => {
    await screen.press(keys.enter);
    expect(await screen.pages()).toMatch(/target missing|missing target/i);
    await screen.press(keys.apply);
    expect(f.store.proposal(f.proposal.id)?.state).toBe('pending');
    expect(await screen.pages()).toMatch(/missing/i);
    await screen.press(keys.escape);
    expect(screen.text()).toContain('After');
  });
  expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
});

it('Ctrl+A on an unresolved claim verifies an already-present result without replay', async () => {
  const f = setup();
  const claim = f.store.claimProposal(f.proposal.id, 1, null);
  f.set({
    uuid: claim.claim!,
    status: 'pending',
    description: 'Send comparison',
    project: 'work',
    annotations: [{ entry: '20260101T000000Z', description: 'Saved context' }],
  });
  await driveUI(f.store, f.execute, async (screen) => {
    await screen.press(keys.enter);
    await screen.press(keys.apply);
    expect(f.store.proposal(f.proposal.id)?.state).toBe('already_satisfied');
    expect(screen.text()).toMatch(/already.satisfied/i);
    expect(screen.text()).toMatch(/history/i);
  });
  expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
});

it.each(['dismiss', 'preview freshness', 'partial task write'])(
  'truthful %s failure keeps the Inbox item',
  async (failure) => {
    const f = setup(update);
    const execute = vi.fn<TaskExecutor>(async (args, input) => {
      if (input) throw new Error('INERT_WRITE_FAILURE');
      return f.execute(args);
    });
    await driveUI(f.store, execute, async (screen) => {
      if (failure === 'dismiss') {
        screen.resize(48, 32);
        const feedback =
          'INERT_DISMISS_FAILURE ' +
          'Retained proposal and task unchanged. '.repeat(5) +
          'FEEDBACK_END';
        vi.spyOn(f.store, 'dismissProposal').mockImplementationOnce(() => {
          throw new Error(feedback);
        });
        await screen.press('d');
        const lines = screen.lines();
        expect(lines.length).toBeLessThanOrEqual(30);
        expect(lines.every((line) => visibleWidth(line) <= 48)).toBe(true);
        expect(screen.text()).toContain('Full feedback is in the body.');
        for (const action of [/ctrl\+a/i, /dismiss/i, /history/i, /esc/i])
          expect(screen.text()).toMatch(action);
        const body = lines
          .slice(
            lines.findIndex((line) => line.includes('Full feedback:')),
            lines.findIndex((line) => line.startsWith('│Rows ')),
          )
          .map((line) => line.slice(1, -2))
          .join('')
          .replace(/\s/gu, '');
        expect(body).toContain(
          `Full feedback: ${JSON.stringify('Error: ' + feedback)}`.replace(/\s/gu, ''),
        );
      } else {
        await screen.press(keys.enter);
        if (failure === 'preview freshness')
          execute.mockRejectedValueOnce(new Error('INERT_REFRESH_FAILURE'));
        await screen.press(keys.apply);
        expect(await screen.pages()).toContain(
          failure === 'partial task write' ? 'INERT_WRITE_FAILURE' : 'INERT_REFRESH_FAILURE',
        );
      }
      expect(f.store.proposal(f.proposal.id)?.state).toBe(
        failure === 'partial task write' ? 'uncertain' : 'pending',
      );
      if (failure !== 'dismiss') await screen.press(keys.escape);
      expect(screen.text()).toContain('After');
      expect(screen.text()).not.toMatch(/successfully applied/i);
    });
  },
);

it.each([
  [80, 24],
  [48, 32],
])(
  'expanded changes lead evidence and IDs at %ix%i without repeating the selected title',
  async (columns, rows) => {
    const f = setup({
      ...update,
      change: {
        operation: 'update',
        targetUuid: uuid,
        fields: { due: '20261210T170000Z' },
        annotations: ['Include the results.\nLink the scorecard.'],
      },
    });
    f.set({ ...record, id: 42, due: '20261208T170000Z' });
    const preview = previewText(await previewProposal(f.store, f.proposal.id, f.execute));
    expect(preview).toContain('due: "20261208T170000Z" → "20261210T170000Z"');
    expect(preview).toContain('  │ Include the results.\n  │ Link the scorecard.');
    expect(preview).toMatch(/^Before\n/);
    expect(preview).toContain('Why it was proposed\n  Promised\n');
    expect(preview.indexOf('Supporting quote')).toBeLessThan(preview.indexOf('Unmentioned fields'));
    expect(preview.indexOf('Proposed changes')).toBeLessThan(
      preview.indexOf('Why it was proposed'),
    );
    expect(preview.indexOf('Why it was proposed')).toBeLessThan(
      preview.indexOf('Saved quote · "user" · "2026-01-01"'),
    );
    expect(preview.indexOf('Supporting quote')).toBeLessThan(preview.indexOf('Proposal ID:'));
    await driveUI(
      f.store,
      f.execute,
      async (screen) => {
        await screen.press(keys.enter);
        const text = screen.text();
        expect(text.match(/Before/g)).toHaveLength(1);
        expect(text).toContain('task #42');
        expect(text).toContain('work');
        expect(text).toContain('→');
        expect(text).not.toContain('Proposal ID:');
        for (const action of ['Ctrl+A Apply', 'Source', 'History', 'Esc'])
          expect(text).toContain(action);
        expect(screen.lines().length).toBeLessThanOrEqual(rows - 2);
        expect(screen.lines().every((line) => visibleWidth(line) <= columns)).toBe(true);
        const pages = await screen.pages();
        expect(pages).toContain('Why it was proposed');
      },
      { columns, rows },
    );
    expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
  },
);

it.each([80, 48])(
  'pinned title elision preserves clipped titles, saved renames and exact description changes at %i columns',
  async (columns) => {
    for (const kind of ['matching', 'clipped', 'renamed'] as const) {
      const current = kind === 'clipped' ? 'Current-' + '界😀'.repeat(18) : 'Before';
      const proposed = kind === 'renamed' ? 'Saved rename' : current;
      const f = setup({
        ...update,
        change: {
          operation: 'update',
          targetUuid: uuid,
          fields: { description: proposed },
          annotations: [],
        },
      });
      f.set({ ...record, description: current });
      await driveUI(
        f.store,
        f.execute,
        async (screen) => {
          await screen.press(keys.enter);
          const renderedRows: string[] = [];
          for (let page = 0; page < 100; page++) {
            const lines = screen.lines();
            const text = lines.join('\n');
            const start = Number(text.match(/Rows (\d+)-/)?.[1]) - 1;
            lines
              .filter((line) => /[█│]│$/u.test(line))
              .forEach((line, index) => {
                expect(line.slice(1, 8)).toBe('     │ ');
                renderedRows[start + index] = line.slice(8, -2).trimEnd();
              });
            await screen.press(keys.pageDown);
            if (screen.text() === text) break;
          }
          const unwrapped = renderedRows.join('').replace(/\s/gu, '');
          expect(
            unwrapped.startsWith(kind === 'matching' ? 'UPDATE' : current.replace(/\s/gu, '')),
          ).toBe(true);
          expect(unwrapped).toContain(
            `description: ${JSON.stringify(current)} → ${JSON.stringify(proposed)}`.replace(
              /\s/gu,
              '',
            ),
          );
          if (kind === 'matching')
            expect(renderedRows.filter((line) => line === current)).toEqual([]);
        },
        { columns, rows: 32 },
      );
      expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
    }
  },
);

it.each(['missing', 'error'] as const)(
  'unavailable target (%s) shows saved target, unverified changes, then evidence',
  async (kind) => {
    const f = setup(update);
    f.set(null);
    if (kind === 'error') f.execute.mockRejectedValue(new Error('Read failed'));
    const blocker = kind === 'missing' ? 'Task not found' : 'Preview unavailable';
    const preview = previewText(
      { proposal: f.proposal, task: null },
      kind === 'error' ? 'Preview unavailable: Read failed' : undefined,
    );
    expect(preview).toMatch(new RegExp(`^${blocker}`));
    expect(preview).toContain('Saved target title (not current): Before');
    expect(preview).toContain('Saved target project (not current): "work"');
    expect(preview).toContain('description: (current unavailable) → "After"');
    expect(preview.match(/Saved target title/g)).toHaveLength(1);
    expect(preview.match(/Saved target project/g)).toHaveLength(1);
    expect(preview).not.toContain('Saved fallback');
    await driveUI(f.store, f.execute, async (screen) => {
      await screen.press(keys.enter);
      const text = (await screen.pages()).replace(/[\s│█]/gu, '');
      const sections = [
        blocker,
        'Saved target title (not current): Before',
        'Saved target project (not current): "work"',
        'Proposed changes (unverified)',
        'description: (current unavailable) → "After"',
        'Why it was proposed',
        'Supporting quote',
      ];
      const positions = sections.map((section) => text.indexOf(section.replace(/\s/gu, '')));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    });
    expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
  },
);

it('rationale has indented physical lines while the title keeps its newline visibly escaped', async () => {
  const f = setup(update);
  const text = previewText({
    proposal: {
      ...f.proposal,
      explanation: 'First line\n\nTask and proposal details\n leading  spaces\t\r\u001b\u202e',
    },
    task: { ...record, description: 'Title\ncontinuation' },
  });
  expect(text).toMatch(/^Title\\ncontinuation\nUPDATE/u);
  expect(text).toContain(
    'Why it was proposed\n  First line\n  \n  Task and proposal details\n  \\u0020leading\\u0020\\u0020spaces\\t\\r\\u001b\\u202e\nEvidence:',
  );
  expect(terminalControls(text)).toEqual([]);
});

it.each([
  [80, 24],
  [48, 32],
])(
  'marked saved lines and unmarked visual wraps align note text at %ix%i',
  async (columns, rows) => {
    const firstLine = 'A long line ' + 'words 界😀 '.repeat(20) + '界😀'.repeat(40) + 'end';
    const f = setup({
      ...update,
      change: {
        ...update.change,
        annotations: [firstLine + '\n\nNext\\nnot a newline\n'],
      },
    });
    const preview = previewText(await previewProposal(f.store, f.proposal.id, f.execute));
    expect(preview).toContain('end\n  │ \n  │ Next\\\\nnot a newline\n  │ \n');
    await driveUI(
      f.store,
      f.execute,
      async (screen) => {
        await screen.press(keys.enter);
        const renderedRows: string[] = [];
        for (let page = 0; page < 100; page++) {
          const lines = screen.lines();
          expect(lines.length).toBeLessThanOrEqual(rows - 2);
          for (const line of lines) expect(visibleWidth(line), line).toBeLessThanOrEqual(columns);
          const text = lines.join('\n');
          for (const action of [/ctrl\+a/i, /dismiss/i, /source/i, /history/i, /esc/i])
            expect(text).toMatch(action);
          const start = Number(text.match(/Rows (\d+)-/)?.[1]) - 1;
          lines
            .filter((line) => /[█│]│$/u.test(line))
            .forEach((line, index) => {
              expect(line.slice(1, 8)).toBe('     │ ');
              renderedRows[start + index] = line.slice(8, -2).trimEnd();
            });
          await screen.press(keys.pageDown);
          if (screen.text() === text) break;
        }
        const label = renderedRows.indexOf('  Add note 1');
        expect(label).toBeGreaterThanOrEqual(0);
        const noteRows = renderedRows.slice(label + 1, renderedRows.indexOf('', label + 1));
        expect(noteRows[0]).toMatch(/^ {2}│ A long line/u);
        const blank = noteRows.indexOf('  │');
        expect(blank).toBeGreaterThan(1);
        for (const continuation of noteRows.slice(1, blank)) {
          expect(continuation).toMatch(/^ {4}\S/u);
          expect(continuation).not.toContain('│');
        }
        expect(
          noteRows
            .slice(0, blank)
            .map((line) => line.slice(4))
            .join('')
            .replaceAll(' ', ''),
        ).toBe(firstLine.replaceAll(' ', ''));
        expect(noteRows.slice(blank)).toEqual(['  │', '  │ Next\\\\nnot a newline', '  │']);
        expect(terminalControls(renderedRows.join('\n'))).toEqual([]);
      },
      { columns, rows },
    );
  },
);

it('preview distinguishes unset, null, empty, exact dates, safe whitespace and already matching values', async () => {
  const f = setup({
    ...update,
    change: {
      operation: 'update',
      targetUuid: uuid,
      fields: {
        due: null,
        wait: null,
        project: null,
        description: 'Before',
        scheduled: '20261210T170000Z',
      },
      annotations: [' leading  spaces \n\t\r\u001b\u009b\u202e\u00a0'],
    },
  });
  f.set({
    ...record,
    due: null,
    wait: '',
    annotations: [
      { entry: '20260101T000000Z', description: ' leading  spaces \n\t\r\u001b\u009b\u202e\u00a0' },
    ],
  });
  const text = previewText(await previewProposal(f.store, f.proposal.id, f.execute));
  expect(text).toContain('due: null → null (already matches)');
  expect(text).toContain('wait: "" → null');
  expect(text).toContain('scheduled: (unset) → "20261210T170000Z"');
  expect(text).toContain('description: "Before" → "Before" (already matches)');
  expect(text).toContain('Add note 1 (already present, retained)');
  expect(text).toContain(
    '│ \\u0020leading\\u0020\\u0020spaces\\u0020\n  │ \\t\\r\\u001b\\u009b\\u202e\\u00a0',
  );
  expect(terminalControls(text)).toEqual([]);
  const complete = previewText({
    proposal: {
      ...f.proposal,
      change: { operation: 'complete', targetUuid: uuid, annotations: [] },
    },
    task: { ...record, status: 'completed' },
  });
  expect(complete).toContain(
    'Complete task\n  status: "completed" → "completed" (already matches)',
  );
  const add = previewText({
    proposal: {
      ...f.proposal,
      change: { operation: 'add', fields: { description: 'New' }, annotations: [] },
      expected: null,
    },
    task: null,
  });
  expect(add).toContain('Create task');
  expect(add).toContain('description: "New"');
  expect(add).not.toContain('→');
  expect(add).not.toContain('task #');
  const unavailableAdd = previewText(
    {
      proposal: {
        ...f.proposal,
        change: { operation: 'add', fields: { description: 'New' }, annotations: [] },
        expected: null,
      },
      task: null,
    },
    'Loading current target…',
  );
  expect(unavailableAdd).toContain('Current target not verified.');
  expect(unavailableAdd).not.toContain('No current target.');
});

it.each([
  [80, 24],
  [48, 32],
])(
  'blockers and verify-only remain honest with visible actions at %ix%i',
  async (columns, rows) => {
    for (const kind of ['question', 'missing', 'applying', 'uncertain'] as const) {
      const f = setup({ ...update, question: kind === 'question' ? 'Which date?' : null });
      if (kind === 'missing') f.set(null);
      if (kind === 'applying' || kind === 'uncertain') {
        const claim = f.store.claimProposal(f.proposal.id, 1, snapshot(record));
        if (kind === 'uncertain')
          f.store.recordProposalResult(claim.id, claim.revision, claim.claim!, {
            state: 'uncertain',
            verified: null,
            actual: null,
            error: 'Not verified',
          });
      }
      await driveUI(
        f.store,
        f.execute,
        async (screen) => {
          await screen.press(keys.enter);
          const text = screen.text().replace(/[\s│█]/gu, '');
          expect(text).toContain(
            (kind === 'question'
              ? 'Needs an answer before applying'
              : kind === 'missing'
                ? 'Task not found'
                : 'Verify only (no replay)'
            ).replace(/\s/gu, ''),
          );
          expect(text).toContain(
            (kind === 'question' || kind === 'missing'
              ? 'Ctrl+A Blocked'
              : 'Ctrl+A Verify only (no replay)'
            ).replace(/\s/gu, ''),
          );
          expect(screen.lines().length).toBeLessThanOrEqual(rows - 2);
          expect(screen.lines().every((line) => visibleWidth(line) <= columns)).toBe(true);
          await screen.press(keys.apply);
          expect(f.store.proposal(f.proposal.id)?.state).toBe(
            kind === 'applying' || kind === 'uncertain' ? kind : 'pending',
          );
        },
        { columns, rows },
      );
      expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
    }
  },
);

const longNotes = Array.from(
  { length: 4 },
  (_, note) =>
    'NOTE_' +
    note +
    '_START ' +
    Array.from(
      { length: 24 },
      (_, word) => 'n' + note + 'w' + word.toString().padStart(2, '0'),
    ).join(' ') +
    ' NOTE_' +
    note +
    '_FINAL',
);
const longUrl = 'https://example.invalid/' + 'long-path/'.repeat(28) + 'EXACT_URL_FINAL';
const longDraft: ProposalDraft = {
  change: {
    operation: 'update',
    targetUuid: uuid,
    fields: {
      description: '漢字 👩🏽‍💻 ' + longUrl,
      project: null,
      due: '20300201T000000Z',
      wait: null,
      scheduled: '20300102T000000Z',
      priority: 'H',
      waitingon: 'EXACT_PREREQUISITE_FINAL',
      tags: ['漢字', '🚀'],
      depends: [uuid],
    },
    annotations: longNotes,
  },
  expected: snapshot(record),
  question: null,
};

it.each([
  [80, 32],
  [48, 32],
  [80, 24],
])(
  'review at %ix%i bounds every physical line, preserves exact values and keeps actions visible',
  async (columns, rows) => {
    const f = setup(longDraft);
    const exact = previewText(await previewProposal(f.store, f.proposal.id, f.execute));
    for (const value of [
      ...longNotes,
      longUrl,
      '20300201T000000Z',
      '20300102T000000Z',
      'EXACT_PREREQUISITE_FINAL',
      uuid,
    ])
      expect(exact).toContain(value);
    f.execute.mockClear();
    await driveUI(
      f.store,
      f.execute,
      async (screen) => {
        await screen.press(keys.enter);
        const frames: string[][] = [];
        for (let page = 0; page < 100; page++) {
          const lines = screen.lines();
          frames.push(lines);
          expect(lines.length).toBeLessThanOrEqual(rows - 2);
          for (const line of lines) expect(visibleWidth(line), line).toBeLessThanOrEqual(columns);
          const text = lines.join('\n');
          for (const action of [/ctrl\+a/i, /dismiss/i, /source/i, /history/i, /esc/i])
            expect(text).toMatch(action);
          expect(text).toMatch(/\d+\s*[-–]\s*\d+\s*\/\s*\d+/);
          await screen.press(keys.pageDown);
          if (screen.text() === text) break;
        }
        const renderedRows: string[] = [];
        for (const frame of frames) {
          const start = Number(frame.join('\n').match(/Rows (\d+)-/)?.[1]) - 1;
          frame
            .filter((line) => /[█│]│$/u.test(line))
            .forEach((line, index) => {
              expect(line.slice(1, 8)).toBe('     │ ');
              renderedRows[start + index] = line.slice(8, -2);
            });
        }
        const unwrapped = renderedRows.join('').replace(/\s/gu, '');
        for (const [index, note] of longNotes.entries())
          expect(unwrapped).toContain(`Add note ${index + 1}│${note}`.replace(/\s/gu, ''));
        if (longDraft.change.operation !== 'complete')
          for (const [field, value] of Object.entries(longDraft.change.fields))
            expect(unwrapped).toContain(
              `${field}: ${record[field] === undefined ? '(unset)' : JSON.stringify(record[field])} → ${JSON.stringify(value).replaceAll('\u200d', '\\u200d')}`.replace(
                /\s/gu,
                '',
              ),
            );
        expect(frames[0]!.join('\n')).toMatch(/below|more|↓/i);
        expect(screen.text()).toMatch(/end/i);
        expect(frames.flat().some((line) => /[█▓▐▌]/u.test(line))).toBe(true);
        const end = screen.text();
        await screen.press(keys.pageDown);
        expect(screen.text()).toBe(end);
        for (let n = 0; n < 100; n++) {
          const before = screen.text();
          await screen.press(keys.pageUp, false);
          if (screen.text() === before) break;
        }
        expect(screen.text()).toBe(frames[0]!.join('\n'));
        await screen.press(keys.pageUp);
        expect(screen.text()).toBe(frames[0]!.join('\n'));
      },
      { columns, rows },
    );
    expect(f.execute.mock.calls.filter(([, input]) => input)).toHaveLength(0);
  },
);

it('resize rewraps and clamps a nonzero offset; a tiny terminal blocks apply until restored', async () => {
  const f = setup(longDraft);
  await driveUI(f.store, f.execute, async (screen) => {
    await screen.press(keys.enter);
    await screen.pages();
    for (const [columns, rows] of [
      [48, 32],
      [80, 24],
      [80, 32],
    ]) {
      const previousStart = Number(screen.text().match(/Rows (\d+)-/)![1]);
      expect(previousStart).toBeGreaterThan(1);
      screen.resize(columns!, rows!);
      const lines = screen.lines();
      const range = lines.join('\n').match(/Rows (\d+)-(\d+)\/(\d+)/)!;
      const [start, end, total] = range.slice(1).map(Number) as [number, number, number];
      expect(start).toBe(Math.min(previousStart, total - (end - start)));
      expect(lines.length).toBeLessThanOrEqual(rows! - 2);
      expect(lines.every((line) => visibleWidth(line) <= columns!)).toBe(true);
      expect(await screen.pages()).toMatch(/end/i);
    }
    screen.resize(20, 8);
    await screen.press(keys.apply, false);
    expect(f.store.proposal(f.proposal.id)?.state).toBe('pending');
    expect(f.execute.mock.calls.filter(([, input]) => input)).toHaveLength(0);
    const tiny = screen.lines();
    expect(tiny.length).toBeLessThanOrEqual(8);
    expect(tiny.every((line) => visibleWidth(line) <= 20)).toBe(true);
    expect(tiny.join('\n')).toMatch(/resize|larger|small/i);
    await screen.press(keys.apply);
    expect(f.store.proposal(f.proposal.id)?.state).toBe('pending');
    expect(f.execute.mock.calls.filter(([, input]) => input)).toHaveLength(0);
    screen.resize(80, 32);
    await screen.press(keys.apply);
    expect(f.store.proposal(f.proposal.id)?.state).toBe('applied');
  });
});

it('Source navigates references and huge quote pages with pinned controls, lazy context and no writes', async () => {
  const f = setup();
  const huge =
    ['FIRST_PAGE', 'SECOND_PAGE', 'THIRD_PAGE']
      .map((label) => label + 'x'.repeat(2048 - label.length))
      .join('') + 'FINAL_PAGE';
  const proposal: Proposal = {
    ...f.proposal,
    sources: Array.from({ length: 120 }, (_, index) => ({
      ...f.proposal.sources[0]!,
      file: `${f.proposal.sources[0]!.file}.${index}`,
      entryId: `entry-${index}`,
      quote: index === 0 ? huge : `REFERENCE_${index + 1}`,
    })),
  };
  vi.spyOn(f.store, 'proposals').mockImplementation((_state, offset = 0, limit = 100) =>
    [proposal].slice(offset, offset + limit),
  );
  vi.spyOn(f.store, 'proposal').mockReturnValue(proposal);
  const reads = vi.spyOn(evidenceModule, 'readSession');
  await driveUI(f.store, f.execute, async (screen) => {
    await screen.press(keys.enter);
    await screen.press(keys.pageDown);
    const review = screen.text();
    expect(reads).not.toHaveBeenCalled();
    await screen.press('s');
    expect(reads).toHaveBeenCalledOnce();
    expect(screen.text()).toContain('Evidence 1/120');
    expect(screen.text()).toContain('quote page 1/4');
    const first = await screen.pages();
    expect(first).toContain('FIRST_PAGE');
    expect(first).not.toContain('SECOND_PAGE');
    expect(screen.text()).toContain('Evidence 1/120');
    expect(screen.text()).toContain('Quote page');
    expect(screen.text()).toContain('PgUp/PgDn');
    expect(reads).toHaveBeenCalledOnce();
    for (const [index, label] of ['SECOND_PAGE', 'THIRD_PAGE', 'FINAL_PAGE'].entries()) {
      await screen.press(keys.right);
      expect(screen.text()).toContain(`quote page ${index + 2}/4`);
      expect(await screen.pages()).toContain(label);
    }
    await screen.press(keys.right);
    expect(screen.text()).toContain('Evidence 2/120');
    expect(screen.text()).toContain('quote page 1/1');
    await screen.press(keys.left);
    expect(screen.text()).toContain('Evidence 1/120');
    expect(screen.text()).toContain('quote page 4/4');
    expect(await screen.pages()).toContain('FINAL_PAGE');
    await screen.press(keys.up);
    expect(screen.text()).toContain('quote page 4/4');
    for (let index = 1; index < 120; index++) {
      screen.pressSync(keys.down);
      expect(screen.text()).toContain(`Evidence ${index + 1}/120`);
    }
    const last = screen.text();
    const count = reads.mock.calls.length;
    await screen.press(keys.down);
    await screen.press(keys.right);
    expect(screen.text()).toBe(last);
    expect(reads).toHaveBeenCalledTimes(count);
    screen.resize(40, 24);
    const narrow = screen.lines();
    expect(narrow.length).toBeLessThanOrEqual(22);
    expect(narrow.every((line) => visibleWidth(line) <= 38)).toBe(true);
    expect(screen.text()).toContain('Evidence 120/120');
    expect(screen.text()).toContain('PgUp/PgDn');
    expect(reads).toHaveBeenCalledTimes(count);
    screen.resize(80, 32);
    for (const key of [keys.apply, keys.enter, 'e', 'd']) await screen.press(key);
    expect(f.execute).not.toHaveBeenCalled();
    await screen.press(keys.escape);
    expect(screen.text()).toBe(review);
  });
  expect(f.store.proposal(f.proposal.id)?.state).toBe('pending');
  expect(f.execute).not.toHaveBeenCalled();
});

it('Source return restores the exact review position, and nested Escape does not close Inbox', async () => {
  const f = setup(longDraft);
  const reads = vi.spyOn(evidenceModule, 'readSession');
  await driveUI(f.store, f.execute, async (screen) => {
    await screen.press(keys.enter);
    await screen.press(keys.pageDown);
    const before = screen.text();
    await screen.press('s');
    expect(await screen.pages()).toContain('Send comparison');
    await screen.press(keys.escape);
    expect(screen.text()).toBe(before);
    expect(reads).toHaveBeenCalledOnce();
    await screen.press(keys.escape);
    expect(screen.active()).toBe(true);
    expect(screen.text()).not.toContain(uuid);
  });
});

it('current saved proposal and edited draft remain inspectable without revision history or writes', async () => {
  const f = setup();
  f.store.editProposal(f.proposal.id, 1, {
    change: { operation: 'add', fields: { description: 'Edited draft' }, annotations: longNotes },
    expected: null,
    question: null,
  });
  const readSource = vi.spyOn(evidenceModule, 'readSession');
  await driveUI(f.store, f.execute, async (screen) => {
    await screen.press(keys.enter);
    await screen.press(keys.pageDown);
    const review = screen.text();
    await screen.press('i');
    const inspected = await screen.pages();
    for (const value of ['Edited draft', 'Send comparison', 'Promised', '"change"', '"draft"'])
      expect(inspected).toContain(value);
    await screen.press(keys.apply);
    await screen.press('d');
    await screen.press('e');
    await screen.press(keys.escape);
    expect(screen.text()).toBe(review);
    await screen.press('h');
    expect(await screen.pages()).not.toContain('Selected-proposal revisions');
    await screen.press(keys.escape);
    expect(screen.text()).toBe(review);
    expect(screen.active()).toBe(true);
  });
  expect(readSource).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.store.proposal(f.proposal.id)?.state).toBe('pending');
});

it.each(['save', 'cancel'] as const)(
  'editor %s has exclusive input ownership and reopens review without applying',
  async (result) => {
    const hostile = 'SAVED_\u001b[31m\u009b31m\u009dtitle\u0007\r\t\b';
    const draft: ProposalDraft = {
      change: {
        operation: 'add',
        fields: { description: 'Send comparison ' + hostile, project: hostile },
        annotations: [hostile],
      },
      expected: null,
      question: null,
    };
    const savedDraft: ProposalDraft = {
      ...draft,
      change: {
        ...draft.change,
        operation: 'add',
        fields: { description: 'Saved exclusive draft ' + hostile, project: hostile },
      },
    };
    const f = setup(draft);
    let complete!: (value: string | undefined) => void;
    const pending = new Promise<string | undefined>((resolve) => {
      complete = resolve;
    });
    let isActive = () => true;
    const editor = vi.fn(async (_title: string, _initial: string) => {
      expect(isActive(), 'overlay must relinquish ownership before opening the editor').toBe(false);
      return pending;
    });
    await driveUI(
      f.store,
      f.execute,
      async (screen) => {
        isActive = screen.active;
        await screen.press(keys.enter);
        const previous = screen.text();
        const customCount = screen.custom.mock.calls.length;
        try {
          await screen.press('e');
          expect(editor).toHaveBeenCalledOnce();
          const initial = editor.mock.calls[0]![1];
          expect(terminalControls(initial)).toEqual([]);
          expect(initial).toContain('SAVED_\\u001b[31m\\u009b31m\\u009dtitle\\u0007\\r\\t\\b');
          expect(JSON.parse(initial)).toEqual(draft);
          expect(screen.active()).toBe(false);
          expect(screen.custom).toHaveBeenCalledTimes(customCount);
          expect(f.store.proposal(f.proposal.id)?.revision).toBe(1);
          expect(f.execute).not.toHaveBeenCalled();
        } finally {
          const edited = JSON.parse(editor.mock.calls[0]![1]);
          edited.change.fields.description = 'Saved exclusive draft ' + hostile;
          complete(result === 'save' ? JSON.stringify(edited) : undefined);
        }
        await vi.waitFor(() => expect(screen.active()).toBe(true));
        expect(screen.custom.mock.calls.length).toBeGreaterThan(customCount);
        if (result === 'save') {
          expect(await screen.pages()).toContain('Saved exclusive draft');
          expect(f.store.proposal(f.proposal.id)?.revision).toBe(2);
          expect(f.store.proposal(f.proposal.id)?.draft).toEqual(savedDraft);
        } else {
          expect(screen.text()).toBe(previous);
          expect(f.store.proposal(f.proposal.id)?.revision).toBe(1);
        }
      },
      { editor },
    );
    expect(f.execute).not.toHaveBeenCalled();
  },
);

function terminalControls(text: string) {
  // Text may insert its own SGR reset while wrapping. The inert theme emits no colors.
  return Array.from(text.split('\u001b[0m').join(''))
    .filter((character) => {
      const code = character.charCodeAt(0);
      return (code < 32 && code !== 10) || (code >= 0x7f && code <= 0x9f);
    })
    .map((character) => character.charCodeAt(0));
}

it('all saved strings are terminal-control-safe in review, Source, current proposal, draft and results', async () => {
  const hostile = 'SAVED_\u001b[31m\u009b31m\u009dtitle\u0007\r\t\b';
  const f = setup();
  const original = seed(
    f.store,
    {
      change: {
        operation: 'update',
        targetUuid: uuid,
        fields: { description: hostile, project: hostile, waitingon: hostile, tags: [hostile] },
        annotations: [hostile],
      },
      expected: snapshot({ ...record, description: hostile }),
      question: hostile,
    },
    { explanation: hostile, quote: hostile },
  );
  f.store.editProposal(original.id, 1, {
    change: {
      operation: 'update',
      targetUuid: uuid,
      fields: { description: hostile },
      annotations: [hostile],
    },
    expected: snapshot({ ...record, description: hostile }),
    question: null,
  });
  const claim = f.store.claimProposal(original.id, 2, snapshot(record));
  f.store.recordProposalResult(original.id, claim.revision, claim.claim!, {
    state: 'uncertain',
    verified: snapshot({ ...record, description: hostile }),
    actual: { ...record, custom: hostile, [hostile]: hostile },
    error: hostile,
  });
  f.set({
    ...record,
    description: hostile,
    annotations: [{ entry: '20260101T000000Z', description: hostile }],
  });
  // Keep just the hostile fixture focused. Saved data is read through the same store API.
  const saved = f.store.proposal(original.id)!;
  const hostileSources = (proposal: Proposal) => ({
    ...proposal,
    sources: proposal.sources.map((source) => ({
      ...source,
      role: hostile,
      file: hostile,
      sessionId: hostile,
      branchId: hostile,
      entryId: hostile,
      editId: hostile,
      timestamp: hostile,
      locator: hostile,
    })),
  });
  const proposals: Proposal[] = [hostileSources(saved)];
  vi.spyOn(f.store, 'proposals').mockImplementation((_state, offset = 0, limit = 100) =>
    proposals.slice(offset, offset + limit),
  );
  vi.spyOn(f.store, 'proposal').mockImplementation((id) => proposals.find((p) => p.id === id));
  const safe = (text: string) => {
    expect(terminalControls(text)).toEqual([]);
    expect(text.replace(/\s/g, '')).toContain('\\u001b[31m');
    expect(text.replace(/\s/g, '')).toContain('\\u009b31m');
  };
  safe(previewText(await previewProposal(f.store, original.id, f.execute)));
  safe(sourceText(f.store.proposal(original.id)!));
  await driveUI(f.store, f.execute, async (screen) => {
    safe(screen.text());
    await screen.press(keys.enter);
    safe(await screen.pages());
    await screen.press('s');
    safe(await screen.pages());
    await screen.press(keys.escape);
    await screen.press('i');
    const inspected = await screen.pages();
    safe(inspected);
    expect(inspected).toMatch(/actual|verified/i);
    expect(inspected).toContain('custom');
  });
  expect(f.execute.mock.calls.every(([, input]) => input === undefined)).toBe(true);
});

it.skipIf(!existsSync('/opt/homebrew/bin/task')).each(['due', 'wait', 'scheduled'] as const)(
  'isolated Taskwarrior import/export clears approved %s and preserves unmentioned fields',
  async (date) => {
    const dir = mkdtempSync(join(tmpdir(), 'remembrancer-isolated-task-'));
    const taskrc = join(dir, 'taskrc');
    writeFileSync(
      taskrc,
      `data.location=${join(dir, 'data')}\nconfirmation=off\nhooks=off\ngc=off\n`,
    );
    const execute: TaskExecutor = async (args, input) =>
      execFileSync('/opt/homebrew/bin/task', ['rc.verbose=nothing', 'rc.json.array=on', ...args], {
        cwd: dir,
        env: {
          HOME: dir,
          TASKRC: taskrc,
          TASKDATA: join(dir, 'data'),
          PATH: '/usr/bin:/bin',
          LANG: 'en_US.UTF-8',
        },
        input,
        encoding: 'utf8',
        timeout: 10000,
        maxBuffer: 1024 * 1024,
      });
    try {
      const add = {
        operation: 'add' as const,
        fields: {
          description: 'literal rc.hooks=on +tag "quotes" $(touch nope)',
          project: 'work',
          tags: ['one', 'two'],
          priority: 'H' as const,
          due: '20300201T000000Z',
          wait: '20300101T000000Z',
          scheduled: '20300102T000000Z',
        },
        annotations: ['Quote "literal"'],
      };
      await writeTaskChange(() => 'tui', add, null, uuid, execute);
      let actual = (await lookupTasks({ uuid }, execute)).tasks[0]!;
      expect(actual['description']).toBe(add.fields.description);
      const before = snapshot(actual);
      const store = durableStore();
      stores.push(store);
      const proposal = seed(store, {
        change: {
          operation: 'update',
          targetUuid: uuid,
          fields: { [date]: null },
          annotations: [],
        },
        expected: before,
        question: null,
      });
      const result = await applyProposal(
        store,
        await previewProposal(store, proposal.id, execute),
        () => 'tui',
        execute,
      );
      expect(result.result?.error).toBeNull();
      expect(result.state).toBe('applied');
      actual = (await lookupTasks({ uuid }, execute)).tasks[0]!;
      expect(actual).not.toHaveProperty(date);
      const retainedFields = { ...before.fields };
      delete retainedFields[date];
      expect(snapshot(actual)).toEqual({ ...before, fields: retainedFields });
      expect(result.result?.verified).toEqual(snapshot(actual));
      expect(result.result?.actual).toEqual(actual);
      await writeTaskChange(
        () => 'tui',
        {
          ...update.change,
          operation: 'update',
          targetUuid: uuid,
          fields: { description: 'Updated', project: null, tags: ['three'] },
        },
        actual,
        uuid,
        execute,
      );
      actual = (await lookupTasks({ uuid }, execute)).tasks[0]!;
      expect(actual['description']).toBe('Updated');
      expect(actual['project'] ?? '').toBe('');
      expect(actual['tags']).toEqual(['three']);
      await writeTaskChange(
        () => 'tui',
        { operation: 'complete', targetUuid: uuid, annotations: [] },
        actual,
        uuid,
        execute,
      );
      const completed = (await lookupTasks({ uuid }, execute)).tasks[0]!;
      expect(completed['status']).toBe('completed');
      expect(typeof completed['end']).toBe('string');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
