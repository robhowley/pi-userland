/* global Buffer, process */
import { once } from 'node:events';
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';

export async function listenPortless(dataDir, port) {
  const path = join(dataDir, 'portless.sock');
  const limit = process.platform === 'darwin' ? 103 : 107;
  if (Buffer.byteLength(path) > limit)
    throw Error(
      `Portless socket path exceeds ${limit} bytes: ${path}. Use a shorter data directory.`,
    );

  // Node unlinks its bind path on close. Publish a separate link so Node cannot unlink
  // an unrelated file that replaced portless.sock, and never overwrite a collision.
  const staging = mkdtempSync(join(dataDir, '.p'));
  const bound = join(staging, 's');
  const clients = new Set();
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = createConnection({ host: '127.0.0.1', port, allowHalfOpen: true });
    clients.add(client);
    const disconnect = () => {
      clients.delete(client);
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) {
      socket.on('error', disconnect);
      socket.on('close', disconnect);
    }
    client.pipe(upstream).pipe(client);
  });
  let published, closing;
  function close() {
    return (closing ??= (async () => {
      try {
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (published && current?.dev === published.dev && current.ino === published.ino)
          unlinkSync(path);
      } finally {
        const closed = new Promise((resolve) => server.close(resolve));
        for (const client of clients) client.destroy();
        await closed;
        rmdirSync(staging);
      }
    })());
  }
  try {
    server.listen(bound);
    await once(server, 'listening');
    chmodSync(bound, 0o600);
    const stat = lstatSync(bound, { bigint: true });
    linkSync(bound, path);
    published = stat;
    return { path, close };
  } catch (error) {
    await close();
    if (error.code === 'EEXIST') throw Error(`Portless socket path already exists: ${path}`);
    throw error;
  }
}
