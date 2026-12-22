// node __tests__/smoke-worker-ui.mjs, using the installed native Pi SDK and a local provider.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setup, waitFor } from './harness.mjs';

export async function workerUiProof() {
  const h = await setup();
  let board, client;
  try {
    await h.configureLocalProvider();
    const results = path.join(h.root, 'answers.jsonl'),
      signal = path.join(h.root, 'cancel');
    await fs.writeFile(
      path.join(h.env.PI_CODING_AGENT_DIR, 'extensions/questions.ts'),
      `
      import fs from 'node:fs';
      const record = (kind,value) => fs.appendFileSync(${JSON.stringify(results)},JSON.stringify([kind,value])+'\\n');
      export default function(pi){
        pi.registerCommand('questions',{handler(_,ctx){
          ctx.ui.setStatus('proof','private status');
          ctx.ui.setWidget('proof',['private widget','<literal>']);
          ctx.ui.notify('private notice','warning');
          void ctx.ui.input('Keep me','literal placeholder').then(v=>record('input',v));
          void ctx.ui.select('Expires independently',['secret option'],{timeout:200}).then(v=>record('expired',v));
          const controller=new AbortController();
          const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(signal)}))controller.abort()},10);
          void ctx.ui.editor('Last question','secret prefill').then(v=>record('editor',v));
          void ctx.ui.confirm('Signal question','private reason',{signal:controller.signal}).then(v=>{clearInterval(timer);record('signal',v)});
        }});
      }`,
    );
    board = await h.startBoard();
    client = await h.chord();
    const c = client,
      log = await c.transcript('work');
    assert.equal((await c.send({ channel: 'lobby', text: '/open work' })).ok, true);
    const room = () => c.board.channels.value.find((r) => r.name === 'work');
    await waitFor(() => room()?.online, 'native primary', 10000);
    assert.equal(
      (
        await c.send({
          channel: 'work',
          view: room().controlView,
          generation: room().generation,
          text: '/invite review',
        })
      ).ok,
      true,
    );
    const member = (nick) => room()?.members?.find((m) => m.nick === nick);
    await waitFor(() => member('review')?.online, 'native guest', 10000);
    const target = (nick) => ({
      channel: 'work',
      roomId: room().roomId,
      memberId: member(nick).id,
      targetToken: member(nick).targetToken,
      view: member(nick).controlView,
      generation: member(nick).generation,
    });
    const primary = target('work');
    const snap = () => c.board.dialog({ ...primary, revision: member('work').uiRevision }, c.ctx);
    const answer = (scope, token, value) =>
      c.board.dialog({ ...scope, token, answer: value }, c.ctx);
    const recorded = async () =>
      (await fs.readFile(results, 'utf8').catch(() => ''))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    assert.equal((await c.send({ ...primary, text: '/questions' })).ok, true);
    await waitFor(
      async () => (await recorded()).some(([k]) => k === 'expired'),
      'unanswered SDK select expires',
    );
    await fs.writeFile(signal, '');
    await waitFor(
      async () => (await recorded()).some(([k]) => k === 'signal'),
      'unanswered confirm aborted by the extension',
    );
    const ui = await waitFor(async () => {
      const s = await snap();
      return s.pending === 2 && s;
    }, 'unrelated FIFO questions survived');
    assert.deepEqual(ui.statuses, ['private status']);
    assert.deepEqual(ui.widgets, [['private widget', '<literal>']]);
    assert.deepEqual(ui.notice, { severity: 'warning', text: 'private notice' });
    assert.equal(ui.dialog.title, 'Keep me');
    assert.equal(
      (await answer(target('review'), ui.dialog.token, { value: 'wrong member' })).ok,
      false,
    );
    assert.equal((await answer(primary, ui.dialog.token, { confirmed: true })).error, 'invalid');
    const both = await Promise.all(
      ['first secret', 'second secret'].map((value) => answer(primary, ui.dialog.token, { value })),
    );
    assert.equal(both.filter((r) => r.ok).length, 1);
    const editor = await waitFor(async () => {
      const s = await snap();
      return s.dialog?.title === 'Last question' && s.dialog;
    }, 'second live question');
    assert.equal(editor.prefill, 'secret prefill');
    assert.equal((await answer(primary, editor.token, { cancelled: true })).ok, true);
    assert.equal((await answer(primary, editor.token, { value: 'late' })).ok, false);
    await waitFor(
      async () => (await recorded()).length === 4,
      'four independent SDK promises settled once',
    );
    assert.deepEqual(await recorded(), [
      ['expired', null],
      ['signal', false],
      ['input', both[0].ok ? 'first secret' : 'second secret'],
      ['editor', null],
    ]);
    await waitFor(() => !member('work').waiting, 'waiting state cleared');
    assert.doesNotMatch(
      JSON.stringify([room(), log.rows.value]),
      /private (?:status|widget|notice|reason)|literal placeholder|secret (?:prefill|option)|first secret|second secret/,
    );
  } finally {
    try {
      await client?.close();
    } finally {
      if (board) {
        board.child.kill('SIGTERM');
        await board.closed;
      }
      await h.cleanup();
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await workerUiProof();
