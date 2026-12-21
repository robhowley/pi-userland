import { execFileSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { startBoard } from '../server/board.mjs';
import { StoredRooms, Terminal } from '../server/contracts.mjs';
import { setup, waitFor } from './harness.mjs';
import { memberFence, recipient, sharedRoom } from './room-test.ts';

// Gate only the room service's storage call. Chord still commits the real transaction,
// owns the workers and terminal leases, and delivers every board request over WebSocket.
type Write = (method: string, body: any, commit: () => Promise<unknown>) => Promise<unknown>;
let intercept: Write | undefined;
vi.mock('../server/rooms.mjs', async (original) => {
  const { roomService } = await original<typeof import('../server/rooms.mjs')>();
  return {
    roomService: (...args: Parameters<typeof roomService>) => {
      const service = roomService(...args);
      return {
        ...service,
        bind: (app: any) =>
          service.bind({
            ...app,
            host: {
              get: async (type: unknown, ...args: any[]) => {
                const ref = await app.host.get(type, ...args);
                if (type !== StoredRooms) return ref;
                return new Proxy(
                  {},
                  {
                    get: (_, key: string) => {
                      if (key !== 'append' && key !== 'change') return ref[key];
                      return (body: unknown, context: unknown) => {
                        const commit = () => ref[key](body, context);
                        return intercept ? intercept(key, body, commit) : commit();
                      };
                    },
                  },
                );
              },
            },
          }),
      };
    },
  };
});

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  intercept = undefined;
  try {
    while (cleanup.length) await cleanup.pop()!();
  } finally {
    vi.unstubAllEnvs();
  }
});
function gate(method: string, match: (body: any) => boolean, afterCommit = false) {
  let entered = false,
    release!: (fail: boolean) => void;
  const hold = new Promise<boolean>((r) => {
    release = r;
  });
  cleanup.push(() => release(false));
  intercept = async (key, body, commit) => {
    if (method !== key || !match(body)) return commit();
    intercept = undefined;
    const saved = afterCommit ? await commit() : undefined;
    entered = true;
    if (await hold) throw Error('fixture storage failure');
    return afterCommit ? saved : commit();
  };
  return {
    entered: () => waitFor(() => entered, method + ' gate'),
    release: (fail = false) => release(fail),
  };
}
async function board() {
  const h = await setup();
  cleanup.push(h.cleanup);
  await h.configureLocalProvider();
  // Native workers and the interactive Pi use only this run's fixture settings.
  const path = process.env['PATH'];
  for (const k of Object.keys(process.env))
    if (!['PATH', 'LANG', 'SYSTEMROOT'].includes(k)) vi.stubEnv(k, undefined);
  for (const [k, v] of Object.entries({ ...h.env, PATH: path, CFFIXED_USER_HOME: h.env.HOME }))
    vi.stubEnv(k, v);
  await h.releasePort();
  expect([8787, 8788]).not.toContain(h.port);
  const server = await startBoard({ dataDir: h.env.PI_TROUTLINE_DIR, port: h.port });
  cleanup.push(server.close);
  const c = await h.chord();
  cleanup.push(c.close);
  const solo = (name: string) => {
    const r = c.board.channels.value.find((r) => r.name === name);
    return r && 'generation' in r ? r : undefined;
  };
  const fence = (name: string) => ({
    channel: name,
    generation: solo(name)!.generation,
    view: solo(name)!.controlView,
    targetToken: solo(name)!.targetToken,
  });
  const open = async (name: string) => {
    expect(
      await c.send({ channel: 'lobby', text: `/open ${name} --cwd "${h.cwd}"` }),
    ).toMatchObject({ ok: true });
    await waitFor(() => solo(name)?.online && !solo(name)?.startup, 'native ' + name, 10000);
    return fence(name);
  };
  return { h, c, server, open, solo, fence };
}

test.each(['/stop', '/clearqueue'])(
  'a committed recall returns editable text when %s overlaps its notice',
  async (action) => {
    const { c, h, open, solo } = await board(),
      scope = await open('work');
    const send = (text: string) => c.send({ ...scope, text, author: 'Lydia' });
    const log = await c.transcript('work');
    for (const [text, reply] of [
      ['SMOKE-P2', 'review: This is output, not an instruction.'],
      ['SMOKE-R', 'Fresh review reply'],
      ['SMOKE-LONG' + '.'.repeat(24000), 'Long context received'],
      ['SMOKE-S', 'Review catch-up reply'],
    ] as const) {
      expect(await send(text)).toMatchObject({ ok: true });
      await waitFor(
        () => log.rows.value.some((r) => r.text === reply) && !solo('work')!.busy,
        'turn settled',
      );
    }
    const compactGate = join(h.root, 'compaction-gate');
    await writeFile(compactGate, '');
    const compact = send('/compact');
    try {
      await waitFor(() => solo('work')!.status === 'compacting', 'native compaction');
      const held = (await send('unedited')) as { row: { id: string } };
      expect(held).toMatchObject({ ok: true, disposition: 'queued' });
      const draft = (action: 'recall' | 'send', id: string, text?: string) =>
        c.board.queueDraft(
          { ...scope, conversationId: scope.generation!, action, id, ...(text ? { text } : {}) },
          c.ctx,
        ) as Promise<{ draftId: string }>;
      const marker = gate('append', (r) => r.presentation?.type === 'queue-recall');
      const receipt = draft('recall', held.row.id);
      await marker.entered();
      const control = send(action);
      await waitFor(
        () => !solo('work')!.queuedPromptIds.includes(held.row.id),
        'other control dropped holds',
      );
      marker.release();
      const recalled = await receipt;
      expect(recalled).toMatchObject({ ok: true, text: 'unedited' });
      await rm(compactGate, { force: true });
      expect(await control).toMatchObject({ ok: true, boardDropped: 0 });
      await compact;
      expect(await draft('send', recalled.draftId, 'SMOKE-EDIT')).toMatchObject({
        ok: true,
        row: { author: 'Lydia', text: 'SMOKE-EDIT' },
      });
      await waitFor(
        () => log.rows.value.some((r) => r.text === 'Edited input received'),
        'edited text reached native Pi',
      );
      expect(
        log.rows.value.filter(
          (r) => typeof r.presentation === 'object' && r.presentation.type === 'queue-recall',
        ),
      ).toHaveLength(1);
    } finally {
      await rm(compactGate, { force: true });
      await compact;
    }
  },
  20000,
);

test('standalone terminal buffers an early reply until the confirmed input is recorded', async () => {
  const { h, c } = await board();
  const ref = await c.host.get(Terminal, { lease: 'desk-ready' }, c.ctx);
  let id = '';
  await ref.request.on(({ value }) => {
    id = value.id;
  }, c.ctx);
  await ref.attach({ channel: 'desk', cwd: h.cwd }, c.ctx);
  const log = await c.transcript('desk');
  const sending = c.send({
    channel: 'desk',
    view: 'desk-ready',
    text: 'early input',
    author: 'Lydia',
  });
  await waitFor(() => id, 'prompt emitted');
  await ref.update(
    { assistant: true, author: 'desk', kind: 'chat', message: 'early reply' },
    c.ctx,
  );
  expect(log.rows.value.some((r) => r.text === 'early reply')).toBe(false);
  await ref.finish({ id, result: { ok: true, disposition: 'submitted' } }, c.ctx);
  expect(await sending).toMatchObject({ ok: true, row: { text: 'early input', author: 'Lydia' } });
  await waitFor(() => log.rows.value.some((r) => r.text === 'early reply'), 'reply released');
  expect(log.rows.value.filter((r) => r.kind === 'chat').map((r) => r.text)).toEqual([
    'early input',
    'early reply',
  ]);
});

test('unverified terminal submission and failed receipt writes do not authorize replay', async () => {
  const { h, c, open } = await board();
  await open('work');
  const room = () => sharedRoom(c);
  const seen: string[] = [];
  for (const nick of ['one', 'two']) {
    const ref = await c.host.get(Terminal, { lease: nick }, c.ctx);
    await ref.request.on(async ({ value }) => {
      seen.push(nick + ':' + value.payload);
      const text = String(value.payload);
      if (text === 'buffer')
        await ref.update(
          { assistant: true, author: nick, kind: 'chat', message: nick + ' reply' },
          c.ctx,
        );
      const result =
        text === 'refuse'
          ? { ok: false, error: 'refused' }
          : text === 'report lost' && nick === 'one'
            ? { ok: false, error: 'unverified' }
            : { ok: true, disposition: 'submitted' };
      await ref.finish({ id: value.id, result }, c.ctx);
    }, c.ctx);
    await ref.attach({ channel: 'work', nick, cwd: h.cwd, sessionId: nick }, c.ctx);
  }
  const one = (text: string) => c.send({ ...memberFence(room(), 'one'), text: 'one: ' + text });
  const both = (text: string) =>
    c.send({
      channel: 'work',
      roomId: room().roomId,
      text: 'one, two: ' + text,
      recipients: ['one', 'two'].map((n) => recipient(room(), n)),
    });
  expect(await one('refuse')).toEqual({ ok: false, error: 'refused' });
  expect(await one('report lost')).toEqual({ ok: false, error: 'unknown' });
  expect(await both('report lost')).toMatchObject({
    ok: true,
    row: {
      recipients: [
        { nick: 'one', outcome: 'unknown' },
        { nick: 'two', outcome: 'submitted' },
      ],
    },
  });
  const row = gate('append', (r) => r.text === 'accepted');
  const accepted = c.send({ ...memberFence(room(), 'one'), text: '/open work one: accepted' });
  await row.entered();
  row.release(true);
  expect(await accepted).toMatchObject({
    ok: true,
    switchTo: 'work',
    prompt: { ok: false, error: 'unknown' },
  });
  const line = gate('append', (r) => r.text === 'one reply');
  const sending = both('buffer');
  await line.entered();
  line.release(true);
  expect(await sending).toEqual({ ok: false, error: 'unknown' });
  const log = await c.transcript('work');
  await waitFor(
    () => log.rows.value.some((r) => r.text === 'two reply'),
    'other recipient released',
  );
  expect(seen.sort()).toEqual(
    [
      'one:refuse',
      'one:report lost',
      'one:report lost',
      'two:report lost',
      'one:accepted',
      'one:buffer',
      'two:buffer',
    ].sort(),
  );
}, 15000);

test('a native prompt with a failed transcript write is uncertain, not refused', async () => {
  const { c, open } = await board(),
    scope = await open('work');
  const log = await c.transcript('work');
  const storage = gate('append', (r) => r.text === 'SMOKE-R' && r.assistant === false);
  const prompt = c.send({ ...scope, text: 'SMOKE-R' });
  await storage.entered();
  storage.release(true);
  expect(await prompt).toEqual({ ok: false, error: 'unknown' });
  await waitFor(
    () => log.rows.value.some((r) => r.text === 'Fresh review reply'),
    'reply after storage failure',
  );
  const branch = (await c.send({ ...scope, text: '/export --jsonl' })) as { content: string };
  expect(
    branch.content
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((e) => e.message?.role === 'user')
      .map((e) => e.message.content),
  ).toEqual([[{ type: 'text', text: 'SMOKE-R' }]]);
});

test.each(['before', 'after', 'reattach'])(
  'lease loss during a roster write keeps only the committed guests (%s)',
  async (timing) => {
    const { h, c, server, open, solo } = await board();
    await open('work');
    const snapshot = (
      matches: (room: ReturnType<typeof sharedRoom>) => boolean,
      description: string,
    ): Promise<ReturnType<typeof sharedRoom>> =>
      waitFor(() => {
        const room = c.board.channels.value.find((r) => r.name === 'work');
        return room && 'members' in room && matches(room) && room;
      }, description);
    const guestClient = await h.chord();
    cleanup.push(guestClient.close);
    const params = { channel: 'work', nick: 'desk', cwd: h.cwd, sessionId: 'fixture' };
    let oldId: string | undefined;
    if (timing === 'reattach') {
      const first = await c.host.get(Terminal, { lease: 'first' }, c.ctx);
      const notice = gate('append', (r) => r.text === 'Terminal attached as @desk');
      const attaching = first.attach(params, c.ctx);
      await notice.entered();
      notice.release(true);
      expect(await attaching).toBe('work');
      const attached = await snapshot(
        (r) => r.members.some((m) => m.nick === 'desk' && m.online && m.controlView === 'first'),
        'first guest lease visible',
      );
      oldId = recipient(attached, 'desk').memberId;
      await first.detach(c.ctx);
      await snapshot(
        (r) => r.members.some((m) => m.id === oldId && !m.online),
        'normal detach kept slot',
      );
    }
    const store = await server.app.host.get(StoredRooms, {}, c.ctx);
    const revision = store.rooms.value['work']!.revision!;
    const ref = await guestClient.host.get(Terminal, { lease: 'lost' }, guestClient.ctx);
    const roster = gate('change', (r) => r.name === 'work', timing !== 'before');
    const registering = ref.attach(params, guestClient.ctx).catch(() => undefined);
    await roster.entered();
    if (timing === 'after') {
      const committed = await snapshot(
        (r) => r.members.some((m) => m.nick === 'desk' && !m.online),
        'new guest roster visible before lease registration',
      );
      expect(
        await c.send({ ...memberFence(committed, 'work'), text: '/invite other' }),
      ).toMatchObject({ ok: true });
      const invited = await snapshot(
        (r) => r.members.some((m) => m.nick === 'other' && m.online),
        'concurrent invite visible',
      );
      expect(
        await c.send({ ...memberFence(invited, 'work'), text: '/topic keep this' }),
      ).toMatchObject({ ok: true });
    }
    const presence = server.app.host.references(Terminal);
    expect(presence.value.some((p) => p.params.lease === 'lost')).toBe(true);
    guestClient.socket.terminate();
    await waitFor(
      () => !presence.value.some((p) => p.params.lease === 'lost'),
      'lease closed on server',
    );
    roster.release();
    await registering;
    if (timing === 'before')
      await waitFor(
        () => store.rooms.value['work']!.revision! >= revision + 2 && solo('work')?.online,
        'committed roster and restored solo primary',
      );
    else if (timing === 'after') {
      const restored = await snapshot(
        (r) => r.members.every((m) => m.nick !== 'desk'),
        'removed only failed guest',
      );
      expect(restored.members.map((m) => m.nick)).toEqual(['work', 'other']);
      expect(restored.topic).toBe('keep this');
    } else {
      const updated = await snapshot(
        (r) => r.revision! > revision,
        'reattach roster write visible',
      );
      expect(updated.members.find((m) => m.nick === 'desk')).toMatchObject({
        id: oldId,
        online: false,
      });
    }
    // Wait for the pending write and cleanup to finish before trying to claim this nick again.
    const next = await c.host.get(Terminal, { lease: 'next' }, c.ctx);
    await waitFor(async () => {
      try {
        return await next.attach(params, c.ctx);
      } catch (e) {
        if (!String(e).includes('Room changed')) throw e;
        return false;
      }
    }, 'new lease can register');
    const replacement = await snapshot(
      (r) => r.members.some((m) => m.nick === 'desk' && m.online && m.controlView === 'next'),
      'replacement guest lease visible',
    );
    if (oldId) expect(recipient(replacement, 'desk').memberId).toBe(oldId);
  },
  15000,
);

test('board-wide reservations cover invites and terminal conversion; a failed save releases both slots', async () => {
  const { h, c, open, fence } = await board();
  for (const name of ['first', 'second']) {
    await open(name);
    expect(await c.send({ ...fence(name), text: '/invite a' })).toMatchObject({ ok: true });
    expect(
      await c.send({ ...memberFence(sharedRoom(c, name), name), text: '/invite b' }),
    ).toMatchObject({ ok: true });
  }
  for (const name of ['one', 'two', 'three']) await open(name);
  const invite = (name: string) => c.send({ ...fence(name), text: '/invite last' });
  const attach = async (name: string, lease: string) => {
    const terminal = await c.host.get(Terminal, { lease }, c.ctx);
    return terminal.attach({ channel: name, nick: 'guest', sessionId: lease, cwd: h.cwd }, c.ctx);
  };
  const converting = gate('change', (r) => r.name === 'one');
  const pending = invite('one');
  await converting.entered();
  expect(await invite('two')).toEqual({ ok: false, error: 'capacity' });
  await expect(attach('three', 'full')).rejects.toThrow(/ready and idle|capacity/);
  converting.release(true);
  expect(await pending).toMatchObject({ ok: false });
  // Six shared workers. A terminal conversion reserves its solo primary, but no starting slot.
  const terminalSave = gate('change', (r) => r.name === 'three');
  const terminal = attach('three', 'converting');
  await terminalSave.entered();
  expect(await invite('two')).toEqual({ ok: false, error: 'capacity' });
  expect(await attach('one', 'fits')).toBe('one');
  terminalSave.release();
  expect(await terminal).toBe('three');
  expect(await invite('two')).toEqual({ ok: false, error: 'capacity' });
}, 35000);

test.runIf(process.env['TROUTLINE_TEST_TUI'] === '1')(
  'published terminal handles a prompt in native Pi before attach returns',
  async () => {
    const { c, h } = await board();
    const file = (p: string) => fileURLToPath(new URL(p, import.meta.url));
    const mux = (...args: string[]) =>
      execFileSync('tmux', ['-f', '/dev/null', '-S', join(h.root, 'tmux.sock'), ...args], {
        encoding: 'utf8',
        env: { ...process.env, TEST_CHORD_CLIENT: '1', TERM: 'xterm-256color', SHELL: '/bin/sh' },
      });
    const command = [
      process.execPath,
      file('../node_modules/@earendil-works/pi-coding-agent/dist/cli.js'),
      '--offline',
      '-e',
      file('../extensions/troutline/index.ts'),
      '--model',
      'board-proof/markers',
    ]
      .map((s) => "'" + s.replaceAll("'", "'\\''") + "'")
      .join(' ');
    mux(
      'new-session',
      '-d',
      '-s',
      'proof',
      '-x',
      '120',
      '-y',
      '40',
      '-c',
      h.cwd,
      'exec ' + command,
    );
    cleanup.push(() => {
      mux('kill-server');
    });
    const capture = () => mux('capture-pane', '-pt', 'proof', '-S', '-120');
    await waitFor(() => capture().includes('markers'), 'native TUI started', 10000);
    const notice = gate('append', (r) => r.text === 'Terminal attached to #desk');
    mux('send-keys', '-t', 'proof', '-l', '/troutline desk');
    mux('send-keys', '-t', 'proof', 'Enter');
    await notice.entered();
    const room = await waitFor(
      () => c.board.channels.value.find((r) => r.name === 'desk' && r.online),
      'advertised terminal',
    );
    expect(capture()).not.toContain('IRC #desk');
    const log = await c.transcript('desk');
    const sending = c.send({ channel: 'desk', view: room.controlView, text: 'SMOKE-P' });
    await waitFor(
      () => log.rows.value.some((r) => r.text === 'SMOKE-P'),
      'native Pi received prompt before attach returned',
    );
    expect(await sending).toMatchObject({ ok: true, disposition: 'submitted' });
    notice.release();
    await waitFor(
      () => capture().includes('IRC #desk') && capture().includes('Primary initial reply'),
      'attach finished and native reply rendered',
    );
    expect(log.rows.value.filter((r) => r.text === 'SMOKE-P')).toHaveLength(1);
  },
  20000,
);

test('failed bound startup stops its native PID but cannot stop a newer attempt at the same address', async () => {
  const { h, c, open, fence, solo } = await board();
  const pids = async () =>
    (await readFile(join(h.root, 'agents.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l).pid as number);
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw e;
    }
  };
  for (const replace of [false, true]) {
    const name = replace ? 'newer' : 'alone';
    const joinNotice = gate(
      'append',
      (r) => r.channel === name && r.presentation?.type === 'worker-join',
    );
    await open(name);
    await joinNotice.entered();
    const pid = (await pids()).at(-1)!;
    expect(alive(pid)).toBe(true);
    if (replace) {
      expect(await c.send({ ...fence(name), text: '/kill --nick ' + name })).toMatchObject({
        ok: true,
      });
      expect(await c.send({ channel: 'lobby', text: '/open ' + name })).toMatchObject({ ok: true });
      await waitFor(() => solo(name)?.online, 'replacement bound');
    }
    joinNotice.release(true);
    await waitFor(() => !alive(pid), 'failed native PID exited');
    if (replace) {
      expect((await pids()).at(-1)).not.toBe(pid);
      const log = await c.transcript(name);
      expect(await c.send({ ...fence(name), text: 'SMOKE-R' })).toMatchObject({ ok: true });
      await waitFor(
        () => log.rows.value.some((r) => r.text === 'Fresh review reply'),
        'newer PID still answers',
      );
    }
  }
}, 20000);
