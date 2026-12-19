/* global console */
// macOS, using a disposable copy of Chrome for Testing and the sandboxed browser helper:
// TMPDIR=/private/tmp/<unique-short-dir> TROUTLINE_TEST_CHROME='/absolute/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing' \
//   node packages/pi-troutline/__tests__/smoke-prompt-history-browser.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { rpcLauncher, setup, waitFor } from './harness.mjs';
import { png } from './screenshot-fixtures.mjs';
import { browser } from './smoke-shared-browser.mjs';

const h = await setup();
const gate = path.join(h.root, 'ready');
const wire = path.join(h.root, 'wire');
const starts = path.join(h.root, 'starts');
const exe = path.join(h.root, 'worker');
const input = `document.getElementById('input')`;
const transcript = `document.getElementById('log').textContent`;
const sendResourceCount = `performance.getEntriesByType('resource').filter(e => new URL(e.name).pathname === '/api/send').length`;
const q = JSON.stringify;
const room = async (name = 'work') =>
  (await h.request('/api/channels')).find((c) => c.name === name);
const prompts = async () =>
  (await fs.readFile(wire, 'utf8'))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(JSON.parse)
    .filter((record) => record.type === 'prompt');
let a, b;

async function configure(config = {}) {
  await fs.writeFile(gate + '.tmp', q({ modelInput: ['text', 'image'], ...config }));
  await fs.rename(gate + '.tmp', gate + '.commands');
}

async function ready(name, nicks = [name]) {
  return waitFor(async () => {
    const c = await room(name);
    const members = c?.members ?? (c ? [{ ...c, nick: c.name }] : []);
    return (
      nicks.every((nick) => members.some((m) => m.nick === nick && m.sessionSettings && !m.busy)) &&
      c
    );
  }, `ready fixture worker(s) in #${name}`);
}

async function select(tab, name) {
  await tab.dom(
    `Array.from(document.querySelectorAll('#bitchxWindows button')).find(b => b.value === ${q(name)}).click()`,
  );
  await tab.until(
    `currentChannel === ${q(name)} && controlsConnected && !loadingHistory`,
    `selected #${name}`,
  );
  await tab.dom(`${input}.focus()`);
}

async function clear() {
  await a.dom(`${input}.focus(); ${input}.select()`);
  await a.key('Backspace', 'Backspace', 8);
  assert.equal(await a.dom(`${input}.value`), '');
}

async function arrow(direction, expected, tab = a) {
  const key = `Arrow${direction}`;
  await tab.key(key, key, direction === 'Up' ? 38 : 40);
  assert.equal(await tab.dom(`${input}.value`), expected);
}

async function send(tab, text) {
  const before = await tab.dom(sendResourceCount);
  await tab.send(text);
  await tab.until(`${sendResourceCount} > ${before}`, 'send response processed');
}

async function memberCommand(text, nick = 'work') {
  const c = await room();
  const m = c.members?.find((m) => m.nick === nick) ?? c;
  const data = await h.request('/api/send', {
    channel: c.name,
    text,
    roomId: c.roomId,
    revision: c.revision,
    memberId: m.id,
    targetToken: m.targetToken,
    view: m.controlView,
    generation: m.generation ?? null,
  });
  assert.equal(data.ok, true, text);
}

async function restoreAfterStaleSend(text, nick, newerDraft = '') {
  const before = { posts: a.posts(), dialogs: a.dialogs.length, wire: (await prompts()).length };
  // Hold the real POST after the browser captures its fence. Let the real board
  // reject it, rather than replacing the response or mutating the roster in page state.
  await a.dom(`(() => {
    const fetchFromBrowser = window.fetch;
    window.historySendResult = undefined;
    window.fetch = async (route, init) => {
      if (route !== '/api/send' || init?.method !== 'POST' || JSON.parse(init.body).text !== ${q(text)})
        return fetchFromBrowser(route, init);
      window.fetch = fetchFromBrowser;
      await new Promise(resolve => { window.releaseHistorySend = resolve; });
      const response = await fetchFromBrowser(route, init);
      window.historySendResult = await response.clone().json();
      return response;
    };
  })()`);
  await a.key('Enter', 'Enter', 13);
  await a.until(`typeof window.releaseHistorySend === 'function'`, 'old conversation POST gated');
  assert.equal(a.posts(), before.posts);
  if (newerDraft) await a.edit(newerDraft); // Force the list's explicit, not automatic, recovery path.
  const member = (await room()).members.find((m) => m.nick === nick);
  await memberCommand(`/new ${nick}`, nick);
  const fresh = (await room()).members.find((m) => m.nick === nick);
  assert.equal(fresh.id, member.id);
  assert.notEqual(fresh.generation, member.generation);
  await a.until(
    `currentRoom()?.members.find(m => m.nick === ${q(nick)})?.generation === ${q(fresh.generation)}`,
    'replacement conversation visible before releasing POST',
  );
  await a.dom('window.releaseHistorySend(); delete window.releaseHistorySend');
  const recovery = `document.querySelector('#localPrompts .prompt-recovery')`;
  await a.until(
    `${recovery}?.querySelector('button')?.textContent === 'Restore unsent draft'`,
    'stale draft recovery visible',
  );
  assert.equal(await a.dom('window.historySendResult?.ok'), false);
  assert.equal(await a.dom('window.historySendResult?.error'), 'stale');
  assert.equal(await a.dom(`${input}.value`), newerDraft);
  assert.equal(a.posts(), before.posts + 1);
  assert.equal((await prompts()).length, before.wire);
  if (newerDraft) await clear();
  await a.dom(
    `${recovery}.querySelector('summary').click(); ${recovery}.querySelector('button').click()`,
  );
  assert.equal(await a.dom(`${input}.value`), text);
  assert.equal(a.posts(), before.posts + 1);
  assert.equal(a.dialogs.length, before.dialogs);
  return { ...before, posts: before.posts + 1 };
}

async function assertRestoredRecallBlocked(text, before) {
  const notice = await a.dom('controlNoticeRevision');
  await a.key('Enter', 'Enter', 13);
  await waitFor(
    async () =>
      a.posts() > before.posts ||
      a.dialogs.length > before.dialogs ||
      a.dom(
        `controlNoticeRevision > ${notice} && document.getElementById('controlResult').textContent.includes('This recalled draft belongs to a different conversation')`,
      ),
    'restored recalled draft blocked or re-submitted',
  );
  if (a.posts() > before.posts) {
    await waitFor(
      async () => (await prompts()).length > before.wire,
      'regression reached the fixture worker',
    );
    console.log(
      'Regression: stale recalled draft was restored and dispatched to the new conversation.',
    );
  }
  assert.equal(a.posts(), before.posts, 'restored stale recall must not POST');
  assert.equal(a.dialogs.length, before.dialogs);
  assert.equal((await prompts()).length, before.wire);
  assert.equal(await a.dom(`${input}.value`), text);
  await clear();
}

try {
  await fs.symlink(rpcLauncher, exe);
  await fs.writeFile(gate, 'ready');
  await fs.writeFile(wire, '');
  await configure();
  await h.startBoard({
    PI_TROUTLINE_PI: exe,
    TEST_RPC_GATE: gate,
    TEST_RPC_WIRE: wire,
    TEST_RPC_STARTS: starts,
    TEST_RPC_VERSION: '1.9.0',
  });
  a = await browser(h, 'prompt-history-a');
  await a.send('/open work');
  await ready('work');
  await select(a, 'work');

  const older = '  older prompt  ';
  const newer = 'newer prompt';
  await send(a, older);
  await send(a, newer);
  b = await browser(h, 'prompt-history-b');
  await select(b, 'work');
  await b.until(`${transcript}.includes(${q(newer)})`, 'other tab sees the same transcript');
  await arrow('Up', '', b);
  await send(b, 'second tab prompt'); // same board nick as a, different browser tab
  await a.until(
    `${transcript}.includes('second tab prompt')`,
    'own tab sees the foreign human row',
  );

  await configure({ rejectPrompt: 'Pi will reject this' });
  await send(a, 'Pi will reject this');
  await a.until(`${transcript}.includes('Pi prompt failed:')`, 'Pi actually rejected the send');
  await configure();

  const live = '  Keep the live draft\n\n    with exact spaces.  ';
  await a.edit(live);
  await arrow('Up', live); // Native vertical navigation, not recall.
  assert.equal(await a.dom(`${input}.selectionStart`), live.lastIndexOf('\n'));
  await a.dom(`${input}.setSelectionRange(0, 0)`);
  const before = a.posts();
  const wireBefore = (await prompts()).length;
  await arrow('Up', newer);
  await arrow('Up', older);
  await arrow('Up', older); // Bounded, no wraparound.
  await arrow('Down', newer);
  await arrow('Down', live);
  assert.equal(await a.dom(`${input}.selectionStart`), 0);
  await arrow('Up', newer);
  await a.cdp('Input.insertText', { text: 'Edited: ' });
  await arrow('Down', 'Edited: ' + newer); // Editing leaves browsing, not a pending resend.
  assert.equal(a.posts(), before);
  assert.equal((await prompts()).length, wireBefore);
  assert.deepEqual(a.dialogs, []);
  assert.equal(await a.dom(`document.getElementById('pasteDialog').open`), false);
  await b.send('/open other');
  await ready('other');
  await select(a, 'other');
  await arrow('Up', '');
  await select(a, 'work');
  assert.equal(await a.dom(`${input}.value`), 'Edited: ' + newer);
  await clear();

  const wrapped = 'wrapped text '.repeat(100);
  await a.edit(wrapped);
  await arrow('Up', wrapped);
  assert.ok(
    await a.dom(`${input}.selectionStart > 0 && ${input}.selectionStart < ${input}.value.length`),
  );
  await a.dom(`${input}.setSelectionRange(0, 1)`);
  await arrow('Up', wrapped); // A selection at the top must not be replaced.
  const shiftUp = { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, modifiers: 8 };
  await a.dom(`${input}.setSelectionRange(0, 0)`);
  await a.cdp('Input.dispatchKeyEvent', { ...shiftUp, type: 'rawKeyDown' });
  await a.cdp('Input.dispatchKeyEvent', { ...shiftUp, type: 'keyUp' });
  assert.equal(await a.dom(`${input}.value`), wrapped);
  await clear();
  await a.edit('/');
  const suggestion = `${input}.getAttribute('aria-activedescendant')`;
  const first = await a.dom(suggestion);
  assert.ok(first);
  await arrow('Down', '/');
  assert.notEqual(await a.dom(suggestion), first);
  await clear();

  await a.cdp('Input.imeSetComposition', { text: '変', selectionStart: 0, selectionEnd: 0 });
  await a.until('composing', 'native IME composition');
  await arrow('Up', '変');
  await a.cdp('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
  await clear();

  await arrow('Up', newer);
  await select(a, 'other');
  await arrow('Up', ''); // Browsing did not move private text to the new room.
  await select(a, 'work');
  await a.edit(live);
  await a.dom(`${input}.setSelectionRange(0, 0)`);
  await arrow('Up', newer);
  const generation = (await room()).generation;
  await configure({ freshHeader: { version: 3 } });
  await memberCommand('/new');
  await a.until(
    `currentRoom()?.generation !== ${q(generation)} && !loadingHistory`,
    'solo fresh conversation',
  );
  assert.equal(await a.dom(`${input}.value`), live);
  const previousPosts = a.posts();
  await a.key('Enter', 'Enter', 13); // The fixture cancels the existing confirmation.
  assert.match(a.dialogs.at(-1), /different conversation/);
  assert.equal(a.posts(), previousPosts);
  assert.equal(await a.dom(`${input}.value`), live);
  await clear();
  await arrow('Up', '');

  await memberCommand('/invite review');
  await memberCommand('/invite build');
  await ready('work', ['work', 'review', 'build']);
  await a.until(
    'currentRoom()?.members?.every(m => m.sessionSettings) && currentRoom()?.members?.length === 3',
    'shared roster visible',
  );
  const dm = 'ReVIEW:  exact guest draft  ';
  const list = 'review, build: exact group draft';
  await send(a, 'room default');
  await send(a, dm);
  await arrow('Up', dm); // Blank composer recalls the newest named send, including its exact address.
  await arrow('Down', '');
  await send(a, list);
  await arrow('Up', list);
  await arrow('Up', dm);
  await arrow('Up', 'room default');
  await arrow('Down', dm);
  await arrow('Down', list);
  await arrow('Down', '');
  await a.until(
    `${transcript}.includes('<rob → review>') && ${transcript}.includes('<rob → review, build>')`,
    'normal IRC addressing remains',
  );
  const reviewId = (await room()).members.find((m) => m.nick === 'review').id;
  const review = (await fs.readFile(starts, 'utf8'))
    .trim()
    .split('\n')
    .map(JSON.parse)
    .find((record) => path.basename(path.dirname(record.session)) === reviewId);
  assert.ok(review, 'review worker start record');
  await configure({ perPid: { [review.pid]: { rejectPrompt: 'mixed failure' } } });
  await send(a, 'review, build: mixed failure');
  const rows = await h.request('/api/messages?channel=work');
  assert.deepEqual(
    rows.find((r) => r.text === 'mixed failure').recipients.map((r) => r.outcome),
    ['not sent', 'accepted'],
  );
  await configure();
  const roomDraft = 'build:  keep this live draft  ';
  await a.edit(roomDraft);
  await a.dom(`${input}.setSelectionRange(0, 0)`);
  await arrow('Up', list); // Neither the mixed result nor the live draft's address filters recall.
  await arrow('Up', dm);
  await arrow('Down', list);
  await arrow('Down', roomDraft);
  assert.equal(await a.dom(`${input}.selectionStart`), 0);
  await clear();

  // A screenshot's caption neither enters history nor comes back as an attachment.
  await a.dom(`(() => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(${q(png.data)}), c => c.charCodeAt(0))], 'fixture.png', {type:'image/png'}));
    ${input}.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
  })()`);
  await a.until(`!document.getElementById('screenshotRemove').hidden`, 'staged screenshot');
  await arrow('Up', '');
  await a.send('review: picture caption');
  await a.until(`document.getElementById('screenshotRemove').hidden`, 'screenshot sent');
  await ready('work', ['work', 'review', 'build']);
  await arrow('Up', list);
  await arrow('Up', dm);
  assert.equal(await a.dom(`document.getElementById('screenshotRemove').hidden`), true);
  // Place the real roster update between compositionstart and the first IME input.
  await a.dom(`${input}.setSelectionRange(${dm.length}, ${dm.length});
    ${input}.dispatchEvent(new CompositionEvent('compositionstart'))`);
  const member = (await room()).members.find((m) => m.nick === 'review');
  await memberCommand('/new review', 'review');
  await a.until(
    `currentRoom()?.members.find(m => m.nick === 'review').generation !== ${q(member.generation)}`,
    'named session changed',
  );
  assert.equal(await a.dom(`${input}.value`), dm);
  await a.cdp('Input.imeSetComposition', { text: '変', selectionStart: 1, selectionEnd: 1 });
  assert.equal(await a.dom(`${input}.value`), dm + '変');
  await a.cdp('Input.insertText', { text: '変' });
  await a.until('!composing', 'stale recalled composition ended');
  const beforeBlocked = a.posts();
  const beforeBlockedDialogs = a.dialogs.length;
  await a.key('Enter', 'Enter', 13);
  assert.equal(await a.dom(`${input}.value`), dm + '変');
  await a.until(
    `document.getElementById('controlResult').textContent.includes('different conversation')`,
    'retained draft blocked',
  );
  assert.equal(a.posts(), beforeBlocked);
  assert.equal(a.dialogs.length, beforeBlockedDialogs);
  await clear();
  await arrow('Up', 'room default'); // Both the DM and list belonged to the previous review session.
  await arrow('Down', '');

  const kickedDM = 'review: prompt before removal';
  const unaffected = 'build: same conversation throughout';
  const kickedList = 'build, review: list before removal';
  await send(a, kickedDM);
  await send(a, unaffected);
  await send(a, kickedList);
  await a.edit(roomDraft);
  await a.dom(`${input}.setSelectionRange(0, 0)`);
  await arrow('Up', kickedList);
  await arrow('Up', unaffected);
  const beforeReplacement = a.posts();
  await memberCommand('/kick review', 'review');
  await memberCommand('/invite review');
  const replacement = (await ready('work', ['work', 'review', 'build'])).members.find(
    (m) => m.nick === 'review',
  );
  assert.notEqual(replacement.id, reviewId);
  await a.until(
    `currentRoom()?.members.some(m => m.id === ${q(replacement.id)} && m.sessionSettings)`,
    'same nick belongs to a new member',
  );
  assert.equal(await a.dom(`${input}.value`), unaffected);
  await arrow('Up', 'room default'); // Skip the older affected DM without dropping the active browse.
  await arrow('Down', unaffected);
  await arrow('Down', roomDraft); // Skip the newer affected list and return the untouched draft.
  assert.equal(a.posts(), beforeReplacement);
  await clear();
  await arrow('Up', unaffected);
  await arrow('Down', '');

  await configure({ freshHeader: { version: 3 } });
  const oldDM = 'review: original named recall';
  await send(a, oldDM);
  await arrow('Up', oldDM);
  await assertRestoredRecallBlocked(oldDM, await restoreAfterStaleSend(oldDM, 'review'));

  const oldList = 'review, build: original list recall';
  await send(a, oldList);
  await arrow('Up', oldList);
  await assertRestoredRecallBlocked(
    oldList,
    await restoreAfterStaleSend(oldList, 'build', 'leave this newer draft alone'),
  );

  const ordinary = 'review: ordinary unsent recovery';
  await a.edit(ordinary);
  const restored = await restoreAfterStaleSend(ordinary, 'review');
  const beforeOrdinary = await a.dom(sendResourceCount);
  await a.key('Enter', 'Enter', 13);
  await a.until(`${sendResourceCount} > ${beforeOrdinary}`, 'ordinary recovery receipt processed');
  await a.until(
    `${transcript}.includes('fixture received: ordinary unsent recovery')`,
    'ordinary restored draft sent on Enter',
  );
  assert.equal(a.posts(), restored.posts + 1);
  assert.equal(a.dialogs.length, restored.dialogs);
  assert.deepEqual(
    (await prompts()).slice(restored.wire).map((r) => r.message),
    ['ordinary unsent recovery'],
  );
  await ready('work', ['work', 'review', 'build']);

  await configure({ compacting: true });
  await send(a, 'held only at the board');
  await a.until(`${transcript}.includes('held only at the board [queued]')`, 'held row displayed');
  assert.ok(!(await prompts()).some((r) => r.message === 'held only at the board'));
  await arrow('Up', ordinary);

  const timeOrigin = await a.dom('performance.timeOrigin');
  await a.cdp('Page.reload');
  await waitFor(
    () =>
      a
        .dom(
          `performance.timeOrigin !== ${timeOrigin} && typeof currentChannel !== 'undefined' &&
      currentChannel === 'work' && controlsConnected && !loadingHistory`,
        )
        .catch(() => false),
    'tab reloaded',
  );
  await a.dom(`${input}.focus()`);
  await arrow('Up', '');
  console.log('TroutLine prompt history: disposable browser keyboard proof passed.');
} finally {
  try {
    await Promise.all([a?.close(), b?.close()]);
  } finally {
    await h.cleanup();
  }
}
