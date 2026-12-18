/* global process, AbortController, URL, Buffer, setTimeout, clearTimeout */
// macOS Chrome, no ambient profile, no Playwright, no exposed debugging port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { waitFor } from './harness.mjs';

// The ordinary managed Chrome installation can read machine enrollment credentials even
// with a fresh profile. Require the test distribution; never fall back to the user's app.
const testBinary = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
export const seatbelt = '/usr/bin/sandbox-exec';

export function fence(h, outbound, board = false, bundle) {
  assert.equal(process.platform, 'darwin', 'This proof requires the macOS network sandbox');
  return `(version 1)(allow default)
    (deny network*)
    (deny mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.SecurityServer"))
    (deny file-read* (subpath "/Users") (subpath "/Library/Keychains") (subpath "/Library/Google") (subpath "/Library/Application Support/Google"))
    ${bundle ? `(allow file-read* (subpath ${JSON.stringify(bundle)}))` : ''}
    (deny file-write*)
    (allow file-read* file-write* (subpath ${JSON.stringify(h.root)}))
    (allow file-write* (subpath "/dev"))
    (allow network* (subpath ${JSON.stringify(h.root)}))
    ${board ? `(allow network-bind network-inbound (local tcp "localhost:${h.port}"))` : ''}
    ${outbound ? `(allow network-outbound (remote tcp "localhost:${outbound}"))` : ''}`;
}

// Preserve the real response bytes and EventSource stream. Browser writes cannot move
// to a foreign responder between health and POST. Disconnecting this relay drops only
// this profile's real sockets; Chrome must recover using the board's actual code.
export async function relay(h) {
  const key = randomUUID();
  let online = true;
  const traffic = [];
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    if (!online || req.headers['x-browser-proof'] !== key) return req.socket.destroy();
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    try {
      const { method } = req;
      const target = new URL(req.url, h.url);
      assert.equal(target.origin, h.url);
      assert(
        method === 'GET'
          ? [
              '/',
              '/chat-markdown.js',
              '/favicon.png',
              '/favicon.ico',
              '/api/messages',
              '/api/channels',
              '/api/events',
              '/api/worker-ui',
            ].includes(target.pathname)
          : method === 'POST' &&
              ['/api/send', '/api/screenshot', '/api/control', '/api/worker-ui'].includes(
                target.pathname,
              ),
      );
      const headers = {};
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (method === 'POST') {
        assert.equal(req.headers.origin, `http://127.0.0.1:${server.address().port}`);
        headers.origin = h.url;
        headers['content-type'] = req.headers['content-type'];
      }
      traffic.push([method, target.pathname]);
      const upstream = await h.fetchBoard(target, {
        method,
        headers,
        body: method === 'POST' ? Buffer.concat(chunks) : undefined,
        signal: controller.signal,
      });
      res.statusCode = upstream.status;
      for (const [name, value] of upstream.headers) {
        if (
          !['connection', 'transfer-encoding', 'keep-alive', 'x-troutline-test-board'].includes(
            name,
          )
        )
          res.setHeader(name, value);
      }
      res.flushHeaders();
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body), res);
      else res.end();
    } catch {
      res.destroy();
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  function connected(value) {
    online = value;
    if (!online) for (const socket of sockets) socket.destroy();
  }
  return {
    key,
    port,
    traffic,
    connected,
    close: () => {
      connected(false);
      return new Promise((r) => server.close(r));
    },
  };
}

export async function browser(h, name) {
  const binary = process.env.TROUTLINE_TEST_CHROME || `/Applications/${testBinary}`;
  assert(
    path.isAbsolute(binary) && binary.endsWith('/' + testBinary),
    'Set TROUTLINE_TEST_CHROME to an offline Google Chrome for Testing binary',
  );
  const chrome = await fs.realpath(binary).catch(() => {
    throw new Error(
      'Missing offline Google Chrome for Testing. Refusing managed Chrome or any profile fallback.',
    );
  });
  assert(
    chrome.endsWith('/' + testBinary),
    'Refusing a different binary behind the test app symlink',
  );
  const profile = path.join(h.root, name);
  await fs.mkdir(profile); // an existing directory is never a valid profile
  const proxy = await relay(h);
  const child = spawn(
    seatbelt,
    [
      '-p',
      fence(h, proxy.port, false, path.resolve(chrome, '../../..')),
      chrome,
      // macOS rejects a second seatbelt initialization in Chrome helpers. All inherit the OS fence above.
      '--no-sandbox',
      '--headless=new',
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--disable-crash-reporter',
      '--use-mock-keychain',
      '--password-store=basic',
      '--disable-quic',
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      'about:blank',
    ],
    {
      cwd: h.cwd,
      detached: true,
      env: {
        HOME: h.env.HOME,
        CFFIXED_USER_HOME: h.env.HOME,
        MAC_CHROMIUM_TMPDIR: h.root,
        TMPDIR: h.root,
        PATH: '/usr/bin:/bin',
      },
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    },
  );
  child.stderr.resume(); // Chrome can print device identifiers and URLs. Never attach raw diagnostics.
  const pending = new Map();
  let serial = 0,
    buffer = '',
    sessionId;
  let confirmNext = false;
  let posts = 0;
  const dialogs = [];
  const closed = once(child, 'close');
  child.stdio[3].on('error', () => {});
  closed.then(([code, signal]) => {
    for (const p of pending.values())
      p.reject(new Error('Chrome closed before CDP response (' + (signal ?? code) + ')'));
  });
  function cdp(method, params = {}, session = sessionId) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Chrome exited');
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timed out: ${method}`));
      }, 10000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId: session }) + '\0');
    });
  }
  child.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) >= 0) {
      const reply = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (reply.method === 'Network.requestWillBeSent' && reply.params.request.method === 'POST')
        posts++;
      if (reply.method === 'Page.javascriptDialogOpening') {
        dialogs.push(reply.params.message);
        void cdp('Page.handleJavaScriptDialog', { accept: confirmNext }).catch(() => {});
        confirmNext = false;
      }
      const p = pending.get(reply.id);
      if (!p) continue;
      pending.delete(reply.id);
      if (reply.error) p.reject(new Error(`CDP error ${reply.error.code}: ${reply.error.message}`));
      else p.resolve(reply.result);
    }
  });
  async function close() {
    if (child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => {
        // The root is still our live child, so its new process group cannot have been reused.
        if (child.exitCode === null && child.signalCode === null)
          process.kill(-child.pid, 'SIGKILL');
      }, 3500);
      void cdp('Browser.close').catch(() => {});
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
    }
    await proxy.close();
    await waitFor(
      () => {
        try {
          process.kill(-child.pid, 0);
          return false;
        } catch (error) {
          if (error.code === 'ESRCH') return true;
          throw error;
        }
      },
      'owned Chrome process group to exit',
      5000,
    );
  }
  // Only evaluate test-authored expressions against the owned page. Never print DOM or Pi messages.
  async function dom(expression) {
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(`Browser DOM operation failed: ${exceptionDetails.text}`);
    return result.value;
  }
  async function until(expression, description) {
    return waitFor(() => dom(expression), `${name}: ${description}`, 15000);
  }
  async function edit(text) {
    await dom(
      'document.querySelector("#input").focus(); document.querySelector("#input").select()',
    );
    await cdp('Input.insertText', { text });
  }
  async function key(key, code, virtual) {
    const params = { key, code, windowsVirtualKeyCode: virtual };
    await cdp('Input.dispatchKeyEvent', { ...params, type: 'rawKeyDown' });
    await cdp('Input.dispatchKeyEvent', { ...params, type: 'keyUp' });
  }
  async function send(text, confirm = false) {
    await edit(text);
    // Submit as typed even when a slash suggestion is open.
    await key('Escape', 'Escape', 27);
    await submit(confirm);
  }
  async function submit(confirm = false) {
    confirmNext = confirm;
    try {
      await key('Enter', 'Enter', 13);
      await until(`document.querySelector('#input').value === ''`, 'submission acknowledged');
    } finally {
      confirmNext = false;
    }
  }
  try {
    const page = await waitFor(async () => {
      const { targetInfos } = await cdp('Target.getTargets');
      return targetInfos.find((info) => info.type === 'page');
    }, 'Chrome page target');
    ({ sessionId } = await cdp('Target.attachToTarget', {
      targetId: page.targetId,
      flatten: true,
    }));
    await cdp('Page.enable');
    await cdp('Network.enable');
    await cdp('Network.setExtraHTTPHeaders', { headers: { 'x-browser-proof': proxy.key } });
    await cdp('Page.navigate', { url: `http://127.0.0.1:${proxy.port}` });
    await until(
      `document.querySelector('#input')?.getAttribute('aria-label') === 'Message #lobby' && document.querySelector('#bitchxWindows button')`,
      'board composer and channel windows',
    );
  } catch (error) {
    await close();
    throw new Error(`${name} startup failed: ${error.message}`);
  }
  return { ...proxy, close, cdp, dom, until, edit, key, send, submit, dialogs, posts: () => posts };
}
