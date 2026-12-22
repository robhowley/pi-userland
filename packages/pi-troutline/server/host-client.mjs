/* global process, fetch, AbortSignal, URL, console */
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createHost, webSocketLink } from '@earendil-works/chord';
import { BACKGROUND_CONTEXT as background, withAbortSignal } from '@earendil-works/chord/context';
import { HostControl } from './contracts.mjs';
import { resolveBoardDir } from './board-location.mjs';

export async function browserLink(url, token) {
  const res = await fetch(url + '/_chord/invites', {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ principal: { kind: 'browser' }, label: 'Troutline browser' }),
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw Error('Cannot obtain browser sign-in.');
  return url + (await res.json()).path;
}

// Never retry an open after dispatch: the room may already be committed.
export async function openFromCli(client, cwd, name) {
  const host = await client.host.get(HostControl, {}, client.context());
  let opened;
  try {
    opened = await host.open({ cwd, ...(name === undefined ? {} : { name }) }, client.context());
  } catch (error) {
    if (['unavailable', 'cancelled', 'deadline_exceeded'].includes(error.code))
      throw Error('Room open not confirmed. Check the board before retrying.');
    throw error;
  }
  try {
    return 'Opened #' + opened + ': ' + (await client.browserUrl());
  } catch {
    throw Error('Opened #' + opened + ', but could not obtain a browser sign-in.');
  }
}
/** @param {string} cwd @param {{start?:boolean, cwds?:string[]}} options */
export async function connectBoard(cwd, { start = true, cwds } = {}) {
  const port = Number(process.env.PI_TROUTLINE_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid board port.');
  const url = 'http://127.0.0.1:' + port,
    deadline = Date.now() + 12000,
    dir = resolveBoardDir();
  let launched = false,
    token;
  while (true) {
    const challenge = randomUUID();
    try {
      const res = await fetch(url + '/troutline/instance/' + challenge, {
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
      });
      if (res.status === 403 && launched && Date.now() < deadline) {
        await res.body?.cancel();
        await delay(60);
        continue;
      }
      if (!res.ok) throw Error('The listener at ' + url + ' is not this Troutline board.');
      token = (await readFile(join(dir, 'owner-token'), 'utf8')).trim();
      const proof = createHmac('sha256', token)
        .update('troutline.instance:' + challenge)
        .digest('hex');
      if ((await res.json()) !== proof)
        throw Error('The listener uses a different Troutline store.');
      break;
    } catch (error) {
      const code = error.cause?.code ?? error.code;
      if (['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE'].includes(code))
        throw Error(
          `The listener at ${url} closed the connection. Check which board or service is using the port before retrying.`,
          { cause: error },
        );
      if (code !== 'ECONNREFUSED' || !start || Date.now() > deadline) throw error;
      if (!launched) {
        const child = spawn(
          process.execPath,
          [fileURLToPath(new URL('./board.mjs', import.meta.url))],
          {
            cwd,
            detached: true,
            stdio: 'ignore',
            env: { ...process.env, PI_TROUTLINE_CWD_SUGGESTIONS: cwds && JSON.stringify(cwds) },
          },
        );
        child.unref();
        launched = true;
      }
      await delay(60);
    }
  }
  const host = createHost({
    onError: (error) => console.error('Troutline connection:', error.kind),
  });
  let socket;
  try {
    await host.load([], background);
    socket = new WebSocket(url.replace('http:', 'ws:') + '/chord', {
      headers: { authorization: 'Bearer ' + token },
      handshakeTimeout: 3000,
    });
    host.connect(webSocketLink(socket), { principal: { kind: 'server' } }, background);
    return {
      socket,
      host,
      url,
      async close() {
        await host.close(background);
        socket.close();
      },
      context: () => withAbortSignal(AbortSignal.timeout(12000), background),
      browserUrl: () => browserLink(url, token),
    };
  } catch (error) {
    socket?.terminate();
    await host.close(background);
    throw error;
  }
}
