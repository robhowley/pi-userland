/* global process */
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { nodeRequest } from '@earendil-works/chord/http';

const name = 'troutline.local';
const loopback = '127.0.0.1';

export function browserHttpsOptions() {
  const { PI_TROUTLINE_HTTPS_PORT, PI_TROUTLINE_HTTPS_CERT, PI_TROUTLINE_HTTPS_KEY } = process.env;
  if (
    [PI_TROUTLINE_HTTPS_PORT, PI_TROUTLINE_HTTPS_CERT, PI_TROUTLINE_HTTPS_KEY].every(
      (v) => v === undefined,
    )
  )
    return;
  if (process.platform !== 'darwin') throw Error('Named Troutline HTTPS requires macOS.');
  if (!PI_TROUTLINE_HTTPS_PORT || !PI_TROUTLINE_HTTPS_CERT || !PI_TROUTLINE_HTTPS_KEY)
    throw Error(
      'Set PI_TROUTLINE_HTTPS_PORT, PI_TROUTLINE_HTTPS_CERT and PI_TROUTLINE_HTTPS_KEY together.',
    );
  return {
    port: Number(PI_TROUTLINE_HTTPS_PORT),
    cert: readFileSync(PI_TROUTLINE_HTTPS_CERT),
    key: readFileSync(PI_TROUTLINE_HTTPS_KEY),
  };
}

export function browserHttpsHost(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw Error('Named HTTPS requires a port between 1024 and 65535.');
  return `${name}:${port}`;
}

async function serve(http, message, res) {
  const incoming = nodeRequest(message, res);
  if (incoming.kind === 'refused') return res.writeHead(incoming.status).end();
  const answer = await http.fetch(incoming.request, incoming.connection);
  const headers = Object.fromEntries(answer.headers);
  const cookies = answer.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(answer.status, headers);
  if (answer.body) await pipeline(answer.body, res);
  else res.end();
}

async function resolvesLocally(deadline) {
  do {
    // Bonjour registers an A record only. An AAAA lookup can outlast startup on macOS.
    const addresses = await lookup(name, { family: 4, all: true }).catch(() => []);
    if (addresses.length && addresses.every(({ address }) => address === loopback)) return true;
    await delay(50, undefined, { ref: false });
  } while (Date.now() < deadline);
  return false;
}

export async function listenBrowserHttps(http, { port, cert, key }) {
  // Mount Chord, not a proxy. Keep the actual Host, Origin and socket information.
  const host = browserHttpsHost(port);
  const matches = (message) => message.headers.host?.toLowerCase() === host;
  const server = createServer({ cert, key }, (message, res) => {
    if (!matches(message)) return res.writeHead(403).end();
    void serve(http, message, res).catch(() => res.destroy());
  });
  server.on('upgrade', (message, socket, head) => {
    if (!matches(message)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    http.upgrade(message, socket, head);
  });
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const listening = once(server, 'listening');
  server.listen(port, loopback);
  await listening;

  const registrar = spawn(
    '/usr/bin/dns-sd',
    ['-lo', '-P', 'troutline', '_https._tcp', 'local', String(port), `${name}.`, loopback],
    { stdio: 'ignore' },
  );
  registrar.on('error', () => {}); // If Bonjour is unavailable, keep the numeric link.
  const stopped = new Promise((resolve) => registrar.once('close', resolve));
  return {
    resolved: Promise.race([
      once(registrar, 'spawn').then(
        () => resolvesLocally(Date.now() + 1000),
        () => false,
      ),
      delay(1000, false, { ref: false }),
      stopped.then(() => false),
    ]),
    async close() {
      registrar.kill();
      const closed = new Promise((resolve) => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await Promise.all([closed, stopped]);
    },
  };
}
