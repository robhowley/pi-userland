// Run only in the offline Chromium test container, with the checkout mounted read-only:
// podman run --rm --pull=never --network none -v "$PWD:/repo:ro" -w /repo/packages/pi-troutline localhost/troutline-103-browser-lab:os-only-receipt-v2 node __tests__/smoke-screenshots-browser.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { URL } from 'node:url';
import { setup, waitFor } from './harness.mjs';
import { jpeg, png, screenshotFixture } from './screenshot-fixtures.mjs';

assert.equal(process.platform, 'linux', 'Use the offline Chromium test container');
assert.deepEqual(await fs.readdir('/sys/class/net'), ['lo'], 'Use --network none');
const h = await setup();
let chrome, closed, board;
try {
  const fixture = await screenshotFixture(h);
  const startsFile = path.join(h.root, 'worker-starts');
  board = await h.startBoard({
    ...fixture.options,
    TEST_RPC_STARTS: startsFile,
    TEST_SESSION_TRACE: '2',
    TEST_RPC_UI: '1',
  });
  await h.request('/api/send', { channel: 'lobby', text: '/open work' });
  const worker = () =>
    h.request('/api/channels').then((list) => list.find((c) => c.name === 'work'));
  await waitFor(async () => (await worker())?.sessionSettings, 'ready fixture');
  const file = path.join(h.root, 'fixture-only.png');
  await fs.writeFile(file, Buffer.from(png.data, 'base64'));

  chrome = spawn(
    '/usr/bin/chromium',
    [
      '--headless=new',
      '--no-proxy-server',
      '--host-resolver-rules=MAP troutline.test 127.0.0.1',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-extensions',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-pipe',
      `--user-data-dir=${h.root}/chromium`,
      'about:blank',
    ],
    {
      cwd: h.cwd,
      env: { HOME: h.env.HOME, TMPDIR: h.root, PATH: '/usr/bin:/bin' },
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    },
  );
  closed = once(chrome, 'close');
  const pending = new Map();
  const posts = [];
  let serial = 0,
    sessionId,
    buffer = '',
    chooser,
    dialog,
    acceptDialog = false;
  chrome.stdio[3].on('error', () => {});
  function cdp(method, params = {}, session = sessionId) {
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timed out: ${method}`));
      }, 6000);
      pending.set(id, (reply) => {
        clearTimeout(timer);
        if (reply.error) reject(new Error(`CDP failed: ${method}`));
        else resolve(reply.result);
      });
      chrome.stdio[3].write(
        JSON.stringify({ id, method, params, sessionId: session ?? undefined }) + '\0',
      );
    });
  }
  chrome.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\0')) >= 0; ) {
      const reply = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (reply.method === 'Network.requestWillBeSent' && reply.params.request.method === 'POST')
        posts.push(new URL(reply.params.request.url).pathname);
      if (reply.method === 'Page.fileChooserOpened') chooser = reply.params.backendNodeId;
      if (reply.method === 'Page.javascriptDialogOpening') {
        dialog = reply.params.message;
        void cdp('Page.handleJavaScriptDialog', { accept: acceptDialog }).catch(() => {});
        acceptDialog = false;
      }
      pending.get(reply.id)?.(reply);
      pending.delete(reply.id);
    }
  });
  const dom = async (expression) => {
    const { exceptionDetails, result } = await cdp('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    assert(!exceptionDetails, `Browser evaluation failed: ${expression}`);
    return result.value;
  };
  const until = (condition, description) => waitFor(() => dom(condition), description);
  const reload = async () => {
    const previous = await dom('performance.timeOrigin');
    await cdp('Page.reload');
    await waitFor(
      () =>
        dom(`performance.timeOrigin !== ${previous} && document.readyState === 'complete'`).catch(
          () => false,
        ),
      'new document after reload',
    );
  };
  const field = `document.getElementById('input')`;
  const notice = `document.getElementById('screenshotNotice').textContent`;
  const label = `document.getElementById('screenshotLabel').textContent`;
  const outcome = "Couldn't confirm Pi started with an image.";
  const warning = `${outcome} Check the Pi session before resending.`;
  const retryQuestion = `${outcome} Send this screenshot again?`;
  const started = 'Pi started a turn with an image.';
  const busy = 'Answer any open Pi dialogs and try again when idle.';
  const unavailable = 'Screenshot target unavailable. Remove and reattach to change recipients.';
  const unverified = "Couldn't verify Pi was ready. Screenshot not sent.";
  const shows = (text) => `${notice}.includes(${JSON.stringify(text)})`;
  const assertCaution = async () => {
    const text = await dom(notice);
    assert.doesNotMatch(text, /send it separately/, 'no replay suggestion after uncertainty');
    assert(text.includes(warning), 'the prior delivery warning stays visible');
  };
  const press = async (params) => {
    await cdp('Input.dispatchKeyEvent', { ...params, type: 'keyDown' });
    await cdp('Input.dispatchKeyEvent', { ...params, text: undefined, type: 'keyUp' });
  };
  const key = (modifiers = 0) =>
    press({
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      modifiers,
      text: modifiers === 8 ? '\r' : undefined,
    });
  const ctrlC = () => press({ key: 'c', code: 'KeyC', windowsVirtualKeyCode: 67, modifiers: 2 });
  const edit = async (text) => {
    await dom(`${field}.focus(); ${field}.select()`);
    await cdp('Input.insertText', { text });
  };
  const prompts = async () => (await fixture.records()).filter((r) => r.type === 'prompt');
  const stage = (kind, text, image = png) =>
    dom(`(() => {
    const transfer = new DataTransfer();
    const bytes = Uint8Array.from(atob(${JSON.stringify(image.data)}), char => char.charCodeAt(0));
    transfer.items.add(new File([bytes], 'fixture-only.png', {type: ${JSON.stringify(image.mimeType)}}));
    ${text === undefined ? '' : `transfer.setData('text/plain', ${JSON.stringify(text)});`}
    return ${kind === 'paste' ? `${field}.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));` : `${field}.form.dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: transfer}));`}
  })()`);

  async function pick() {
    chooser = undefined;
    const [x, y] = await dom(`(() => {
      const r = document.getElementById('screenshotPick').getBoundingClientRect();
      return [r.x + r.width / 2, r.y + r.height / 2];
    })()`);
    const click = { x, y, button: 'left', clickCount: 1 };
    await cdp('Input.dispatchMouseEvent', { ...click, type: 'mousePressed' });
    await cdp('Input.dispatchMouseEvent', { ...click, type: 'mouseReleased' });
    await waitFor(() => chooser, 'visible picker opened the file chooser');
    await cdp('DOM.setFileInputFiles', { files: [file], backendNodeId: chooser });
    await until(`${label}.includes('PNG')`, 'picked file staged');
  }

  const { targetInfos } = await cdp('Target.getTargets');
  ({ sessionId } = await cdp('Target.attachToTarget', {
    targetId: targetInfos.find((t) => t.type === 'page').targetId,
    flatten: true,
  }));
  await cdp('Page.enable');
  await cdp('Network.enable');
  await cdp('Page.setInterceptFileChooserDialog', { enabled: true });
  const url = h.url.replace('127.0.0.1', 'troutline.test');
  const tab = (name) => `document.querySelector('#bitchxWindows button[value="${name}"]')`;
  await cdp('Page.navigate', { url });
  await until(`!!${tab('work')}`, 'fixture tab');
  assert.equal(await dom('window.isSecureContext'), false);
  assert(await dom(`document.getElementById('screenshotPick').hidden`), 'no picker in lobby');
  await dom(`document.querySelector('#bitchxWindows button[value="work"]').click()`);
  await until(
    `document.getElementById('screenshotPick').getClientRects().length > 0`,
    'visible picker',
  );

  await stage('paste');
  await until(`${label}.includes('PNG')`, 'pasted attachment');
  assert.equal(await dom(`document.getElementById('screenshotWarning')`), null);
  assert.equal(await dom(`${field}.getAttribute('aria-describedby')`), 'screenshotLabel');
  await edit('/help');
  await key();
  await until(`${field}.value === ''`, 'slash command completed');
  assert(await dom(`${label}.includes('PNG')`), 'slash leaves image staged');
  assert.equal((await prompts()).length, 0);
  await edit('first');
  await key(8);
  await until(`${field}.value === 'first\\n'`, 'Shift+Return inserts a line');
  await cdp('Input.insertText', { text: 'second' });
  await dom(`${field}.dispatchEvent(new CompositionEvent('compositionstart'))`);
  await key();
  await dom(
    `${field}.dispatchEvent(new CompositionEvent('compositionend')); ${field}.value = 'first\\nsecond'; ${field}.dispatchEvent(new Event('input'));`,
  );
  assert.equal((await prompts()).length, 0, 'IME Enter does not send');
  await fixture.configure({ holdPrompt: true });
  await key();
  await waitFor(async () => (await prompts()).length, 'captioned screenshot in flight');
  assert.equal(await dom(`${field}.value`), '', 'accepted upload has already consumed the caption');
  await key();
  await fs.writeFile(fixture.gate + '.prompt', '');
  await until(shows(started), 'captioned screenshot receipt');
  assert.equal((await prompts()).length, 1);
  assert.equal((await prompts())[0].message, 'first\nsecond');
  assert.deepEqual(posts, ['/api/send', '/api/screenshot'], 'double Enter posts one screenshot');
  await fs.rm(fixture.gate + '.prompt');

  await pick();
  await key();
  await waitFor(async () => (await prompts()).length === 2, 'image-only send in flight');
  await ctrlC();
  assert(await dom(`${label}.includes('PNG') && ${notice}.includes('Sending screenshot')`));
  await fs.writeFile(fixture.gate + '.prompt', '');
  await until(shows(started), 'image-only receipt');
  await fs.rm(fixture.gate + '.prompt');
  assert.equal((await prompts())[1].message, '');
  for (const prompt of await prompts()) {
    assert.deepEqual(prompt.images, [{ type: 'image', ...png }]);
    assert(!Object.hasOwn(prompt, 'streamingBehavior'));
  }
  const log = `document.getElementById('log')`;
  const buttons = `${log}.querySelectorAll('.screenshot-link')`;
  await until(`${buttons}.length === 2`, 'both saved sends have previews');
  const style = `getComputedStyle(${buttons}[0])`;
  assert.equal(await dom(`${style}.textDecorationLine`), 'underline');
  assert.equal(await dom(`${style}.borderStyle`), 'none');
  assert.equal(await dom(`${log}.textContent.includes('fixture-only.png')`), false);

  await stage('drop');
  await until(`${label}.includes('PNG')`, 'dropped attachment');
  await edit('keep this caption');
  await fixture.configure({ imageOutcome: 'reject' });
  await key();
  await until(`${notice}.includes('Pi rejected')`, 'rejection displayed');
  assert(await dom(`${label}.includes('PNG') && ${field}.value === 'keep this caption'`));
  await dom(`document.querySelector('#bitchxWindows button[value="lobby"]').click()`);
  await until(
    `${field}.getAttribute('aria-label') === 'Message #lobby' && ${label} === ''`,
    'lobby has no staged image',
  );
  await dom(`document.querySelector('#bitchxWindows button[value="work"]').click()`);
  await until(
    `${label}.includes('PNG') && ${field}.value === 'keep this caption'`,
    'return to the original screenshot and caption',
  );
  await fixture.configure({ imageOutcome: 'missing-event' });
  await until(
    `sameScreenshotTarget(screenshot?.fence) && !currentRoom().busy`,
    'restored target ready',
  );
  await key();
  await until(shows(warning), 'unknown displayed');
  await key();
  await waitFor(() => dialog, 'confirm retry of unknown receipt');
  assert.equal(dialog, retryQuestion);
  assert.equal((await prompts()).length, 4, 'declining retry sends nothing');

  const retryPosts = posts.length;
  await fixture.configure({ preState: { isStreaming: true } });
  acceptDialog = true;
  await key();
  await until(shows(busy), 'retry rejected by server preflight');
  assert.equal(await dom(notice), `${warning} ${busy}`);
  await assertCaution();
  assert.deepEqual(posts.slice(retryPosts), ['/api/screenshot']);
  assert.equal((await prompts()).length, 4, 'server busy retry never reached Pi');

  const current = await worker();
  const target = { channel: 'work', view: current.controlView, generation: current.generation };
  await fixture.configure();
  assert((await h.request('/api/send', { ...target, text: 'hold run' })).ok);
  await until('currentRoom().busy', 'separate held turn makes the browser busy');
  dialog = undefined;
  await key();
  await until(shows(busy), 'locally blocked retry');
  assert.equal(await dom(notice), `${warning} ${busy}`);
  await assertCaution();
  assert.equal(dialog, undefined, 'local busy does not ask to retry');
  assert.deepEqual(posts.slice(retryPosts), ['/api/screenshot'], 'local busy adds no POST');
  assert.equal((await prompts()).length, 5, 'only the separate held turn reached Pi');
  assert((await h.request('/api/send', { ...target, text: '/stop' })).ok);
  await until('!currentRoom().busy', 'separate held turn stopped');

  assert((await h.request('/api/send', { ...target, text: '/new' })).ok);
  await until(shows(unavailable), 'stale image visibly bound to the old view');
  await edit('editing the caption does not rebind');
  await key();
  assert.equal((await prompts()).length, 5);
  await dom(`document.getElementById('screenshotRemove').click()`);
  assert(await dom(`${label} === '' && ${field}.value === 'editing the caption does not rebind'`));

  await fixture.configure();
  await until('screenshotTarget() && !currentRoom().busy', 'new solo session idle');
  posts.length = 0;
  assert.equal(
    await stage('paste', 'hold run'),
    true,
    'mixed paste leaves native text paste alone',
  );
  assert.equal(await dom(label), '', 'mixed paste does not stage an image');
  // Synthetic paste does not edit the textarea. Insert the text the browser would paste.
  await edit('hold run');
  await key();
  await until('currentRoom().busy', 'ordinary pasted text starts a held turn');
  assert.deepEqual(posts, ['/api/send']);
  const plain = (await prompts())[5];
  assert.equal(plain.message, 'hold run');
  assert(!Object.hasOwn(plain, 'images'));

  await stage('drop');
  await edit('cancel this caption');
  await key();
  assert.equal(await dom(notice), busy);
  assert(await dom(`${label}.includes('PNG') && ${field}.value === 'cancel this caption'`));
  await dom(`${field}.select()`);
  await ctrlC();
  assert(await dom(`${label}.includes('PNG') && ${field}.value === 'cancel this caption'`));
  await dom(`${field}.setSelectionRange(0, 0)`);
  await ctrlC();
  assert(await dom(`${label} === '' && ${notice} === '' && ${field}.value === ''`));
  await key();
  assert.deepEqual(posts, ['/api/send'], 'busy and cancel never POST a screenshot or its caption');
  assert.equal((await prompts()).length, 6);
  const { controlView: view, generation } = await worker();
  assert((await h.request('/api/send', { channel: 'work', text: '/stop', view, generation })).ok);
  await until('!currentRoom().busy', 'held turn stopped separately');

  await stage('paste');
  assert(await dom(`${label}.includes('PNG') && ${field}.value === ''`));
  await ctrlC();
  assert.equal(await dom(label), '', 'Ctrl+C also cancels an image-only draft');
  await key();
  assert.deepEqual(posts, ['/api/send']);

  await stage('paste');
  await edit('keep my text');
  const expectedPosts = ['/api/send'];
  for (const [preState, failure] of [
    [{ isStreaming: true }, busy],
    [{ sessionId: 'wrong' }, unverified],
  ]) {
    await fixture.configure({ preState });
    await key();
    await until(shows(failure), failure);
    assert.equal(await dom(notice), failure);
    assert(await dom(`${label}.includes('PNG') && ${field}.value === 'keep my text'`));
    expectedPosts.push('/api/screenshot');
    assert.deepEqual(posts, expectedPosts);
    assert.equal((await prompts()).length, 6, 'failed screenshot does not fall back to text');
  }
  await dom(`document.getElementById('screenshotRemove').click()`);
  assert(await dom(`${label} === '' && ${field}.value === 'keep my text'`));
  assert.deepEqual(posts, expectedPosts, 'remove does not send the caption');
  await fixture.configure();
  await key();
  await waitFor(async () => (await prompts()).length === 7, 'explicit text-only send');
  await until(`${field}.value === '' && !currentRoom().busy`, 'text send completed');
  assert.deepEqual(posts, [...expectedPosts, '/api/send']);
  const caption = (await prompts())[6];
  assert.equal(caption.message, 'keep my text');
  assert(!Object.hasOwn(caption, 'images'));

  posts.length = 0;
  await stage('paste');
  await edit('caption with a lost receipt');
  await fixture.configure({ imageOutcome: 'missing-event' });
  await key();
  await until(`${notice}.includes(${JSON.stringify(warning)})`, 'lost screenshot receipt');
  const received = (await prompts())[7];
  assert.equal(received.message, 'caption with a lost receipt');
  assert.deepEqual(received.images, [{ type: 'image', ...png }]);
  assert.deepEqual(posts, ['/api/screenshot']);

  await fixture.configure({ preState: { sessionId: 'wrong' } });
  dialog = undefined;
  acceptDialog = true;
  await key();
  await until(shows(unverified), 'unverified retry');
  assert.equal(await dom(notice), `${warning} ${unverified}`);
  assert.equal(dialog, retryQuestion);
  assert.deepEqual(posts, ['/api/screenshot', '/api/screenshot']);
  assert.equal((await prompts()).length, 8, 'the rejected retry never reached Pi');
  await assertCaution();

  dialog = undefined;
  await dom(`document.getElementById('screenshotRemove').click()`);
  assert.equal(dialog, undefined, 'removal does not ask for confirmation');
  assert(await dom(`${label} === '' && ${field}.value === 'caption with a lost receipt'`));
  assert.equal(await dom(notice), `${outcome} Check Pi before resending the text.`);
  assert(await dom(`!document.getElementById('screenshotDraft').hidden`));
  assert.deepEqual(posts, ['/api/screenshot', '/api/screenshot'], 'no implicit text or image POST');
  assert.equal((await prompts()).length, 8, 'removal never resends the prompt');

  const repeated = 'same caption';
  const sameRows = `Array.from(${log}.querySelectorAll('.chat-body')).filter(row => row.textContent.startsWith('${repeated}\\n'))`;
  const receiptText = `${repeated}\n[image attached]`;
  const markers = `${sameRows}.filter(row => row.textContent === ${JSON.stringify(receiptText)})`;
  const previews = `${sameRows}.flatMap(row => [...row.querySelectorAll('.screenshot-link')])`;
  await fixture.configure({ imageOutcome: 'late-user-event' });
  await edit(repeated);
  await stage('paste', undefined, jpeg);
  await key();
  await until(shows(warning), 'late send has no success receipt');
  await until(`${markers}.length === 1`, 'late screenshot leaves a literal marker');
  assert.equal(await dom(`${previews}.length`), 0);
  await dom(`document.getElementById('screenshotRemove').click()`);

  await fixture.configure({ holdPrompt: true });
  await stage('paste');
  await key();
  await waitFor(
    async () => (await prompts()).length === 10,
    'second same-caption screenshot in flight',
  );
  await dom(`${tab('lobby')}.click()`);
  await until(`currentChannel === 'lobby'`, 'navigated away with the send in flight');
  await fs.writeFile(fixture.gate + '.prompt', '');
  await waitFor(
    async () =>
      (await h.request('/api/messages?channel=work')).filter((row) => row.text === receiptText)
        .length === 2,
    'receipt saved while in lobby',
  );
  await dom(`${tab('work')}.click()`);
  await until(`${previews}.length === 1`, 'confirmed row has its preview after navigation');
  assert.equal(await dom(label), '', 'confirmed image is retired even while parked');
  assert.equal(await dom(`${field}.value`), '', 'confirmed caption does not return on navigation');

  await fixture.configure();
  await edit(repeated);
  await stage('paste', undefined, jpeg);
  await key();
  await until(`${previews}.length === 2`, 'third same-caption screenshot has a separate preview');
  assert.equal(await dom(`${markers}.length`), 1, 'late row never gains a preview');
  const stored = await dom(`new Promise((resolve, reject) => {
    const request = indexedDB.open('pi-troutline-screenshots');
    request.onerror = reject;
    request.onsuccess = () => {
      const db = request.result;
      const all = db.transaction('screenshots').objectStore('screenshots').getAll();
      all.onsuccess = () => {
        db.close();
        resolve(all.result.map(entry => [Object.keys(entry).sort(), entry.blob instanceof Blob, entry.blob instanceof File]));
      };
      all.onerror = reject;
    };
  })`);
  assert.deepEqual(
    stored,
    Array.from({ length: 4 }, () => [['blob', 'messageId'], true, false]),
  );

  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 600,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
  await dom(`setChatView('plain')`);
  await reload();
  await until(
    `plainView && ${previews}.length === 2 && ${markers}.length === 1`,
    'same rows restored in plain view after reload',
  );
  const viewer = `document.getElementById('screenshotViewer')`;
  const image = `document.getElementById('screenshotImage')`;
  const close = `document.getElementById('screenshotClose')`;
  for (const [index, fixtureImage] of [png, jpeg].entries()) {
    const opener = `${previews}[${index}]`;
    assert(await dom(`${opener}.getBoundingClientRect().height >= 44`), 'mobile touch target');
    await dom(`${opener}.focus()`);
    assert(await dom(`document.activeElement === ${opener}`), 'preview button takes focus');
    const scroll = await dom(`${log}.scrollTop`);
    await press({ key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
    await until(`${viewer}.open`, 'keyboard opened screenshot viewer');
    await until(`${image}.naturalWidth > 0`, 'original screenshot decoded');
    assert.equal(await dom('document.activeElement.id'), 'screenshotClose');
    assert.equal(await dom(`document.getElementById('screenshotCaption').textContent`), repeated);
    assert.equal(await dom(`${viewer}.textContent.includes('[image attached]')`), false);
    const source = await dom(`${image}.src`);
    assert.match(source, /^blob:/);
    const encoded = await dom(
      `fetch(${JSON.stringify(source)}).then(async res => btoa(String.fromCharCode(...new Uint8Array(await res.arrayBuffer()))))`,
    );
    assert.equal(encoded, fixtureImage.data, 'exact original bytes despite identical captions');
    if (index === 0) await press({ key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    else await dom(`${close}.click()`);
    await until(
      `!${viewer}.open && document.activeElement === ${opener} && !${image}.hasAttribute('src')`,
      'dismissed, restored focus, and cleared image',
    );
    assert.equal(await dom(`${log}.scrollTop`), scroll, 'closing does not scroll the log');
    assert.equal(
      await dom(`fetch(${JSON.stringify(source)}).then(() => false, () => true)`),
      true,
      'object URL revoked',
    );
  }

  // Changing the view can discard the opener while the native dialog is up.
  await dom(`${previews}[0].click()`);
  await until(`${viewer}.open`, 'preview open for navigation');
  await dom(`switchChannel('lobby')`);
  assert(
    await dom(
      `!${viewer}.open && document.activeElement === ${log} && !${image}.hasAttribute('src')`,
    ),
  );
  await dom(`${tab('work')}.click()`);
  await until(`${previews}.length === 2`, 'previews still available on return');

  const originalSession = sessionId;
  const { browserContextId } = await cdp('Target.createBrowserContext', {}, null);
  const { targetId } = await cdp(
    'Target.createTarget',
    { url: 'about:blank', browserContextId },
    null,
  );
  ({ sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true }, null));
  await cdp('Page.navigate', { url });
  await until(`!!${tab('work')}`, 'fresh browser context');
  await dom(`${tab('work')}.click()`);
  await until(`${markers}.length === 3`, 'fresh context shows only literal markers');
  assert.equal(await dom(`${buttons}.length`), 0);
  await cdp('Target.disposeBrowserContext', { browserContextId }, null);
  sessionId = originalSession;

  await dom(`(async () => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(png.data)}), char => char.charCodeAt(0));
    const file = new File([bytes], 'fixture-only.png', { type: 'image/png' });
    for (let i = 0; i < 15; i++) await saveLocalScreenshot('fixture-cap-' + i, file);
  })()`);
  await until(
    `${buttons}.length === 1 && ${markers}.length === 2`,
    'cap evicted the three oldest local copies',
  );
  assert.equal(await dom(`${sameRows}[2].querySelector('button').textContent`), 'View screenshot');

  const { identifier } = await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `Object.defineProperty(window, 'indexedDB', { get() { throw new DOMException('Fixture blocks IndexedDB', 'SecurityError'); } });`,
  });
  await reload();
  await until(
    `${markers}.length === 3`,
    'denied storage shows literal markers despite a local copy',
  );
  assert.equal(await dom(`${buttons}.length`), 0);
  await cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await reload();
  await until(`${buttons}.length === 1`, 'surviving preview is accessible again');

  await dom(`new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('pi-troutline-screenshots');
    request.onsuccess = resolve;
    request.onerror = reject;
  })`);
  await reload();
  await until(`${markers}.length === 3`, 'cleared storage restores literal markers');
  assert.equal(await dom(`${buttons}.length`), 0);
  await cdp('Emulation.clearDeviceMetricsOverride');
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: false });
  assert((await h.request('/api/send', { channel: 'lobby', text: '/open _team' })).ok);
  const team = () =>
    h.request('/api/channels').then((list) => list.find((c) => c.name === '_team'));
  const ready = await waitFor(async () => {
    const state = await team();
    return state?.online && state;
  }, 'primary ready');
  const send = (text, fence) => h.request('/api/send', { channel: '_team', text, ...fence });
  assert(
    (await send('/invite review', { view: ready.controlView, generation: ready.generation })).ok,
  );
  const member = async (nick) => (await team()).members.find((m) => m.nick === nick);
  await waitFor(async () => (await member('review')).online, 'guest ready');
  const teamFence = async (nick) => {
    const { roomId, revision } = await team();
    const { id, targetToken, controlView: view, generation } = await member(nick);
    return { roomId, revision, memberId: id, targetToken, view, generation };
  };
  const starts = async () =>
    (await fs.readFile(startsFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const [primary, guest] = (await starts()).slice(-2);
  const teamPids = new Set([primary.pid, guest.pid]);
  const teamPrompts = async () =>
    (await fs.readFile(h.env.TEST_PI_WIRE, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter(({ pid, record }) => teamPids.has(pid) && record.type === 'prompt');
  const freshTeamSession = async (nick) => {
    const before = await teamFence(nick);
    const switched = await send(`/new ${nick}`, before);
    assert(switched.ok && typeof switched.generation === 'string');
    assert.notEqual(switched.generation, before.generation);
    await until(
      `currentRoom().members.some(m => m.id === ${JSON.stringify(before.memberId)} &&
        m.generation === ${JSON.stringify(switched.generation)} && m.controlView &&
        m.controlView !== ${JSON.stringify(before.view)})`,
      `browser observed new ${nick} generation and view`,
    );
  };
  await dom(`${tab('_team')}.click()`);
  await until(
    `!document.getElementById('screenshotPick').hidden`,
    'picker visible in the shared room',
  );

  // The primary being busy must not prevent a send to the idle guest.
  assert((await send('hold run', await teamFence('_team'))).ok);
  await until('currentRoom().busy', 'primary busy');
  posts.length = 0;
  dialog = undefined;
  await pick();
  await edit(' Review: browser named ');
  await freshTeamSession('review');
  await key();
  await until(shows(started), 'shared picker sent to review');
  assert((await send('/stop', await teamFence('_team'))).ok);
  await until('!currentRoom().busy', 'shared room idle');
  await stage('paste');
  await edit('unnamed default caption');
  await freshTeamSession('_team');
  await key();
  await until(shows(started), 'shared paste sent to default after /new');
  await stage('drop');
  await freshTeamSession('_team');
  await key();
  await until(shows(started), 'shared drop sent image-only to default after /new');
  assert.equal(dialog, undefined, 'shared screenshot drafts did not ask about /new');
  await until(`${buttons}.length === 3`, 'shared markers have local previews');
  const routed = await teamPrompts();
  assert.deepEqual(
    routed.map(({ pid, record: { id, ...record } }) => [pid, record]),
    [
      [primary.pid, { type: 'prompt', message: 'hold run', streamingBehavior: 'steer' }],
      ...[
        [guest.pid, 'browser named'],
        [primary.pid, 'unnamed default caption'],
        [primary.pid, ''],
      ].map(([pid, message]) => [
        pid,
        { type: 'prompt', message, images: [{ type: 'image', ...png }] },
      ]),
    ],
  );
  assert.deepEqual(posts, ['/api/screenshot', '/api/screenshot', '/api/screenshot']);

  posts.length = 0;
  const logBefore = await dom(`${log}.textContent`);
  await stage('paste');
  for (const text of [
    '/scan',
    '/help',
    '/paste',
    '/view default',
    '/slap',
    '/whois review',
    '/model',
    '/open --nick *',
    '/open spare --cwd /',
    '!cmd',
    'review: /new',
    'review: !cmd',
    'review: caption !{cmd}',
    'review:',
  ]) {
    await edit(text);
    await key();
    assert.equal(await dom(notice), 'Use a plain caption, not a command.', text);
    assert.equal(await dom(`${field}.value`), text);
    assert(
      await dom(`document.getElementById('slashList').hidden && !document.querySelector(':modal')`),
    );
  }
  assert.equal(await dom(`${log}.textContent`), logBefore, 'local commands did not run');
  await edit('unknown: unavailable');
  await key();
  await until(shows('Unknown member: unknown.'), 'unknown nick did not fall back');

  await edit('review: reading the image');
  await dom(`window.fixtureFileReader = FileReader;
    window.FileReader = class extends FileReader {
      readAsDataURL(file) { window.completeFixtureRead = () => super.readAsDataURL(file); }
    }`);
  await key();
  await until('!!window.completeFixtureRead', 'shared image read pending');
  await edit('different recipient while reading');
  await dom('completeFixtureRead(); window.FileReader = fixtureFileReader');
  await until('!screenshot.sending', 'shared image read discarded');
  assert.equal(await dom(`${field}.value`), 'different recipient while reading');

  assert.deepEqual(posts, [], 'commands, invalid routes and draft edits made no POST');
  await edit('review: change my destination');
  await freshTeamSession('review');
  await edit('_team: change my destination');
  await key();
  await until(shows(started), 'edited address sent to the selected member after /new');
  assert.equal(dialog, undefined, 'retargeting the caption did not ask about /new');
  const delivered = await teamPrompts();
  assert.deepEqual(delivered.slice(0, -1), routed);
  const {
    pid: lastPid,
    record: { id: lastId, ...lastPrompt },
  } = delivered.at(-1);
  assert.equal(lastPid, primary.pid);
  assert(lastId);
  assert.deepEqual(lastPrompt, {
    type: 'prompt',
    message: 'change my destination',
    images: [{ type: 'image', ...png }],
  });
  assert.deepEqual(posts, ['/api/screenshot']);
  posts.length = 0;

  await stage('paste');
  await edit('review: do not send to a replacement');
  const beforeReplacement = await teamFence('review');
  assert((await send('/kill --nick review', beforeReplacement)).ok);
  await waitFor(async () => (await member('review')).status === 'offline', 'old guest reaped');
  assert((await send('/part review', await teamFence('review'))).ok);
  assert((await send('/invite review', await teamFence('_team'))).ok);
  const replacement = await waitFor(async () => {
    const next = await member('review');
    return next.online && next;
  }, 'same-nick guest ready');
  assert.notEqual(replacement.id, beforeReplacement.memberId);
  teamPids.add((await starts()).at(-1).pid);
  await until(
    `sendTarget('review: caption').target?.memberId === ${JSON.stringify(replacement.id)}`,
    'browser observed same-nick replacement',
  );
  const stale = 'Screenshot not sent: target changed.';
  await key();
  await until(shows(stale), 'staged image did not follow the same nick to a replacement');
  await dom("document.getElementById('screenshotRemove').click()");
  await stage('paste');
  await key();
  await until(
    shows(stale),
    'untouched caption did not follow the same nick with a newly staged image',
  );
  assert.equal(await dom(`${field}.value`), 'review: do not send to a replacement');
  await dom(`${field}.setSelectionRange(0, 0)`);
  await ctrlC();
  assert((await send('/kill --nick _team', await teamFence('_team'))).ok);
  await until(`!primaryTarget().online && currentRoom().online`, 'only guest remains online');
  await stage('drop');
  await key();
  await until(shows('Session offline.'), 'image-only has no fallback when default is offline');
  assert.deepEqual(posts, [], 'same-nick replacement and offline default made no POST');
  assert.deepEqual(
    await teamPrompts(),
    delivered,
    'no separate prompt or fallback reached any worker',
  );
  await dom("document.getElementById('screenshotRemove').click()");
  assert((await send('/open --nick _team', await teamFence('_team'))).ok);
  await waitFor(async () => (await member('_team')).online, 'original primary reopened');
  const livePrimary = (await starts()).at(-1).pid;
  teamPids.add(livePrimary);
  const settlePrimary = () =>
    fs.writeFile(fixture.gate + '.ui-' + livePrimary, JSON.stringify([{ type: 'agent_settled' }]));
  const queued = 'Screenshot queued at the board.';
  await fixture.configure({});
  assert((await send('hold run', await teamFence('_team'))).ok);
  await until('primaryTarget().busy', 'shared default streaming');
  const beforeQueue = (await teamPrompts()).length;
  const beforeButtons = await dom(`${buttons}.length`);
  await stage('paste');
  await edit('  _team: queued in Chromium  ');
  await dom(`(() => {
    const original = window.fetch;
    window.fetch = async (route, init) => {
      if (route !== '/api/screenshot') return original(route, init);
      window.fetch = original;
      const response = await original(route, init);
      window.imageQueueReceipt = await response.clone().json();
      await new Promise(resolve => { window.releaseQueueReceipt = resolve; });
      return response;
    };
  })()`);
  await key();
  await until('!!window.releaseQueueReceipt', 'queued board receipt without Pi stdin');
  const firstId = await dom('window.imageQueueReceipt.messageId');
  assert(firstId);
  assert.equal(await dom('window.imageQueueReceipt.disposition'), 'queued');
  await edit('newer Chromium typing');
  await dom('window.releaseQueueReceipt()');
  await until(shows(queued), 'queued receipt visible');
  assert.equal(await dom(`${field}.value`), 'newer Chromium typing');
  assert.equal((await teamPrompts()).length, beforeQueue);
  assert.equal(
    await dom(`${buttons}.length`),
    beforeButtons,
    'queued bytes do not produce a preview yet',
  );
  const localImage = (id) =>
    `screenshotStorage('readonly', store => store.index('messageId').get(${JSON.stringify(id)})).then(row => row?.blob?.size ?? 0)`;
  await until(
    `(${localImage(firstId)}).then(size => size > 0)`,
    'queue receipt safely stored the local original',
  );
  await edit('');
  await stage('drop', undefined, jpeg);
  await key();
  await until(`${label} === '' && ${shows(queued)}`, 'image-only default queued');
  assert.equal((await teamPrompts()).length, beforeQueue);
  await settlePrimary();
  await until(
    `${buttons}.length === ${beforeButtons + 2}`,
    'both queued previews appear only after verified marker',
  );
  assert.deepEqual(
    (await teamPrompts())
      .slice(beforeQueue)
      .map(({ pid, record }) => [pid, record.message, record.images]),
    [
      [livePrimary, 'queued in Chromium', [{ type: 'image', ...png }]],
      [livePrimary, '', [{ type: 'image', ...jpeg }]],
    ],
  );

  await until('!primaryTarget().busy', 'queued images settled');
  assert((await send('hold run', await teamFence('_team'))).ok);
  await until('primaryTarget().busy', 'hold another browser queue');
  const beforeLost = (await teamPrompts()).length;
  await stage('paste');
  await edit('_team: queued in Chromium'); // Same Pi caption as the first image, different attempt and receipt.
  await dom(`(() => {
    const original = window.fetch;
    window.fetch = async (route, init) => {
      if (route !== '/api/screenshot') return original(route, init);
      window.fetch = original;
      window.lostImageQueueReceipt = await (await original(route, init)).json();
      throw new Error('fixture lost screenshot receipt');
    };
  })()`);
  await key();
  await until(shows(warning), 'lost shared receipt warning');
  const lost = await dom('window.lostImageQueueReceipt.messageId');
  assert(lost);
  assert.equal(await dom(`${field}.value`), '', 'unknown caption never restored for replay');
  assert.equal(await dom(localImage(lost)), 0, 'no acknowledged ID to store in this browser');
  assert.equal((await teamPrompts()).length, beforeLost);
  const local = `document.querySelector('#localPrompts')`;
  assert(await dom(`${local}.textContent.includes('_team: queued in Chromium')`));
  assert.equal(await dom(`!!${local}.querySelector('details, textarea, button')`), false);
  await dom(`${tab('lobby')}.click()`);
  await until(`currentChannel === 'lobby' && !loadingHistory`, 'leave shared screenshot draft');
  assert.equal(await dom(`${log}.textContent.includes('queued in Chromium')`), false);
  await settlePrimary();
  await waitFor(
    async () => (await teamPrompts()).length === beforeLost + 1,
    'lost receipt never replayed',
  );
  await dom(`${tab('_team')}.click()`);
  await until(
    `currentChannel === '_team' && !loadingHistory && displayed.get(${JSON.stringify(lost)})?.node.textContent.includes('queued in Chromium\\n[image attached]') && ${buttons}.length === ${beforeButtons + 2}`,
    'actual verified literal marker, without a local preview',
  );
  assert.equal(await dom(`${buttons}.length`), beforeButtons + 2);
  assert.equal(await dom(`${field}.value`), '');
  console.log(
    'Offline Chromium screenshot smoke passed (solo, shared FIFO, verified previews, and lost receipt)',
  );
} finally {
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    process.kill(-chrome.pid, 'SIGKILL');
    await closed;
  }
  if (board?.child.exitCode === null) {
    board.child.kill('SIGTERM');
    await board.closed;
  }
  await h.cleanup();
}
