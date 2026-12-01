import { spawnSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { createPresentationCore } from './oracle/presentation-core.mjs';
import { createDescriptionPublisher } from './oracle/description-publisher.mjs';
import { MAX_PRESENTATION_J1_BYTES, projectPresentationJ1 } from './oracle/presentation-j1.mjs';
import { decodePresentationRequestLine } from '../extensions/cmux-junction/presentation-protocol.mjs';
import { nativeParityDriver } from './native-helpers/native-parity-driver.js';

type Json = any;
let binary: string;
beforeAll(() => {
  binary = nativeParityDriver();
}, 180_000);
const target = { socketPath: '/tmp/a/../cmux.sock', workspaceId: 'workspace-a' };
const reservation = {
  socketPath: '/tmp/a/../cmux.sock',
  windowId: 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA',
  workspaceId: 'BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB',
};

function native(cases: Json[]): Json[] {
  const result = spawnSync(binary, [], {
    input:
      cases.map((value) => (typeof value === 'string' ? value : JSON.stringify(value))).join('\n') +
      '\n',
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  expect(result.error, 'build native parity example before running this suite').toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const lines = result.stdout.trim().split('\n');
  expect(lines).toHaveLength(cases.length);
  return lines.map((line) => JSON.parse(line));
}

function view(key = 'p'): Json {
  return {
    producer: { key, label: `Producer ${key}` },
    items: [{ key: 'i', title: 'Item', rows: [{ value: 'Passed' }] }],
  };
}

function heavyViews(count: number): Json[] {
  return Array.from({ length: count }, (_, blockIndex) => ({
    producer: { key: `heavy-${String(blockIndex).padStart(2, '0')}`, label: 'Heavy' },
    items: Array.from({ length: 8 }, (_, itemIndex) => ({
      key: `item-${itemIndex}`,
      title: 'Item',
      summary: '%'.repeat(512),
      rows: [],
    })),
  }));
}

function snapshot(overrides: Json = {}): Json {
  return {
    protocol: 'pi-junction.presentation.v1',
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
    views: [view()],
    ...overrides,
  };
}

function goodbye(overrides: Json = {}): Json {
  const message = snapshot({ kind: 'goodbye', sourceGeneration: 1, revision: 1, ...overrides });
  delete message.views;
  return message;
}

function legacyPresentation(scenario: Json): Json {
  let now = scenario.now ?? 0;
  let probe = 'unverifiable';
  let capacityRejected = scenario.rejectCapacity ?? false;
  let projectionRevision = 0;
  const core = createPresentationCore({
    target: scenario.target,
    now: () => now,
    probePid: () => probe,
    capacity: () => !capacityRejected,
    ...(scenario.sourceIdOverride === undefined
      ? {}
      : { sourceId: () => scenario.sourceIdOverride }),
    onProjection: () => {
      projectionRevision += 1;
    },
  });
  return scenario.actions.map((action: Json) => {
    now = action.now ?? now;
    probe = action.probe ?? 'unverifiable';
    capacityRejected = action.rejectCapacity ?? capacityRejected;
    const socket = action.socket ?? 'socket-a';
    const result =
      action.op === 'snapshot'
        ? core.acceptSnapshot(action.message, socket)
        : action.op === 'goodbye'
          ? core.goodbye(action.message, socket)
          : action.op === 'close'
            ? core.connectionClosed(socket)
            : action.op === 'maintain'
              ? core.maintain()
              : null;
    return structuredClone({
      result,
      blocks: core.blocks(),
      projection: core.projection(),
      diagnostics: core.diagnostics(),
      projectionRevision,
      quiescent: core.isQuiescent(),
    });
  });
}

const action = (message: Json, extra: Json = {}) => ({ op: 'snapshot', message, ...extra });
function projection(label = 'Card'): Json {
  return projectPresentationJ1([
    {
      sourceId: 'a'.repeat(64),
      producer: { key: 'p', label },
      items: [{ key: 'i', title: 'Title', rows: [] }],
    },
  ]);
}
function list(description: Json): Json {
  return {
    window_id: reservation.windowId,
    workspaces: [{ id: reservation.workspaceId, description }],
  };
}

async function legacyDescription(scenario: Json): Promise<Json> {
  const pending: Array<{ args: string[]; shown: boolean; resolve: (value: Json) => void }> = [];
  const p = createDescriptionPublisher({
    reservation: scenario.reservation,
    workspaceId: scenario.workspaceId ?? scenario.reservation?.workspaceId ?? '',
    runCommand: (args: string[]) =>
      new Promise((resolve) => pending.push({ args, resolve, shown: false })),
  });
  const output: Json[] = [];
  const settle = async () => {
    for (let i = 0; i < 24; i += 1) await Promise.resolve();
  };
  for (const step of scenario.actions) {
    let result: Json = null;
    if (step.op === 'desired') {
      const value = step.projection;
      const frozen =
        value && typeof value === 'object'
          ? Object.freeze({
              ...value,
              ...(value.metrics ? { metrics: Object.freeze({ ...value.metrics }) } : {}),
            })
          : value;
      result = p.setDesired(frozen);
    } else if (step.op === 'reconcile') {
      void p.reconcile();
    } else if (step.op === 'next') {
      const item = pending[0];
      if (item && !item.shown) {
        item.shown = true;
        result = item.args;
      }
    } else if (step.op === 'complete') {
      const item = pending.shift();
      if (item)
        item.resolve({
          ok: step.ok ?? true,
          stdout: step.bytes
            ? Buffer.from(step.bytes)
            : Buffer.from(
                typeof step.stdout === 'string' ? step.stdout : JSON.stringify(step.stdout ?? null),
              ),
        });
    } else if (step.op === 'shutdown') {
      void p.shutdown();
    }
    await settle();
    output.push(
      structuredClone({
        result,
        diagnostics: p.diagnostics(),
        idle: p.isIdle(),
        needsClearRetry: p.needsClearRetry(),
      }),
    );
  }
  return output;
}

describe('native presentation differential parity', () => {
  it('matches projection rejection boundaries and URL handling', () => {
    const block = { sourceId: 'a'.repeat(64), ...view() };
    const blocks: Json[] = [
      [],
      null,
      {},
      [null],
      [1],
      [{ ...block, extra: true }],
      [{ ...block, sourceId: 'A'.repeat(64) }],
      [block, block],
    ];
    blocks.push(Array.from({ length: 65 }, () => block));
    blocks.push(
      Array.from({ length: 17 }, (_, i) => ({
        ...block,
        sourceId: i.toString(16).padStart(64, '0'),
      })),
    );
    for (const url of [
      'HTTPS://EXAMPLE.COM:0443/é',
      'https://example.com/' + 'é'.repeat(1014),
      'https:example.com',
      'https://[::1]:443/a',
      'https://example.com/a/../b?x=é#♥',
    ]) {
      blocks.push([
        {
          sourceId: 'a'.repeat(64),
          producer: view().producer,
          items: [{ key: 'i', title: 'T', rows: [], href: url }],
        },
      ]);
    }
    const results = native(blocks.map((value) => ({ domain: 'projection', blocks: value })));
    results.forEach((value, index) =>
      expect(value, `projection case ${index}`).toEqual(projectPresentationJ1(blocks[index])),
    );
  });

  it('accepts the exact aggregate byte ceiling and rejects one byte over', () => {
    const blocks: Json[] = Array.from({ length: 64 }, (_, blockIndex) => ({
      sourceId: 'a'.repeat(64),
      producer: {
        key: `p-${String(blockIndex).padStart(2, '0')}`,
        label: `Producer p-${String(blockIndex).padStart(2, '0')}`,
      },
      items: Array.from({ length: 8 }, (_, itemIndex) => ({
        key: `i-${itemIndex}`,
        title: `Title i-${itemIndex}`,
        rows: [],
      })),
    }));
    const base = projectPresentationJ1(blocks);
    expect(base.kind).toBe('set');
    let remaining = MAX_PRESENTATION_J1_BYTES - base.metrics.byteCount;
    expect(remaining).toBeGreaterThan(0);
    const items = blocks.flatMap((block) => block.items);
    for (const item of items) {
      if (remaining === 0) break;
      const length = Math.min(512, remaining + 1);
      item.summary = 'x'.repeat(length);
      remaining -= length - 1;
    }
    expect(remaining).toBe(0);
    const exact = structuredClone(blocks);
    const extensible = items.find(
      (item) => typeof item.summary === 'string' && item.summary.length < 512,
    );
    if (extensible) extensible.summary += 'x';
    else items.find((item) => !item.summary)!.summary = 'xxxx';
    const results = native([exact, blocks].map((blocks) => ({ domain: 'projection', blocks })));
    expect(results[0]).toEqual(projectPresentationJ1(exact));
    expect(results[0]).toMatchObject({
      kind: 'set',
      metrics: { byteCount: MAX_PRESENTATION_J1_BYTES },
    });
    expect(results[1]).toEqual(projectPresentationJ1(blocks));
    expect(results[1]).toMatchObject({
      kind: 'reject',
      code: 'capacity',
      limit: 'bytes',
      maximum: MAX_PRESENTATION_J1_BYTES,
      saturatedActual: MAX_PRESENTATION_J1_BYTES + 1,
      metrics: { byteCount: MAX_PRESENTATION_J1_BYTES + 1 },
    });
    expect(results[1]).not.toHaveProperty('j1');
    expect(results[1]).not.toHaveProperty('digest');
  });

  it('matches exact protocol acceptance, normalized values, and rejection reasons', () => {
    const messages: Json[] = [
      snapshot(),
      snapshot({ views: [] }),
      goodbye(),
      goodbye({ sourceGeneration: null }),
    ];
    for (const [key, values] of Object.entries({
      protocol: ['wrong', null],
      kind: ['wrong', null],
      pid: [0, -1, 1.5, 2 ** 53],
      revision: [-1, 1.5, 2 ** 53],
      processStartedAt: [-1, '0'],
      connectionId: ['', ' ', 'é', 'x'.repeat(64), 'x'.repeat(65)],
      workspaceId: ['', 'é'.repeat(128), 'é'.repeat(129), 'a\n'],
      sourceGeneration: [0, -1, 0.5, 1],
    }))
      for (const value of values) messages.push(snapshot({ [key]: value }));
    messages.push(
      snapshot({ extra: 1 }),
      snapshot({ views: [view('p'), view('p')] }),
      snapshot({ views: [view('z'), view('a')] }),
    );
    for (const url of [
      'http://example.com',
      'https://user@example.com',
      'https://example.com/a b',
      'https://example.com/\ufeff',
      'https://example.com:99999',
      'https://:@example.com',
    ]) {
      const v = view();
      v.items[0].href = url;
      messages.push(snapshot({ views: [v] }));
    }
    for (const progress of [
      null,
      {},
      { label: 'Done', value: -0, max: 1 },
      { label: 'Done', value: 2, max: 1 },
    ]) {
      const v = view();
      v.items[0].progress = progress;
      messages.push(snapshot({ views: [v] }));
    }
    const fullViews = Array.from({ length: 64 }, (_, index) => ({
      producer: { key: `p${String(index).padStart(2, '0')}`, label: 'P' },
      items: Array.from({ length: 8 }, (_, item) => ({
        key: `i${item}`,
        title: 'I',
        rows: Array.from({ length: 8 }, () => ({ value: 'V' })),
      })),
    }));
    messages.push(snapshot({ views: fullViews }));
    const over = structuredClone(fullViews);
    over[0]!.items[0]!.rows.push({ value: 'V' });
    messages.push(snapshot({ views: over }));
    const lines = messages.map((message) => JSON.stringify(message));
    const base = JSON.stringify(snapshot({ views: [] }));
    lines.push(
      base + ' '.repeat(528 * 1024 - Buffer.byteLength(base)),
      base + ' '.repeat(528 * 1024 - Buffer.byteLength(base) + 1),
      '[]',
      '{}\n',
      '{',
    );
    const results = native(lines.map((line) => ({ domain: 'presentation-protocol', line })));
    results.forEach((value, index) =>
      expect(value, `protocol case ${index}`).toEqual(decodePresentationRequestLine(lines[index])),
    );
  });

  it('rejects real aggregate overflow and accepts smaller same-revision retries', () => {
    const second = snapshot({
      surfaceId: 'surface-b',
      sessionId: 'session-b',
      runtimeId: 'runtime-b',
      pid: 4322,
      connectionId: 'connection-b',
      views: heavyViews(8),
    });
    const scenarios = [
      {
        target,
        actions: [
          action(snapshot({ views: heavyViews(64) })),
          action(snapshot({ views: [view('small')] })),
        ],
      },
      {
        target,
        actions: [
          action(snapshot({ views: heavyViews(48) })),
          action(second, { socket: 'socket-b' }),
          action(snapshot({ sourceGeneration: 1, revision: 1, views: heavyViews(56) })),
          action(snapshot({ sourceGeneration: 1, revision: 1, views: [view('small')] })),
        ],
      },
    ];
    const results = native(scenarios.map((scenario) => ({ domain: 'presentation', ...scenario })));
    results.forEach((result, index) =>
      expect(result).toEqual(legacyPresentation(scenarios[index])),
    );
    expect(results[0][0]).toMatchObject({
      result: { ok: false, reason: 'capacity' },
      projection: { kind: 'clear' },
      diagnostics: { sourceCount: 0, nextGeneration: 0 },
      projectionRevision: 0,
    });
    expect(results[0][1].result).toEqual({ ok: true, acceptedGeneration: 1, acceptedRevision: 0 });
    expect(results[1][0].result.ok).toBe(true);
    expect(results[1][1].result.ok).toBe(true);
    expect(results[1][2]).toEqual({ ...results[1][1], result: { ok: false, reason: 'capacity' } });
    expect(results[1][3].result).toEqual({ ok: true, acceptedGeneration: 1, acceptedRevision: 1 });
    expect(results[1][3].projection).not.toEqual(results[1][1].projection);
  });

  it('matches source ownership, leases, capacities, and deterministic event sequences', () => {
    const scenarios: Json[] = [
      {
        actions: [
          action(snapshot()),
          action(snapshot({ revision: 1, sourceGeneration: 1 })),
          action(snapshot({ revision: 1, sourceGeneration: 1 })),
          action(snapshot({ revision: 2, sourceGeneration: 2 })),
        ],
      },
      {
        actions: [
          action(snapshot()),
          { op: 'close', now: 1 },
          { op: 'maintain', now: 5000 },
          { op: 'maintain', now: 5001 },
          action(snapshot({ revision: 1, sourceGeneration: 1 }), { now: 5002 }),
        ],
      },
      {
        actions: [
          action(snapshot(), { socket: 'old' }),
          action(snapshot({ revision: 1, sourceGeneration: 1 }), { socket: 'new' }),
          { op: 'close', socket: 'old' },
          { op: 'goodbye', message: goodbye({ revision: 2 }), socket: 'old' },
          { op: 'goodbye', message: goodbye({ revision: 2 }), socket: 'new' },
          action(snapshot({ revision: 3 }), { socket: 'new' }),
          { op: 'close', socket: 'new' },
          action(snapshot({ revision: 3 }), { socket: 'new' }),
        ],
      },
      {
        actions: [
          action(snapshot({ views: [] })),
          { op: 'maintain', now: 59999 },
          { op: 'maintain', now: 60000 },
        ],
      },
      {
        sourceIdOverride: 'a'.repeat(64),
        actions: [
          action(snapshot()),
          action(snapshot({ surfaceId: 'other' }), { socket: 'other' }),
        ],
      },
      { sourceIdOverride: 'invalid', actions: [action(snapshot())] },
      {
        rejectCapacity: true,
        actions: [
          action(snapshot()),
          action(snapshot(), { rejectCapacity: false }),
          action(snapshot({ revision: 1 }), { now: 59999, rejectCapacity: true }),
          { op: 'maintain', now: 60000 },
        ],
      },
      {
        actions: [
          action(snapshot(), { probe: 'missing' }),
          action(snapshot()),
          { op: 'maintain', probe: 'reused' },
        ],
      },
      {
        actions: [
          action(snapshot({ workspaceId: 'wrong' })),
          action(snapshot({ kind: 'wrong' })),
          action(snapshot({ processStartedAt: 1e20 })),
          action(snapshot({ processStartedAt: 1e-7 }), { socket: 'tiny' }),
        ],
      },
      {
        actions: Array.from({ length: 17 }, (_, i) =>
          action(snapshot({ surfaceId: `s${i}` }), { socket: `s${i}` }),
        ),
      },
    ];
    let state = 0x1234abcd;
    const random = () => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return state >>> 0;
    };
    for (let n = 0; n < 30; n += 1) {
      let now = 0;
      const revisions = [0, 0, 0, 0];
      const actions: Json[] = [];
      for (let step = 0; step < 25; step += 1) {
        const id = random() % 4;
        now += random() % 12000;
        const choice = random() % 5;
        const revision = revisions[id] ?? 0;
        if (choice > 1) revisions[id] = revision + 1;
        actions.push(
          choice === 0
            ? { op: 'close', socket: `socket-${id}`, now }
            : choice === 1
              ? { op: 'maintain', now, probe: random() % 7 === 0 ? 'missing' : 'match' }
              : action(
                  snapshot({
                    surfaceId: `surface-${id}`,
                    connectionId: `connection-${id}`,
                    revision,
                    views: random() % 5 === 0 ? [] : [view(`p${random() % 3}`)],
                  }),
                  { socket: `socket-${id}`, now, probe: 'match' },
                ),
        );
      }
      scenarios.push({ actions });
    }
    const inputs = scenarios.map((scenario) => ({ target, ...scenario }));
    const results = native(inputs.map((scenario) => ({ domain: 'presentation', ...scenario })));
    results.forEach((result, index) =>
      expect(result, `presentation scenario ${index}`).toEqual(legacyPresentation(inputs[index])),
    );
  });

  it('matches source identity across equivalent JSON numeric spellings', () => {
    const inputs = [0, 1_700_000_000_000].map((startedAt) => {
      const first = JSON.stringify(action(snapshot({ processStartedAt: startedAt })));
      const second = JSON.stringify(
        action(snapshot({ processStartedAt: startedAt, sourceGeneration: 1, revision: 1 })),
      )
        .replace('"pid":4321', '"pid":4321.0')
        .replace(
          `"processStartedAt":${startedAt}`,
          `"processStartedAt":${startedAt === 0 ? '-0' : `${startedAt}.0`}`,
        );
      const last = JSON.stringify({
        op: 'goodbye',
        message: goodbye({ processStartedAt: startedAt, revision: 2 }),
      });
      return `{"domain":"presentation","target":${JSON.stringify(target)},"actions":[${first},${second},${last}]}`;
    });
    const results = native(inputs);
    results.forEach((result, index) =>
      expect(result).toEqual(legacyPresentation(JSON.parse(inputs[index]!))),
    );
  });

  it('matches description ownership, failure recovery, coalescing and shutdown', async () => {
    const first = projection('é');
    const second = projection('e\u0301');
    const clear = projectPresentationJ1([]);
    const desired = (p: Json) => ({ op: 'desired', projection: p });
    const next = { op: 'next' };
    const reconcile = { op: 'reconcile' };
    const complete = (value: Json, ok = true) => ({ op: 'complete', stdout: list(value), ok });
    const writeOk = { op: 'complete', ok: true };
    const scenarios: Json[] = [];
    for (const observed of [null, '', 'foreign', 'J1 old', first.j1]) {
      for (const intent of [first, clear])
        scenarios.push({
          reservation,
          actions: [desired(intent), reconcile, next, complete(observed), next],
        });
    }
    scenarios.push({
      reservation,
      actions: [
        desired(first),
        reconcile,
        next,
        complete(null),
        next,
        writeOk,
        next,
        complete(first.j1),
        desired(second),
        reconcile,
        next,
        complete(first.j1),
        next,
        writeOk,
        next,
        complete(second.j1),
        desired(clear),
        reconcile,
        next,
        complete(second.j1),
        next,
        writeOk,
        next,
        complete(null),
      ],
    });
    scenarios.push({
      reservation,
      actions: [
        desired(first),
        reconcile,
        next,
        complete(null),
        next,
        { op: 'complete', ok: false },
        desired(second),
        reconcile,
        next,
        complete(first.j1),
        next,
        writeOk,
        next,
        complete(second.j1),
      ],
    });
    scenarios.push({
      reservation,
      actions: [
        desired(first),
        reconcile,
        next,
        complete(null),
        next,
        writeOk,
        next,
        complete('foreign'),
        reconcile,
        next,
      ],
    });
    scenarios.push({
      reservation,
      actions: [
        desired(first),
        reconcile,
        next,
        desired(second),
        reconcile,
        desired(clear),
        reconcile,
        complete(null),
        next,
        writeOk,
        next,
        complete(first.j1),
        next,
        complete(first.j1),
        next,
        writeOk,
        next,
        complete(null),
      ],
    });
    scenarios.push({
      reservation,
      actions: [
        desired(first),
        reconcile,
        next,
        { op: 'shutdown' },
        complete(null),
        next,
        desired(clear),
      ],
    });
    scenarios.push({
      reservation,
      actions: [
        desired(first),
        reconcile,
        next,
        complete(null),
        next,
        { op: 'shutdown' },
        writeOk,
        next,
        complete(first.j1),
        next,
      ],
    });
    for (const bytes of [[255], [239, 187, 191, 123, 125], [123]])
      scenarios.push({
        reservation,
        actions: [
          desired(clear),
          reconcile,
          next,
          { op: 'complete', bytes, ok: true },
          next,
          reconcile,
          next,
          complete(null),
        ],
      });
    for (const invalid of [
      null,
      {},
      { ...reservation, socketPath: 'relative' },
      { ...reservation, extra: true },
    ])
      scenarios.push({
        reservation: invalid,
        actions: [desired(first), reconcile, next, desired(clear)],
      });
    const results = native(scenarios.map((scenario) => ({ domain: 'description', ...scenario })));
    for (let i = 0; i < scenarios.length; i += 1)
      expect(results[i], `description scenario ${i}`).toEqual(
        await legacyDescription(scenarios[i]),
      );
  });
});
