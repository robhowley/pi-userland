/* global URL, process, console */
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defineFacet } from '@earendil-works/chord';
import { inviteFacet, startServer } from '@earendil-works/chord/app';
import { Http } from '@earendil-works/chord/http';
import { pageScripts } from '@earendil-works/chord/surfaces';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { resolveBoardDir } from './board-location.mjs';
import { Agent } from './contracts.mjs';
import { api, kinds } from './kit.mjs';
import { browserLink } from './host-client.mjs';
import { listenPortless } from './portless.mjs';
import { roomService } from './rooms.mjs';

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const portlessHost = 'troutline.local';
export async function startBoard({
  dataDir = resolveBoardDir(),
  port = Number(process.env.PI_TROUTLINE_PORT ?? 8787),
  host = '127.0.0.1',
  portless = false,
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid Troutline port.');
  if (portless && host !== '127.0.0.1') throw Error('Portless requires the loopback board.');
  let closing, socket;
  const close = () => {
    if (!closing) {
      room.close();
      closing = socket ? socket.close().finally(() => app.close(ctx)) : app.close(ctx);
    }
    return closing;
  };
  const room = roomService(dataDir, close),
    markup = readFileSync(path('../web/room.html'), 'utf8'),
    favicon = readFileSync(path('./favicon.png')).toString('base64');
  const app = await startServer(
    {
      name: 'troutline',
      dataDir,
      root: { path: path('./plugins/'), installed: true },
      listen: { host, port },
      api: api('server', {
        rooms: room.facet,
        invites: inviteFacet(),
        portless: defineFacet((_host, scope) => {
          if (portless) scope.contribute(Http, { hosts: [portlessHost] });
        }),
      }),
      kinds,
      principal: {
        server: { kind: 'server' },
        owner: { kind: 'owner' },
        worker: (address) => ({ kind: 'worker', id: address.params.id }),
      },
      workers: [
        {
          kind: Agent,
          entry: path('./agent.mjs'),
          start: room.startData,
          authorize: (p) => p.kind === 'server',
        },
      ],
      web: {
        entry: path('../web/main.js'),
        page: ({ nonce }, assets) =>
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>troutline</title>' +
          `<link rel="icon" type="image/png" href="data:image/png;base64,${favicon}">` +
          pageScripts(assets, nonce) +
          '</head><body>' +
          markup +
          '<div id="room-client"></div></body></html>',
      },
      onError: (error) => console.error('Troutline:', error.kind, error.error),
    },
    ctx,
  );
  try {
    await room.bind(app);
    await app.basesBuilt;
    if (!app.web.base || app.workers.get('agent').built?.kind !== 'built')
      throw Error('Troutline base build failed');
    if (portless) socket = await listenPortless(app.dataDir, (await app.http.listening(ctx)).port);
  } catch (error) {
    await app.close(ctx);
    throw error;
  }
  return {
    app,
    close,
    socketPath: socket?.path,
    browserUrl: async () =>
      browserLink(new URL(app.ownerLink()).origin, readFileSync(app.ownerTokenFile, 'utf8').trim()),
  };
}
export const stopSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'];

export async function foreground(options, managed = false) {
  let board, ready, stopping;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (ready)
      void board.close().catch((error) => {
        console.error(error);
        process.exitCode = 1;
      });
  };
  if (options) for (const signal of stopSignals) process.on(signal, stop);
  if (managed) {
    process.once('disconnect', stop);
    process.channel?.unref(); // A host stop must still let the child exit on its own.
    if (!process.connected) stop();
  }
  try {
    if (!stopping) board = await startBoard(options);
    if (!stopping) {
      const url = await board.browserUrl();
      let portlessUrl;
      if (board.socketPath && !stopping) {
        const invite = new URL(await board.browserUrl());
        portlessUrl = `https://${portlessHost}${invite.pathname}${invite.search}${invite.hash}`;
      }
      if (!stopping) {
        if (board.socketPath) console.log('Troutline portless socket: ' + board.socketPath);
        console.log('Troutline: ' + url);
        if (portlessUrl) console.log('Troutline portless: ' + portlessUrl);
        ready = true;
        if (!options) for (const signal of stopSignals) process.once(signal, stop);
        return board;
      }
    }
    await board?.close();
  } catch (error) {
    await board?.close();
    throw error;
  } finally {
    if (!ready) {
      for (const signal of stopSignals) process.removeListener(signal, stop);
      if (managed) process.removeListener('disconnect', stop);
    }
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await foreground();
