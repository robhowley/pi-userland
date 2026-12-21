/* global console */
import assert from 'node:assert/strict';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { largePng } from './screenshot-fixtures.mjs';

export async function queueAndUiProof({
  base,
  room,
  member,
  target,
  send,
  screenshot,
  board,
  log,
  until,
}) {
  const t = () => target('review'),
    m = () => member('review'),
    say = (text) =>
      send({ ...t(), text: 'review: ' + text, submissionId: randomUUID().replaceAll('-', '') });
  const gate = join(base, 'turn-gate'),
    compactGate = join(base, 'compaction-gate');
  const queued = (id, action, text) =>
    board.queueDraft(
      { ...t(), conversationId: m().conversationId, action, id, ...(text ? { text } : {}) },
      ctx,
    );
  const observe = (text) =>
    until(() => log.rows.value.some((r) => r.text === text && r.senderMemberId === m().id));
  await writeFile(gate, '');
  try {
    await say('SMOKE-GATE');
    await until(() => m().busy);
    assert.equal(
      (await board.send({ ...target('work'), text: '/slap review' }, ctx)).error,
      'stale',
    );
    assert.equal((await board.send({ ...t(), text: '/slap review extra' }, ctx)).ok, false);
    assert.equal((await board.send({ ...target('work'), text: '/compact --nick' }, ctx)).ok, false);
    assert.equal((await board.send({ ...target('work'), text: '/slap work' }, ctx)).error, 'idle');
    assert.equal(m().busy, true);
    const native = await say('SMOKE-NATIVE');
    assert.equal(native.disposition, 'queued');
    assert.equal(room().recallablePromptIds.includes(native.row.id), false);
    await send({ ...t(), text: '/followup review: SMOKE-FOLLOW' });
    const image = largePng();
    const sent = await screenshot({ ...t(), text: 'review: SMOKE-IMAGE', image });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.equal(sent.disposition, 'queued');
    assert.equal(room().recallablePromptIds.includes(sent.messageId), false);
    const held = await send({ ...t(), text: 'review: not delivered', author: 'Lydia' });
    assert.equal(held.disposition, 'queued');
    await until(() => room().recallablePromptIds.includes(held.row.id));
    const draft = await queued(held.row.id, 'recall');
    assert.equal(draft.text, 'not delivered');
    assert.equal((await queued(held.row.id, 'recall')).ok, false);
    await until(() =>
      log.rows.value.some(
        (r) => r.presentation?.type === 'queue-recall' && r.presentation.rowId === held.row.id,
      ),
    );
    assert.equal((await queued(draft.draftId, 'send', '/bad')).error, 'invalid');
    const edited = await queued(draft.draftId, 'send', 'SMOKE-EDIT');
    assert.equal(edited.row.author, 'Lydia');
    assert.equal((await queued(draft.draftId, 'send', 'SMOKE-EDIT')).error, 'stale');
    await rm(gate);
    await observe('Edited input received');
    await until(() => !m().busy);
    const branch = (await send({ ...t(), text: '/export --jsonl review' })).content
      .trim()
      .split('\n')
      .map(JSON.parse);
    const users = branch.filter((e) => e.message?.role === 'user').map((e) => e.message.content);
    assert.deepEqual(
      users.slice(-5).map((content) => content[0].text),
      ['SMOKE-GATE', 'SMOKE-NATIVE', 'SMOKE-FOLLOW', 'SMOKE-IMAGE', 'SMOKE-EDIT'],
    );
    assert.equal(users.at(-2)[1].data, image.data);
    assert.equal(users.at(-2)[1].mimeType, image.mimeType);
    assert(!JSON.stringify(log.rows.value).includes(image.data.slice(0, 100)));
    await writeFile(compactGate, '');
    const compaction = send({ ...t(), text: '/compact --nick review' });
    await until(() => m().status === 'compacting');
    const during = await say('held by board');
    await until(() => room().recallablePromptIds.includes(during.row.id));
    await send({ ...t(), text: '/clearqueue review' });
    await until(() => !room().queuedPromptIds.includes(during.row.id));
    assert.equal(m().status, 'compacting');
    const after = await send({ ...t(), text: '/followup review: SMOKE-FOLLOW' });
    assert.equal(after.disposition, 'queued');
    assert.equal(after.promptAccepted, false);
    assert(!room().recallablePromptIds.includes(after.row.id));
    const beforeFollow = log.rows.value.filter((r) => r.text === 'Follow-up received').length;
    await rm(compactGate);
    await compaction;
    await until(
      () =>
        log.rows.value.filter((r) => r.text === 'Follow-up received').length === beforeFollow + 1,
    );
    await until(() => !m().busy);
    const flag = join(base, 'background-question');
    await writeFile(flag, '');
    try {
      await say('SMOKE-R');
      await until(() => !m().busy && m().waiting);
      const bg = await board.dialog({ ...t(), revision: m().uiRevision }, ctx);
      assert.equal(bg.dialog.title, 'Background question');
      assert.equal(
        (await board.dialog({ ...t(), token: bg.dialog.token, answer: { confirmed: true } }, ctx))
          .ok,
        true,
      );
      await until(() => !m().waiting);
      await say('SMOKE-R');
      await until(() => !m().busy && m().waiting);
      const cancel = await board.dialog({ ...t(), revision: m().uiRevision }, ctx);
      assert.equal((await send({ ...t(), text: '/stop review' })).ok, true);
      await until(() => !m().waiting);
      assert.equal(
        (
          await board.dialog(
            { ...t(), token: cancel.dialog.token, answer: { confirmed: true } },
            ctx,
          )
        ).ok,
        false,
      );
    } finally {
      await rm(flag, { force: true });
    }
    const opening = send({ ...target('work'), text: '/ask-proof' });
    await until(() => member('work').waiting);
    const dialog = await board.dialog(
      { ...target('work'), revision: member('work').uiRevision },
      ctx,
    );
    assert.equal(dialog.dialog.title, 'Choose proof');
    assert.equal(
      (await board.dialog({ ...t(), token: dialog.dialog.token, answer: { value: 'two' } }, ctx))
        .ok,
      false,
    );
    const answer = await board.dialog(
      { ...target('work'), token: dialog.dialog.token, answer: { value: 'two' } },
      ctx,
    );
    assert.equal(answer.ok, true);
    await opening;
    assert.equal(
      (
        await board.dialog(
          { ...target('work'), token: dialog.dialog.token, answer: { value: 'two' } },
          ctx,
        )
      ).ok,
      false,
    );
    await writeFile(join(base, 'confirm-new'), '');
    const generation = member('work').generation;
    const notices = () =>
      log.rows.value.filter((r) => r.text === 'work started a fresh conversation.');
    const beforeCount = notices().length;
    for (const confirmed of [false, true]) {
      const before = target('work'),
        action = board.send({ ...before, text: '/new work' }, ctx);
      await until(() => member('work').waiting);
      const ui = await board.dialog({ ...before, revision: member('work').uiRevision }, ctx);
      assert.equal(ui.dialog.title, 'Start fresh?');
      await board.dialog({ ...before, token: ui.dialog.token, answer: { confirmed } }, ctx);
      assert.equal((await action).ok, confirmed);
      if (!confirmed) assert.equal(member('work').generation, generation);
      else
        await until(
          () => member('work').generation !== generation && notices().length === beforeCount + 1,
        );
      assert.equal(notices().length, beforeCount + Number(confirmed));
    }
    console.log(
      'PASS: native busy steer/follow-up, >1 MiB held image in native JSONL, held-only queue recall/edit, real compaction/clear, scoped one-shot SDK UI, vetoed and committed session replacement.',
    );
  } finally {
    await rm(gate, { force: true });
    await rm(compactGate, { force: true });
  }
}
