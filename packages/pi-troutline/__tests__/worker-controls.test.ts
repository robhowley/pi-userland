import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { sessionDeadline } from '../server/session-deadline.mjs';
import { createWorkerUi } from '../server/worker-ui.mjs';
import { harness, setupBoard } from './board-fixture.ts';
import { waitFor } from './harness.mjs';
import { workerUiProof } from './smoke-worker-ui.mjs';
import { sdkRoom } from './sdk-test-room.ts';
import { png } from './screenshot-fixtures.mjs';

describe('native action deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  test.each([200, 4500, 5500])(
    'closing /new after %i ms clears its notices and never expires',
    (ms) => {
      const onWait = vi.fn(),
        clock = sessionDeadline('new', { onWait });
      vi.advanceTimersByTime(ms);
      clock.close();
      expect(onWait.mock.calls).toEqual(ms < 5000 ? [] : [[5], [undefined]]);
      expect(clock.signal.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  test('new conversation reports at 5, 10 and 15 seconds and is uncertain at 20', () => {
    const onWait = vi.fn(),
      clock = sessionDeadline('new', { onWait });
    for (const [i, sec] of [5, 10, 15].entries()) {
      vi.advanceTimersByTime(4999);
      expect(onWait).toHaveBeenCalledTimes(i);
      vi.advanceTimersByTime(1);
      expect(onWait).toHaveBeenLastCalledWith(sec);
    }
    vi.advanceTimersByTime(4999);
    expect(clock.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(clock.signal.reason).toBe('timeout');
    expect(onWait.mock.calls).toEqual([[5], [10], [15], [undefined]]);
  });
  test('a dialog suspends the short deadline; closing it grants a fresh window', () => {
    const onWait = vi.fn(),
      clock = sessionDeadline('new', { onWait });
    vi.advanceTimersByTime(5000);
    clock.update(true);
    vi.advanceTimersByTime(25000);
    expect(onWait.mock.calls).toEqual([[5], [undefined]]);
    expect(clock.signal.aborted).toBe(false);
    clock.update(false);
    vi.advanceTimersByTime(4999);
    expect(onWait).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(onWait).toHaveBeenLastCalledWith(5);
    clock.abort();
    expect(clock.signal.reason).toBe('disconnected');
    expect(vi.getTimerCount()).toBe(0);
  });
  test('stop silences /new notices without postponing its deadline', () => {
    const onWait = vi.fn(),
      clock = sessionDeadline('new', { onWait });
    vi.advanceTimersByTime(5000);
    clock.silence();
    vi.advanceTimersByTime(14999);
    expect(clock.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(clock.signal.reason).toBe('timeout');
    expect(onWait.mock.calls).toEqual([[5], [undefined]]);
  });
  test.each([4001, 13000, 29999, 30000])(
    'startup receipt at %i ms uses its own 30-second window',
    (ms) => {
      const clock = sessionDeadline('prompt', { timeout: 30000 });
      vi.advanceTimersByTime(ms);
      expect(clock.signal.aborted).toBe(ms >= 30000);
      clock.close();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  test.each([
    ['prompt', 11000],
    ['status', 4000],
    ['clone', 4000],
    ['compact', 120000],
  ] as const)('%s expires at %i ms', (action, ms) => {
    const clock = sessionDeadline(action);
    vi.advanceTimersByTime(ms - 1);
    expect(clock.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(clock.signal.reason).toBe('timeout');
    expect(vi.getTimerCount()).toBe(0);
  });
});

test('worker UI settles timed SDK promises once and cancels an untimed question at the five-minute browser limit', () => {
  vi.useFakeTimers();
  try {
    const write = vi.fn(async () => true);
    const ui = createWorkerUi(() => {}, write);
    ui.receive(
      { id: 'timed', method: 'confirm', title: 'Time limit', message: '?', timeout: 500 },
      undefined,
    );
    ui.receive({ id: 'untimed', method: 'editor', title: 'Draft' }, undefined);
    vi.advanceTimersByTime(500);
    expect(ui.snapshot()).toMatchObject({ pending: 1, dialog: { method: 'editor' } });
    vi.advanceTimersByTime(299_499);
    expect(write.mock.calls).toEqual([[{ id: 'timed', cancelled: true }]]);
    vi.advanceTimersByTime(1);
    expect(ui.waiting).toBe(false);
    expect(write.mock.calls).toEqual([
      [{ id: 'timed', cancelled: true }],
      [{ id: 'untimed', cancelled: true }],
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test('dialog choices display sanitized labels, but only the exact option can resolve its native promise', async () => {
  const settle = vi.fn(async () => true),
    ui = createWorkerUi(() => {}, settle);
  try {
    const value = '\u001b[31mred\u001b[0m';
    ui.receive({ id: 'select', method: 'select', title: 'Select', options: [value] }, undefined);
    const dialog = ui.snapshot().dialog;
    expect(dialog).toMatchObject({ method: 'select', options: [{ value, label: 'red' }] });
    expect(await ui.answer(dialog.token, { value: 'red' })).toBe('invalid');
    expect(await ui.answer(dialog.token, { value, extra: true })).toBe('invalid');
    expect(ui.snapshot().pending).toBe(1);
    expect(settle).not.toHaveBeenCalled();
    expect(await ui.answer(dialog.token, { value })).toBeUndefined();
    expect(await ui.answer(dialog.token, { value })).toBe('stale');
    expect(settle.mock.calls).toEqual([[{ id: 'select', value }]]);
  } finally {
    ui.clear();
  }
});

test('real Chord worker initializes the configured Pi theme before loading extensions', async () => {
  const { c, member, target } = await sdkRoom({
    configure: async (h) => {
      const dir = h.env.PI_CODING_AGENT_DIR;
      const settings = path.join(dir, 'settings.json');
      await fs.writeFile(
        settings,
        JSON.stringify({ ...JSON.parse(await fs.readFile(settings, 'utf8')), theme: 'light' }),
      );
      await fs.writeFile(
        path.join(dir, 'extensions', 'themed-status.ts'),
        `import { getSettingsListTheme } from '@earendil-works/pi-coding-agent';
export default function (pi) {
  const { cursor } = getSettingsListTheme();
  pi.on('session_start', (_, ctx) => {
    ctx.ui.setStatus('theme-proof', cursor + ctx.ui.theme.name);
  });
}`,
      );
    },
  });
  const revision = member().uiRevision;
  if (revision === null) throw Error('Worker did not publish its startup UI');
  const ui = await c.board.dialog({ ...target(), revision }, c.ctx);
  expect(ui).toMatchObject({ ok: true, statuses: ['→ light'] });
}, 12000);

test('native startup UI hides details from the roster, bounds its FIFO, and leaves an unrelated question answerable', async () => {
  await setupBoard();
  await harness.configureLocalProvider();
  const cwd = path.join(harness.root, 'startup-dir');
  await fs.mkdir(cwd);
  await harness.startBoard();
  const c = await harness.chord();
  try {
    expect(
      await c.send({ channel: 'lobby', text: '/open work --cwd "' + cwd + '"' }),
    ).toMatchObject({ ok: true });
    const view = await waitFor(
      () => c.board.channels.value.find((r) => r.name === 'work' && 'waiting' in r && r.waiting),
      'startup question',
    );
    expect(JSON.stringify(view)).not.toMatch(
      /Startup question|Answer before binding|Second startup question/,
    );
    const { fence, ui } = await waitFor(async () => {
      const latest = c.board.channels.value.find((r) => r.name === 'work');
      if (!latest || !('uiRevision' in latest) || typeof latest.uiRevision !== 'number') return;
      const fence = { channel: 'work', view: latest.controlView, generation: latest.generation };
      const snap = (await c.board.dialog({ ...fence, revision: latest.uiRevision }, c.ctx)) as {
        pending: number;
        statuses: string[];
        dialog: { token: string; title: string };
      };
      return snap.statuses?.includes('second expired') && { fence, ui: snap };
    }, 'first request survives independent timed dialog');
    expect(ui.pending).toBe(1);
    expect(ui.dialog.title).toBe('Startup question');
    expect(
      await c.board.dialog(
        { ...fence, view: 'obsolete', token: ui.dialog.token, answer: { value: 'secret reply' } },
        c.ctx,
      ),
    ).toMatchObject({ ok: false });
    expect(
      await c.board.dialog(
        { ...fence, token: ui.dialog.token, answer: { value: 'secret reply' } },
        c.ctx,
      ),
    ).toMatchObject({ ok: true });
    expect(
      await c.board.dialog({ ...fence, token: ui.dialog.token, answer: { value: 'dupe' } }, c.ctx),
    ).toMatchObject({ ok: false });
    expect(JSON.stringify((await c.transcript('work')).rows.value)).not.toMatch(
      /secret reply|Startup question/,
    );
  } finally {
    await c.close();
  }
  const writes = vi.fn(async () => true),
    ui = createWorkerUi(() => {}, writes);
  try {
    const bad = { id: 'invalid', method: 'input', title: 'x'.repeat(2049) };
    ui.receive(bad, undefined);
    ui.receive(bad, undefined);
    for (let i = 0; i < 9; i++)
      ui.receive({ id: String(i), method: 'input', title: 'private' }, undefined);
    expect(ui.snapshot().pending).toBe(8);
    expect(writes.mock.calls).toEqual([
      [{ id: 'invalid', cancelled: true }],
      [{ id: '8', cancelled: true }],
    ]);
    ui.cancel();
    expect(ui.waiting).toBe(false);
    expect(writes).toHaveBeenCalledTimes(10);
  } finally {
    ui.clear();
  }
}, 12000);

test(
  'native extension questions settle once; wrong member, timeout, signal and simultaneous answers are independent',
  workerUiProof,
  20000,
);

test('private native choices, exports and copy are fenced by member, conversation and cwd', async () => {
  const { send, h, rows, member, target, c, room } = await sdkRoom({ shared: true });
  const original = target('review'),
    primary = target(),
    cwd = await fs.realpath(h.cwd);
  expect(await send('review: SMOKE-R', 'review')).toMatchObject({ ok: true });
  await waitFor(
    () => rows().some((r) => r.text === 'Fresh review reply') && !member('review').busy,
    'guest idle',
  );
  expect(await send('/copy review', 'review')).toMatchObject({
    ok: true,
    copyText: 'Fresh review reply',
  });
  expect(await send('/copy work')).toMatchObject({ ok: true, copyText: '' });
  const exported = (await send('/export --jsonl review', 'review')) as { content: string };
  const branch = exported.content
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  expect(branch[0]).toMatchObject({ type: 'session', id: original.generation, cwd });
  expect(
    branch.filter((r) => r.message?.role === 'user').map((r) => r.message.content[0].text),
  ).toEqual(['SMOKE-R']);
  expect(await send('/name guest-private-name', 'review')).toMatchObject({ ok: false }); // default /name targets the primary
  const oldChoices = (await send('/resume review', 'review')) as {
    choices: { label: string; value: string }[];
  };
  const choice = oldChoices.choices.find((x) => x.label.includes('SMOKE-R'))!;
  expect(choice.value).not.toContain(cwd);
  expect(await send('/resume work', 'work', { choice: choice.value })).toMatchObject({
    ok: false,
    error: 'stale',
  });
  expect(await send('/new review', 'review')).toMatchObject({ ok: true });
  await waitFor(() => member('review').generation !== original.generation, 'new guest session');
  for (const text of [
    '/session review',
    '/export --jsonl review',
    '/copy review',
    '/resume review',
    'review: SMOKE-R',
  ])
    expect(await c.send({ ...original, text, choice: choice.value })).toMatchObject({
      ok: false,
      error: 'stale',
    });
  expect(await send('/resume review', 'review', { choice: choice.value })).toMatchObject({
    ok: false,
    error: 'stale',
  });
  const offer = (await send('/resume review', 'review')) as typeof oldChoices;
  const resume = offer.choices.find((x) => x.label === choice.label)!;
  expect(await send('/resume review', 'review', { choice: resume.value })).toMatchObject({
    ok: true,
    generation: original.generation,
  });
  await waitFor(() => member('review').generation === original.generation, 'resumed original');
  expect(await send('/copy review', 'review')).toMatchObject({ copyText: 'Fresh review reply' });
  expect(target()).toMatchObject(primary);
  const who = (await send('/whois review', 'review')) as { whois: string };
  expect(who.whois).toContain(cwd);
  expect(who.whois).toContain(original.generation);
  expect(JSON.stringify([room(), rows()])).not.toContain(choice.value);
  expect(rows().filter((r) => r.text.startsWith('/'))).toEqual([]);
}, 20000);

async function commandRoom() {
  return sdkRoom({
    configure: async (h) => {
      const dir = h.env.PI_CODING_AGENT_DIR;
      await fs.mkdir(path.join(dir, 'prompts'));
      await fs.mkdir(path.join(dir, 'skills', 'fixture'), { recursive: true });
      await fs.writeFile(
        path.join(dir, 'prompts', 'repeat.md'),
        '---\ndescription: local template\n---\n$1',
      );
      await fs.writeFile(
        path.join(dir, 'skills', 'fixture', 'SKILL.md'),
        '---\nname: fixture\ndescription: local smoke\n---\nRead the exact proof document.',
      );
      await fs.writeFile(
        path.join(dir, 'extensions', 'exact.ts'),
        `
      import fs from 'node:fs';
      export default function(pi){
        pi.registerCommand('Inspect',{handler:async(args,ctx)=>{fs.appendFileSync(${JSON.stringify(path.join(h.root, 'literal-args'))},JSON.stringify([args,ctx.cwd])+'\\n');}});
        // Answer skill and missing-skill inputs locally. Their actual expanded text stays in native JSONL.
        pi.on('context',({messages})=>({messages:messages.map(m=>m.role==='user' && Array.isArray(m.content) && m.content[0]?.text?.includes('skill')?{...m,content:[{type:'text',text:'SMOKE-R'}]}:m)}));
      }`,
      );
    },
  });
}

test('native command arguments are literal; template and skill expand into the selected native session', async () => {
  const { h, send, member, rows } = await commandRoom();
  expect(member().slashNames).toEqual(
    expect.arrayContaining(['Inspect', 'repeat', 'skill:fixture']),
  );
  for (const text of ['/inspect', '/Inspect !{no command}', '!no command', '/skill:not-present'])
    expect(await send(text)).toMatchObject({ ok: false });
  expect(await send('/Inspect "two words"  a\tb')).toMatchObject({
    ok: true,
    disposition: 'handled',
  });
  expect(JSON.parse((await fs.readFile(path.join(h.root, 'literal-args'), 'utf8')).trim())).toEqual(
    ['"two words"  a\tb', h.cwd],
  );
  expect(await send('/repeat SMOKE-R')).toMatchObject({ ok: true, disposition: 'started' });
  await waitFor(
    () => rows().some((r) => r.text === 'Fresh review reply') && !member().busy,
    'template turn',
  );
  expect(await send('/skill:fixture exact argument')).toMatchObject({
    ok: true,
    disposition: 'started',
  });
  await waitFor(
    () => rows().filter((r) => r.text === 'Fresh review reply').length === 2 && !member().busy,
    'skill turn',
  );
  const { content } = (await send('/export --jsonl')) as { content: string };
  const messages = content
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((r) => r.message?.role === 'user')
    .map((r) => r.message.content[0].text);
  expect(messages).toHaveLength(2);
  expect(messages[0]).toBe('SMOKE-R');
  expect(messages[1]).toContain(
    path.join(h.env.PI_CODING_AGENT_DIR, 'skills', 'fixture', 'SKILL.md'),
  );
  expect(messages[1]).toContain('Read the exact proof document.\n</skill>\n\nexact argument');
  expect(member().readout).toMatchObject({
    provider: 'board-proof',
    modelId: 'markers',
    level: 'off',
    contextUsage: { contextWindow: 32000 },
  });
}, 15000);

test('an extension command may handle input during a run; prompt templates and skills may not queue', async () => {
  const { h, send, member, room } = await commandRoom();
  const gate = path.join(h.root, 'turn-gate');
  await fs.writeFile(gate, '');
  try {
    expect(await send('SMOKE-GATE')).toMatchObject({ ok: true, disposition: 'started' });
    await waitFor(() => member().busy, 'provider remains active');
    for (const command of ['/repeat SMOKE-R', '/skill:fixture blocked'])
      expect(await send(command)).toMatchObject({ ok: false });
    const receipt = (await send('/Inspect during-run')) as { ok: boolean; disposition?: string };
    const args = await fs.readFile(path.join(h.root, 'literal-args'), 'utf8').catch(() => null);
    expect(room().queuedPromptIds).toEqual([]);
    expect({
      ok: receipt.ok,
      disposition: receipt.disposition,
      args: args && JSON.parse(args)[0],
    }).toEqual({ ok: true, disposition: 'handled', args: 'during-run' });
  } finally {
    await fs.rm(gate, { force: true });
  }
}, 15000);

test('private extension arguments do not become public room chat', async () => {
  const { send, rows } = await commandRoom();
  expect(await send('/Inspect private-extension-argument')).toMatchObject({
    ok: true,
    disposition: 'handled',
  });
  // Round trip after the committed call, not a local optimistic row.
  await send('/session');
  expect(rows().map((r) => r.text)).not.toContain('/Inspect private-extension-argument');
}, 15000);

test.each([
  ['skill:fixture', 'skills/fixture/SKILL.md'],
  ['repeat', 'prompts/repeat.md'],
])(
  'removing discovered /%s refuses the command without a literal fallback',
  async (name, file) => {
    const { send, h, member, rows } = await commandRoom();
    expect(member().slashNames).toContain(name);
    await fs.unlink(path.join(h.env.PI_CODING_AGENT_DIR, file));
    const receipt = (await send('/' + name + ' no fallback')) as { ok: boolean };
    if (receipt.ok)
      await waitFor(
        () => rows().some((r) => r.text === 'Fresh review reply') && !member().busy,
        'fallback turn settled',
      );
    const { content } = (await send('/export --jsonl')) as { content: string };
    const users = content
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r) => r.message?.role === 'user')
      .map((r) => r.message.content[0].text);
    expect({ ok: receipt.ok, users }).toEqual({ ok: false, users: [] });
  },
  15000,
);

test.each(['wrong cwd', 'symlink'])(
  'a saved resume choice is refused if its native session changes before selection (%s)',
  async (kind) => {
    const { h, member, send, rows } = await sdkRoom();
    expect(await send('SMOKE-R')).toMatchObject({ ok: true });
    await waitFor(
      () => rows().some((r) => r.text === 'Fresh review reply') && !member().busy,
      'materialized session',
    );
    const first = member().generation,
      dir = path.join(h.env.PI_TROUTLINE_DIR, 'sessions', member().id);
    const file = path.join(dir, (await fs.readdir(dir)).find((n) => n.endsWith('.jsonl'))!);
    expect(await send('/new')).toMatchObject({ ok: true });
    await waitFor(() => member().generation !== first, 'new conversation');
    const generation = member().generation;
    const offer = (await send('/resume')) as { choices: { label: string; value: string }[] };
    const choice = offer.choices.find((o) => o.label === 'SMOKE-R')!;
    const original = await fs.readFile(file, 'utf8');
    const lines = original.split('\n');
    if (kind === 'wrong cwd') {
      const header = JSON.parse(lines[0]!);
      expect(header.cwd).toBe(h.cwd);
      lines[0] = JSON.stringify({ ...header, cwd: h.root });
      await fs.writeFile(file, lines.join('\n'));
    } else {
      const outside = path.join(h.root, 'outside.jsonl');
      await fs.rename(file, outside);
      await fs.symlink(outside, file);
    }
    expect(await send('/resume', 'work', { choice: choice.value })).toMatchObject({
      ok: false,
      error: 'stale',
    });
    expect(member().generation).toBe(generation);
    expect(await send('/copy')).toMatchObject({ ok: true, copyText: '' });
  },
  15000,
);

test('named slap aborts the intended live native run and leaves the primary running', async () => {
  const { h, send, member, target, c, rows } = await sdkRoom({
    shared: true,
    configure: async (h) => {
      await fs.writeFile(
        path.join(h.env.PI_CODING_AGENT_DIR, 'extensions', 'signals.ts'),
        `
      import fs from 'node:fs';import {join} from 'node:path';
      export default function(pi){pi.on('turn_start',(_,ctx)=>{
        const id=ctx.sessionManager.getSessionId();if(!ctx.signal)return;
        ctx.signal.addEventListener('abort',()=>fs.appendFileSync(join(process.env.TMPDIR,'aborts'),id+'\\n'),{once:true});
        fs.writeFileSync(join(process.env.TMPDIR,'running-'+id),'');
      });}`,
      );
    },
  });
  const gate = path.join(h.root, 'turn-gate');
  await fs.writeFile(gate, '');
  const guest = member('review').generation!,
    primary = member().generation!;
  let slap: Promise<unknown> | undefined;
  try {
    await Promise.all([send('SMOKE-GATE'), send('review: SMOKE-GATE', 'review')]);
    for (const id of [primary, guest])
      await waitFor(
        () => fs.stat(path.join(h.root, 'running-' + id)).catch(() => false),
        'native turn ' + id,
      );
    expect(await c.send({ ...target(), text: '/slap review' })).toMatchObject({
      ok: false,
      error: 'stale',
    });
    expect(await send('review: SMOKE-NATIVE', 'review')).toMatchObject({
      disposition: 'queued',
      promptAccepted: true,
    });
    expect(await send('review: not delivered', 'review', { image: png })).toMatchObject({
      disposition: 'queued',
      promptAccepted: false,
    });
    slap = send('/slap review', 'review');
    const aborts = () => fs.readFile(path.join(h.root, 'aborts'), 'utf8').catch(() => '');
    await waitFor(async () => (await aborts()).includes(guest), 'guest abort signal');
    expect(await aborts()).toBe(guest + '\n');
    expect(member().busy).toBe(true);
    await fs.rm(gate);
    const stopped = await slap;
    const status = (await send('/session review', 'review')) as {
      sessionStatus: { pending: number };
    };
    expect(stopped).toMatchObject({
      ok: true,
      boardDropped: 1,
      alreadyDispatched: 0,
      retained: status.sessionStatus.pending,
    });
    await waitFor(
      () =>
        rows().some(
          (r) => r.assistant && r.text === 'Gate opened' && r.senderMemberId === member().id,
        ),
      'uninterrupted primary reply',
    );
    expect(await aborts()).toBe(guest + '\n');
    expect(rows().some((r) => r.text.includes('/slap'))).toBe(false);
  } finally {
    await fs.rm(gate, { force: true });
    await slap;
  }
}, 20000);

test('a removed guest cannot read, answer, control or prompt its same-nick replacement', async () => {
  const { h, send, target, room, member, c, rows } = await sdkRoom({ shared: true });
  await fs.writeFile(path.join(h.root, 'background-question'), '');
  const question = async () => {
    const fence = target('review');
    expect(await send('review: SMOKE-R', 'review')).toMatchObject({ ok: true });
    return waitFor(async () => {
      const m = member('review');
      if (m.busy || !m.waiting) return;
      const s = (await c.board.dialog({ ...fence, revision: m.uiRevision! }, c.ctx)) as {
        dialog?: { token: string; title: string };
      };
      return s.dialog?.title === 'Background question' && s.dialog.token;
    }, 'background question from guest');
  };
  const old = target('review'),
    obsolete = await question();
  expect(await send('/kick review', 'review')).toMatchObject({ ok: true });
  await waitFor(() => {
    const r = room();
    return 'members' in r && !r.members.some((m) => m.nick === 'review');
  }, 'old guest removed');
  expect(await send('/invite review')).toMatchObject({ ok: true });
  await waitFor(() => member('review').online, 'replacement ready');
  expect(target('review').memberId).not.toBe(old.memberId);
  for (const text of [
    'review: SMOKE-R',
    '/session review',
    '/export --jsonl review',
    '/copy review',
    '/new review',
    '/slap review',
  ])
    expect(await c.send({ ...old, text })).toMatchObject({ ok: false, error: 'stale' });
  expect(
    await c.board.dialog({ ...old, revision: member('review').uiRevision! }, c.ctx),
  ).toMatchObject({ ok: false, error: 'stale' });
  expect(await send('/session review', 'review')).toMatchObject({
    ok: true,
    sessionStatus: { nick: 'review', messages: 0, pending: 0 },
  });
  expect(
    rows()
      .filter((r) => r.text === 'SMOKE-R')
      .map((r) => r.targetMemberId),
  ).toEqual([old.memberId]);
  const fresh = await question();
  for (const fence of [old, target('review')])
    expect(
      await c.board.dialog({ ...fence, token: obsolete, answer: { confirmed: true } }, c.ctx),
    ).toMatchObject({ ok: false, error: 'stale' });
  expect(member('review').waiting).toBe(true);
  expect(
    await c.board.dialog({ ...target('review'), token: fresh, answer: { confirmed: true } }, c.ctx),
  ).toMatchObject({ ok: true });
}, 20000);
