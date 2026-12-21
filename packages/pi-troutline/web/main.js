/* global WebSocket, location, document */
import { createElement as h, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from '@earendil-works/chord/context';
import { HostProvider, useHost, useHold, useLive, useWatch } from '@earendil-works/chord/react';
import { startPage } from '@earendil-works/chord/web';
import { RoomBoard, Transcript } from '../server/contracts.mjs';
import { createIrc, isScreenshotMarker } from './irc.js';
import '../server/chat-markdown.js';
import './style.css';

let irc;
function RoomClient() {
  const host = useHost(),
    board = useLive(useHold(RoomBoard, {})),
    channels = useWatch(board?.channels);
  const [channel, select] = useState('lobby'),
    transcript = useLive(useHold(Transcript, { channel }));
  const rows = useWatch(transcript?.rows),
    last = useRef({});
  useEffect(() => {
    if (!board || !channels) return;
    if (!irc) {
      irc = createIrc(
        board,
        async (name, signal) => {
          const r = await host.get(Transcript, { channel: name }, withAbortSignal(signal, ctx));
          try {
            return r.rows.value;
          } finally {
            r.release();
          }
        },
        select,
      );
      void irc.start();
    }
    irc.roster(channels, board);
  }, [board, channels, host]);
  useEffect(() => {
    if (!irc || !rows) return;
    const previous = last.current.channel === channel ? last.current.through : 0;
    for (const row of rows) {
      // A verified screenshot can fill an earlier reserved sequence. The log dedups its ID.
      if (row.roomSequence > previous || isScreenshotMarker(row)) irc.onMessage(row);
    }
    last.current = { channel, through: rows.at(-1)?.roomSequence ?? 0 };
  }, [channel, rows]);
  return null;
}
await startPage({
  connect: () => new WebSocket(location.origin.replace(/^http/, 'ws') + '/chord'),
  modules: { '@troutline/app/v1': {} },
  themes: false,
  onConnection: (state) => {
    if (state !== 'connected') irc?.offline();
  },
  render: (host) =>
    createRoot(document.getElementById('room-client')).render(
      h(HostProvider, { host }, h(RoomClient)),
    ),
});
