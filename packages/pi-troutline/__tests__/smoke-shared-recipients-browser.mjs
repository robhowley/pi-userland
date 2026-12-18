/* global process, console, AbortSignal */
// macOS: TROUTLINE_TEST_CHROME='/absolute/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing' \
//   node packages/pi-troutline/__tests__/smoke-shared-recipients-browser.mjs
// If the bundle is under /Users, stage a copy in a disposable /private/tmp directory
// so its ancestry isn't denied by the sandbox. Never launches installed Pi.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { rpcLauncher, setup, waitFor } from './harness.mjs';
import { browser } from './smoke-shared-browser.mjs';
import { png } from './screenshot-fixtures.mjs';

process.env.TMPDIR = '/private/tmp'; // Short Chrome singleton socket path.
const h = await setup();
const gate = path.join(h.root, 'ready');
const wire = path.join(h.root, 'wire');
const starts = path.join(h.root, 'starts');
const exe = path.join(h.root, 'worker');
const room = async () => (await h.request('/api/channels')).find((c) => c.name === 'work');
const tail = () => h.request('/api/messages?channel=work');
const input = `document.querySelector('#input').value`;
const transcript = `document.querySelector('#log').textContent`;
let a, board;
const list = async (file) =>
  (await fs.readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
const prompts = async () => (await list(wire)).filter((r) => r.type === 'prompt');
async function configure(config) {
  await fs.writeFile(`${gate}.tmp`, JSON.stringify({ modelInput: ['text', 'image'], ...config }));
  await fs.rename(`${gate}.tmp`, `${gate}.commands`);
}
async function send(text, nick) {
  const c = await room();
  const m = c.members?.find((m) => m.nick === nick) ?? c;
  const result = await h.request('/api/send', {
    channel: c.name,
    text,
    roomId: c.roomId,
    revision: c.revision,
    memberId: m.id,
    targetToken: m.targetToken,
    view: m.controlView,
    generation: m.generation ?? null,
  });
  assert.equal(result.ok, true, text);
}
async function ready(nicks) {
  const c = await waitFor(async () => {
    const c = await room();
    const members = c?.members ?? (c ? [{ ...c, nick: c.name }] : []);
    return (
      nicks.every((nick) => members.some((m) => m.nick === nick && m.sessionSettings && !m.busy)) &&
      c
    );
  }, 'named stub workers ready');
  return c;
}
const humanRows = async (text) =>
  (await tail()).filter((r) => r.assistant === false && r.text === text);
const visible = (text) => a.until(`${transcript}.includes(${JSON.stringify(text)})`, text);
async function reject(text, message) {
  const before = a.posts();
  await a.edit(text);
  await a.key('Enter', 'Enter', 13);
  await a.until(
    `document.querySelector('#controlResult').textContent.includes(${JSON.stringify(message)})`,
    message,
  );
  assert.equal(await a.dom(input), text);
  assert.equal(a.posts(), before);
}

try {
  await fs.symlink(rpcLauncher, exe);
  await Promise.all([
    fs.writeFile(gate, 'ready'),
    fs.writeFile(wire, ''),
    fs.writeFile(starts, ''),
    configure({}),
  ]);
  board = await h.startBoard({
    PI_TROUTLINE_PI: exe,
    TEST_RPC_VERSION: '1.9.0',
    TEST_RPC_GATE: gate,
    TEST_RPC_WIRE: wire,
    TEST_RPC_STARTS: starts,
  });
  a = await browser(h, 'multi-recipient-profile');
  await a.send('/open work');
  await a.until(
    `currentChannel === 'work' && !loadingHistory && currentRoom()?.controlView`,
    'solo room',
  );
  await ready(['work']);
  const exact = 'build: preserve  two spaces\n\n  and indentation';
  const moved = '  ReVIew, review, WORK:  ' + exact + '  ';
  await a.edit(moved);
  await send('/invite review');
  await ready(['work', 'review']);
  await send('/invite build');
  await ready(['work', 'review', 'build']);
  await a.until(
    `!loadingHistory && currentRoom()?.members?.length === 3 && /To review.*work/.test(document.querySelector('#recipient').textContent) && !document.querySelector('#recipient').textContent.includes('build')`,
    'exact deduplicated destinations',
  );
  const before = a.posts();
  await a.key('Enter', 'Enter', 13);
  await waitFor(() => a.dialogs.length === 1, 'moved draft confirmation');
  assert.match(a.dialogs[0], /review, work in #work/);
  assert.equal(await a.dom(input), moved);
  assert.equal(a.posts(), before);
  assert.deepEqual(await prompts(), []);
  await a.submit(true);
  await visible('[review: accepted; work: accepted]');
  await ready(['work', 'review', 'build']);
  assert.deepEqual(
    (await prompts()).map((r) => r.message),
    [exact, exact],
  );
  assert.equal((await humanRows(exact)).length, 1);
  assert.deepEqual(
    (await tail())
      .filter((r) => r.assistant === true)
      .map((r) => r.nickAtWrite)
      .sort(),
    ['review', 'work'],
  );

  await reject('review, MISSING: not default', 'Unknown member: missing');
  await reject('review, *: not a wildcard', 'Unknown member: *');
  const pids = (await list(starts)).map((r) => r.pid);
  await configure({ perPid: { [pids[0]]: { pending: 4 } } });
  const blocked = 'review, work: no admission';
  await a.edit(blocked);
  await a.key('Enter', 'Enter', 13);
  await a.until(
    `document.querySelector('#controlResult').textContent.includes('Nothing sent. work:')`,
    'admission failure names the blocker',
  );
  assert.equal(await a.dom(input), blocked);
  assert.equal((await prompts()).length, 2);
  assert.deepEqual(await humanRows('no admission'), []);

  await configure({
    perPid: {
      [pids[0]]: { rejectPrompt: 'mixed result' },
      [pids[2]]: { breakAfterDispatch: 'mixed result' },
    },
  });
  await a.send('review, work, build: mixed result');
  await visible(
    '[review: accepted; work: not sent (Pi rejected the prompt.); build: delivery unknown]',
  );
  assert.deepEqual(
    (await prompts()).map((r) => r.message),
    [exact, exact, 'mixed result', 'mixed result', 'mixed result'],
  );
  assert.equal((await humanRows('mixed result')).length, 1);
  await a.dom(`switchChannel('lobby');`);
  await a.until(`currentChannel === 'lobby' && !loadingHistory`, 'leave room');
  await a.dom(`switchChannel('work');`);
  await a.until(`currentChannel === 'work' && !loadingHistory`, 'reload room history');
  await visible(
    '[review: accepted; work: not sent (Pi rejected the prompt.); build: delivery unknown]',
  );
  assert.equal(
    await a.dom(
      `Array.from(document.querySelectorAll('#log .chat-human')).filter(r => r.textContent.includes('mixed result')).length`,
    ),
    1,
  );

  await configure({});
  await ready(['work', 'review']);
  const file = JSON.stringify(png.data);
  await a.dom(`(() => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(${file}), c => c.charCodeAt(0))], 'fixture.png', {type:'image/png'}));
    document.querySelector('#input').dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
  })()`);
  await a.until(`!document.querySelector('#screenshotRemove').hidden`, 'fixture PNG staged');
  const image = 'review, REVIEW: no fan-out image';
  await a.edit(image);
  const imagePosts = a.posts();
  await a.key('Enter', 'Enter', 13);
  await a.until(
    `document.querySelector('#screenshotNotice').textContent.includes('only one recipient')`,
    'visible multi-caption refusal',
  );
  assert.equal(await a.dom(input), image);
  assert.equal(a.posts(), imagePosts);
  assert.equal(await a.dom(`document.querySelector('#screenshotRemove').hidden`), false);
  await a.send('review: single caption');
  await a.until(
    `document.querySelector('#screenshotNotice').textContent.includes('Pi started a turn with an image')`,
    'single-caption image actually sent',
  );
  assert.deepEqual(
    (await prompts()).filter((r) => r.images).map((r) => r.message),
    ['single caption'],
  );

  await ready(['work', 'review']);
  await a.send('plain default');
  await visible('fixture received: plain default');
  await a.send('\\review, work: literal list');
  await visible('fixture received: review, work: literal list');
  await a.send('review: single guest');
  await visible('fixture received: single guest');
  assert.deepEqual(
    (await tail())
      .filter(
        (r) =>
          r.assistant === false &&
          ['plain default', 'review, work: literal list', 'single guest'].includes(r.text),
      )
      .map((r) => r.nickAtWrite),
    ['work', 'work', 'review'],
  );

  await ready(['work', 'review']);
  const freshText = 'review, work: same members after new';
  await a.edit(freshText);
  const beforeNew = (await room()).members.find((m) => m.nick === 'review').targetToken;
  await configure({ freshHeader: { version: 3 } });
  await send('/new review', 'review');
  await a.until(
    `currentRoom().members.find(m => m.nick === 'review').targetToken !== ${JSON.stringify(beforeNew)}`,
    'fresh session fence',
  );
  await a.submit();
  await visible('same members after new');
  await waitFor(
    async () => (await humanRows('same members after new')).length === 1,
    'fresh session list receipt',
  );
  await ready(['work', 'review']);

  const held = 'review, work: held while replacing review';
  await a.edit(held);
  const old = (await room()).members.find((m) => m.nick === 'review').id;
  await send('/kill --nick review', 'review');
  await waitFor(
    async () => (await room()).members.find((m) => m.nick === 'review').status === 'offline',
    'old review exited',
  );
  await send('/part review', 'review');
  await send('/invite review');
  await ready(['work', 'review']);
  await a.until(
    `currentRoom()?.members.find(m => m.nick === 'review')?.id !== ${JSON.stringify(old)} && currentRoom()?.members.find(m => m.nick === 'review')?.online`,
    'replacement visible',
  );
  await reject(held + ', edited body', 'The draft recipients changed');
  await reject('held without a prefix', 'The draft recipient changed');
  assert.equal(a.dialogs.length, 2, 'only moved-draft cancel and accept asked for confirmation');
  assert.equal((await prompts()).length, 11, 'no replay, fallthrough or other send');
  console.log(
    'PASS: Google Chrome for Testing, exact payload/recipient fences, moved cancel and accept, admission and mixed outcomes, transcript reload, image refusal and single caption, default/single/escape, fresh session and replaced draft.',
  );
} finally {
  try {
    await a?.close();
  } finally {
    try {
      if (board && board.child.exitCode === null && board.child.signalCode === null) {
        const { troutlineHostStop } = await h.request('/api/health');
        const res = await h.fetchBoard(h.url + '/api/host/stop', {
          method: 'POST',
          headers: { 'x-troutline-host-stop': troutlineHostStop },
          signal: AbortSignal.timeout(5000),
        });
        assert(res.ok, 'isolated board accepted drain');
        await res.body?.cancel();
        assert.equal(await board.closed, 0);
      }
    } finally {
      await h.cleanup();
    }
  }
}
