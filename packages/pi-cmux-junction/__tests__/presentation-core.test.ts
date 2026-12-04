import { createHash } from 'node:crypto';
import { normalize } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createPresentationCore,
  MAX_PRESENTATION_SOURCES,
  PRESENTATION_DISCONNECT_GRACE_MS,
  PRESENTATION_MAINTENANCE_MS,
  PRESENTATION_RECEIPT_EXPIRY_MS,
  presentationSourceId,
} from './oracle/presentation-core.mjs';
import { PRESENTATION_PROTOCOL } from '../extensions/cmux-junction/presentation-protocol.mjs';

const target = { socketPath: '/tmp/a/../cmux.sock', workspaceId: 'workspace-a' };

function view(producer: string, keys = ['entry-a']) {
  return {
    producer,
    statuses: keys.map((key, index) => ({ key, value: `Final text ${index}` })),
  };
}

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    protocol: PRESENTATION_PROTOCOL,
    kind: 'snapshot',
    workspaceId: target.workspaceId,
    surfaceId: 'surface-a',
    sessionId: 'session-a',
    runtimeId: 'runtime-a',
    pid: 4321,
    processStartedAt: 1_700_000_000_000,
    connectionId: 'connection-a',
    sourceGeneration: null,
    revision: 0,
    snapshots: [view('producer-a')],
    ...overrides,
  };
}

function goodbye(generation: number, overrides: Record<string, unknown> = {}) {
  const message = snapshot({
    kind: 'goodbye',
    sourceGeneration: generation,
    revision: 1,
    ...overrides,
  });
  delete (message as any).snapshots;
  return message;
}

function notification(overrides: Record<string, unknown> = {}) {
  const message = snapshot({
    kind: 'notify',
    sourceGeneration: 1,
    revision: 1,
    notification: { producer: 'checks', title: 'Done' },
    ...overrides,
  });
  delete (message as any).snapshots;
  return message;
}

function sourceId(message = snapshot()) {
  const tuple = [
    normalize(target.socketPath),
    message.workspaceId,
    message.surfaceId,
    message.sessionId,
    message.runtimeId,
    message.pid,
    message.processStartedAt,
  ];
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

function acceptedGeneration(result: any) {
  expect(result).toMatchObject({ ok: true, acceptedGeneration: expect.any(Number) });
  return result.acceptedGeneration as number;
}

describe('presentation source identity and blocks', () => {
  it('retires over an unbound connection after a lost ACK but fences a newer takeover', () => {
    const core = createPresentationCore({ target, probePid: () => 'match' });
    acceptedGeneration(core.acceptSnapshot(snapshot(), 'old'));
    core.connectionClosed('old');
    const retire = goodbye(1, { kind: 'retire', sourceGeneration: null });
    expect(core.goodbye(retire, 'unbound')).toMatchObject({ ok: true, removed: true });
    expect(core.blocks()).toEqual([]);
    acceptedGeneration(core.acceptSnapshot(snapshot({ connectionId: 'new' }), 'new'));
    expect(core.goodbye(retire, 'unbound')).toMatchObject({ ok: false, reason: 'fenced' });
    expect(core.diagnostics().sourceCount).toBe(1);
  });

  it('uses the full stable tuple and full lowercase SHA-256', () => {
    const message = snapshot();
    const tuple = [
      normalize(target.socketPath),
      message.workspaceId,
      message.surfaceId,
      message.sessionId,
      message.runtimeId,
      message.pid,
      message.processStartedAt,
    ];
    expect(presentationSourceId(tuple)).toBe(sourceId(message));
    expect(presentationSourceId(tuple)).toMatch(/^[a-f0-9]{64}$/u);

    const core = createPresentationCore({ target, probePid: () => 'match' });
    const generation = acceptedGeneration(core.acceptSnapshot(message, 'socket-a'));
    expect(core.blocks()).toEqual([
      {
        sourceId: sourceId(message),
        producer: view('producer-a').producer,
        statuses: view('producer-a').statuses,
      },
    ]);

    expect(
      core.acceptSnapshot(
        snapshot({ connectionId: 'connection-b', sourceGeneration: null, revision: 0 }),
        'socket-b',
      ),
    ).toMatchObject({ ok: true, acceptedGeneration: generation + 1 });
    expect(core.blocks()[0].sourceId).toBe(sourceId(message));
  });

  it('keeps one block per source and producer with deterministic exact-key ordering', () => {
    const core = createPresentationCore({ target, probePid: () => 'match' });
    const second = snapshot({
      surfaceId: 'surface-b',
      sessionId: 'session-b',
      runtimeId: 'runtime-b',
      pid: 4322,
      connectionId: 'connection-b',
      snapshots: [view('same', ['duplicate']), view('z-last', ['duplicate'])],
    });
    const first = snapshot({ snapshots: [view('same', ['duplicate', 'kept-in-order'])] });
    core.acceptSnapshot(second, 'socket-b');
    core.acceptSnapshot(first, 'socket-a');

    const expected = [
      {
        sourceId: sourceId(first),
        producer: first.snapshots[0]!.producer,
        statuses: first.snapshots[0]!.statuses,
      },
      {
        sourceId: sourceId(second),
        producer: second.snapshots[0]!.producer,
        statuses: second.snapshots[0]!.statuses,
      },
    ].sort((left, right) => left.sourceId.localeCompare(right.sourceId));
    expect(core.blocks().slice(0, 2)).toEqual(expected);
    expect(core.blocks()[2]).toEqual({
      sourceId: sourceId(second),
      producer: second.snapshots[1]!.producer,
      statuses: second.snapshots[1]!.statuses,
    });
    expect(core.blocks()[0]!.statuses.map((item: any) => item.key)).toEqual(
      expected[0]!.statuses.map((item: any) => item.key),
    );
  });

  it('completely replaces one source while empty snapshots retain its lease', () => {
    const core = createPresentationCore({ target, probePid: () => 'match' });
    const generation = acceptedGeneration(
      core.acceptSnapshot(snapshot({ snapshots: [view('a'), view('b')] }), 'socket-a'),
    );
    core.acceptSnapshot(
      snapshot({ sourceGeneration: generation, revision: 1, snapshots: [view('c')] }),
      'socket-a',
    );
    expect(core.blocks().map((block: any) => block.producer)).toEqual(['c']);

    core.acceptSnapshot(
      snapshot({ sourceGeneration: generation, revision: 2, snapshots: [] }),
      'socket-a',
    );
    expect(core.blocks()).toEqual([]);
    expect(core.isQuiescent()).toBe(false);
    expect(core.diagnostics()).toMatchObject({ sourceCount: 1, blockCount: 0 });
  });

  it('fails closed when distinct tuples produce the same digest', () => {
    const digest = '0'.repeat(64);
    const core = createPresentationCore({
      target,
      sourceId: () => digest,
      probePid: () => 'match',
    });
    core.acceptSnapshot(snapshot(), 'socket-a');
    const before = core.diagnostics();
    expect(
      core.acceptSnapshot(
        snapshot({ surfaceId: 'surface-b', sessionId: 'session-b', revision: 1 }),
        'socket-b',
      ),
    ).toEqual({ ok: false, reason: 'identity-collision' });
    expect(core.diagnostics()).toEqual(before);
  });

  it('isolates workspace targets', () => {
    const core = createPresentationCore({ target, probePid: () => 'match' });
    expect(core.acceptSnapshot(snapshot({ workspaceId: 'workspace-b' }), 'socket-a')).toEqual({
      ok: false,
      reason: 'wrong-target',
    });
    expect(core.isQuiescent()).toBe(true);
  });
});

describe('notification source admission', () => {
  it('requires a current physical binding, including for notification-only sources', () => {
    const core = createPresentationCore({ target, probePid: () => 'match' });
    expect(core.acceptNotification(notification(), 'socket-a')).toEqual({
      ok: false,
      reason: 'fenced',
    });
    acceptedGeneration(core.acceptSnapshot(snapshot({ snapshots: [] }), 'socket-a'));
    expect(core.acceptNotification(notification(), 'socket-a')).toEqual({
      ok: true,
      acceptedGeneration: 1,
      acceptedRevision: 1,
    });
    expect(core.blocks()).toEqual([]);
    expect(core.isQuiescent()).toBe(false);
    expect(core.acceptNotification(notification(), 'socket-a')).toEqual({
      ok: false,
      reason: 'stale-revision',
    });
    expect(core.acceptNotification(notification({ revision: 2 }), 'socket-old')).toEqual({
      ok: false,
      reason: 'fenced',
    });
    core.connectionClosed('socket-a');
    expect(core.acceptNotification(notification({ revision: 2 }), 'socket-a')).toEqual({
      ok: false,
      reason: 'fenced',
    });
  });

  it('consumes revisions without replacing status collections and rejects dead sources atomically', () => {
    let pid = 'match';
    const core = createPresentationCore({ target, probePid: () => pid });
    core.acceptSnapshot(snapshot(), 'socket-a');
    const blocks = core.blocks();
    expect(core.acceptNotification(notification(), 'socket-a')).toMatchObject({ ok: true });
    expect(core.blocks()).toBe(blocks);
    expect(core.acceptSnapshot(snapshot({ sourceGeneration: 1, revision: 1 }), 'socket-a')).toEqual(
      { ok: false, reason: 'stale-revision' },
    );
    pid = 'reused';
    expect(core.acceptNotification(notification({ revision: 2 }), 'socket-a')).toEqual({
      ok: false,
      reason: 'dead-source',
    });
    pid = 'match';
    expect(core.acceptNotification(notification({ revision: 2 }), 'socket-a')).toMatchObject({
      ok: true,
    });
    core.goodbye(goodbye(1, { revision: 3 }), 'socket-a');
    expect(core.acceptNotification(notification({ revision: 4 }), 'socket-a')).toEqual({
      ok: false,
      reason: 'fenced',
    });
  });

  it('keeps source attribution separate from the coordinator target and other source revisions', () => {
    const core = createPresentationCore({ target, probePid: () => 'match' });
    core.acceptSnapshot(snapshot(), 'socket-a');
    core.acceptSnapshot(
      snapshot({ surfaceId: 'surface-b', connectionId: 'connection-b' }),
      'socket-b',
    );
    expect(
      core.acceptNotification(
        notification({ surfaceId: 'surface-b', connectionId: 'connection-b', sourceGeneration: 2 }),
        'socket-a',
      ),
    ).toEqual({ ok: false, reason: 'fenced' });
    expect(
      core.acceptNotification(
        notification({ surfaceId: 'surface-b', connectionId: 'connection-b', sourceGeneration: 2 }),
        'socket-b',
      ),
    ).toMatchObject({ ok: true, acceptedGeneration: 2 });
    expect(core.acceptNotification(notification(), 'socket-a')).toMatchObject({
      ok: true,
      acceptedGeneration: 1,
    });
  });
});

describe('presentation candidate transaction', () => {
  it('preserves state, generation, revision, receipt lease, and blocks on rejection', () => {
    let now = 10_000;
    const core = createPresentationCore({
      target,
      now: () => now,
      probePid: () => 'match',
    });
    const generation = acceptedGeneration(core.acceptSnapshot(snapshot(), 'socket-a'));
    const beforeBlocks = core.blocks();
    const beforeDiagnostics = core.diagnostics();

    now += PRESENTATION_RECEIPT_EXPIRY_MS - 1;
    expect(
      core.acceptSnapshot(
        snapshot({
          sourceGeneration: generation + 1,
          revision: 1,
          snapshots: [view('replacement')],
        }),
        'socket-a',
      ),
    ).toEqual({ ok: false, reason: 'fenced' });
    expect(core.blocks()).toBe(beforeBlocks);
    expect(core.diagnostics()).toEqual(beforeDiagnostics);

    now += 1;
    expect(core.maintain()).toEqual({ ok: true, changed: true });
    expect(core.isQuiescent()).toBe(true);
  });

  it('rejects stale revisions, wrong generations, and reused PIDs', () => {
    let pid = 'match';
    const core = createPresentationCore({
      target,
      probePid: () => pid,
    });
    const generation = acceptedGeneration(core.acceptSnapshot(snapshot(), 'socket-a'));
    expect(
      core.acceptSnapshot(snapshot({ sourceGeneration: generation, revision: 0 }), 'socket-a'),
    ).toEqual({ ok: false, reason: 'stale-revision' });
    expect(
      core.acceptSnapshot(snapshot({ sourceGeneration: generation + 1, revision: 1 }), 'socket-a'),
    ).toEqual({ ok: false, reason: 'fenced' });
    pid = 'reused';
    expect(
      core.acceptSnapshot(snapshot({ sourceGeneration: generation, revision: 1 }), 'socket-a'),
    ).toEqual({ ok: false, reason: 'dead-source' });
    expect(core.blocks()[0].producer).toBe('producer-a');
  });

  it('enforces 16 sources without consuming a generation on rejection', () => {
    const core = createPresentationCore({ target, probePid: () => 'match' });
    for (let index = 0; index < MAX_PRESENTATION_SOURCES; index += 1) {
      expect(
        core.acceptSnapshot(
          snapshot({
            surfaceId: `surface-${index}`,
            sessionId: `session-${index}`,
            runtimeId: `runtime-${index}`,
            pid: 5_000 + index,
            connectionId: `connection-${index}`,
            snapshots: [],
          }),
          `socket-${index}`,
        ),
      ).toMatchObject({ ok: true, acceptedGeneration: index + 1 });
    }
    expect(
      core.acceptSnapshot(
        snapshot({
          surfaceId: 'overflow',
          sessionId: 'overflow',
          runtimeId: 'overflow',
          pid: 9_999,
          connectionId: 'overflow',
          snapshots: [],
        }),
        'socket-overflow',
      ),
    ).toEqual({ ok: false, reason: 'source-limit' });
    expect(core.diagnostics()).toMatchObject({
      sourceCount: MAX_PRESENTATION_SOURCES,
      nextGeneration: MAX_PRESENTATION_SOURCES,
    });
  });
});

describe('presentation fencing and liveness', () => {
  it('rebinds stable reconnects and ignores the late old EOF', () => {
    const core = createPresentationCore({ target, probePid: () => 'match' });
    const generation = acceptedGeneration(core.acceptSnapshot(snapshot(), 'socket-old'));
    expect(
      core.acceptSnapshot(snapshot({ sourceGeneration: generation, revision: 1 }), 'socket-new'),
    ).toMatchObject({ ok: true, acceptedGeneration: generation });
    const blocks = core.blocks();
    expect(
      core.acceptSnapshot(
        snapshot({
          sourceGeneration: generation,
          revision: 2,
          snapshots: [view('late-old-socket')],
        }),
        'socket-old',
      ),
    ).toEqual({ ok: false, reason: 'fenced' });
    expect(core.blocks()).toBe(blocks);
    expect(core.connectionClosed('socket-old')).toEqual({ ok: true, changed: false });
    expect(core.diagnostics()).toMatchObject({ sourceCount: 1, connectedCount: 1 });
  });

  it('assigns new generations to takeovers and reconnects after grace', () => {
    let now = 0;
    const core = createPresentationCore({ target, now: () => now, probePid: () => 'match' });
    const first = acceptedGeneration(core.acceptSnapshot(snapshot(), 'socket-a'));
    const second = acceptedGeneration(
      core.acceptSnapshot(
        snapshot({ connectionId: 'connection-b', sourceGeneration: null, revision: 0 }),
        'socket-b',
      ),
    );
    expect(second).toBe(first + 1);
    expect(core.connectionClosed('socket-a')).toEqual({ ok: true, changed: false });

    core.connectionClosed('socket-b');
    now = PRESENTATION_DISCONNECT_GRACE_MS;
    core.maintain();
    expect(
      core.acceptSnapshot(
        snapshot({
          connectionId: 'connection-b',
          sourceGeneration: second,
          revision: 1,
        }),
        'socket-after-grace',
      ),
    ).toMatchObject({ ok: true, acceptedGeneration: second + 1 });
  });

  it('uses exact disconnect grace and receipt expiry boundaries', () => {
    let now = 0;
    const emptied = vi.fn();
    const core = createPresentationCore({
      target,
      now: () => now,
      probePid: () => 'unverifiable',
      onEmpty: emptied,
    });
    core.acceptSnapshot(snapshot(), 'socket-a');
    core.connectionClosed('socket-a');
    now = PRESENTATION_DISCONNECT_GRACE_MS - 1;
    expect(core.maintain()).toEqual({ ok: true, changed: false });
    now = PRESENTATION_DISCONNECT_GRACE_MS;
    expect(core.maintain()).toEqual({ ok: true, changed: true });
    expect(emptied).toHaveBeenCalledOnce();

    now = 100_000;
    core.acceptSnapshot(snapshot({ connectionId: 'connection-b' }), 'socket-b');
    now += PRESENTATION_RECEIPT_EXPIRY_MS - 1;
    expect(core.maintain()).toEqual({ ok: true, changed: false });
    now += 1;
    expect(core.maintain()).toEqual({ ok: true, changed: true });
    expect(PRESENTATION_MAINTENANCE_MS).toBe(30_000);
  });

  it('lets maintenance remove missing or reused accepted sources', () => {
    let pid = 'match';
    const core = createPresentationCore({ target, probePid: () => pid });
    core.acceptSnapshot(snapshot(), 'socket-a');
    pid = 'missing';
    expect(core.maintain()).toEqual({ ok: true, changed: true });

    pid = 'match';
    core.acceptSnapshot(snapshot({ connectionId: 'connection-b' }), 'socket-b');
    pid = 'reused';
    expect(core.maintain()).toEqual({ ok: true, changed: true });
  });

  it('removes only an exact newer goodbye and fences later traffic on that socket', () => {
    const core = createPresentationCore({ target, probePid: () => 'match' });
    const generation = acceptedGeneration(core.acceptSnapshot(snapshot(), 'socket-a'));
    expect(core.goodbye(goodbye(generation, { revision: 0 }), 'socket-a')).toEqual({
      ok: false,
      reason: 'fenced',
    });
    expect(core.goodbye(goodbye(generation), 'socket-old')).toEqual({
      ok: false,
      reason: 'fenced',
    });
    expect(core.goodbye(goodbye(generation), 'socket-a')).toMatchObject({
      ok: true,
      removed: true,
    });
    expect(core.blocks()).toEqual([]);
    expect(
      core.acceptSnapshot(snapshot({ sourceGeneration: generation, revision: 2 }), 'socket-a'),
    ).toEqual({ ok: false, reason: 'fenced' });
    expect(core.connectionClosed('socket-a')).toEqual({ ok: true, changed: false });
  });

  it('accepts replay into empty restarted memory with a coordinator-owned generation', () => {
    const first = createPresentationCore({ target, probePid: () => 'match' });
    const oldGeneration = acceptedGeneration(first.acceptSnapshot(snapshot(), 'socket-a'));
    const restarted = createPresentationCore({ target, probePid: () => 'match' });
    expect(
      restarted.acceptSnapshot(
        snapshot({ sourceGeneration: oldGeneration, revision: 1 }),
        'socket-replay',
      ),
    ).toMatchObject({ ok: true, acceptedGeneration: 1 });
    expect(restarted.blocks()).toHaveLength(1);
  });
});
