import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHost, webSocketLink } from '@earendil-works/chord';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { expect, test } from 'vitest';
import { RoomBoard } from '../server/contracts.mjs';
import { alive, cliScript, harness, setupBoard } from './board-fixture.ts';
import { waitFor } from './harness.mjs';

const WebSocket = createRequire(import.meta.url)('ws');
const socketPath = () => path.join(harness.env.PI_TROUTLINE_DIR, 'portless.sock');
const forwarded = {
  Host: 'troutline.local',
  'X-Forwarded-Host': 'troutline.local',
  'X-Forwarded-Proto': 'https',
  'X-Forwarded-For': '127.0.0.1',
};
const pid = async () => Number(await fs.readFile(harness.env.TEST_BOARD_PID, 'utf8'));

async function launch(args: string[], script = cliScript, env: NodeJS.ProcessEnv = {}) {
  await harness.releasePort();
  const proc = harness.launch(process.execPath, [script, ...args], env);
  let stdout = '';
  proc.child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  return {
    ...proc,
    stdout: () => stdout,
    invite: (generation = 1, portless = false) =>
      waitFor(
        () => {
          if (proc.child.exitCode !== null) throw Error('Board exited: ' + proc.stderr());
          const pattern = portless
            ? /^Troutline portless: (https:\/\/troutline\.local\/_chord\/invite#\S+)/gm
            : /^Troutline: (http:\/\/127\.0\.0\.1:\d+\/_chord\/invite#\S+)/gm;
          const link = [...stdout.matchAll(pattern)][generation - 1]?.[1];
          return link && new URL(link);
        },
        'board sign-in ' + generation,
        7000,
      ),
  };
}

function request(url: URL, options: http.RequestOptions = {}, body?: string) {
  return new Promise<{
    status: number | undefined;
    headers: http.IncomingHttpHeaders;
    body: string;
  }>((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        ...options,
        agent: false,
        signal: AbortSignal.timeout(2000),
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (chunk) => (text += chunk));
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
      },
    );
    req.on('error', reject).end(body);
  });
}

// Send what Caddy would send after terminating TLS, directly over the Unix socket.
function viaSocket(url: URL, options: http.RequestOptions = {}, body?: string) {
  return request(
    url,
    { ...options, socketPath: socketPath(), headers: { ...forwarded, ...options.headers } },
    body,
  );
}

function connect(headers: http.OutgoingHttpHeaders = {}) {
  const socket = new WebSocket(`ws+unix://${socketPath()}:/chord`, {
    headers: { ...forwarded, ...headers },
    handshakeTimeout: 2000,
  });
  socket.on('error', () => {});
  return socket;
}

async function upgradeStatus(headers?: http.OutgoingHttpHeaders) {
  const socket = connect(headers);
  try {
    return await new Promise<number | undefined>((resolve, reject) => {
      socket.once('open', () => resolve(101));
      socket.once('error', reject);
      socket.once('unexpected-response', (_req: http.ClientRequest, res: http.IncomingMessage) => {
        res.resume();
        resolve(res.statusCode);
      });
    });
  } finally {
    socket.terminate();
  }
}

test('--portless serves the same private board at the HTTPS origin through the Unix socket', async () => {
  await setupBoard(cliScript, '/tmp');
  await fs.mkdir(harness.env.PI_TROUTLINE_DIR);
  const alias = path.join(harness.root, 'alias');
  await fs.symlink(harness.env.PI_TROUTLINE_DIR, alias);
  const proc = await launch(['--portless'], cliScript, { PI_TROUTLINE_DIR: alias });
  let c, socket: ReturnType<typeof connect> | undefined;
  try {
    const direct = await proc.invite();
    const via = await proc.invite(1, true);
    expect(direct.origin).toBe(harness.url);
    expect(via.origin).toBe('https://troutline.local');
    expect(via.hash).not.toBe(direct.hash);
    expect(proc.stdout()).toContain('Troutline portless socket: ' + socketPath());
    const stat = await fs.lstat(socketPath());
    expect(stat.isSocket()).toBe(true);
    expect(stat.mode & 0o777).toBe(0o600);
    expect((await fs.stat(harness.env.PI_TROUTLINE_DIR)).mode & 0o777).toBe(0o700);
    expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
      `127.0.0.1:${harness.port}\n`,
    );
    const page = new URL('/', via);
    const home = new URL('/', direct);
    expect((await viaSocket(page)).status).toBe(401);
    expect((await request(home)).status).toBe(401);
    expect((await request(home, { headers: { 'X-Forwarded-Host': direct.host } })).status).toBe(
      403,
    );
    expect((await viaSocket(via)).status).toBe(200);
    expect(await upgradeStatus({ Origin: via.origin })).toBe(401);

    const signIn = (send: typeof request, link: URL, origin?: string) =>
      send(
        link,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Sec-Fetch-Site': 'same-origin',
            ...(origin ? { Origin: origin } : {}),
          },
        },
        JSON.stringify({ token: link.hash.slice(1) }),
      );
    expect((await signIn(viaSocket, via)).status).toBe(403);
    expect((await signIn(viaSocket, via, direct.origin)).status).toBe(403);
    const signed = await signIn(viaSocket, via, via.origin);
    expect(signed.status).toBe(200);
    const setCookie = signed.headers['set-cookie']?.[0] ?? '';
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toMatch(/;\s*Secure(?:;|$)/);
    const auth = { Cookie: setCookie.split(';')[0] };
    const html = await viaSocket(page, { headers: auth });
    expect(html.status).toBe(200);
    expect(html.headers['content-security-policy']).toContain(`wss://${via.host}`);
    expect(
      (await viaSocket(page, { headers: { ...auth, 'Sec-Fetch-Site': 'cross-site' } })).status,
    ).toBe(401);
    for (const override of [
      { Host: 'foreign.invalid' },
      { Host: 'troutline.local:443' },
      { Origin: direct.origin },
    ]) {
      const headers = { ...auth, Origin: via.origin, ...override };
      expect((await viaSocket(page, { headers })).status).toBe(403);
      expect(await upgradeStatus(headers)).toBe(403);
    }
    const directSignIn = await signIn(request, direct, direct.origin);
    expect(directSignIn.status).toBe(200);
    const directCookie = directSignIn.headers['set-cookie']?.[0] ?? '';
    expect(directCookie).not.toMatch(/;\s*Secure(?:;|$)/);
    expect((await request(home, { headers: { Cookie: directCookie.split(';')[0] } })).status).toBe(
      200,
    );
    const root = await fs.realpath(harness.cwd);
    c = createHost({ onError: (error) => console.error(error) });
    await c.load([], ctx);
    socket = connect({ ...auth, Origin: via.origin, 'Sec-Fetch-Site': 'same-origin' });
    c.connect(webSocketLink(socket), { principal: { kind: 'server' } }, ctx);
    const room = await c.get(RoomBoard, {}, ctx);
    expect(room.channels.value[0]).toMatchObject({ name: 'lobby', cwd: root });
    const closed = once(socket, 'close');
    proc.child.kill('SIGINT');
    expect(await proc.closed, proc.stderr()).toBe(0);
    await closed;
    await expect(fs.lstat(socketPath())).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    socket?.terminate();
    await c?.close(ctx);
    proc.child.kill('SIGTERM');
    await proc.closed;
  }
}, 14000);

test('--portless refuses collisions and does not unlink a replacement on close', async () => {
  await setupBoard(cliScript, '/tmp');
  const socket = socketPath();
  await fs.mkdir(path.dirname(socket));
  await fs.writeFile(socket, 'not ours');
  const collision = await launch(['--portless']);
  expect(await collision.closed).toBe(1);
  expect(collision.stderr()).toContain('Portless socket path already exists');
  expect(await fs.readFile(socket, 'utf8')).toBe('not ours');
  await fs.unlink(socket);
  const proc = await launch(['--portless']);
  try {
    await proc.invite();
    await fs.unlink(socket);
    await fs.writeFile(socket, 'replacement');
  } finally {
    proc.child.kill('SIGHUP');
    expect(await proc.closed).toBe(0);
  }
  expect(await fs.readFile(socket, 'utf8')).toBe('replacement');
}, 10000);

async function copySource() {
  const pkg = path.dirname(path.dirname(cliScript));
  await fs.symlink(path.join(pkg, 'node_modules'), path.join(harness.root, 'node_modules'));
  for (const dir of ['server', 'web'])
    await fs.cp(path.join(pkg, dir), path.join(harness.root, dir), { recursive: true });
  return {
    cli: path.join(harness.root, 'server/cli.mjs'),
    child: path.join(harness.root, 'server/board-watch.mjs'),
    async write(file: string, change: (text: string) => string) {
      const target = path.join(harness.root, file);
      await fs.writeFile(target + '.save', change(await fs.readFile(target, 'utf8')));
      await fs.rename(target + '.save', target);
    },
  };
}

test.each([
  { args: ['--hot-reload'], ephemeral: false },
  { args: ['--hot-reload', '--portless'], ephemeral: false },
  { args: ['--portless', '--hot-reload'], ephemeral: true },
])(
  '$args replaces the board and keeps its port and store',
  async ({ args, ephemeral }) => {
    await setupBoard(cliScript, '/tmp');
    const source = await copySource();
    const proc = await launch(args, source.cli, {
      TEST_BOARD_SCRIPT: source.child,
      PI_TROUTLINE_PORT: ephemeral ? '0' : harness.env.PI_TROUTLINE_PORT,
    });
    const portless = args.includes('--portless');
    const checkSocket = async (generation: number, direct: URL) => {
      if (!portless) {
        await expect(fs.lstat(socketPath())).rejects.toMatchObject({ code: 'ENOENT' });
        expect(proc.stdout()).not.toContain('Troutline portless:');
        expect((await request(direct, { headers: { Host: forwarded.Host } })).status).toBe(403);
      } else {
        const via = await proc.invite(generation, true);
        expect(via.hash).not.toBe(direct.hash);
        expect((await fs.lstat(socketPath())).isSocket()).toBe(true);
        expect((await viaSocket(via)).status).toBe(200);
      }
    };
    let oldPid, nextPid;
    try {
      const first = await proc.invite();
      oldPid = await pid();
      expect(oldPid).not.toBe(proc.child.pid);
      await checkSocket(1, first);
      const ownerTokenFile = path.join(harness.env.PI_TROUTLINE_DIR, 'owner-token');
      const owner = await fs.readFile(ownerTokenFile, 'utf8');
      const auth = { headers: { Authorization: 'Bearer ' + owner.trim() } };
      const home = new URL('/', first);
      const base = async () => {
        const page = await request(home, auth);
        expect(page.status).toBe(200);
        const script = /src="([^"]+\/base\.[a-f\d]+\.js)"/.exec(page.body)?.[1];
        expect(script).toBeTruthy();
        return new URL(script!, home);
      };
      const before = await base();
      const marker = 'troutline-watch-rebuilt-from-edited-source';
      await source.write('server/board.mjs', (script) =>
        script.replace('<title>troutline', '<title>reloaded'),
      );
      await source.write(
        'web/main.js',
        (script) => script + `\nglobalThis.troutlineWatchMarker = '${marker}';\n`,
      );
      const next = await proc.invite(2);
      nextPid = await pid();
      expect(nextPid).not.toBe(oldPid);
      expect(alive(oldPid)).toBe(false);
      expect(next.origin).toBe(first.origin);
      expect(await fs.readFile(ownerTokenFile, 'utf8')).toBe(owner);
      expect((await request(home, auth)).body).toContain('<title>reloaded</title>');
      const after = await base();
      expect(after.href).not.toBe(before.href);
      expect((await request(after, auth)).body).toContain(marker);
      await checkSocket(2, next);
      await fs.writeFile(path.join(harness.env.PI_TROUTLINE_DIR, 'owned-data.json'), '{}');
      await delay(650);
      expect(await pid()).toBe(nextPid);
      expect(await fs.readFile(harness.env.TEST_BOARD_BINDS, 'utf8')).toBe(
        `127.0.0.1:${ephemeral ? '0' : first.port}\n127.0.0.1:${first.port}\n`,
      );
      proc.child.kill('SIGTERM');
      expect(await proc.closed, proc.stderr()).toBe(0);
      expect(alive(nextPid)).toBe(false);
      await expect(request(home)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
      await expect(fs.lstat(socketPath())).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      proc.child.kill('SIGTERM');
      await proc.closed;
    }
  },
  14000,
);
