// Run only in the offline Chromium test container, with the checkout mounted read-only:
// podman run --rm --pull=never --network none -v "$PWD:/repo:ro" -w /repo/packages/pi-troutline localhost/troutline-103-browser-lab:os-only-receipt-v2 node __tests__/smoke-screenshots-browser.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setup, waitFor } from './harness.mjs';
import { png, screenshotFixture } from './screenshot-fixtures.mjs';

assert.equal(process.platform, 'linux', 'Use the offline Chromium test container');
assert.deepEqual(await fs.readdir('/sys/class/net'), ['lo'], 'Use --network none');
const h = await setup();
let chrome, closed, board;
try {
  const fixture = await screenshotFixture(h);
  board = await h.startBoard(fixture.options);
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
  let serial = 0,
    sessionId,
    buffer = '',
    chooser,
    dialog;
  chrome.stdio[3].on('error', () => {});
  function cdp(method, params = {}) {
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
      chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
  chrome.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\0')) >= 0; ) {
      const reply = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (reply.method === 'Page.fileChooserOpened') chooser = reply.params.backendNodeId;
      if (reply.method === 'Page.javascriptDialogOpening') {
        dialog = reply.params.message;
        void cdp('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
      }
      pending.get(reply.id)?.(reply);
      pending.delete(reply.id);
    }
  });
  const dom = async (expression) => {
    const { exceptionDetails, result } = await cdp('Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    assert(!exceptionDetails, `Browser evaluation failed: ${expression}`);
    return result.value;
  };
  const until = (condition, description) => waitFor(() => dom(condition), description);
  const field = `document.getElementById('input')`;
  const notice = `document.getElementById('screenshotNotice').textContent`;
  const label = `document.getElementById('screenshotLabel').textContent`;
  const key = async (modifiers = 0) => {
    const params = {
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      modifiers,
      text: modifiers === 8 ? '\r' : undefined,
    };
    await cdp('Input.dispatchKeyEvent', { ...params, type: 'keyDown' });
    await cdp('Input.dispatchKeyEvent', { ...params, text: undefined, type: 'keyUp' });
  };
  const edit = async (text) => {
    await dom(`${field}.focus(); ${field}.select()`);
    await cdp('Input.insertText', { text });
  };
  const prompts = async () => (await fixture.records()).filter((r) => r.type === 'prompt');
  const stage = (kind) =>
    dom(`(() => {
    const transfer = new DataTransfer();
    const bytes = Uint8Array.from(atob(${JSON.stringify(png.data)}), char => char.charCodeAt(0));
    transfer.items.add(new File([bytes], 'fixture-only.png', {type: 'image/png'}));
    ${kind === 'paste' ? `${field}.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));` : `${field}.form.dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: transfer}));`}
  })()`);

  const { targetInfos } = await cdp('Target.getTargets');
  ({ sessionId } = await cdp('Target.attachToTarget', {
    targetId: targetInfos.find((t) => t.type === 'page').targetId,
    flatten: true,
  }));
  await cdp('Page.enable');
  await cdp('Page.setInterceptFileChooserDialog', { enabled: true });
  await cdp('Page.navigate', { url: h.url.replace('127.0.0.1', 'troutline.test') });
  await until(`!!document.querySelector('#bitchxWindows button[value="work"]')`, 'fixture tab');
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
  await key();
  await fs.writeFile(fixture.gate + '.prompt', '');
  await until(`${notice}.includes('Pi accepted')`, 'captioned screenshot receipt');
  assert.equal((await prompts()).length, 1);
  assert.equal((await prompts())[0].message, 'first\nsecond');
  await fixture.configure();

  const [x, y] = await dom(`(() => {
    const r = document.getElementById('screenshotPick').getBoundingClientRect();
    return [r.x + r.width / 2, r.y + r.height / 2];
  })()`);
  await cdp('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  await cdp('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  await waitFor(() => chooser, 'visible picker opened the file chooser');
  await cdp('DOM.setFileInputFiles', { files: [file], backendNodeId: chooser });
  await until(`${label}.includes('PNG')`, 'picked file staged');
  await key();
  await until(`${notice}.includes('Pi accepted')`, 'image-only receipt');
  assert.equal((await prompts())[1].message, '');
  for (const prompt of await prompts()) {
    assert.deepEqual(prompt.images, [{ type: 'image', ...png }]);
    assert(!Object.hasOwn(prompt, 'streamingBehavior'));
  }
  assert(
    await dom(
      `document.getElementById('log').textContent.includes('[image attached]') && !document.getElementById('log').textContent.includes('fixture-only.png')`,
    ),
  );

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
  await until(`${notice}.includes('unknown')`, 'unknown displayed');
  await key();
  await waitFor(() => dialog, 'confirm retry of unknown receipt');
  assert.match(dialog, /Check the Pi session/);
  assert.equal((await prompts()).length, 4, 'declining retry sends nothing');

  const current = await worker();
  const switched = await h.request('/api/send', {
    channel: 'work',
    text: '/new',
    view: current.controlView,
    generation: current.generation,
  });
  assert(switched.ok);
  await until(`${notice}.includes('attach it again')`, 'stale image visibly bound to the old view');
  await edit('editing the caption does not rebind');
  await key();
  assert.equal((await prompts()).length, 4);
  await dom(`document.getElementById('screenshotRemove').click()`);
  assert(await dom(`${label} === '' && ${field}.value === 'editing the caption does not rebind'`));
  console.log('Offline Chromium screenshot smoke passed');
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
