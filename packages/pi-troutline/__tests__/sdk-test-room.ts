import { onTestFinished, expect } from 'vitest';
import { setup, waitFor } from './harness.mjs';

type Harness = Awaited<ReturnType<typeof setup>>;

// Only the Chord client crosses the process boundary. Extensions and provider run inside Pi.
export async function sdkRoom(
  options: {
    shared?: boolean;
    configure?: (h: Harness) => Promise<void>;
    env?: Record<string, string>;
  } = {},
) {
  const h = await setup();
  onTestFinished(h.cleanup);
  await h.configureLocalProvider();
  await options.configure?.(h);
  const board = await h.startBoard(options.env);
  onTestFinished(async () => {
    board.child.kill('SIGTERM');
    await board.closed;
  });
  const c = await h.chord();
  onTestFinished(() => c.close());
  expect(await c.send({ channel: 'lobby', text: '/open work' })).toMatchObject({ ok: true });
  const lookup = () => c.board.channels.value.find((r) => r.name === 'work');
  const room = () => {
    const r = lookup();
    if (!r || !('queuedPromptIds' in r)) throw Error('Missing owned room');
    return r;
  };
  await waitFor(() => lookup()?.online, 'native primary ready', 10000);
  if (options.shared) {
    const r = room();
    if (!('controlView' in r)) throw Error('Expected solo room');
    expect(
      await c.send({
        channel: 'work',
        view: r.controlView,
        generation: r.generation,
        text: '/invite review',
      }),
    ).toMatchObject({ ok: true });
    await waitFor(
      () => {
        const r = room();
        return 'members' in r && r.members.find((m) => m.nick === 'review')?.online;
      },
      'native guest ready',
      10000,
    );
  }
  const member = (nick = 'work') => {
    const r = room();
    if (!('members' in r)) return r;
    const m = r.members.find((m) => m.nick === nick);
    if (!m) throw Error('Missing ' + nick);
    return m;
  };
  const target = (nick = 'work') => {
    const r = room(),
      m = member(nick);
    return {
      channel: 'work',
      view: m.controlView,
      generation: m.generation,
      ...('roomId' in r ? { roomId: r.roomId, memberId: m.id, targetToken: m.targetToken } : {}),
    };
  };
  const send = (text: string, nick = 'work', extra = {}) =>
    c.send({
      ...target(nick),
      ...(room().revision === undefined ? {} : { revision: room().revision }),
      text,
      ...extra,
    });
  const log = await c.transcript('work');
  const rows = () => log.rows.value;
  return { h, c, room, member, target, send, rows };
}
