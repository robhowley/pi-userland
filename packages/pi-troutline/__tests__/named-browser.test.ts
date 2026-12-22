import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { expect, test } from 'vitest';
import { browserLink } from '../server/host-client.mjs';
import { alive, cliScript, harness, openFrom, setupBoard } from './board-fixture.ts';
import { waitFor } from './harness.mjs';
import { browser } from './smoke-shared-browser.mjs';

const macTest = test.runIf(process.platform === 'darwin');
const WebSocket = createRequire(import.meta.url)('ws');

async function httpsFixture() {
  const cert = path.join(harness.root, 'tls.crt');
  const key = path.join(harness.root, 'tls.key');
  execFileSync(
    '/usr/bin/openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=troutline.local',
      '-addext',
      'subjectAltName=DNS:troutline.local',
      '-keyout',
      key,
      '-out',
      cert,
    ],
    { stdio: 'pipe' },
  );
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return {
    port,
    ca: await fs.readFile(cert),
    env: {
      PI_TROUTLINE_HTTPS_PORT: String(port),
      PI_TROUTLINE_HTTPS_CERT: cert,
      PI_TROUTLINE_HTTPS_KEY: key,
    },
  };
}

macTest(
  'the named invite signs in over loopback TLS and keeps working after a hot reload',
  async () => {
    await setupBoard(cliScript);
    const { port, ca, env } = await httpsFixture();
    const pkg = path.dirname(path.dirname(cliScript));
    await fs.symlink(path.join(pkg, 'node_modules'), path.join(harness.root, 'node_modules'));
    for (const dir of ['server', 'web'])
      await fs.cp(path.join(pkg, dir), path.join(harness.root, dir), { recursive: true });
    await harness.releasePort();
    const proc = harness.launch(
      process.execPath,
      [path.join(harness.root, 'server/cli.mjs'), '--hot-reload'],
      {
        ...env,
        TEST_BOARD_SCRIPT: path.join(harness.root, 'server/board-watch.mjs'),
        TEST_BONJOUR: 'loopback',
      },
    );
    let output = '';
    proc.child.stdout!.setEncoding('utf8').on('data', (chunk) => (output += chunk));
    const origin = `https://troutline.local:${port}`;
    const wss = `wss://troutline.local:${port}/chord`;
    const lookup: NonNullable<https.RequestOptions['lookup']> = (hostname, _options, callback) => {
      expect(hostname).toBe('troutline.local');
      callback(null, '127.0.0.1', 4);
    };
    const agent = new https.Agent({ ca, servername: 'troutline.local', family: 4, lookup });
    const request = (pathname: string, options: https.RequestOptions = {}, body?: string) =>
      new Promise<{
        status?: number | undefined;
        headers: NodeJS.Dict<string | string[]>;
        body: string;
      }>((resolve, reject) => {
        const req = https.request(
          origin + pathname,
          { agent, signal: AbortSignal.timeout(2500), ...options },
          (res) => {
            void text(res).then(
              (body) => resolve({ status: res.statusCode, headers: res.headers, body }),
              reject,
            );
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    const websocketStatus = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const socket = new WebSocket(wss, { agent, headers, handshakeTimeout: 2500 });
        socket.on('error', reject);
        socket.once('open', () => {
          socket.close();
          resolve(101);
        });
        socket.once(
          'unexpected-response',
          (_req: unknown, res: import('node:http').IncomingMessage) => {
            resolve(res.statusCode!);
            socket.terminate();
          },
        );
      });
    const invite = (generation: number) =>
      waitFor(
        () => {
          if (proc.child.exitCode !== null) throw Error('Board exited: ' + proc.stderr());
          const link = [...output.matchAll(/^Troutline HTTPS: (\S+)/gm)][generation - 1]?.[1];
          return link && new URL(link);
        },
        'named board invite',
        7000,
      );
    try {
      const link = await invite(1);
      expect(link.origin).toBe(origin);
      expect(output.includes(`Troutline: ${harness.url}/_chord/invite#`)).toBe(true);
      const registrar = async () =>
        (await fs.readFile(harness.env.TEST_BONJOUR_LOG, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
      const [first] = await registrar();
      expect(first.args).toEqual([
        '-lo',
        '-P',
        'troutline',
        '_https._tcp',
        'local',
        String(port),
        'troutline.local.',
        '127.0.0.1',
      ]);

      if (process.env['TROUTLINE_TEST_CHROME']) {
        const spki = createHash('sha256')
          .update(new X509Certificate(ca).publicKey.export({ type: 'spki', format: 'der' }))
          .digest('base64');
        const page = await browser(harness, 'named', link.href, { spki });
        try {
          expect(await page.dom('location.origin')).toBe(origin);
          expect(
            await page.dom(
              'testBoardSocket.readyState === WebSocket.OPEN && testBoardSocket.url === ' +
                JSON.stringify(wss),
            ),
          ).toBe(true);
          const { cookies } = await page.cdp('Network.getCookies', { urls: [origin] });
          const { name, domain, secure, httpOnly, sameSite } = cookies[0] ?? {};
          expect({ name, domain, secure, httpOnly, sameSite }).toEqual({
            name: 'chord-sign-in',
            domain: 'troutline.local',
            secure: true,
            httpOnly: true,
            sameSite: 'Strict',
          });
        } finally {
          await page.close();
        }
        const owner = await fs.readFile(
          path.join(harness.env.PI_TROUTLINE_DIR, 'owner-token'),
          'utf8',
        );
        link.hash = new URL(await browserLink(harness.url, owner.trim())).hash;
      }

      const plain = await harness.fetchBoard(harness.url, {
        headers: { host: `troutline.local:${harness.port}` },
        signal: AbortSignal.timeout(2000),
      });
      expect(plain.status).toBe(403);
      await plain.body?.cancel();
      const plaintextSignIn = new Promise<number | undefined>((resolve, reject) => {
        const req = http.get(
          `http://${link.host}${link.pathname}`,
          { family: 4, lookup, signal: AbortSignal.timeout(2000) },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on('error', reject);
      });
      await expect(plaintextSignIn).rejects.toMatchObject({ code: 'ECONNRESET' });
      expect((await request('/')).status).toBe(401);
      expect(
        (await request('/', { headers: { host: `not-troutline.local:${port}` } })).status,
      ).toBe(403);
      expect((await request(link.pathname)).status).toBe(200);
      const redeem = (origin: string) =>
        request(
          link.pathname,
          {
            method: 'POST',
            headers: {
              origin,
              'sec-fetch-site': 'same-origin',
              'content-type': 'application/json',
            },
          },
          JSON.stringify({ token: link.hash.slice(1) }),
        );
      expect((await redeem(harness.url)).status).toBe(403);
      const signIn = await redeem(origin);
      expect(signIn.status).toBe(200);
      const [cookie = ''] = (signIn.headers['set-cookie'] as string[] | undefined) ?? [];
      for (const attr of ['Secure', 'HttpOnly', 'SameSite=Strict'])
        expect(cookie.split('; ').includes(attr)).toBe(true);
      const headers = { cookie: cookie.split(';')[0]!, origin };
      expect((await request('/', { headers })).status).toBe(200);
      expect(await websocketStatus({ origin })).toBe(401);
      expect(await websocketStatus({ ...headers, origin: harness.url })).toBe(403);
      expect(await websocketStatus(headers)).toBe(101);

      const cli = openFrom(harness.cwd, env, 'numeric');
      expect(await cli.closed, cli.stderr()).toBe(0);
      expect(cli.stdout().startsWith(`Opened #numeric: ${harness.url}/_chord/invite#`)).toBe(true);
      const html = path.join(harness.root, 'web/room.html');
      await fs.appendFile(html, '\n<!-- reloaded-named-board -->\n');
      expect((await invite(2)).origin).toBe(origin);
      expect((await request('/', { headers })).body.includes('reloaded-named-board')).toBe(true);
      expect(await websocketStatus(headers)).toBe(101);
      const [, replacement] = await registrar();
      expect(alive(first.pid)).toBe(false);
      expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
        `127.0.0.1:${harness.port}\n127.0.0.1:${port}\n`.repeat(2),
      );
      proc.child.kill('SIGTERM');
      expect(await proc.closed, proc.stderr()).toBe(0);
      expect(alive(replacement.pid)).toBe(false);
      await expect(request('/')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    } finally {
      agent.destroy();
      proc.child.kill('SIGTERM');
      await proc.closed;
    }
  },
  45000,
);

macTest(
  'uses the numeric sign-in when Bonjour is unavailable',
  async () => {
    await setupBoard(cliScript);
    const { env } = await httpsFixture();
    await harness.releasePort();
    const proc = harness.launch(process.execPath, [cliScript], env);
    let stdout = '';
    proc.child.stdout!.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    try {
      await waitFor(() => proc.stderr().includes('Use the numeric link.'), 'Bonjour fallback');
      expect(stdout.includes('Troutline HTTPS:')).toBe(false);
      const invite = new URL(/^Troutline: (\S+)/m.exec(stdout)![1]!);
      expect(invite.origin).toBe(harness.url);
      const signedIn = await harness.fetchBoard(invite, {
        method: 'POST',
        headers: { origin: invite.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ token: invite.hash.slice(1) }),
        signal: AbortSignal.timeout(2000),
      });
      expect(signedIn.status).toBe(200);
      await signedIn.body?.cancel();
    } finally {
      proc.child.kill('SIGTERM');
      expect(await proc.closed, proc.stderr()).toBe(0);
    }
  },
  12000,
);
