import { expect } from 'vitest';
import { setup, waitFor } from './harness.mjs';

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['chord']>>;
type Channel = Client['board']['channels']['value'][number];
type Shared = Extract<Channel, { members: unknown[] }>;

export function sharedRoom(c: Client, name = 'work') {
  const room = c.board.channels.value.find((r) => r.name === name);
  if (!room || !('members' in room)) throw Error('Missing shared room: ' + name);
  return room;
}

export function recipient(room: Shared, nick: string) {
  const m = room.members.find((m) => m.nick === nick);
  if (!m) throw Error('Missing member: ' + nick);
  return {
    memberId: m.id,
    targetToken: m.targetToken,
    generation: m.generation,
    view: m.controlView,
  };
}

export function memberFence(room: Shared, nick: string) {
  return {
    channel: room.name,
    roomId: room.roomId,
    revision: room.revision!,
    ...recipient(room, nick),
  };
}

export async function openShared(c: Client, name = 'work', ...guests: string[]) {
  expect(await c.send({ channel: 'lobby', text: '/open ' + name })).toMatchObject({ ok: true });
  const solo = await waitFor(
    () => c.board.channels.value.find((r) => r.name === name && r.online && 'generation' in r),
    'solo member ready',
  );
  let fence = { channel: name, generation: solo.generation, view: solo.controlView };
  for (const nick of guests) {
    expect(await c.send({ ...fence, text: '/invite ' + nick })).toMatchObject({ ok: true });
    await waitFor(
      () =>
        c.board.channels.value.some(
          (r) =>
            r.name === name && 'members' in r && r.members.some((m) => m.nick === nick && m.online),
        ),
      nick + ' ready',
    );
    fence = memberFence(sharedRoom(c, name), name);
  }
  return sharedRoom(c, name);
}

export async function nativeUsers(c: Client, room: Shared, nick: string) {
  const result = (await c.send({
    ...memberFence(room, nick),
    text: '/export --jsonl ' + nick,
  })) as { content: string };
  expect(result).toMatchObject({ ok: true });
  return result.content
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((e) => e.message?.role === 'user')
    .map((e) => e.message.content);
}
