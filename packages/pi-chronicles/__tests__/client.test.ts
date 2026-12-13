import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DaemonClient,
  daemonSocket,
  normalizeIndexDir,
} from '../extensions/chronicles/daemon-client.js';
import { NativeClient } from '../extensions/chronicles/native.js';

describe.skipIf(process.platform === 'win32')('daemon transport', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'chronicles-daemon-client-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('uses the same endpoint through an aliased existing ancestor before the index exists', async () => {
    const alias = join(directory, 'alias');
    const physical = await realpath(directory);
    await symlink(physical, alias);
    const index = join(alias, 'missing', 'index');
    const expected = join(physical, 'missing', 'index');
    expect(normalizeIndexDir(index)).toBe(expected);
    expect(daemonSocket(index)).toBe(daemonSocket(expected));
    await mkdir(expected, { recursive: true });
    expect(normalizeIndexDir(index)).toBe(expected);
  });

  it('closing the client rejects a long scan and disconnects from the shared server', async () => {
    const indexDir = join(directory, 'index');
    const socketPath = daemonSocket(indexDir);
    await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
    const listener = createServer();
    listener.listen(socketPath);
    await once(listener, 'listening');
    const connection = new DaemonClient({ indexDir, autoStart: false });
    try {
      const accepted = once(listener, 'connection');
      const pending = expect(connection.request('scan')).rejects.toMatchObject({
        code: 'OUTCOME_UNKNOWN',
      });
      const [peer] = await accepted;
      await once(peer, 'data');
      const disconnected = once(peer, 'close');
      await connection.close();
      await pending;
      await disconnected;
      expect(listener.listening).toBe(true);
      await expect(connection.request('ping')).rejects.toThrow('client closed');
    } finally {
      await connection.close();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  });

  it.each(['lost', 'application'])(
    'does not replay a mutation after %s acknowledgement',
    async (mode) => {
      const indexDir = join(directory, 'index');
      const socketPath = daemonSocket(indexDir);
      await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
      const boot = join(directory, 'boot.mjs');
      const marker = join(directory, 'booted');
      await writeFile(
        boot,
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'booted');`,
      );
      let receipts = 0;
      let forgotten = false;
      const listener = createServer((peer) => {
        peer.setEncoding('utf8');
        let buffer = '';
        peer.on('data', (chunk: string) => {
          buffer += chunk;
          if (!buffer.includes('\n')) return;
          const { id } = JSON.parse(buffer) as { id: string };
          receipts++;
          if (mode === 'application' && receipts === 1) {
            peer.end(
              `${JSON.stringify({ id, ok: false, error: { code: 'EAGAIN', message: 'Application error' } })}\n`,
            );
          } else if (mode === 'lost' && receipts === 1) {
            forgotten = true;
            peer.end();
          } else {
            peer.end(`${JSON.stringify({ id, ok: true, result: { forgotten: !forgotten } })}\n`);
          }
        });
      });
      listener.listen(socketPath);
      await once(listener, 'listening');
      const connection = new DaemonClient({ indexDir, daemonScript: boot });
      try {
        await expect(connection.request('forget')).rejects.toMatchObject({
          code: mode === 'lost' ? 'OUTCOME_UNKNOWN' : 'EAGAIN',
        });
        expect(receipts).toBe(1);
        expect(forgotten).toBe(mode === 'lost');
        expect(existsSync(marker)).toBe(false);
      } finally {
        await connection.close();
        await new Promise<void>((resolve) => listener.close(() => resolve()));
      }
    },
  );

  it('closing the client cancels all requests waiting for a daemon to start', async () => {
    const marker = join(directory, 'started');
    const script = join(directory, 'start.mjs');
    await writeFile(
      script,
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, '1');`,
    );
    const connection = new DaemonClient({ indexDir: directory, daemonScript: script });
    try {
      const pending = ['scan', 'ping'].map((op) =>
        expect(connection.request(op)).rejects.toThrow('client closed'),
      );
      await expect.poll(() => existsSync(marker)).toBe(true);
      await connection.close();
      await Promise.all(pending);
    } finally {
      await connection.close();
    }
  });
});

const server = `
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const directory = process.argv[process.argv.indexOf('--index-dir') + 1];
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.op === 'crashOnce' && !existsSync(join(directory, 'crashed'))) {
    writeFileSync(join(directory, 'crashed'), '1'); process.exit(17);
  }
  if (request.op === 'forget') {
    const path = join(directory, 'forgotten');
    const first = !existsSync(path);
    appendFileSync(path, 'forget\\n');
    if (first) process.exit(17);
    process.stdout.write(JSON.stringify({id:request.id,ok:true,result:{forgotten:false}})+'\\n');
    continue;
  }
  if (request.op === 'hang') await new Promise(() => { setInterval(() => {}, 1000); });
  if (request.op === 'slow') await new Promise(resolve => setTimeout(resolve, 120));
  if (request.op === 'bad') { process.stdout.write('not json\\n'); continue; }
  if (request.op === 'wrongId') { process.stdout.write(JSON.stringify({id:'wrong',ok:true})+'\\n'); continue; }
  if (request.op === 'huge') { process.stdout.write('x'.repeat(3*1024*1024)); continue; }
  if (request.op === 'error') { process.stdout.write(JSON.stringify({id:request.id,ok:false,error:{code:'BAD_QUERY',message:'Invalid query'}})+'\\n'); continue; }
  const response = Buffer.from(JSON.stringify({id:request.id,ok:true,result:{pid:process.pid,request,unicode:'🦀 café 日本語'}})+'\\n');
  if (request.op === 'unicode') for (const byte of response) process.stdout.write(Buffer.from([byte]));
  else process.stdout.write(response);
}
`;

describe('native transport', () => {
  let directory: string;
  let script: string;
  const clients: NativeClient[] = [];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'chronicles-client-'));
    script = join(directory, 'server.mjs');
    await writeFile(script, server);
    await mkdir(join(directory, 'index'));
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close(100)));
    await rm(directory, { recursive: true, force: true });
  });

  function client(timeoutMs = 3000): NativeClient {
    const value = new NativeClient({
      binary: process.execPath,
      binaryArgs: [script],
      indexDir: join(directory, 'index'),
      timeoutMs,
    });
    clients.push(value);
    return value;
  }

  it('stays lazy and removes process exit listeners when closed', async () => {
    const before = process.listenerCount('exit');
    const connection = client();
    expect(process.listenerCount('exit')).toBe(before);
    await connection.request('status');
    expect(process.listenerCount('exit')).toBe(before + 1);
    await connection.close();
    expect(process.listenerCount('exit')).toBe(before);
  });

  it('serializes concurrent requests and preserves fragmented UTF-8', async () => {
    const connection = client();
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, n) => connection.request('unicode', { n })),
    );
    expect(responses.map((value) => (value as { request: { n: number } }).request.n)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
    for (const value of responses)
      expect((value as { unicode: string }).unicode).toBe('🦀 café 日本語');
    expect(new Set(responses.map((value) => (value as { pid: number }).pid)).size).toBe(1);
  });

  it('restarts and retries one crashed request before subsequent queued work', async () => {
    const connection = client();
    const [retried, next] = await Promise.all([
      connection.request('crashOnce'),
      connection.request('status'),
    ]);
    expect((retried as { pid: number }).pid).toBe((next as { pid: number }).pid);
    expect((retried as { request: { op: string } }).request.op).toBe('crashOnce');
  });

  it('does not replay a mutation after an unacknowledged commit and starts a new helper for the next call', async () => {
    const connection = client();
    const before = (await connection.request('status')) as { pid: number };
    await expect(connection.request('forget')).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    expect(await readFile(join(directory, 'index', 'forgotten'), 'utf8')).toBe('forget\n');
    const after = (await connection.request('status')) as { pid: number };
    expect(after.pid).not.toBe(before.pid);
  });

  it('keeps the process healthy after a native operation error', async () => {
    const connection = client();
    const before = (await connection.request('status')) as { pid: number };
    await expect(connection.request('error')).rejects.toMatchObject({
      code: 'BAD_QUERY',
      message: 'Invalid query',
    });
    expect(((await connection.request('status')) as { pid: number }).pid).toBe(before.pid);
  });

  it.each(['bad', 'wrongId', 'huge'])(
    'rejects malformed or oversized responses (%s)',
    async (op) => {
      const connection = client();
      await expect(connection.request(op)).rejects.toMatchObject({ code: 'PROTOCOL' });
      await expect(connection.request('status')).resolves.toHaveProperty('pid');
    },
  );

  it('cancels a queued request without killing the running request', async () => {
    const connection = client();
    const first = connection.request('slow');
    const abort = new AbortController();
    const queued = connection.request('status', {}, abort.signal);
    abort.abort();
    await expect(queued).rejects.toMatchObject({ code: 'ABORTED' });
    const result = (await first) as { pid: number };
    expect(((await connection.request('status')) as { pid: number }).pid).toBe(result.pid);
  });

  it('kills a timed-out request and permits a later restart', async () => {
    const connection = client(150);
    await expect(connection.request('hang')).rejects.toMatchObject({ code: 'TIMEOUT' });
    await expect(connection.request('status')).resolves.toHaveProperty('pid');
  });

  it('closes a hung process within the shutdown bound', async () => {
    const connection = client();
    const info = (await connection.request('status')) as { pid: number };
    const pending = connection.request('hang');
    const assertion = expect(pending).rejects.toMatchObject({ code: 'CLOSED' });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    const start = Date.now();
    await connection.close(50);
    await assertion;
    expect(Date.now() - start).toBeLessThan(500);
    await expect(connection.request('status')).rejects.toMatchObject({ code: 'CLOSED' });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    expect(() => process.kill(info.pid, 0)).toThrow();
  });

  it('reports a missing binary with an actionable build instruction', async () => {
    const connection = new NativeClient({
      binary: join(directory, 'missing'),
      indexDir: directory,
    });
    clients.push(connection);
    await expect(connection.request('status')).rejects.toMatchObject({
      code: 'SPAWN',
      message: expect.stringContaining('npm run build:native'),
    });
  });
});
