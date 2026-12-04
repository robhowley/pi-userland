import { EventEmitter } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachPresentationClient,
  PRESENTATION_ACK_TIMEOUT_MS,
  PRESENTATION_CONNECT_ATTEMPTS,
  PRESENTATION_CONNECT_RETRY_MS,
  PRESENTATION_HEARTBEAT_MS,
  presentationClientPaths,
  presentationCoordinatorLaunchArgs,
  preparePresentationTarget,
} from '../extensions/cmux-junction/presentation-client.js';
import {
  createPresentationAck,
  createPresentationRejection,
  PRESENTATION_PROTOCOL,
} from '../extensions/cmux-junction/presentation-protocol.mjs';
import { createStatusStore, type StatusStore } from '../extensions/cmux-junction/producer-view.js';

const target = {
  socketPath: '/tmp/cmux hostile socket.sock',
  workspaceId: 'workspace --hostile',
  surfaceId: 'surface-a',
};
const source = {
  sessionId: 'session-a',
  runtimeId: 'runtime-a',
  pid: 4321,
  processStartedAt: 1_700_000_000_000,
};
const temporary: string[] = [];

function update(status: string) {
  return {
    producer: 'health',
    statuses: [
      { key: 'health', value: status },
      { key: 'cache', value: 'cache 80%' },
    ],
  };
}

class MockSocket extends EventEmitter {
  destroyed = false;
  readonly messages: Array<Record<string, any>> = [];

  constructor(
    private readonly autoAcknowledge = true,
    private readonly generation = 7,
    private readonly connectionOutcome: 'connect' | 'error' = 'connect',
  ) {
    super();
  }

  override once(event: string | symbol, listener: (...args: any[]) => void): this {
    super.once(event, listener);
    if (event === this.connectionOutcome) {
      queueMicrotask(() =>
        this.emit(event, event === 'error' ? new Error('asynchronous connect failure') : undefined),
      );
    }
    return this;
  }

  setEncoding() {
    return this;
  }

  write(value: string, callback?: (error?: Error | null) => void) {
    this.messages.push(JSON.parse(value.trim()));
    callback?.();
    if (this.autoAcknowledge) queueMicrotask(() => this.acknowledgeLatest());
    return true;
  }

  acknowledgeLatest(options: { splitAt?: number; prefix?: string; suffix?: string } = {}) {
    const message = this.messages.at(-1);
    if (!message) throw new Error('No presentation message to acknowledge');
    const line = `${options.prefix ?? ''}${JSON.stringify(
      createPresentationAck(message, message['sourceGeneration'] ?? this.generation),
    )}\n${options.suffix ?? ''}`;
    if (options.splitAt === undefined) {
      this.emit('data', line);
    } else {
      this.emit('data', line.slice(0, options.splitAt));
      this.emit('data', line.slice(options.splitAt));
    }
  }

  rejectLatest(reason = 'capacity') {
    const message = this.messages.at(-1);
    if (!message) throw new Error('No presentation message to reject');
    this.emit('data', `${JSON.stringify(createPresentationRejection(message, reason))}\n`);
  }

  destroy() {
    if (this.destroyed) return this;
    this.destroyed = true;
    queueMicrotask(() => this.emit('close'));
    return this;
  }
}

function client(
  store: StatusStore,
  socket: MockSocket | (() => MockSocket),
  overrides: Record<string, unknown> = {},
) {
  return attachPresentationClient(store, {
    target,
    source,
    coordinatorPath: '/package/native/bin/darwin-arm64/pi-junction-coordinator',
    home: '/isolated/home',
    randomId: () => 'connection-a',
    preparePaths: async () => undefined,
    connect: () => (typeof socket === 'function' ? socket() : socket) as any,
    ...overrides,
  });
}

async function waitForMessages(socket: MockSocket, count: number) {
  await vi.waitFor(() => expect(socket.messages).toHaveLength(count));
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('presentation send pump', () => {
  it('subscribes before reading and sends the meaningful empty initial snapshot', async () => {
    const calls: string[] = [];
    const store: StatusStore = {
      clear: () => undefined,
      accept: () => ({ accepted: true, action: 'none' }),
      subscribe: () => {
        calls.push('subscribe');
        return () => undefined;
      },
      snapshot: () => {
        calls.push('snapshot');
        return Object.freeze([]);
      },
    };
    const socket = new MockSocket();
    const value = client(store, socket);
    await waitForMessages(socket, 1);

    expect(calls).toEqual(['subscribe', 'snapshot']);
    expect(socket.messages[0]).toEqual({
      protocol: PRESENTATION_PROTOCOL,
      kind: 'snapshot',
      workspaceId: target.workspaceId,
      surfaceId: target.surfaceId,
      sessionId: source.sessionId,
      runtimeId: source.runtimeId,
      pid: source.pid,
      processStartedAt: source.processStartedAt,
      connectionId: 'connection-a',
      sourceGeneration: null,
      revision: 0,
      snapshots: [],
    });
    expect(socket.messages[0]).not.toHaveProperty('sentAt');
    await value.goodbye();
    expect(socket.messages.every((message) => message['protocol'] === PRESENTATION_PROTOCOL)).toBe(
      true,
    );
    expect(JSON.stringify(socket.messages)).not.toContain('pi-junction.lifecycle.v1');
  });

  it('transports producer withdrawal as a complete empty replacement snapshot', async () => {
    const store = createStatusStore();
    store.accept(update('🟢 ctx ok'));
    const socket = new MockSocket();
    const value = client(store, socket);
    await waitForMessages(socket, 1);
    expect(socket.messages[0]!['snapshots']).toHaveLength(1);

    store.accept({ ...update('🟢 ctx ok'), statuses: [] });
    await waitForMessages(socket, 2);
    expect(socket.messages[1]).toMatchObject({ kind: 'snapshot', revision: 1, snapshots: [] });
    await value.goodbye();
  });

  it('keeps one in-flight send and coalesces delayed-ACK updates to the latest snapshot', async () => {
    const store = createStatusStore();
    const socket = new MockSocket(false);
    const value = client(store, socket);
    await waitForMessages(socket, 1);

    store.accept(update('🟡 ctx watch'));
    store.accept(update('🔴 ctx compact'));
    expect(socket.messages).toHaveLength(1);
    socket.acknowledgeLatest();
    await waitForMessages(socket, 2);
    expect(socket.messages[1]!['snapshots'][0].statuses[0].value).toBe('🔴 ctx compact');
    expect(socket.messages.map((message) => message['revision'])).toEqual([0, 1]);
    socket.acknowledgeLatest();
    const goodbye = value.goodbye();
    await waitForMessages(socket, 3);
    socket.acknowledgeLatest();
    await goodbye;
  });

  it('keeps a rejected latest snapshot dirty and retries only on the next heartbeat', async () => {
    vi.useFakeTimers();
    const store = createStatusStore();
    const socket = new MockSocket(false);
    const value = client(store, socket);
    await vi.advanceTimersByTimeAsync(0);
    socket.acknowledgeLatest();
    await vi.advanceTimersByTimeAsync(0);

    store.accept(update('🟡 ctx watch'));
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.messages[1]).toMatchObject({ revision: 1, sourceGeneration: 7 });
    socket.rejectLatest('capacity');
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.messages).toHaveLength(2);
    expect(value.diagnostics().dirty).toBe(true);

    await vi.advanceTimersByTimeAsync(PRESENTATION_HEARTBEAT_MS);
    expect(socket.messages[2]).toMatchObject({ revision: 2, sourceGeneration: 7 });
    socket.acknowledgeLatest();
    await vi.advanceTimersByTimeAsync(0);
    const goodbye = value.goodbye();
    await vi.advanceTimersByTimeAsync(0);
    socket.acknowledgeLatest();
    await goodbye;
  });

  it('parses split and coalesced replies and disconnects after three malformed replies', async () => {
    const store = createStatusStore();
    const first = new MockSocket(false);
    const replacement = new MockSocket(false);
    const sockets = [first, replacement];
    const value = client(store, () => sockets.shift()!);
    await waitForMessages(first, 1);
    first.acknowledgeLatest({ splitAt: 23, suffix: 'ignored-without-request\n' });
    await vi.waitFor(() => expect(value.diagnostics().generation).toBe(7));

    store.accept(update('🟡 ctx watch'));
    await waitForMessages(first, 2);
    first.emit('data', 'bad\nstill-bad\nalso-bad\n');
    await waitForMessages(replacement, 1);
    expect(first.destroyed).toBe(true);
    expect(replacement.messages[0]).toMatchObject({ revision: 2, sourceGeneration: 7 });
    replacement.acknowledgeLatest({ prefix: 'bad\n' });
    await vi.waitFor(() => expect(value.diagnostics().dirty).toBe(false));
    const goodbye = value.goodbye();
    await waitForMessages(replacement, 2);
    replacement.acknowledgeLatest();
    await goodbye;
  });

  it('reconnects with the stable connection ID and replays only the latest full snapshot', async () => {
    const store = createStatusStore();
    store.accept(update('🟡 ctx watch'));
    const first = new MockSocket();
    const replacement = new MockSocket();
    const sockets = [first, replacement];
    const value = client(store, () => sockets.shift()!);
    await waitForMessages(first, 1);
    store.accept(update('🔴 ctx compact'));
    await waitForMessages(first, 2);

    first.destroy();
    await waitForMessages(replacement, 1);
    expect(replacement.messages[0]).toMatchObject({
      connectionId: 'connection-a',
      sourceGeneration: 7,
      revision: 2,
    });
    expect(replacement.messages[0]!['snapshots'][0].statuses[0].value).toBe('🔴 ctx compact');

    first.emit('data', `${JSON.stringify(createPresentationAck(first.messages[0], 99))}\n`);
    first.emit('close');
    expect(value.diagnostics().generation).toBe(7);
    expect(replacement.messages).toHaveLength(1);
    await value.goodbye();
  });

  it('skips dirty status and sends one fenced goodbye during shutdown', async () => {
    const store = createStatusStore();
    const socket = new MockSocket(false);
    const value = client(store, socket);
    await waitForMessages(socket, 1);
    store.accept(update('🟡 ctx watch'));
    const goodbye = value.goodbye();

    socket.acknowledgeLatest();
    await waitForMessages(socket, 2);
    expect(socket.messages[1]).toMatchObject({
      kind: 'goodbye',
      sourceGeneration: 7,
      revision: 1,
    });
    expect(socket.messages[1]).not.toHaveProperty('snapshots');
    socket.acknowledgeLatest();
    await expect(goodbye).resolves.toBe(true);
    expect(socket.destroyed).toBe(true);
  });
});

describe('notification admission pump', () => {
  it('alternates dirty status and FIFO notices after binding despite updates before every ACK', async () => {
    const store = createStatusStore();
    const socket = new MockSocket(false);
    const value = client(store, socket);
    await waitForMessages(socket, 1);
    value.notify({ producer: 'p', title: 'first' });
    value.notify({ producer: 'p', title: 'second' });
    for (let i = 0; i < 5; i++) {
      store.accept(update(`progress ${i}`));
      socket.acknowledgeLatest();
      await waitForMessages(socket, i + 2);
    }
    expect(socket.messages.map((m) => m['kind'])).toEqual([
      'snapshot',
      'notify',
      'snapshot',
      'notify',
      'snapshot',
      'snapshot',
    ]);
    expect(
      socket.messages.filter((m) => m['kind'] === 'notify').map((m) => m['notification'].title),
    ).toEqual(['first', 'second']);
    const goodbye = value.goodbye();
    socket.acknowledgeLatest();
    await waitForMessages(socket, 7);
    socket.acknowledgeLatest();
    await goodbye;
  });

  it('consumes a fenced notice once and snapshots a fresh binding before later unsent notices', async () => {
    const first = new MockSocket(false);
    const next = new MockSocket(false);
    const sockets = [first, next];
    const value = client(createStatusStore(), () => sockets.shift()!);
    await waitForMessages(first, 1);
    value.notify({ producer: 'p', title: 'rejected' });
    value.notify({ producer: 'p', title: 'later' });
    first.acknowledgeLatest();
    await waitForMessages(first, 2);
    first.rejectLatest('fenced');
    await waitForMessages(next, 1);
    expect(next.messages[0]).toMatchObject({ kind: 'snapshot', sourceGeneration: null });
    next.acknowledgeLatest();
    await waitForMessages(next, 2);
    expect(next.messages[1]).toMatchObject({ kind: 'notify', notification: { title: 'later' } });
    next.acknowledgeLatest();
    const goodbye = value.goodbye();
    await waitForMessages(next, 3);
    next.acknowledgeLatest();
    await goodbye;
  });

  it.each(['shutdown', 'rollover'])(
    'retires after a lost admission ACK on %s without a snapshot dispatch window',
    async (mode) => {
      const first = new MockSocket(false);
      const retire = new MockSocket();
      const next = new MockSocket();
      const sockets = [first, retire, next];
      const spawn = vi.fn();
      const value = client(createStatusStore(), () => sockets.shift()!, { spawn });
      await waitForMessages(first, 1);
      value.notify({ producer: 'p', title: 'lost admission ACK' });
      first.acknowledgeLatest();
      await waitForMessages(first, 2);
      const finishing = mode === 'shutdown' ? value.goodbye() : value.changeSession('session-b');
      first.destroy();
      await finishing;
      expect(retire.messages).toEqual([
        expect.objectContaining({
          kind: 'retire',
          connectionId: 'connection-a',
          sourceGeneration: 7,
          revision: 2,
        }),
      ]);
      expect(spawn).not.toHaveBeenCalled();
      if (mode === 'rollover') {
        await waitForMessages(next, 1);
        expect(next.messages[0]).toMatchObject({ kind: 'snapshot', sessionId: 'session-b' });
        await value.goodbye();
      }
    },
  );

  it('uses explicit retirement if the binding is lost during the final goodbye', async () => {
    const first = new MockSocket(false);
    const retire = new MockSocket();
    const sockets = [first, retire];
    const value = client(createStatusStore(), () => sockets.shift()!);
    await waitForMessages(first, 1);
    first.acknowledgeLatest();
    const finishing = value.goodbye();
    await waitForMessages(first, 2);
    expect(first.messages[1]).toMatchObject({ kind: 'goodbye' });
    first.destroy();
    await expect(finishing).resolves.toBe(true);
    expect(retire.messages[0]).toMatchObject({ kind: 'retire', sourceGeneration: 7, revision: 2 });
  });

  it('retires a possibly admitted initial snapshot even when its generation ACK was lost', async () => {
    const first = new MockSocket(false);
    const retire = new MockSocket();
    const sockets = [first, retire];
    const value = client(createStatusStore(), () => sockets.shift()!);
    await waitForMessages(first, 1);
    const finishing = value.goodbye();
    first.destroy();
    await expect(finishing).resolves.toBe(true);
    expect(retire.messages[0]).toMatchObject({
      kind: 'retire',
      sourceGeneration: null,
      revision: 1,
    });
  });

  it('suppresses old and closing capacity replies but reports the current session rejection', async () => {
    const first = new MockSocket(false);
    const next = new MockSocket(false);
    const sockets = [first, next];
    const onDiagnostic = vi.fn();
    const value = client(createStatusStore(), () => sockets.shift()!, { onDiagnostic });
    await waitForMessages(first, 1);
    value.notify({ producer: 'p', title: 'old' });
    first.acknowledgeLatest();
    await waitForMessages(first, 2);
    const changing = value.changeSession('session-b');
    first.rejectLatest('notification-capacity');
    await waitForMessages(first, 3);
    first.acknowledgeLatest();
    await changing;
    await waitForMessages(next, 1);
    expect(onDiagnostic).not.toHaveBeenCalled();
    value.notify({ producer: 'p', title: 'current' });
    next.acknowledgeLatest();
    await waitForMessages(next, 2);
    next.rejectLatest('notification-capacity');
    await vi.waitFor(() => expect(onDiagnostic).toHaveBeenCalledOnce());
    value.notify({ producer: 'p', title: 'closing' });
    await waitForMessages(next, 3);
    const goodbye = value.goodbye();
    next.rejectLatest('notification-capacity');
    await waitForMessages(next, 4);
    next.acknowledgeLatest();
    await goodbye;
    expect(onDiagnostic).toHaveBeenCalledOnce();
  });

  it.each(['rule-a', 'rule-b'])(
    'takes automation provenance from the source environment %s',
    async (rule) => {
      const socket = new MockSocket();
      const value = client(createStatusStore(), socket, {
        env: {
          CMUX_AUTOMATION_RULE_ID: rule,
          CMUX_AUTOMATION_CHAIN: JSON.stringify(['parent', rule]),
          CMUX_SOCKET_PASSWORD: 'synthetic-not-public',
        },
      });
      value.notify({ producer: 'p', title: 'T' });
      await waitForMessages(socket, 2);
      expect(socket.messages[1]).toMatchObject({
        automationOrigin: { rule_id: rule, chain: ['parent', rule] },
      });
      expect(JSON.stringify(socket.messages)).not.toContain('synthetic-not-public');
      await value.goodbye();
    },
  );
  it('discards startup requests when delivery is unavailable instead of carrying them into recovery', async () => {
    vi.useFakeTimers();
    let available = false;
    const store = createStatusStore();
    const socket = new MockSocket();
    const value = client(store, socket, {
      preparePaths: async () => {
        if (!available) throw new Error('unavailable');
      },
    });
    value.notify({ producer: 'p', title: 'unavailable, never replay' });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.messages).toEqual([]);
    available = true;
    store.accept(update('recovery'));
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.messages.map((message) => message['kind'])).toEqual(['snapshot']);
    const goodbye = value.goodbye();
    await vi.advanceTimersByTimeAsync(0);
    await goodbye;
  });
  it('holds a transient FIFO during ACKs without coalescing or a per-source capacity limit', async () => {
    const socket = new MockSocket(false);
    const value = client(createStatusStore(), socket);
    await waitForMessages(socket, 1);
    for (let i = 0; i < 1030; i++) value.notify({ producer: 'p', title: String(i) });
    expect(socket.messages).toHaveLength(1);
    socket.acknowledgeLatest();
    await waitForMessages(socket, 2);
    expect(socket.messages[1]).toMatchObject({
      kind: 'notify',
      sourceGeneration: 7,
      notification: { title: '0' },
    });
    // ACK the burst without timers or one connection per request.
    for (let i = 0; i < 1030; i++) {
      socket.acknowledgeLatest();
      for (let tick = 0; tick < 6; tick++) await Promise.resolve();
    }
    expect(socket.messages.slice(1).map((message) => message['notification'].title)).toEqual(
      Array.from({ length: 1030 }, (_, i) => String(i)),
    );
    const goodbye = value.goodbye();
    await waitForMessages(socket, 1032);
    socket.acknowledgeLatest();
    await goodbye;
  });

  it('reports coordinator capacity locally, consumes rejection, and preserves later FIFO requests', async () => {
    const socket = new MockSocket(false);
    const onDiagnostic = vi.fn();
    const value = client(createStatusStore(), socket, { onDiagnostic });
    await waitForMessages(socket, 1);
    value.notify({ producer: 'p', title: 'first' });
    value.notify({ producer: 'p', title: 'second' });
    socket.acknowledgeLatest();
    await waitForMessages(socket, 2);
    socket.rejectLatest('notification-capacity');
    await waitForMessages(socket, 3);
    expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(
      {
        event: 'pi-cmux-junction:notify',
        producer: 'p',
        field: '$',
        reason: 'notification-capacity',
      },
      'session-a',
    );
    expect(socket.messages[2]).toMatchObject({
      kind: 'notify',
      revision: 2,
      notification: { title: 'second' },
    });
    socket.acknowledgeLatest();
    const goodbye = value.goodbye();
    await waitForMessages(socket, 4);
    socket.acknowledgeLatest();
    await goodbye;
  });

  it('drops unsent requests synchronously on shutdown while the active admission finishes once', async () => {
    const socket = new MockSocket(false);
    const value = client(createStatusStore(), socket);
    await waitForMessages(socket, 1);
    socket.acknowledgeLatest();
    value.notify({ producer: 'p', title: 'active' });
    await waitForMessages(socket, 2);
    value.notify({ producer: 'p', title: 'unsent' });
    const goodbye = value.goodbye();
    value.notify({ producer: 'p', title: 'closed' });
    socket.acknowledgeLatest();
    await waitForMessages(socket, 3);
    expect(socket.messages[2]?.['kind']).toBe('goodbye');
    socket.acknowledgeLatest();
    await goodbye;
    expect(
      socket.messages.filter((m) => m['kind'] === 'notify').map((m) => m['notification'].title),
    ).toEqual(['active']);
  });

  it('drops attempted and unsent requests on disconnect and reconciles statuses only', async () => {
    const store = createStatusStore();
    store.accept(update('latest'));
    const first = new MockSocket(false);
    const second = new MockSocket();
    const sockets = [first, second];
    const value = client(store, () => sockets.shift()!);
    await waitForMessages(first, 1);
    first.acknowledgeLatest();
    value.notify({ producer: 'p', title: 'attempted' });
    await waitForMessages(first, 2);
    value.notify({ producer: 'p', title: 'unsent' });
    first.destroy();
    await waitForMessages(second, 1);
    expect(second.messages[0]).toMatchObject({ kind: 'snapshot', snapshots: store.snapshot() });
    value.notify({ producer: 'p', title: 'genuinely new' });
    await waitForMessages(second, 2);
    expect(second.messages[1]).toMatchObject({
      kind: 'notify',
      notification: { title: 'genuinely new' },
    });
    await value.goodbye();
    expect(JSON.stringify(second.messages)).not.toContain('unsent');
    expect(JSON.stringify(second.messages)).not.toContain('attempted');
  });

  it('never opens a new physical binding directly with notify when close has not fired yet', async () => {
    const first = new MockSocket();
    const second = new MockSocket();
    const sockets = [first, second];
    const value = client(createStatusStore(), () => sockets.shift()!);
    await waitForMessages(first, 1);
    // Drain the initial ACK and pump finalizer before creating the destroyed/close gap.
    for (let tick = 0; tick < 6; tick++) await Promise.resolve();
    first.destroyed = true;
    value.notify({ producer: 'p', title: 'unavailable binding' });
    await waitForMessages(second, 1);
    expect(second.messages.map((message) => message['kind'])).toEqual(['snapshot']);
    await value.goodbye();
    expect(JSON.stringify(second.messages)).not.toContain('unavailable binding');
  });

  it('does not replay notifications after lost admission ACK and reconnect', async () => {
    vi.useFakeTimers();
    const first = new MockSocket(false);
    const second = new MockSocket();
    const sockets = [first, second];
    const value = client(createStatusStore(), () => sockets.shift()!);
    await vi.advanceTimersByTimeAsync(0);
    first.acknowledgeLatest();
    await vi.advanceTimersByTimeAsync(0);
    value.notify({ producer: 'p', title: 'lost ACK' });
    await vi.advanceTimersByTimeAsync(0);
    value.notify({ producer: 'p', title: 'queued' });
    await vi.advanceTimersByTimeAsync(PRESENTATION_ACK_TIMEOUT_MS);
    expect(first.messages.filter((m) => m['kind'] === 'notify')).toHaveLength(1);
    expect(second.messages.map((m) => m['kind'])).toEqual(['snapshot']);
    const goodbye = value.goodbye();
    await vi.advanceTimersByTimeAsync(0);
    await goodbye;
  });

  it.each(['snapshot', 'notify'])(
    'retains new-session notifications until their snapshot ACK while the old %s is active',
    async (blocked) => {
      const first = new MockSocket(false);
      const second = new MockSocket(false);
      const sockets = [first, second];
      const value = client(createStatusStore(), () => sockets.shift()!);
      await waitForMessages(first, 1);
      if (blocked === 'notify') {
        first.acknowledgeLatest();
        value.notify({ producer: 'p', title: 'old active' });
        await waitForMessages(first, 2);
      }
      const oldMessages = first.messages.length;
      value.notify({ producer: 'p', title: 'old queued' });
      const changing = value.changeSession('session-b');
      value.notify({ producer: 'p', title: 'first new' });
      first.acknowledgeLatest();
      await waitForMessages(first, oldMessages + 1);
      expect(first.messages.at(-1)).toMatchObject({ kind: 'goodbye', sessionId: 'session-a' });
      value.notify({ producer: 'p', title: 'second new' });
      const unchanged = value.changeSession('session-b'); // Same pending ID must not discard its FIFO.
      first.acknowledgeLatest();
      await Promise.all([changing, unchanged]);
      await waitForMessages(second, 1);
      expect(second.messages[0]).toMatchObject({
        kind: 'snapshot',
        sessionId: 'session-b',
        sourceGeneration: null,
        revision: 0,
      });
      expect(
        first.messages.filter((m) => m['kind'] === 'notify').map((m) => m['notification'].title),
      ).toEqual(blocked === 'notify' ? ['old active'] : []);
      second.acknowledgeLatest();
      await waitForMessages(second, 2);
      expect(second.messages[1]).toMatchObject({
        kind: 'notify',
        sessionId: 'session-b',
        notification: { title: 'first new' },
      });
      second.acknowledgeLatest();
      await waitForMessages(second, 3);
      expect(second.messages[2]).toMatchObject({
        kind: 'notify',
        sessionId: 'session-b',
        notification: { title: 'second new' },
      });
      second.acknowledgeLatest();
      const goodbye = value.goodbye();
      await waitForMessages(second, 4);
      second.acknowledgeLatest();
      await goodbye;
    },
  );

  it.each([
    ['snapshot', 'session-c'],
    ['goodbye', 'session-c'],
    ['snapshot', 'session-a'],
    ['goodbye', 'session-a'],
  ])(
    'discards a superseded session FIFO while its old %s ACK is blocked (latest=%s)',
    async (blocked, latest) => {
      const first = new MockSocket(false);
      const second = new MockSocket();
      const sockets = [first, second];
      const value = client(createStatusStore(), () => sockets.shift()!);
      await waitForMessages(first, 1);
      const changing = value.changeSession('session-b');
      value.notify({ producer: 'p', title: 'superseded B' });
      if (blocked === 'goodbye') {
        first.acknowledgeLatest();
        await waitForMessages(first, 2);
      }
      const superseding = value.changeSession(latest);
      value.notify({ producer: 'p', title: 'current session' });
      if (blocked === 'snapshot') {
        first.acknowledgeLatest();
        await waitForMessages(first, 2);
      }
      first.acknowledgeLatest();
      await Promise.all([changing, superseding]);
      await waitForMessages(second, 2);
      expect(first.messages.map((m) => m['kind'])).toEqual(['snapshot', 'goodbye']);
      expect(second.messages).toMatchObject([
        { kind: 'snapshot', sessionId: latest },
        { kind: 'notify', sessionId: latest, notification: { title: 'current session' } },
      ]);
      await value.goodbye();
    },
  );

  it('supersedes a session whose new-source snapshot is still awaiting its ACK', async () => {
    const first = new MockSocket();
    const second = new MockSocket(false);
    const third = new MockSocket();
    const sockets = [first, second, third];
    const value = client(createStatusStore(), () => sockets.shift()!);
    await waitForMessages(first, 1);
    await value.changeSession('session-b');
    await waitForMessages(second, 1);
    value.notify({ producer: 'p', title: 'unsent B' });
    const changing = value.changeSession('session-c');
    value.notify({ producer: 'p', title: 'new C' });
    second.acknowledgeLatest();
    await waitForMessages(second, 2);
    expect(second.messages[1]).toMatchObject({ kind: 'goodbye', sessionId: 'session-b' });
    second.acknowledgeLatest();
    await changing;
    await waitForMessages(third, 2);
    expect(second.messages.map((m) => m['kind'])).toEqual(['snapshot', 'goodbye']);
    expect(third.messages).toMatchObject([
      { kind: 'snapshot', sessionId: 'session-c' },
      { kind: 'notify', sessionId: 'session-c', notification: { title: 'new C' } },
    ]);
    await value.goodbye();
  });

  it.each([
    ['snapshot', true],
    ['goodbye', true],
    ['goodbye', false],
  ] as const)(
    'shutdown discards new-session requests while its old %s ACK is blocked (accepted=%s)',
    async (blocked, accepted) => {
      const first = new MockSocket(false);
      const connect = vi.fn(() => first);
      const value = client(createStatusStore(), connect);
      await waitForMessages(first, 1);
      const changing = value.changeSession('session-b');
      value.notify({ producer: 'p', title: 'new but closing' });
      if (blocked === 'goodbye') {
        first.acknowledgeLatest();
        await waitForMessages(first, 2);
      }
      const goodbye = value.goodbye();
      value.notify({ producer: 'p', title: 'after close' });
      if (blocked === 'snapshot') {
        first.acknowledgeLatest();
        await waitForMessages(first, 2);
      }
      if (accepted) first.acknowledgeLatest();
      else first.rejectLatest();
      const [, delivered] = await Promise.all([changing, goodbye]);
      expect(delivered).toBe(accepted);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(first.messages.map((m) => m['kind'])).toEqual(['snapshot', 'goodbye']);
      expect(first.messages.every((m) => m['sessionId'] === 'session-a')).toBe(true);
    },
  );
});

describe('presentation sessions and transport lifetime', () => {
  it('heartbeats the complete latest snapshot every 10 seconds', async () => {
    vi.useFakeTimers();
    const store = createStatusStore();
    store.accept(update('🟢 ctx ok'));
    const socket = new MockSocket();
    const value = client(store, socket);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.messages).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(PRESENTATION_HEARTBEAT_MS - 1);
    expect(socket.messages).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.messages[1]).toMatchObject({ kind: 'snapshot', revision: 1 });
    expect(socket.messages[1]!['snapshots']).toEqual(socket.messages[0]!['snapshots']);
    const goodbye = value.goodbye();
    await vi.advanceTimersByTimeAsync(0);
    await goodbye;
  });

  it('best-effort goodbyes the old session then resets connection, generation, and revision', async () => {
    const store = createStatusStore();
    const oldSocket = new MockSocket();
    const newSocket = new MockSocket();
    const sockets = [oldSocket, newSocket];
    const ids = ['connection-a', 'connection-b'];
    const value = client(store, () => sockets.shift()!, { randomId: () => ids.shift()! });
    await waitForMessages(oldSocket, 1);
    await value.changeSession('session-b');
    await waitForMessages(newSocket, 1);

    expect(oldSocket.messages.map((message) => message['kind'])).toEqual(['snapshot', 'goodbye']);
    expect(oldSocket.messages[1]).toMatchObject({
      sessionId: 'session-a',
      connectionId: 'connection-a',
      sourceGeneration: 7,
      revision: 1,
    });
    expect(newSocket.messages[0]).toMatchObject({
      sessionId: 'session-b',
      connectionId: 'connection-b',
      sourceGeneration: null,
      revision: 0,
    });
    await value.goodbye();
  });

  it('times out ACKs at two seconds and bounds coordinator connection attempts', async () => {
    vi.useFakeTimers();
    const store = createStatusStore();
    const silent = new MockSocket(false);
    const replacement = new MockSocket();
    const sockets = [silent, replacement];
    const value = client(store, () => sockets.shift()!);
    await vi.advanceTimersByTimeAsync(0);
    expect(silent.messages).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(PRESENTATION_ACK_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.messages[0]).toMatchObject({ revision: 1 });
    const goodbye = value.goodbye();
    await vi.advanceTimersByTimeAsync(0);
    await goodbye;

    const attempts = vi.fn(() => {
      throw new Error('absent');
    });
    const bounded = client(createStatusStore(), attempts as never, {
      connect: attempts,
      connectAttempts: 2,
      connectRetryMs: PRESENTATION_CONNECT_RETRY_MS,
      spawn: () => Object.assign(new EventEmitter(), { unref: () => undefined }),
    });
    await vi.advanceTimersByTimeAsync(PRESENTATION_CONNECT_RETRY_MS * 2);
    expect(attempts).toHaveBeenCalledTimes(3);
    expect(PRESENTATION_CONNECT_ATTEMPTS).toBe(20);
    const boundedGoodbye = bounded.goodbye();
    await vi.runAllTimersAsync();
    await boundedGoodbye;
  });
});

describe('presentation coordinator election and private paths', () => {
  it('contains an asynchronous spawn error and retries on the next producer update', async () => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const spawn = vi.fn(() => child);
    const onCoordinatorError = vi.fn();
    const store = createStatusStore();
    const socket = new MockSocket();
    let available = false;
    const value = client(
      store,
      () => {
        if (!available) throw new Error('absent');
        return socket;
      },
      {
        spawn,
        onCoordinatorError,
        connectAttempts: 1,
      },
    );
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    expect(() => child.emit('error', new Error('spawn ENOENT'))).not.toThrow();
    expect(onCoordinatorError).toHaveBeenCalledOnce();
    available = true;
    store.accept(update('ready after coordinator recovery'));
    await waitForMessages(socket, 1);
    expect(socket.messages[0]).toMatchObject({ kind: 'snapshot', sourceGeneration: null });
    await value.goodbye();
    expect(socket.messages.map((message) => message['kind'])).toEqual(['snapshot', 'goodbye']);
  });
  it('launches the native coordinator with exact shell-free argv', async () => {
    const store = createStatusStore();
    const socket = new MockSocket();
    const spawned = vi.fn(() => Object.assign(new EventEmitter(), { unref: vi.fn() }));
    let attempt = 0;
    const value = attachPresentationClient(store, {
      target,
      source,
      coordinatorPath: '/package/native/bin/darwin-arm64/pi-junction-coordinator',
      home: '/isolated/home',
      randomId: () => 'connection-a',
      preparePaths: async () => undefined,
      spawn: spawned,
      connect: () => {
        attempt += 1;
        if (attempt === 1) throw new Error('absent');
        return socket as any;
      },
    });
    await waitForMessages(socket, 1);
    const paths = presentationClientPaths(target, '/isolated/home');
    expect(spawned).toHaveBeenCalledWith(
      '/package/native/bin/darwin-arm64/pi-junction-coordinator',
      presentationCoordinatorLaunchArgs(paths, target),
      expect.objectContaining({ shell: false, detached: true, stdio: 'ignore' }),
    );
    await value.goodbye();
  });

  it('reuses the shared coordinator path while preserving 0700/0600 private access', async () => {
    const home = await mkdtemp(join(tmpdir(), 'pi-junction-presentation-'));
    temporary.push(home);
    const paths = presentationClientPaths(target, home);
    expect(paths.directory).toContain('/lifecycle/');
    await preparePresentationTarget(paths);
    expect((await stat(paths.directory)).mode & 0o777).toBe(0o700);
    expect((await stat(paths.lockPath)).mode & 0o777).toBe(0o600);
  });
});
