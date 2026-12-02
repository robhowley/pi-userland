import { spawnSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import { createPresentationCore } from './oracle/presentation-core.mjs';
import { decodePresentationRequestLine } from '../extensions/cmux-junction/presentation-protocol.mjs';
import { nativeParityDriver } from './native-helpers/native-parity-driver.js';

type Json = any;
let binary: string;
beforeAll(() => {
  binary = nativeParityDriver();
}, 180_000);
const target = { socketPath: '/tmp/a/../cmux.sock', workspaceId: 'workspace-a' };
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
  const core = createPresentationCore({
    target: scenario.target,
    now: () => now,
    probePid: () => probe,
    ...(scenario.sourceIdOverride === undefined
      ? {}
      : { sourceId: () => scenario.sourceIdOverride }),
  });
  return scenario.actions.map((action: Json) => {
    now = action.now ?? now;
    probe = action.probe ?? 'unverifiable';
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
      diagnostics: core.diagnostics(),
      quiescent: core.isQuiescent(),
    });
  });
}

const action = (message: Json, extra: Json = {}) => ({ op: 'snapshot', message, ...extra });
describe('native producer protocol and state parity', () => {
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

  it('matches source ownership, leases, and deterministic event sequences', () => {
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
});
