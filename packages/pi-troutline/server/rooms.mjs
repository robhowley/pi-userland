/* global process, console, Buffer, setTimeout, clearTimeout, AbortController */
import { createHmac, randomUUID } from 'node:crypto';
import { basename, isAbsolute, join } from 'node:path';
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import {
  defineDocument,
  defineFacet,
  defineTable,
  constant,
  eq,
  forbidden,
  int,
  map,
  obj,
  query,
  str,
} from '@earendil-works/chord';
import { BACKGROUND_CONTEXT as ctx, withAbortSignal } from '@earendil-works/chord/context';
import { Http } from '@earendil-works/chord/http';
import {
  Agent,
  HostControl,
  Owned,
  Reports,
  RoomBoard,
  SavedRoom,
  StoredRooms,
  Terminal,
  Transcript,
} from './contracts.mjs';
import { addressPrompt, inviteNick, isPlainPrompt } from './routing.mjs';
import {
  BOARD_HELP,
  compactNick,
  exportArgs,
  formatTokens,
  joinDuration,
  kickTarget,
  noticePrompt,
  quotePrompt,
  resolveSlap,
  sanitizeChannel,
} from './commands.mjs';
import { sessionDeadline } from './session-deadline.mjs';
import { loadCwdSuggestions } from './cwd-suggestions.mjs';
import { parseControl, parseAttachedResult, sessionReadout } from './control-protocol.mjs';
import { CAPTION_BYTES, parseScreenshot, SCREENSHOT_BODY_LIMIT } from './screenshots.mjs';

const ok = { ok: true };
const fail = (error) => ({ ok: false, error });
const lobby = () => ({
  name: 'lobby',
  type: 'lobby',
  revision: 1,
  online: true,
  busy: false,
  status: 'idle',
  cwd: process.cwd(),
});
const Directory = defineDocument('troutline.directory', {
  schema: obj({ rooms: map(SavedRoom) }),
  version: 1,
  persist: true,
  initial: () => ({ rooms: { lobby: lobby() } }),
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 32,
});
const Lines = defineTable('troutline.lines', {
  version: 1,
  columns: { channel: str(), sequence: int(), value: str() },
  key: ['channel', 'sequence'],
});
// Reservations never appear in the transcript, including to older readers.
const LineReservations = defineTable('troutline.line-reservations', {
  version: 1,
  columns: { channel: str(), sequence: int() },
  key: ['channel'],
});
const byChannel = (channel) =>
  query(Lines)
    .where((r) => eq(r.channel, channel))
    .orderBy((r) => r.sequence, 'desc');
const owner = (p) => {
  if (p?.kind !== 'owner' && p?.kind !== 'server')
    throw forbidden('Only the board owner may operate a room.');
};
function workingDirectory(path) {
  if (!isAbsolute(path)) throw Error('Use an absolute working directory.');
  const cwd = realpathSync(path),
    s = statSync(cwd, { bigint: true });
  if (!s.isDirectory()) throw Error('Not a directory');
  return { cwd, cwdId: `${s.dev}:${s.ino}` };
}
function roomName(text) {
  const name = sanitizeChannel(text);
  if (
    !name ||
    !/^[a-z0-9_][\w-]{0,63}$/.test(name) ||
    Object.hasOwn(Object.prototype, name) ||
    name === 'lobby'
  )
    throw Error('Invalid channel name.');
  return name;
}
const makeMember = (nick) => ({ id: randomUUID(), nick });
export function roomService(dataDir, shutdown) {
  let app,
    store,
    changed,
    watch,
    converting = 0,
    draining = false;
  const cwds = loadCwdSuggestions();
  const active = new Map(),
    stopping = new Map(),
    reservedStarts = new Set(),
    terminals = new Map(),
    joiningOrClosing = new Set(),
    offlineTokens = new Map(),
    queueOutcomes = []; // Last 128 board holds across rooms. Never store prompt text or image bytes here.
  const publish = () => changed?.set(changed.value + 1);
  const roster = () => store.rooms.value;
  function locate(id) {
    for (const room of Object.values(roster())) {
      const member = room.members?.find((m) => m.id === id);
      if (member) return { room, member };
    }
    throw Error('Unknown member');
  }
  function token(id) {
    if (!offlineTokens.has(id)) offlineTokens.set(id, randomUUID());
    return offlineTokens.get(id);
  }
  function view(room, member) {
    if (member.attached) {
      const t = terminals.get(member.id);
      return {
        id: member.id,
        nick: member.nick,
        attached: true,
        status: t?.status ?? 'detached',
        busy: !!t?.busy,
        online: !!t,
        controls: !!t,
        sessionSettings: !!t,
        sessionCommands: false,
        reloadReady: false,
        controlView: t?.lease ?? null,
        generation: t?.sessionId ?? null,
        conversationId: t?.sessionId ?? null,
        targetToken: t?.lease ?? token(member.id),
        deferText: false,
        waiting: false,
        uiRevision: null,
        slashNames: [],
        readout: t?.readout ?? null,
        liveText: '',
        turnStart: null,
      };
    }
    const a = active.get(member.id),
      online = !!a?.ref && (a.bound || !!a.state?.waiting);
    return {
      id: member.id,
      nick: member.nick,
      status: a?.state?.status ?? (a ? 'starting...' : 'offline'),
      busy: a?.state?.busy ?? false,
      online,
      controls: online,
      sessionSettings: online,
      sessionCommands: online,
      reloadReady: online,
      controlView: online ? a.view : null,
      generation: member.sessionId ?? null,
      conversationId: member.sessionId ?? null,
      targetToken: a?.token ?? token(member.id),
      deferText: !!a,
      waiting: a?.state?.waiting ?? false,
      uiRevision: a?.state?.uiRevision ?? null,
      ...(a?.waitSeconds ? { newSessionWait: a.waitSeconds } : {}),
      slashNames: a?.state?.slashNames ?? [],
      readout: a?.state?.readout ?? null,
      liveText: a?.state?.liveText ?? '',
      turnStart: a?.turnStart ?? null,
      ...(a && !a.bound
        ? { startup: { id: a.incarnation, nick: member.nick, elapsedMs: Date.now() - a.startedAt } }
        : {}),
    };
  }
  function channels(rooms) {
    return Object.values(rooms).map((room) => {
      if (room.type === 'lobby') return room;
      if (room.type === 'attached') {
        const t = terminals.get('#' + room.name);
        return {
          ...room,
          status: t?.status ?? 'detached',
          busy: t?.busy ?? false,
          online: !!t,
          controls: !!t,
          sessionSettings: !!t,
          controlView: t?.lease ?? null,
          readout: t?.readout ?? null,
        };
      }
      const members = room.members.map((m) => view(room, m)),
        primary = members[0];
      const queues = room.members.flatMap((m) => {
        const a = active.get(m.id);
        return a?.admitting ? [a.admitting, ...a.queue] : (a?.queue ?? []);
      });
      const common = {
        name: room.name,
        type: 'owned',
        cwd: room.cwd,
        topic: room.topic,
        closed: room.closed,
        queueOutcomes: queueOutcomes.filter((x) => x.roomId === room.id).map((x) => x.result),
        queuedPromptIds: queues.map((q) => q.id),
        recallablePromptIds: queues.filter((q) => q.recallable && !q.recalling).map((q) => q.id),
      };
      return room.shared
        ? {
            ...common,
            members,
            roomId: room.id,
            revision: room.revision,
            defaultMemberId: primary.id,
            online: members.some((m) => m.online),
            busy: members.some((m) => m.busy),
            waiting: members.some((m) => m.waiting),
            status: room.closed ? 'closed' : members.some((m) => m.online) ? 'open' : 'offline',
          }
        : { ...common, ...primary };
    });
  }
  const save = (previous, room) =>
    store.change(
      {
        name: room.name,
        ...(previous ? { previous: previous.revision } : {}),
        room: { ...room, revision: (previous?.revision ?? 0) + 1 },
      },
      ctx,
    );
  const transcriptRow = (room, fields) => ({
    id: randomUUID(),
    ts: new Date().toISOString(),
    channel: room.name,
    ...(room.shared ? { roomId: room.id } : {}),
    ...fields,
  });
  const append = (room, fields) => store.append(transcriptRow(room, fields), ctx);
  const notice = (room, text, extra = {}) =>
    append(room, { kind: 'system', author: 'system', text, ...extra });
  function highlighted(room, before, nick, after = '') {
    return notice(room, before + nick + after, {
      presentation: { type: 'notice', start: before.length, end: before.length + nick.length },
    });
  }
  function checkDirectory(room) {
    const cwd = workingDirectory(room.cwd);
    if (
      cwd.cwd !== room.cwd ||
      room.members.some((m) => {
        const live = active.get(m.id);
        return live?.cwdId && live.cwdId !== cwd.cwdId;
      })
    )
      throw Error('The working directory or worker changed.');
    return cwd.cwdId;
  }
  function startData({ params: { id } }) {
    const { room, member } = locate(id),
      a = active.get(id);
    if (!a || room.closed) throw Error('The worker changed.');
    a.cwdId = checkDirectory(room);
    const sessions = join(realpathSync(dataDir), 'sessions'),
      directory = join(sessions, id);
    for (const path of [sessions, directory]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      if (realpathSync(path) !== path) throw Error('The session directory changed.');
    }
    return {
      incarnation: active.get(id).incarnation,
      cwd: room.cwd,
      directory,
      file: member.file ?? null,
      materialized: member.materialized ?? false,
      sessionId: member.sessionId ?? null,
    };
  }
  function finishHold(q, memberId, outcome) {
    queueOutcomes.push({ roomId: q.room.id, result: { id: q.id, memberId, outcome } });
    if (queueOutcomes.length > 128) queueOutcomes.shift();
  }
  function dropHeld(id, a) {
    let count = a.startupRequests.size;
    if (a.reservingImage && !a.reservingImage.cancelled) {
      a.reservingImage.cancelled = true;
      count++;
    }
    for (const q of a.queue.splice(0)) {
      if (q.recalling) continue; // The pending recall owns the receipt, not stop/clear.
      finishHold(q, id, 'dropped');
      count++;
    }
    a.startupRequests.clear();
    publish();
    return count;
  }
  function discard(id, a) {
    if (active.get(id) !== a) return;
    active.delete(id);
    offlineTokens.delete(id);
    for (const clock of a.calls) clock.abort();
    a.startup.abort();
    a.ref?.release();
    dropHeld(id, a);
  }
  async function stop(member) {
    const id = member.id;
    if (member.attached) {
      const t = terminals.get(id);
      if (t) {
        t.events.emit({ id: randomUUID(), action: 'detach', payload: null });
        dropTerminal(t);
      }
      return;
    }
    offlineTokens.delete(id); // Cancel any open-all that selected this offline slot.
    if (stopping.has(id)) return stopping.get(id).exit;
    const a = active.get(id);
    if (!a) return;
    discard(id, a);
    const exit = app.workers.get('agent').stop(Agent({ id }), ctx);
    stopping.set(id, { exit, shared: a.shared });
    try {
      await exit;
    } finally {
      stopping.delete(id);
    }
  }
  function capacity(launches, enrolling = false) {
    const cohort = [...active.values()].filter((a) => a.shared);
    return (
      cohort.length +
        [...stopping.values()].filter((a) => a.shared).length +
        converting +
        reservedStarts.size +
        launches +
        Number(enrolling) <=
        8 && cohort.filter((a) => !a.bound).length + reservedStarts.size + launches <= 2
    );
  }
  async function saveMembers(room, members) {
    if (!room.shared) converting++;
    try {
      await save(room, { ...room, shared: true, members });
      const id = room.members[0].id,
        primary = active.get(id) ?? stopping.get(id);
      if (primary) primary.shared = true;
    } finally {
      if (!room.shared) converting--;
    }
  }
  function wake(room, member) {
    const { id, nick } = member;
    if (member.attached) throw Error('A terminal must attach itself.');
    if (draining || stopping.has(id)) throw Error('closing');
    if (active.has(id)) return active.get(id).ready;
    reservedStarts.delete(id);
    if (room.shared && !capacity(1)) throw Error('capacity');
    const a = {
      shared: room.shared,
      incarnation: randomUUID(),
      view: randomUUID(),
      token: randomUUID(),
      queue: [],
      pendingTextRows: new Set(),
      drafts: new Map(),
      calls: new Set(),
      writing: 0,
      receipts: 0,
      lines: [],
      bound: false,
      startupRequests: new Set(),
      startup: new AbortController(),
      startedAt: Date.now(),
    };
    active.set(id, a);
    publish();
    a.ready = (async () => {
      try {
        await app.workers.get('agent').retry(Agent({ id }), ctx);
        if (active.get(id) !== a) throw Error('Worker was stopped');
        const start = withAbortSignal(a.startup.signal, ctx);
        a.requested = true;
        const ref = await app.host.get(Owned, { id }, start);
        if (active.get(id) !== a) {
          ref.release();
          throw Error('Worker was stopped');
        }
        a.ref = ref;
        publish();
        await ref.ready(start);
        if (active.get(id) !== a) throw Error('Worker was stopped');
        a.bound = true;
        publish();
        void flush(id, a).catch(console.error);
        const startupMs = Date.now() - a.startedAt;
        await notice(
          room,
          `${nick} [pi@${basename(room.cwd)}] has joined #${room.name}${joinDuration(startupMs)}`,
          {
            presentation: {
              type: 'worker-join',
              nick,
              directory: basename(room.cwd),
              cwd: room.cwd,
              startupMs,
            },
          },
        );
        return a;
      } catch (error) {
        if (active.get(id) === a) {
          await stop(member);
          await notice(room, `${nick} failed to start. Nothing was replayed.`);
        }
        throw error;
      }
    })();
    return a.ready;
  }
  async function open(raw, cwd, requireFresh = false, wait = true, by = 'rob') {
    if (draining) throw Error('closing');
    if (requireFresh && raw !== undefined && !/^#?[a-z0-9][a-z0-9_-]{0,63}$/i.test(raw))
      throw Error(
        'Use 1 to 64 letters, digits, underscores or hyphens, starting with a letter or digit.',
      );
    const base = sanitizeChannel(raw ?? basename(cwd)).slice(0, 64);
    let name = base;
    if (raw === undefined) {
      for (let i = 2; roster()[name] || name === 'lobby' || name in Object.prototype; i++) {
        const suffix = '-' + i;
        name = base.slice(0, 64 - suffix.length) + suffix;
      }
    }
    name = roomName(name);
    let room = roster()[name];
    if (room && (requireFresh || room.type !== 'owned'))
      throw Error('Channel name already in use.');
    if (!room) {
      room = {
        id: randomUUID(),
        name,
        type: 'owned',
        topic: '',
        closed: false,
        shared: false,
        ...workingDirectory(cwd),
        members: [makeMember(name)],
      };
      await save(null, room);
      await highlighted(roster().lobby, '', '#' + name, ' opened by ' + by).catch(console.error);
    } else if (room.closed) {
      await save(room, { ...room, closed: false });
      await highlighted(roster().lobby, '', '#' + name, ' opened by ' + by);
    }
    room = roster()[name];
    const ready = wake(room, room.members[0]);
    if (wait) await ready;
    else void ready.catch(() => {});
    return room;
  }
  function checked(room, member, fields) {
    if (!member || stopping.has(member.id)) return false;
    const v = view(room, member);
    return (
      (!room.shared
        ? !fields.roomId &&
          (fields.targetToken === undefined || fields.targetToken === v.targetToken)
        : fields.roomId === room.id &&
          fields.memberId === member.id &&
          fields.targetToken === v.targetToken) &&
      (fields.generation ?? null) === v.generation &&
      (fields.view ?? null) === v.controlView
    );
  }
  async function flush(id, a) {
    if (
      a.writing ||
      a.admitting ||
      a.action ||
      a.clearing ||
      !a.bound ||
      !a.state ||
      a.state.busy ||
      a.state.waiting ||
      a.startupRequests.size ||
      !a.queue.length ||
      a.queue[0].recalling ||
      active.get(id) !== a
    )
      return;
    const q = a.queue.shift();
    q.recallable = false;
    a.admitting = q;
    a.receipts++;
    publish();
    let outcome;
    try {
      // A new worker may not have announced its first conversation when text was held.
      if (q.cold) q.sessionId ??= a.state.sessionId;
      await deliver(id, a, q);
      outcome = 'handed-off';
    } catch (error) {
      outcome = error.message === 'cancelled' ? 'dropped' : error.notSent ? 'failed' : 'unknown';
      if (outcome !== 'dropped' && active.get(id) === a) {
        const { room, member } = locate(id);
        await notice(
          room,
          `${member.nick}: ${error.imageMarker ? 'Pi accepted the image, but the board could not record its marker.' : outcome === 'failed' ? 'Queued prompt was not accepted as submitted.' : 'Queued prompt not confirmed.'} Nothing was replayed.`,
        );
      }
    } finally {
      finishHold(q, id, outcome);
      a.admitting = undefined;
      publish();
      await releaseReceipt(a);
      void flush(id, a).catch(console.error);
    }
  }
  async function releaseReceipt(a) {
    if (--a.receipts === 0) for (const line of a.lines.splice(0)) await store.append(line, ctx);
  }
  async function withReceipts(entries, submit) {
    for (const { a } of entries) a.receipts++;
    const result = await submit().catch(() => fail('unknown'));
    for (const { a, textRow } of entries) {
      if (textRow) {
        a.pendingTextRows.delete(textRow.promise);
        textRow.resolve();
      }
    }
    const releases = await Promise.allSettled(entries.map(({ a }) => releaseReceipt(a)));
    return result.ok && releases.some((r) => r.status === 'rejected') ? fail('unknown') : result;
  }
  async function invoke(id, a, action, method, timeout) {
    const clock = sessionDeadline(action, {
      timeout,
      onWait: (seconds) => {
        a.waitSeconds = seconds;
        publish();
      },
    });
    a.calls.add(clock);
    clock.update(!!a.state?.waiting);
    try {
      return await method(withAbortSignal(clock.signal, ctx));
    } catch (error) {
      if (!clock.signal.aborted) throw error;
      if (
        clock.signal.reason === 'timeout' &&
        active.get(id) === a &&
        !['copy', 'status', 'export'].includes(action)
      )
        void stop({ id }).catch(console.error);
      return fail(clock.signal.reason);
    } finally {
      a.calls.delete(clock);
      clock.close();
    }
  }
  async function deliver(id, a, q) {
    a.writing++;
    if (q.image) a.imageWriting = true;
    try {
      let imageRow;
      if (q.imageRow) {
        a.reservingImage = q;
        try {
          imageRow = await q.imageRow;
          while (a.clearing && !q.cancelled) await a.clearing.promise;
        } finally {
          a.reservingImage = undefined;
        }
        if (q.cancelled) throw Object.assign(Error('cancelled'), { notSent: true });
      }
      const current = q.room && roster()[q.room.name];
      if (
        active.get(id) !== a ||
        q.sessionId !== a.state?.sessionId ||
        (q.room &&
          (current?.closed ||
            current?.id !== q.room.id ||
            current.shared !== q.room.shared ||
            a.token !== q.token ||
            !current.members.some((m) => m.id === id && m.sessionId === q.sessionId)))
      )
        throw Object.assign(Error('stale'), { notSent: true });
      q.dispatched = true;
      const reply = await invoke(
        id,
        a,
        'prompt',
        (context) =>
          a.ref.prompt(
            {
              text: q.text,
              mode: q.mode,
              sessionId: q.sessionId,
              pendingLimit: a.shared ? 4 : 32,
              ...(q.image ? { image: q.image, imageModel: q.imageModel } : {}),
            },
            context,
          ),
        q.cold || (a.shared && q.ordinary) ? 30000 : undefined,
      );
      if (!reply.ok)
        throw Object.assign(Error(reply.error), {
          notSent: !['timeout', 'disconnected', 'unknown', 'unverified'].includes(reply.error),
        });
      if (!imageRow) return reply;
      if (reply.disposition !== 'started') throw Error('unverified');
      try {
        const row = await store.commitImage(
          {
            row: imageRow,
            roomId: q.room.id,
            memberId: id,
            targetToken: q.token,
          },
          ctx,
        );
        return { ...reply, row };
      } catch {
        throw Object.assign(Error('unknown'), { imageMarker: true });
      }
    } finally {
      a.writing--;
      if (q.image) a.imageWriting = false;
      void flush(id, a).catch(console.error);
    }
  }
  async function dispatch(
    room,
    targets,
    text,
    body,
    { mode = 'prompt', multiple = false, ordinary = false, image, notice: all = false } = {},
  ) {
    if (
      (!image && !text.trim()) ||
      Buffer.byteLength(text) > 32768 ||
      (text && !isPlainPrompt(text) && !text.startsWith('/'))
    )
      return fail('invalid');
    if (targets.some((m) => !m)) return fail('no-such-nick');
    if (image && (multiple || targets.length !== 1)) return fail('image-recipient-list');
    if (body.quoteConversation && targets.some((m) => !active.get(m.id)?.bound))
      return fail('offline');
    if (image) {
      const member = targets[0],
        a = active.get(member.id);
      if (!member.sessionId || !a?.ref || a.state?.sessionId !== member.sessionId)
        return fail('offline');
      if (
        [...active.values()].reduce(
          (n, a) => n + Number(!!a.imageWriting) + a.queue.filter((q) => q.image).length,
          0,
        ) >= 2
      )
        return fail('capacity');
    }
    // Before binding, two solo workers may both have a null view and generation.
    if (
      ordinary &&
      !room.shared &&
      !active.get(targets[0].id)?.bound &&
      body.targetToken !== view(room, targets[0]).targetToken
    )
      return fail('stale');
    const blocked = targets.flatMap((m) => {
      const a = active.get(m.id);
      const error = m.attached
        ? terminals.has(m.id)
          ? null
          : 'offline'
        : stopping.has(m.id)
          ? 'closing'
          : a?.clearing || (ordinary && a?.action && !['model', 'compact'].includes(a.action))
            ? 'pending'
            : image && (!a?.state?.images || !a.state.readout)
              ? 'image-unsupported'
              : a?.state?.waiting
                ? 'needs-reply'
                : a &&
                    (a.queue.length + a.startupRequests.size >= 4 ||
                      a.writing + (a.state?.busy ? a.state.pending : 0) >= (room.shared ? 4 : 32))
                  ? 'capacity'
                  : null;
      return error ? [{ nick: m.nick, error }] : [];
    });
    if (blocked.length) return { ...fail(blocked[0].error), blocked };
    const offline = targets.filter((m) => !m.attached && !active.has(m.id));
    if (room.shared && offline.length && !capacity(offline.length))
      return {
        ...fail('admission'),
        blocked: offline.map((m) => ({ nick: m.nick, error: 'capacity' })),
      };
    const rowId = randomUUID(),
      entries = targets.map((m) => {
        if (m.attached) {
          const a = terminals.get(m.id);
          return { m, a, sessionId: a.sessionId };
        }
        const ready = wake(room, m),
          a = active.get(m.id);
        const earlierImage = a.imageReservation;
        const textRow = ordinary && !image ? Promise.withResolvers() : undefined;
        if (textRow) a.pendingTextRows.add(textRow.promise);
        return { m, ready, a, earlierImage, textRow, sessionId: a.state?.sessionId ?? m.sessionId };
      });
    return withReceipts(entries, async () => {
      const outcomes = await Promise.all(
        entries.map(async (entry) => {
          const { m, ready, a } = entry;
          if (m.attached) {
            const follow = mode === 'followUp',
              result = await terminalRequest(
                a,
                follow ? 'followup' : 'prompt',
                follow ? { action: 'followUp', text } : text,
              );
            return {
              memberId: m.id,
              nick: m.nick,
              outcome: result.ok
                ? 'submitted'
                : ['unknown', 'disconnected', 'timeout'].includes(result.error)
                  ? 'unknown'
                  : 'not sent',
              ...(result.ok ? { disposition: 'submitted' } : { error: result.error }),
            };
          }
          const starting = !a.bound;
          // A starting worker's earlier holds must drain before a later native prompt.
          const waitForBinding = starting && !ordinary && !(mode === 'prompt' && a.queue.length);
          try {
            if (waitForBinding) {
              a.startupRequests.add(rowId);
              await ready;
            } else if (starting) void ready.catch(() => {});
            entry.sessionId ??= a.state?.sessionId;
            const q = {
              id: rowId,
              room,
              token: a.token,
              ordinary,
              sessionId: entry.sessionId,
              ...(image
                ? {
                    imageModel: {
                      provider: a.state.readout.provider,
                      modelId: a.state.readout.modelId,
                    },
                  }
                : {}),
              cold: starting,
              text,
              image,
              mode,
              recallable:
                !!entry.sessionId &&
                !image &&
                !multiple &&
                mode === 'prompt' &&
                !body.quoteConversation &&
                isPlainPrompt(text),
              author: body.author?.trim() || 'rob',
            };
            if (
              (waitForBinding && !a.startupRequests.delete(rowId)) ||
              active.get(m.id) !== a ||
              (a.state && a.state.sessionId !== entry.sessionId)
            )
              return { memberId: m.id, nick: m.nick, outcome: 'not sent', error: 'stale' };
            const hold =
              !a.bound ||
              (mode === 'followUp' && room.shared && a.state.status === 'compacting') ||
              (mode === 'prompt' &&
                (a.imageWriting ||
                  ['model', 'compact'].includes(a.action) ||
                  a.state?.status === 'compacting' ||
                  (!waitForBinding && a.queue.length) ||
                  a.admitting ||
                  (image && (a.writing || a.state.busy))));
            if (hold && a.queue.length >= 4)
              return { memberId: m.id, nick: m.nick, outcome: 'not sent', error: 'capacity' };
            let reserveBeforeReceipt = false;
            if (image) {
              const row = transcriptRow(room, fields([]));
              const earlier = [...a.pendingTextRows];
              if (entry.earlierImage) earlier.push(entry.earlierImage);
              // Earlier ordinary text writes its real receipt row first. Later holds
              // then wait for this reservation, not for the image's native turn.
              const reserve = () => store.reserveLine(room.name, ctx);
              reserveBeforeReceipt = !earlier.length;
              q.imageRow = (
                reserveBeforeReceipt ? reserve() : Promise.all(earlier).then(reserve)
              ).then(
                (roomSequence) => ({ ...row, roomSequence }),
                () => {
                  throw Object.assign(Error('failed'), { notSent: true });
                },
              );
              const reserved = q.imageRow
                .catch(() => {})
                .then(() => {
                  if (a.imageReservation === reserved) a.imageReservation = undefined;
                });
              a.imageReservation = reserved;
            }
            if (hold) {
              a.queue.push(q);
              publish();
              try {
                if (reserveBeforeReceipt) await q.imageRow;
              } catch (error) {
                const i = a.queue.indexOf(q);
                if (i !== -1) a.queue.splice(i, 1);
                publish();
                void flush(m.id, a).catch(console.error);
                throw error;
              }
              return { memberId: m.id, nick: m.nick, outcome: 'held', disposition: 'queued' };
            }
            const reply = await deliver(m.id, a, q);
            return {
              memberId: m.id,
              nick: m.nick,
              outcome: 'accepted',
              disposition: reply.disposition,
              ...(image ? { row: reply.row } : {}),
            };
          } catch (e) {
            return {
              memberId: m.id,
              nick: m.nick,
              outcome: e.notSent ? 'not sent' : 'unknown',
              error: e.notSent ? e.message : 'unknown',
            };
          }
        }),
      );
      if (!multiple && outcomes[0].error) return fail(outcomes[0].error);
      const result = outcomes[0];
      if (!image && mode === 'prompt') {
        for (const { earlierImage } of entries) if (earlierImage) await earlierImage;
      }
      const row = image ? result.row : await append(room, fields(outcomes));
      return {
        ok: true,
        ...(row ? { row } : {}),
        messageId: rowId,
        disposition: result.disposition ?? 'unknown',
        promptAccepted: outcomes.every((o) => o.outcome === 'accepted'),
      };
    });
    function fields(outcomes) {
      const first = targets[0];
      return {
        id: rowId,
        kind: 'chat',
        assistant: false,
        author: body.author?.trim() || 'rob',
        text: image ? (text + '\n[image attached]').trim() : text,
        ...(body.submissionId ? { submissionId: body.submissionId } : {}),
        ...(image
          ? { presentation: 'screenshot' }
          : all
            ? { presentation: 'channel-notice' }
            : outcomes[0].outcome === 'held' && !multiple
              ? { presentation: 'board-held' }
              : {}),
        ...(multiple
          ? { recipients: outcomes }
          : {
              generation: entries[0].sessionId ?? null,
              ...(room.shared ? { targetMemberId: first.id, nickAtWrite: first.nick } : {}),
            }),
      };
    }
  }
  async function send(body) {
    if (draining) return fail('closing');
    let room = roster()[body.channel];
    if (body.image) {
      if (!room || room.type !== 'owned' || room.closed) return fail('stale');
      if (Buffer.byteLength(body.text) > CAPTION_BYTES || !parseScreenshot(body.image))
        return fail('image-invalid');
      if (body.text.trim() && !isPlainPrompt(body.text)) return fail('image-command');
    }
    if (!room || Buffer.byteLength(body.text) > 65536) return fail('invalid');
    const text = body.text.trim(),
      author = body.author?.trim() || 'rob';
    const [word, ...args] = text.split(/\s+/),
      cmd = word.toLowerCase(),
      argument = text.slice(word.length).trim();
    if (cmd === '/open' && args[0] !== '--nick') {
      const match = /^([^\s]+)(?:\s+--cwd\s+(?:"([^"]+)"|(\S+)))?(?:\s+([\s\S]+))?$/.exec(argument);
      if (!match || (match[4] && !isPlainPrompt(match[4])))
        return fail('Usage: /open <channel> [--cwd "/absolute/path"] [prompt]');
      const [, name, quoted, cwd, prompt] = match;
      const dest = roster()[roomName(name)];
      if (dest?.shared) {
        if (quoted || cwd || dest.id !== body.roomId || dest.revision !== body.revision)
          return fail('stale');
        if (dest.closed) {
          await save(dest, { ...dest, closed: false });
          for (const m of dest.members) offlineTokens.delete(m.id);
        }
        const opened = { ...ok, switchTo: dest.name };
        if (!prompt) return opened;
        // Use exactly the submitted destination fences, including named/list recipients.
        const result = dest.closed
          ? fail('stale')
          : await send({
              ...body,
              channel: dest.name,
              text: prompt,
              author,
              quoteConversation: undefined,
            }).catch(() => fail('unknown'));
        return { ...opened, prompt: result };
      }
      if (
        room.shared &&
        (room.closed || room.id !== body.roomId || room.revision !== body.revision)
      )
        return fail('stale');
      const opened = await open(name, quoted || cwd || room.cwd, !!(quoted || cwd), false, author);
      const result = { ...ok, switchTo: opened.name };
      if (!prompt) return result;
      if (opened.shared) return { ...result, prompt: fail('stale') };
      const primary = opened.members[0];
      return {
        ...result,
        prompt: await dispatch(
          opened,
          [primary],
          prompt,
          {
            author,
            submissionId: body.submissionId,
            targetToken: view(opened, primary).targetToken,
          },
          { ordinary: true },
        ).catch(() => fail('unknown')),
      };
    }
    if (cmd === '/help') {
      await notice(room, BOARD_HELP, { presentation: 'command-reference' });
      return ok;
    }
    if (cmd === '/kick') {
      const k = kickTarget(
        text,
        room.name,
        (n) => channels(roster()).find((c) => c.name === n),
        sanitizeChannel,
      );
      if (k.error) return fail(k.error);
      room = roster()[k.room.name];
      const member = room.members.find((m) => m.id === k.member.id);
      if (!checked(room, member, body) || body.revision !== room.revision) return fail('stale');
      if (room.closed) return fail('stale');
      await save(room, { ...room, members: room.members.filter((m) => m.id !== member.id) });
      await stop(member);
      const lead = `[TL] ${member.nick} was kicked off `,
        brackets = [lead.length, lead.length + room.name.length + 2];
      let message = lead + `[#${room.name}] by ${author}`;
      if (k.reason) {
        brackets.push(message.length + 1, message.length + k.reason.length + 2);
        message += ` [${k.reason}]`;
      }
      await notice(room, message, { author, presentation: { type: 'kick', brackets } });
      return ok;
    }
    if (room.shared && (room.id !== body.roomId || room.closed)) return fail('stale');
    if (cmd === '/topic') {
      if (!argument) return ok;
      if (room.shared && body.revision !== room.revision) return fail('stale');
      await save(room, { ...room, topic: argument });
      await highlighted(
        room,
        '',
        author,
        ` has changed the topic on channel #${room.name} to: ${argument}`,
      );
      return ok;
    }
    if (cmd === '/slap' && !args.length) return fail('Usage: /slap <agent> (one target).');
    if (['/kill', '/slap'].includes(cmd) && !room.shared && args.length) {
      if (cmd === '/slap') {
        const slap = resolveSlap(text, channels(roster()));
        if (slap.error) return fail(slap.error);
        room = roster()[slap.target.name];
        if (room.shared) return fail('Use /stop <nick> in the shared room.');
      } else if (args[0] !== '--nick') {
        room = roster()[sanitizeChannel(args[0])];
        if (!room || room.shared) return fail('stale');
      }
    }
    if (room.type === 'lobby') return fail('Use /open to start a worker.');
    if (room.type === 'attached') return terminalSend(room, cmd, argument, body);
    if (!room.shared && room.closed) return fail('offline');
    const primary = room.members[0],
      get = (nick) => room.members.find((m) => m.nick === nick?.toLowerCase());
    if (
      cmd === '/notice' ||
      (!cmd.startsWith('/') && !body.quoteConversation) ||
      cmd === '/followup' ||
      body.quoteConversation
    ) {
      let route = body.quoteConversation
        ? {
            nick: room.members.find((m) => m.id === body.memberId)?.nick ?? primary.nick,
            payload: quotePrompt(body.text),
          }
        : cmd === '/notice'
          ? noticePrompt(text)
          : room.shared
            ? addressPrompt(
                cmd === '/followup' ? argument : body.text,
                primary.nick,
                cmd !== '/followup',
              )
            : {
                nick: primary.nick,
                payload: cmd === '/followup' ? argument : body.image ? text : body.text,
              };
      if (route.error || (!isPlainPrompt(route.payload) && !(body.image && route.payload === '')))
        return fail(route.error ?? 'invalid');
      if (cmd === '/notice' && !room.shared) return fail('Use /notice in a shared room.');
      const multiple = cmd === '/notice' || !!route.nicks,
        nicks = cmd === '/notice' ? room.members.map((m) => m.nick) : (route.nicks ?? [route.nick]);
      const targets = nicks.map(get);
      if (
        multiple &&
        (!Array.isArray(body.recipients) ||
          body.recipients.length !== targets.length ||
          (cmd === '/notice' && room.revision !== body.revision))
      )
        return fail('stale');
      if (
        targets.some(
          (m, i) => !checked(room, m, multiple ? { roomId: room.id, ...body.recipients[i] } : body),
        )
      )
        return fail('stale');
      if (body.quoteConversation && body.quoteConversation !== targets[0].sessionId)
        return fail('stale');
      if (cmd === '/followup' && !view(room, targets[0]).busy) return fail('idle');
      return dispatch(room, targets, route.payload, body, {
        multiple,
        ordinary: !multiple && cmd !== '/followup' && !body.quoteConversation,
        notice: cmd === '/notice',
        mode: cmd === '/followup' ? 'followUp' : 'prompt',
        image: body.image,
      });
    }
    if (cmd === '/invite') {
      const nick = inviteNick(argument),
        a = active.get(primary.id);
      if (room.shared ? room.revision !== body.revision : !checked(room, primary, body))
        return fail('stale');
      if (!nick || get(nick) || room.members.length >= 4)
        return fail('Cannot invite this member now.');
      if (
        !room.shared &&
        (!a?.bound || a.writing || a.queue.length || a.state.busy || a.state.waiting)
      )
        return fail('busy');
      if (!capacity(1, !room.shared)) return fail('capacity');
      const invited = makeMember(nick);
      reservedStarts.add(invited.id);
      let committed = false;
      try {
        await saveMembers(room, [...room.members, invited]);
        committed = true;
        const current = roster()[room.name];
        await highlighted(current, '', nick, ' invited.');
        await wake(current, invited);
        return ok;
      } catch (error) {
        if (!committed) throw error;
        return {
          ...fail(nick + ' is a member but could not start. Use /open --nick ' + nick + '.'),
          inviteCommitted: true,
        };
      } finally {
        reservedStarts.delete(invited.id);
      }
    }
    if (cmd === '/kill' && room.shared && args[0] !== '--nick') {
      if (
        !body.confirm ||
        body.revision !== room.revision ||
        joiningOrClosing.has(room.name) ||
        room.members.some((m) => active.has(m.id) || stopping.has(m.id) || terminals.has(m.id))
      )
        return fail('Stop each member and confirm close in this room.');
      joiningOrClosing.add(room.name);
      try {
        await save(room, { ...room, closed: true });
      } finally {
        joiningOrClosing.delete(room.name);
      }
      return { ...ok, switchTo: 'lobby' };
    }
    if (cmd === '/open' && args.join(' ') === '--nick *') {
      if (room.revision !== body.revision) return fail('stale');
      const slots = room.members
        .filter((m) => !m.attached)
        .map((m) => [m, view(room, m).targetToken]);
      for (const [member, selected] of slots) {
        if (roster()[room.name].revision !== room.revision) return fail('stale');
        if (view(room, member).targetToken === selected) await wake(room, member);
      }
      return ok;
    }
    const exporting = cmd === '/export' ? exportArgs(text, room.shared) : null;
    if (exporting?.error) return fail(exporting.error);
    if (cmd === '/compact' && compactNick(text) === undefined)
      return fail('Usage: /compact [--nick <nick>].');
    const namedCommand = [
      '/part',
      '/whois',
      '/session',
      '/stop',
      '/abort',
      '/slap',
      '/clearqueue',
      '/new',
      '/resume',
      '/reload',
      '/copy',
      '/clone',
      '/fork',
    ].includes(cmd);
    if (
      room.shared &&
      namedCommand &&
      (args.length > 1 ||
        (args.length && !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(args[0])) ||
        (!args.length && ['/part', '/slap', '/whois'].includes(cmd)))
    )
      return fail('Use an exact local nick.');
    const nick =
      cmd === '/compact'
        ? compactNick(text)
        : exporting
          ? exporting.nick
          : namedCommand
            ? args[0]?.replace(/^[@#]/, '')
            : args[0] === '--nick'
              ? args[1]
              : undefined;
    const member = room.shared && nick ? get(nick) : primary;
    if (!checked(room, member, body)) return fail('stale');
    const a = active.get(member.id);
    if (cmd === '/open') {
      await wake(room, member);
      return ok;
    }
    if (a && !a.bound && (cmd === '/abort' || cmd === '/stop')) {
      const boardDropped = dropHeld(member.id, a);
      const result =
        a.ref && a.state?.waiting
          ? await a.ref.control({ sessionId: a.state.sessionId, action: 'stop', argument: '' }, ctx)
          : { ok: true, retained: 0 };
      return { ...result, boardDropped, alreadyDispatched: 0 };
    }
    if (a && !a.bound && cmd === '/clearqueue')
      return {
        ok: true,
        boardDropped: dropHeld(member.id, a),
        alreadyDispatched: 0,
        steering: 0,
        followUp: 0,
      };
    if (cmd === '/part') {
      if (
        member.id === primary.id ||
        a ||
        terminals.has(member.id) ||
        room.revision !== body.revision
      )
        return fail('Only an offline guest can part.');
      await save(room, { ...room, members: room.members.filter((m) => m.id !== member.id) });
      await highlighted(room, '', member.nick, ' left the channel.');
      return ok;
    }
    if (cmd === '/kill') {
      if (room.shared && room.revision !== body.revision) return fail('stale');
      if (args[0] === '--nick') {
        await stop(member);
        return ok;
      }
      await stop(primary);
      await save(room, { ...room, closed: true });
      await highlighted(roster().lobby, '', '#' + room.name, ' closed by ' + author);
      return { ...ok, switchTo: 'lobby' };
    }
    if (member.attached) {
      const t = terminals.get(member.id);
      if (cmd === '/whois')
        return whois(
          { ...room, cwd: t?.cwd },
          member.nick,
          'terminal',
          view(room, member),
          t?.sessionId,
        );
      if (!t) return fail('offline');
      return terminalSend(room, cmd, cmd === '/session' ? '' : argument, body, t);
    }
    if (cmd === '/whois') {
      if (nick?.toLowerCase() !== member.nick) return fail('no-such-nick');
      const v = view(room, member),
        statuses =
          a?.ref && a.state
            ? (await a.ref.dialog({ revision: a.state.uiRevision }, ctx)).statuses
            : [];
      if (!checked(room, member, body)) return fail('stale');
      return whois(
        room,
        member.nick,
        room.shared ? (member.id === primary.id ? 'primary' : 'guest') : 'worker',
        v,
        member.sessionId,
        statuses,
      );
    }
    if (!a?.ref || !a.state) return fail('offline');
    if (a.state.slashNames.includes(word.slice(1))) {
      if (text.length > 8192 || text.includes('!{') || /[\r\n\u2028\u2029]/.test(text))
        return fail('slash-usage');
      if (!a.bound || a.action || a.state.status === 'compacting') return fail('busy');
      // Pi splits slash commands on an ASCII space. Preserve the rest of the arguments.
      return deliver(member.id, a, {
        text: text.replace(/^(\S+)\s/, '$1 '),
        sessionId: a.state.sessionId,
        mode: 'prompt',
      });
    }
    const action = { '/abort': 'stop', '/slap': 'stop', '/session': 'status' }[cmd] ?? cmd.slice(1);
    const queueControl = action === 'stop' || action === 'clearqueue';
    if (queueControl && a.clearing) return fail('pending');
    const alreadyDispatched = Number(!!a.admitting?.dispatched);
    let boardDropped = 0;
    if (action === 'stop') {
      if (!a.state.busy && !a.state.waiting && !a.queue.length && !a.writing && !a.action)
        return fail(cmd === '/slap' && !room.shared ? '#' + room.name + ' is idle.' : 'idle');
      for (const call of a.calls) call.silence();
      boardDropped = dropHeld(member.id, a);
    }
    const exclusive = !['stop', 'clearqueue', 'status'].includes(action);
    if (exclusive && a.action) return fail('pending');
    if (exclusive && (a.queue.length || a.admitting || a.writing)) return fail('busy');
    const scopedArgument = ['resume', 'fork', 'new', 'clone', 'copy', 'reload', 'status'].includes(
      action,
    )
      ? ''
      : argument;
    if (exclusive) a.action = action;
    if (queueControl) a.clearing = Promise.withResolvers();
    try {
      const result = await invoke(member.id, a, action, (context) =>
        a.ref.control(
          {
            sessionId: a.state.sessionId,
            action,
            argument: exporting ? exporting.format : scopedArgument,
            ...(body.choice ? { choice: body.choice } : {}),
          },
          context,
        ),
      );
      if (queueControl) {
        if (action === 'clearqueue' && result.ok) boardDropped = dropHeld(member.id, a);
        return { ...result, boardDropped, alreadyDispatched };
      }
      if (result.ok && result.generation) {
        const transition = {
          new: 'started a fresh conversation.',
          resume: 'resumed a saved conversation.',
          fork: 'forked the conversation.',
          clone: 'cloned the active branch.',
        }[action];
        await notice(room, `${member.nick} ${transition}`, {
          generation: result.generation,
          ...(room.shared ? { targetMemberId: member.id, nickAtWrite: member.nick } : {}),
        });
      }
      return action === 'status' && result.ok
        ? { ok: true, sessionStatus: { ...result, nick: member.nick, state: a.state.status } }
        : result;
    } finally {
      if (exclusive) a.action = undefined;
      if (queueControl) {
        a.clearing.resolve();
        a.clearing = undefined;
      }
      void flush(member.id, a).catch(console.error);
    }
  }
  function target(body) {
    const room = roster()[body.channel],
      member = room?.members?.find((m) => m.id === (body.memberId ?? room.members[0].id));
    if (!member || !checked(room, member, body)) return {};
    return { room, member, a: active.get(member.id) };
  }
  async function queueDraft(body) {
    const { a, room, member } = target(body);
    if (!a?.ref || a.state?.sessionId !== body.conversationId) return fail('stale');
    const current = () => target(body).a === a && a.state?.sessionId === body.conversationId;
    for (const [id, draft] of a.drafts) if (draft.expires <= Date.now()) a.drafts.delete(id);
    if (body.action === 'recall') {
      const q = a.queue.find((q) => q.id === body.id && q.recallable && !q.recalling);
      if (!q) return fail('not-held');
      if (a.drafts.size >= 4) return fail('capacity');
      const draftId = randomUUID();
      q.recalling = true;
      a.drafts.set(draftId, { author: q.author, expires: Date.now() + 30 * 60_000 });
      try {
        await notice(
          room,
          'Queued message for ' +
            (room.shared ? '@' + member.nick : '#' + room.name) +
            ' recalled before delivery.',
          { generation: q.sessionId, presentation: { type: 'queue-recall', rowId: q.id } },
        );
        const index = a.queue.indexOf(q);
        if (index >= 0) a.queue.splice(index, 1);
        return { ok: true, draftId, text: q.text };
      } catch (error) {
        a.drafts.delete(draftId);
        if (!a.queue.includes(q)) finishHold(q, member.id, 'dropped');
        throw error;
      } finally {
        q.recalling = false;
        publish();
        void flush(member.id, a).catch(console.error);
      }
    }
    if (body.action === 'discard') {
      a.drafts.delete(body.id);
      return ok;
    }
    const draft = a.drafts.get(body.id);
    if (!draft) return fail('stale');
    const text = body.text?.trim();
    if (!text || !isPlainPrompt(text) || Buffer.byteLength(text) > 32768) return fail('invalid');
    a.drafts.delete(body.id);
    try {
      const result = await dispatch(
        room,
        [member],
        text,
        { ...body, author: draft.author },
        { ordinary: true },
      );
      if (!result.ok && !['unknown', 'timeout', 'disconnected'].includes(result.error) && current())
        a.drafts.set(body.id, draft);
      return result;
    } catch {
      return fail('unknown');
    }
  }
  function whois(room, nick, role, v, sessionId, statuses = []) {
    const field = (s) =>
        typeof s === 'string' && s ? s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�') : 'unavailable',
      r = v.readout,
      c = r?.contextUsage;
    return {
      ...ok,
      whois: [
        `WHOIS ${field(nick)} (${role} in #${field(room.name)})`,
        `| Session : ${field(v.online && sessionId)}`,
        `| Cwd     : ${field(v.online && room.cwd)}`,
        `| State   : ${v.waiting ? 'waiting for reply' : v.busy && v.status !== 'compacting' ? 'busy' : v.status}`,
        `| Model   : ${field(r && r.provider + '/' + r.modelId + ' (thinking: ' + r.level + ')')}`,
        `| Context : ${c ? (c.percent === null ? 'unknown' : c.percent.toFixed(1) + '%') + ' / ' + formatTokens(c.contextWindow) + ' token window (last reported)' : 'unavailable'}`,
        ...statuses.map((x) => '| Status  : ' + field(x)),
      ].join('\n'),
    };
  }
  function dropTerminal(t) {
    if (terminals.get(t.key) !== t) return;
    terminals.delete(t.key);
    offlineTokens.delete(t.memberId);
    // Pending requests were emitted; losing the lease does not prove they were not delivered.
    for (const p of t.pending.values()) p.resolve(fail('unknown'));
    t.pending.clear();
    publish();
  }
  async function terminalSend(room, cmd, argument, body, t = terminals.get('#' + room.name)) {
    if (body.view !== (t?.lease ?? null)) return fail('stale');
    if (cmd === '/whois')
      return argument.toLowerCase() === room.name
        ? whois(room, room.name, 'terminal', { ...t, online: !!t, status: t?.status ?? 'detached' })
        : fail('no-such-nick');
    if (cmd === '/kill') {
      if (t) {
        t.events.emit({ id: randomUUID(), action: 'detach', payload: null });
        dropTerminal(t);
      }
      await save(room, { ...room, closed: true });
      return { ...ok, switchTo: 'lobby' };
    }
    if (!t) return fail('offline');
    if (cmd === '/slap' && !t.busy) return fail('#' + room.name + ' is idle.');
    if (
      ['/clearqueue', '/new', '/fork', '/clone', '/resume', '/export', '/reload', '/copy'].includes(
        cmd,
      )
    )
      return fail('unsupported');
    const action =
      cmd === '/abort' || cmd === '/slap'
        ? 'stop'
        : cmd === '/session'
          ? 'status'
          : cmd.startsWith('/')
            ? cmd.slice(1)
            : 'prompt';
    let payload = null;
    if (action === 'prompt') {
      if (!isPlainPrompt(body.text) || body.image) return fail('unsupported');
      payload = body.text;
    } else if (action !== 'stop') {
      const [provider, ...modelId] = argument.split('/');
      payload = parseControl({
        action:
          { name: 'rename', clearqueue: 'clearQueue', followup: 'followUp' }[action] ?? action,
        name: argument,
        text: argument,
        level: argument,
        provider,
        modelId: modelId.join('/'),
      });
      if (!payload) return fail('unsupported');
    }
    if (action === 'prompt')
      return withReceipts([{ a: t }], async () => {
        const result = await terminalRequest(t, action, payload);
        if (!result.ok) return result;
        return {
          ...result,
          row: await append(room, {
            kind: 'chat',
            assistant: false,
            author: body.author?.trim() || 'rob',
            text: body.text,
            ...(body.submissionId ? { submissionId: body.submissionId } : {}),
          }),
        };
      });
    const result = await terminalRequest(t, action, payload);
    if (action === 'status' && result.ok)
      return { ok: true, sessionStatus: { ...result, nick: t.nick ?? room.name, state: t.status } };
    return result;
  }
  async function terminalRequest(t, action, payload) {
    if (terminals.get(t.key) !== t) return fail('stale');
    const id = randomUUID();
    let timer;
    try {
      const answer = new Promise((resolve) => {
        timer = setTimeout(() => resolve(fail('unknown')), 30000);
        t.pending.set(id, { resolve, action });
      });
      t.events.emit({ id, action, payload });
      const result = await answer;
      return !result.ok &&
        result.error === 'unverified' &&
        ['prompt', 'steer', 'followup'].includes(action)
        ? fail('unknown')
        : result;
    } finally {
      clearTimeout(timer);
      t.pending.delete(id);
    }
  }
  const facet = defineFacet((host, scope) => {
    scope.contribute(Http, {
      routes: {
        'POST /troutline/screenshot': async (request, call) => {
          if (
            request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
              'application/json' ||
            request.headers.has('content-encoding')
          )
            return { kind: 'error', status: 415 };
          const board = await call.get(RoomBoard, {});
          const body = await request.json(SCREENSHOT_BODY_LIMIT);
          if (!body?.image || typeof body.text !== 'string') return { kind: 'error', status: 400 };
          if (
            !['image/png', 'image/jpeg'].includes(body.image.mimeType) ||
            typeof body.image.data !== 'string'
          )
            return { kind: 'json', value: fail('image-invalid') };
          return { kind: 'json', value: await board.send(body, call) };
        },
        'GET /troutline/instance/:challenge': {
          public: true,
          handler: async (request) => {
            const { challenge } = request.params;
            if (!app || request.provenance.kind !== 'local' || !/^[0-9a-f-]{36}$/.test(challenge))
              return { kind: 'error', status: 403 };
            const proof = createHmac('sha256', readFileSync(app.ownerTokenFile, 'utf8').trim())
              .update('troutline.instance:' + challenge)
              .digest('hex');
            return { kind: 'json', value: proof };
          },
        },
      },
    });
    host.serve(StoredRooms, (_, self) => {
      const rooms = self.document(Directory),
        lines = self.table(Lines),
        reservations = self.table(LineReservations);
      changed = self.writable(0);
      async function nextSequence(tx, channel) {
        const latest = await tx.page(lines, byChannel(channel), 1);
        const cursor = await tx.get(reservations, { channel });
        return Math.max(latest.items[0]?.sequence ?? 0, cursor?.sequence ?? 0) + 1;
      }
      function putLine(tx, row, sequence) {
        const result = { ...row, roomSequence: sequence };
        tx.put(lines, { channel: row.channel, sequence, value: JSON.stringify(result) });
        return result;
      }
      return {
        rooms: self.derive([rooms], ([d]) => d.rooms),
        channels: self.derive([rooms, changed], ([d]) => channels(d.rooms)),
        lines: self.queries(
          lines,
          { map: (r) => ({ value: r.value }), reads: ['value'] },
          { inRoom: ({ channel }) => byChannel(channel) },
        ),
        change: async ({ name, previous, room }, call) => {
          await self.tx(async (tx) => {
            const d = await tx.draft(rooms);
            if (d.rooms[name]?.revision !== previous) throw Error('Room changed.');
            const old = d.rooms[name];
            if (
              old?.members &&
              room.members.some((m) => !m.attached && !old.members.some((o) => o.id === m.id))
            )
              checkDirectory(old);
            if (room.members)
              room = {
                ...room,
                members: room.members.map((m) => old?.members?.find((o) => o.id === m.id) ?? m),
              };
            d.rooms[name] = room;
          }, call);
          return null;
        },
        withdrawGuest: async ({ name, roomId, memberId, wasSolo }, call) => {
          await rooms.change((d) => {
            const r = d.rooms[name];
            if (r?.id !== roomId) return;
            const index = r.members.findIndex((m) => m.id === memberId && m.attached);
            if (index < 0) return;
            r.members.splice(index, 1);
            if (wasSolo && r.members.length === 1) r.shared = false;
            r.revision++;
          }, call);
          return null;
        },
        select: async ({ name, memberId, file, materialized, sessionId }, call) => {
          await rooms.change((d) => {
            const m = d.rooms[name].members.find((m) => m.id === memberId);
            if (!m) throw Error('Member removed');
            m.file = file;
            m.materialized = materialized;
            m.sessionId = sessionId;
          }, call);
          return null;
        },
        append: (row, call) =>
          self.tx(async (tx) => putLine(tx, row, await nextSequence(tx, row.channel)), call),
        reserveLine: (channel, call) =>
          self.tx(async (tx) => {
            const sequence = await nextSequence(tx, channel);
            tx.put(reservations, { channel, sequence });
            return sequence;
          }, call),
        commitImage: ({ row, roomId, memberId, targetToken }, call) =>
          self.tx(async (tx) => {
            const { channel, roomSequence: sequence, generation } = row;
            if (await tx.get(lines, { channel, sequence })) throw Error('Image slot already used.');
            tx.check(() => {
              const current = roster()[channel],
                a = active.get(memberId);
              if (
                current?.id !== roomId ||
                current.closed ||
                !!current.shared !== !!row.roomId ||
                a?.token !== targetToken ||
                a.state?.sessionId !== generation ||
                !current.members.some((m) => m.id === memberId && m.sessionId === generation)
              )
                throw Error('Image target changed.');
            });
            return putLine(tx, row, sequence);
          }, call),
      };
    });
    host.serve(Transcript, ({ channel }, p, self) => {
      if (p?.kind !== 'browser') owner(p);
      const db = self.get(StoredRooms, {}),
        rows = self.liveQuery(db.lines.inRoom, { channel }, { first: 120 });
      return {
        rows: self.derive([rows], ([page]) => page.rows.map((r) => JSON.parse(r.value)).reverse()),
      };
    });
    host.serve(RoomBoard, (_, p, self) => {
      if (p?.kind !== 'browser') owner(p);
      const db = self.get(StoredRooms, {});
      return {
        channels: self.derive([db.channels], ([v]) => v),
        cwds: constant(cwds),
        send: async (body) => {
          try {
            return await send(body);
          } catch (error) {
            return fail(error.message ?? 'unknown');
          }
        },
        queueDraft,
        dialog: async (body) => {
          const { a } = target(body);
          return a?.ref
            ? a.ref.dialog(
                Object.fromEntries(
                  Object.entries(body).filter(([k]) => ['revision', 'token', 'answer'].includes(k)),
                ),
                ctx,
              )
            : fail('stale');
        },
      };
    });
    host.serve(Reports, (_, p) => {
      if (p.kind !== 'worker') throw forbidden('A worker reports only for itself');
      const id = p.id;
      return {
        activity: async (state, call) => {
          const a = active.get(id);
          if (!a) return null;
          if (state.incarnation !== a.incarnation) return null;
          const { room, member } = locate(id);
          if (
            member.file !== state.file ||
            member.sessionId !== state.sessionId ||
            (!member.materialized && state.materialized)
          ) {
            if (a.state && member.sessionId !== state.sessionId) {
              dropHeld(id, a);
              a.drafts.clear();
              a.token = randomUUID();
              a.view = randomUUID();
            }
            await store.select(
              {
                name: room.name,
                memberId: id,
                file: state.file,
                materialized: state.materialized,
                sessionId: state.sessionId,
              },
              call,
            );
          }
          a.turnStart = state.busy ? (a.turnStart ?? Date.now()) : null;
          a.state = state;
          for (const clock of a.calls) clock.update(state.waiting);
          publish();
          void flush(id, a).catch(console.error);
          return null;
        },
        line: async ({ incarnation, sessionId, text, assistant, interrupted }, call) => {
          const a = active.get(id);
          if (!a || incarnation !== a.incarnation || sessionId !== a.state?.sessionId) return null;
          const { room, member } = locate(id);
          const row = {
            id: randomUUID(),
            ts: new Date().toISOString(),
            channel: room.name,
            kind: assistant ? 'chat' : 'system',
            assistant,
            author: member.nick,
            text: assistant ? text : member.nick + ' ' + text,
            generation: sessionId,
            ...(interrupted ? { presentation: 'interrupted' } : {}),
            ...(room.shared
              ? { roomId: room.id, senderMemberId: id, nickAtWrite: member.nick }
              : {}),
          };
          if (a.receipts && a.lines.length < 32) a.lines.push(row);
          else await store.append(row, call);
          return null;
        },
      };
    });
    host.serve(Terminal, ({ lease }, p, self) => {
      owner(p);
      const events = self.events(),
        t = { lease, events, pending: new Map(), receipts: 0, lines: [] };
      self.open(
        async () => t,
        () => {
          t.closed = true;
          dropTerminal(t);
        },
      );
      return {
        request: events,
        attach: async ({ channel, cwd, nick, sessionId }, call) => {
          const detached = () => t.closed || draining || call.abortSignal?.aborted;
          if (detached() || t.channel) throw Error('Detached or already attached.');
          const name = roomName(channel),
            old = roster()[name];
          let key = '#' + name;
          if (nick !== undefined) {
            nick = inviteNick(nick);
            if (!nick || !sessionId || old?.type !== 'owned' || old.closed)
              throw Error('Use an open owned room and an exact guest nick.');
            if (joiningOrClosing.has(name)) throw Error('Room changed.');
            const existing = old.members.find((m) => m.nick === nick),
              primary = active.get(old.members[0].id);
            if (existing && (!existing.attached || terminals.has(existing.id)))
              throw Error('Nick is occupied.');
            if (!existing && old.members.length >= 4) throw Error('Room is full.');
            if (
              !old.shared &&
              (!primary?.bound ||
                primary.writing ||
                primary.queue.length ||
                primary.state.busy ||
                primary.state.waiting ||
                !capacity(0, true))
            )
              throw Error('Primary must be ready and idle.');
            const member = existing ?? { ...makeMember(nick), attached: true };
            key = member.id;
            Object.assign(t, { channel: name, key, memberId: key, nick, sessionId, cwd });
            // Close must also see guests whose roster write is still registering their lease.
            joiningOrClosing.add(name);
            try {
              await saveMembers(old, existing ? old.members : [...old.members, member]);
              if (detached() && !existing) {
                await store.withdrawGuest(
                  { name, roomId: old.id, memberId: key, wasSolo: !old.shared },
                  ctx,
                );
                const id = old.members[0].id,
                  primary = active.get(id) ?? stopping.get(id);
                if (primary) primary.shared = roster()[name].shared;
              }
            } finally {
              joiningOrClosing.delete(name);
            }
          } else {
            if ((old && old.type !== 'attached') || terminals.has(key))
              throw Error('Channel is occupied.');
            Object.assign(t, { channel: name, key, cwd });
            await save(old, {
              name,
              type: 'attached',
              cwd,
              closed: false,
              topic: 'Terminal session in ' + cwd,
            });
          }
          if (detached()) throw Error('Detached');
          t.status = 'idle';
          terminals.set(key, t);
          publish();
          await highlighted(
            roster()[name],
            nick ? 'Terminal attached as ' : 'Terminal attached to ',
            nick ? '@' + nick : '#' + name,
          ).catch(console.error); // The lease already owns this attachment.
          return name;
        },
        selected: async (id) => terminals.get(t.key) === t && t.pending.has(id),
        detach: async () => {
          if (terminals.get(t.key) === t) {
            dropTerminal(t);
            await highlighted(roster()[t.channel], 'Terminal detached from ', '#' + t.channel);
          }
          return null;
        },
        update: async (u) => {
          if (terminals.get(t.key) !== t) throw Error('Detached');
          if (typeof u.message === 'string') {
            const room = roster()[t.channel];
            const row = transcriptRow(room, {
              ...(t.memberId
                ? {
                    [u.assistant ? 'senderMemberId' : 'targetMemberId']: t.memberId,
                    nickAtWrite: t.nick,
                    generation: t.sessionId,
                  }
                : {}),
              kind: u.kind,
              fromTerminal: true,
              assistant: u.assistant === true,
              author:
                t.nick && u.assistant ? t.nick : u.author || (u.assistant ? t.channel : 'rob'),
              text: u.message,
              ...(u.assistant && u.presentation === 'interrupted'
                ? { presentation: 'interrupted' }
                : {}),
            });
            if (t.receipts && u.assistant) t.lines.push(row);
            else await store.append(row, ctx);
          }
          if (typeof u.status === 'string') {
            t.status = u.status;
            t.busy = !!u.busy;
          }
          if ('readout' in u && u.readoutRevision > (t.readoutRevision ?? 0)) {
            t.readoutRevision = u.readoutRevision;
            t.readout = sessionReadout(
              u.readout?.provider,
              u.readout?.modelId,
              u.readout?.level,
              u.readout?.contextUsage,
            );
          }
          publish();
          return null;
        },
        finish: async ({ id, result }) => {
          const p = t.pending.get(id);
          if (p)
            p.resolve(
              ['prompt', 'stop'].includes(p.action)
                ? result
                : (parseAttachedResult(
                    { name: 'rename', clearqueue: 'clearQueue', followup: 'followUp' }[p.action] ??
                      p.action,
                    result,
                  ) ?? fail('unverified')),
            );
          return null;
        },
      };
    });
    let hostOpen = Promise.resolve();
    host.serve(HostControl, (_, p) => {
      owner(p);
      return {
        open: ({ name, cwd }) => {
          const result = hostOpen
            .then(() => open(name, cwd, true, false, 'troutline'))
            .then((room) => room.name);
          hostOpen = result.catch(() => {});
          return result;
        },
        stop: async () => {
          draining = true;
          await Promise.all([
            ...[...stopping.values()].map((s) => s.exit),
            ...[...active.keys()].map((id) => stop({ id })),
          ]);
          for (const t of terminals.values()) dropTerminal(t);
          setTimeout(() => void shutdown().catch(console.error), 50);
          return null;
        },
      };
    });
  });
  return {
    facet,
    startData,
    async bind(value) {
      app = value;
      store = await app.host.get(StoredRooms, {}, ctx);
      const workers = app.workers.get('agent');
      watch = await workers.state.watch(ctx);
      watch.start(async () => {
        for (const [id, a] of active) {
          const s = workers.state.value[Agent({ id }).key];
          if (a.requested && s?.status === 'failed' && !a.bound) {
            a.startup.abort();
            continue;
          }
          if (a.ref && (!s || s.status === 'failed')) {
            discard(id, a);
            const { room, member } = locate(id);
            await notice(room, `${member.nick} disconnected. Nothing was replayed.`);
          }
        }
      });
    },
    close() {
      watch?.stop();
      for (const [id, a] of active) discard(id, a);
      for (const t of terminals.values()) dropTerminal(t);
      store?.release();
    },
  };
}
