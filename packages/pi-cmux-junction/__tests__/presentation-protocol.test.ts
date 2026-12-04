import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createPresentationAck,
  createPresentationRejection,
  decodePresentationRequest,
  decodePresentationRequestLine,
  decodePresentationResponseLine,
  PRESENTATION_PROTOCOL,
  MAX_PRESENTATION_REQUEST_LINE_BYTES,
  MAX_PRESENTATION_RESPONSE_LINE_BYTES,
  normalizePublicStatusSnapshot,
  normalizePublicNotificationRequest,
} from '../extensions/cmux-junction/presentation-protocol.mjs';

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    protocol: PRESENTATION_PROTOCOL,
    kind: 'snapshot',
    workspaceId: 'w',
    surfaceId: 's',
    sessionId: 'session',
    runtimeId: 'runtime',
    pid: 42,
    processStartedAt: 1000,
    connectionId: 'connection',
    sourceGeneration: null,
    revision: 0,
    snapshots: [{ producer: 'p', statuses: [{ key: 'k', value: 'v' }] }],
    ...overrides,
  };
}
function notify() {
  const common = snapshot();
  Reflect.deleteProperty(common, 'snapshots');
  return {
    ...common,
    kind: 'notify',
    sourceGeneration: 7,
    notification: {
      producer: 'p',
      title: 'title',
      body: 'a\tb\r\nc',
      effects: { desktop: false, command: true },
    },
  };
}
function goodbye() {
  const common = snapshot();
  Reflect.deleteProperty(common, 'snapshots');
  return { ...common, kind: 'goodbye', sourceGeneration: 7 };
}

describe('presentation v2 protocol', () => {
  it('matches shared public fixtures without requiring the Rust parity driver', () => {
    const fixture = JSON.parse(
      readFileSync(new URL('./wire-fixtures/public-events.json', import.meta.url), 'utf8'),
    );
    expect(fixture.protocol).toBe(PRESENTATION_PROTOCOL);
    for (const [cases, normalize] of [
      [fixture.status, normalizePublicStatusSnapshot],
      [fixture.notification, normalizePublicNotificationRequest],
    ] as const) {
      for (const entry of cases) {
        const result = normalize(entry.input);
        expect(result.ok, entry.name).toBe(entry.valid);
        if (entry.valid) expect(result.value, entry.name).toEqual(entry.input);
      }
    }
    for (const entry of fixture.wireRejections)
      expect(decodePresentationRequest(snapshot(entry.patch)), entry.name).toEqual({
        ok: false,
        reason: entry.reason,
      });
  });

  it('hard cuts over exact envelopes, copies data and preserves omitted native fields', () => {
    expect(PRESENTATION_PROTOCOL).toBe('pi-junction.presentation.v2');
    for (const input of [snapshot(), snapshot({ snapshots: [] }), notify(), goodbye()]) {
      const result = decodePresentationRequest(input);
      expect(result).toEqual({ ok: true, value: input });
      if ('value' in result) expect(Object.isFrozen(result.value)).toBe(true);
    }
    const input = snapshot();
    const decoded = decodePresentationRequest(input);
    input.snapshots[0]!.statuses[0]!.value = 'mutated';
    if ('value' in decoded) {
      expect(decoded.value.snapshots[0].statuses[0]).toEqual({ key: 'k', value: 'v' });
      expect(Object.isFrozen(decoded.value.snapshots[0].statuses[0])).toBe(true);
    }
    expect(
      decodePresentationRequest(snapshot({ protocol: 'pi-junction.presentation.v1' })),
    ).toEqual({ ok: false, reason: 'protocol' });
    expect(decodePresentationRequest(snapshot({ views: [] }))).toEqual({
      ok: false,
      reason: 'fields',
    });
  });

  it.each([
    snapshot({ sentAt: 1 }),
    snapshot({ kind: 'update' }),
    snapshot({ sourceGeneration: 0 }),
    snapshot({ pid: 0 }),
    snapshot({ revision: -1 }),
    snapshot({ workspaceId: '\0' }),
    snapshot({ snapshots: [{ producer: 'p', statuses: [] }] }),
    snapshot({ snapshots: [{ producer: 'p', statuses: [{ key: 'k', value: 'a\u2028b' }] }] }),
    snapshot({ snapshots: [{ producer: 'p', statuses: [{ key: 'k', value: '--deploy' }] }] }),
    snapshot({
      snapshots: [{ producer: 'p', statuses: [{ key: 'k', value: 'v', priority: 10000 }] }],
    }),
    { ...notify(), sourceGeneration: null },
    { ...notify(), snapshots: [] },
    { ...notify(), notification: { producer: 'p', title: 'title', effects: { command: 'echo' } } },
    { ...goodbye(), sourceGeneration: null },
  ])('rejects invalid shape %#', (input) =>
    expect(decodePresentationRequest(input).ok).toBe(false),
  );

  it('orders unique producers by UTF-8 rather than UTF-16 and enforces aggregate capacities', () => {
    const make = (producer: string, count = 1) => ({
      producer,
      statuses: Array.from({ length: count }, (_, i) => ({ key: String(i), value: 'v' })),
    });
    expect(decodePresentationRequest(snapshot({ snapshots: [make('\ue000'), make('𐀀')] })).ok).toBe(
      true,
    );
    for (const snapshots of [
      [make('𐀀'), make('\ue000')],
      [make('p'), make('p')],
    ])
      expect(decodePresentationRequest(snapshot({ snapshots }))).toEqual({
        ok: false,
        reason: 'producer-order',
      });
    const full = Array.from({ length: 16 }, (_, i) => make(String(i).padStart(2, '0'), 32));
    expect(decodePresentationRequest(snapshot({ snapshots: full })).ok).toBe(true);
    expect(decodePresentationRequest(snapshot({ snapshots: [...full, make('z')] }))).toEqual({
      ok: false,
      reason: 'capacity',
    });
    expect(
      decodePresentationRequest(
        snapshot({
          snapshots: Array.from({ length: 65 }, (_, i) => make(String(i).padStart(2, '0'))),
        }),
      ),
    ).toEqual({ ok: false, reason: 'snapshots' });
  });

  it('fits 64 individually maximal 8192-byte events plus worst-case escaped identity into 528 KiB', () => {
    const snapshots = Array.from({ length: 64 }, (_, i) => {
      const result = {
        producer: String(i).padStart(2, '0'),
        statuses: Array.from({ length: 8 }, (_, j) => ({ key: String(j), value: 'x'.repeat(990) })),
      };
      let remaining = 8192 - Buffer.byteLength(JSON.stringify(result));
      for (const entry of result.statuses) {
        const added = Math.min(remaining, 1024 - entry.value.length);
        entry.value += 'x'.repeat(added);
        remaining -= added;
      }
      expect(Buffer.byteLength(JSON.stringify(result))).toBe(8192);
      return result;
    });
    const input = snapshot({
      workspaceId: '"'.repeat(256),
      surfaceId: '"'.repeat(256),
      sessionId: '"'.repeat(256),
      runtimeId: '"'.repeat(256),
      connectionId: 'x'.repeat(64),
      pid: Number.MAX_SAFE_INTEGER,
      revision: Number.MAX_SAFE_INTEGER,
      sourceGeneration: Number.MAX_SAFE_INTEGER,
      processStartedAt: Number.MAX_VALUE,
      snapshots,
    });
    expect(Buffer.byteLength(JSON.stringify(input))).toBeLessThan(
      MAX_PRESENTATION_REQUEST_LINE_BYTES,
    );
    expect(decodePresentationRequest(input).ok).toBe(true);
  });

  it('bounds request framing and invalid JSON without accepting multiple lines', () => {
    for (const line of [
      'null',
      '[]',
      '{',
      JSON.stringify(snapshot()) + '\n',
      'x'.repeat(MAX_PRESENTATION_REQUEST_LINE_BYTES + 1),
    ])
      expect(decodePresentationRequestLine(line).ok).toBe(false);
  });

  it('requires exact response identity, kind, revision and generation for notification admission', () => {
    for (const message of [snapshot(), notify(), goodbye()]) {
      const ack = createPresentationAck(message, 7);
      expect(decodePresentationResponseLine(JSON.stringify(ack), message)).toEqual(ack);
      const rejection = createPresentationRejection(message, 'notification-capacity');
      expect(decodePresentationResponseLine(JSON.stringify(rejection), message)).toEqual(rejection);
      for (const overrides of [
        { surfaceId: 'other' },
        { acceptedRevision: 99 },
        { acceptedKind: 'bogus' },
        { extra: true },
        { protocol: 'pi-junction.presentation.v1' },
      ])
        expect(
          decodePresentationResponseLine(JSON.stringify({ ...ack, ...overrides }), message),
        ).toBe(null);
      if (message.kind !== 'snapshot')
        expect(
          decodePresentationResponseLine(
            JSON.stringify({ ...ack, acceptedGeneration: 8 }),
            message,
          ),
        ).toBe(null);
      expect(
        decodePresentationResponseLine(
          'x'.repeat(MAX_PRESENTATION_RESPONSE_LINE_BYTES + 1),
          message,
        ),
      ).toBe(null);
    }
  });
});
