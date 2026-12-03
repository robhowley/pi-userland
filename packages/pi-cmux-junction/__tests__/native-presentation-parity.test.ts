import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

function view(producer = 'p'): Json {
  return { producer, statuses: [{ key: 'i', value: 'Passed' }] };
}

const fixture = JSON.parse(
  readFileSync(
    new URL('../extensions/cmux-junction/wire-fixtures/public-events.json', import.meta.url),
    'utf8',
  ),
);

function snapshot(overrides: Json = {}): Json {
  return {
    protocol: fixture.protocol,
    kind: 'snapshot',
    ...fixture.identity,
    snapshots: [view()],
    ...overrides,
  };
}

function goodbye(overrides: Json = {}): Json {
  const message = snapshot({ kind: 'goodbye', sourceGeneration: 1, revision: 1, ...overrides });
  delete message.snapshots;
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
        : action.op === 'notify'
          ? core.acceptNotification(action.message, socket)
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
  it('checks shared public fixtures against explicit expectations in both decoders', () => {
    const cases: Array<{ name: string; message: Json; valid: boolean; reason?: string }> = [];
    for (const test of fixture.status) {
      // Empty public snapshots withdraw locally; a wire source has no empty producer blocks.
      cases.push({
        name: test.name,
        message: snapshot({
          snapshots: test.valid && test.input.statuses.length === 0 ? [] : [test.input],
        }),
        valid: test.valid,
      });
    }
    for (const test of fixture.notification) {
      const message = snapshot({
        kind: 'notify',
        sourceGeneration: 1,
        revision: 1,
        notification: test.input,
      });
      delete message.snapshots;
      cases.push({ name: test.name, message, valid: test.valid });
    }
    for (const effect of [
      'desktop',
      'sound',
      'record',
      'markUnread',
      'reorderWorkspace',
      'paneFlash',
      'command',
    ]) {
      for (const value of [true, false, null, 0, 'false']) {
        const message = snapshot({
          kind: 'notify',
          sourceGeneration: 1,
          revision: 1,
          notification: { producer: 'p', title: 'T', effects: { [effect]: value } },
        });
        delete message.snapshots;
        cases.push({
          name: `${effect}=${JSON.stringify(value)}`,
          message,
          valid: typeof value === 'boolean',
        });
      }
    }
    for (const test of fixture.wireRejections) {
      cases.push({
        name: test.name,
        message: {
          ...snapshot({ snapshots: [{ producer: 'p', statuses: [{ key: 'i', value: 'One' }] }] }),
          ...test.patch,
        },
        valid: false,
        reason: test.reason,
      });
    }
    // JSON has no undefined. Its omission and hostile objects are proved at TS ingress.
    const results = native(
      cases.map(({ message }) => ({ domain: 'presentation-protocol', message })),
    );
    cases.forEach((test, index) => {
      const js = decodePresentationRequestLine(JSON.stringify(test.message));
      expect(js.ok, test.name).toBe(test.valid);
      expect(results[index], test.name).toEqual(js);
      if (test.valid && 'value' in js) expect(js.value, test.name).toEqual(test.message);
      if (test.reason) expect(js, test.name).toEqual({ ok: false, reason: test.reason });
    });
  });

  it('rejects isolated JSON surrogate escapes at each parser boundary without equating rejection internals', () => {
    for (const surrogate of ['\ud800', '\udfff']) {
      const notification = snapshot({
        kind: 'notify',
        sourceGeneration: 1,
        notification: { producer: 'p', title: surrogate },
      });
      delete notification.snapshots;
      const cases = [
        { message: snapshot({ workspaceId: surrogate }), reason: 'identity' },
        { message: snapshot({ snapshots: [view(surrogate)] }), reason: 'snapshot' },
        {
          message: snapshot({
            snapshots: [{ producer: 'p', statuses: [{ key: 'k', value: surrogate }] }],
          }),
          reason: 'snapshot',
        },
        { message: notification, reason: 'notification' },
      ];
      const lines = cases.map(({ message }) => JSON.stringify(message));
      const results = native(lines.map((line) => ({ domain: 'presentation-protocol', line })));
      cases.forEach((test, index) => {
        expect(decodePresentationRequestLine(lines[index])).toEqual({
          ok: false,
          reason: test.reason,
        });
        // serde refuses an unpaired escape before field validation; JSON.parse does not.
        expect(results[index]).toEqual({ ok: false, reason: 'json' });
      });
    }
    const validPair = snapshot({
      snapshots: [{ producer: 'p', statuses: [{ key: 'k', value: '😀' }] }],
    });
    expect(
      native([{ domain: 'presentation-protocol', line: JSON.stringify(validPair) }])[0],
    ).toEqual({ ok: true, value: validPair });
  });

  it('matches identity, aggregate capacity, numeric and line rejection precision', () => {
    const messages: Json[] = [
      snapshot(),
      snapshot({ snapshots: [] }),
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
    const full = Array.from({ length: 64 }, (_, index) => ({
      producer: `p${String(index).padStart(2, '0')}`,
      statuses: Array.from({ length: 8 }, (_, entry) => ({ key: `i${entry}`, value: 'V' })),
    }));
    messages.push(snapshot({ snapshots: full }));
    const over = structuredClone(full);
    over[0]!.statuses.push({ key: 'extra', value: 'V' });
    messages.push(snapshot({ snapshots: over }));
    const lines = messages.map((message) => JSON.stringify(message));
    const base = JSON.stringify(snapshot({ snapshots: [] }));
    const lineStart = lines.length;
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
    expect(results[3]).toEqual({ ok: false, reason: 'generation' });
    expect(results[lineStart - 2].ok).toBe(true);
    expect(results[lineStart - 1]).toEqual({ ok: false, reason: 'capacity' });
    expect(
      results.slice(lineStart).map((result) => (result.ok ? 'accepted' : result.reason)),
    ).toEqual(['accepted', 'line', 'type', 'line', 'json']);
  });

  it('proves UTF-8 field caps, compact JSON budget and the maximum full-source envelope', () => {
    const cases: Array<{ message: Json; valid: boolean }> = [];
    const status = (entry: Json, valid: boolean, producer = 'p') =>
      cases.push({
        message: snapshot({
          snapshots: [{ producer, statuses: [{ key: 'i', value: 'V', ...entry }] }],
        }),
        valid,
      });
    for (const [field, maximum, text] of [
      ['key', 128, 'é'],
      ['value', 1024, 'é'],
      ['icon', 128, 'é'],
    ] as const) {
      status({ [field]: text.repeat(maximum / 2) }, true);
      status({ [field]: text.repeat(maximum / 2) + 'x' }, false);
    }
    status({}, true, 'é'.repeat(64));
    status({}, false, 'é'.repeat(64) + 'x');
    // U+FEFF is not Unicode White_Space. Both normalizers preserve this valid URL path.
    for (const url of ['http://example.com', 'https://example.com', 'https://example.com/\ufeff'])
      status({ url }, true);
    for (const url of [
      'ftp://example.com',
      'https://user@example.com',
      'https://example.com/a b',
      'https://example.com/\u00a0',
      'https://example.com:99999',
    ])
      status({ url }, false);
    const url = 'http://example.com/';
    status({ url: url + 'x'.repeat(2048 - url.length) }, true);
    status({ url: url + 'x'.repeat(2049 - url.length) }, false);
    status({ value: `[link](${url}${'x'.repeat(1024)})`, format: 'markdown' }, false);
    for (const [field, maximum] of [
      ['title', 256],
      ['subtitle', 256],
      ['body', 4096],
    ] as const) {
      for (const extra of [0, 1]) {
        const message = snapshot({
          kind: 'notify',
          sourceGeneration: 1,
          notification: {
            producer: 'p',
            title: 'T',
            [field]: 'é'.repeat(maximum / 2) + 'x'.repeat(extra),
          },
        });
        delete message.snapshots;
        cases.push({ message, valid: extra === 0 });
      }
    }
    const maxSnapshot = (producer: string) => {
      const value = {
        producer,
        statuses: Array.from({ length: 8 }, (_, index) => ({
          key: String(index),
          value: index < 7 ? 'x'.repeat(1000) : 'x',
        })),
      };
      value.statuses[7]!.value += 'x'.repeat(8192 - Buffer.byteLength(JSON.stringify(value)));
      expect(Buffer.byteLength(JSON.stringify(value))).toBe(8192);
      return value;
    };
    for (const count of [32, 33]) {
      cases.push({
        message: snapshot({
          snapshots: [
            {
              producer: 'p',
              statuses: Array.from({ length: count }, (_, index) => ({
                key: String(index),
                value: 'V',
              })),
            },
          ],
        }),
        valid: count === 32,
      });
    }
    const full = Array.from({ length: 64 }, (_, index) =>
      maxSnapshot(`p${String(index).padStart(2, '0')}`),
    );
    const fullMessage = snapshot({
      snapshots: full,
      workspaceId: 'é'.repeat(128),
      surfaceId: 'é'.repeat(128),
      sessionId: 'é'.repeat(128),
      runtimeId: 'é'.repeat(128),
      connectionId: 'x'.repeat(64),
      pid: Number.MAX_SAFE_INTEGER,
      revision: Number.MAX_SAFE_INTEGER,
      sourceGeneration: Number.MAX_SAFE_INTEGER,
      processStartedAt: Number.MAX_VALUE,
    });
    expect(Buffer.byteLength(JSON.stringify(fullMessage))).toBeLessThan(528 * 1024);
    cases.push({ message: fullMessage, valid: true });
    const over = maxSnapshot('p');
    over.statuses[7]!.value += 'x';
    cases.push({ message: snapshot({ snapshots: [over] }), valid: false });
    // JSON escaping counts, not only UTF-8 display bytes.
    cases.push({
      message: snapshot({
        snapshots: [
          {
            producer: 'p',
            statuses: Array.from({ length: 4 }, (_, index) => ({
              key: String(index),
              value: '"'.repeat(1024),
            })),
          },
        ],
      }),
      valid: false,
    });
    const results = native(
      cases.map(({ message }) => ({ domain: 'presentation-protocol', message })),
    );
    cases.forEach(({ message, valid }, index) => {
      const js = decodePresentationRequestLine(JSON.stringify(message));
      expect(js.ok, `cap case ${index}`).toBe(valid);
      expect(results[index], `cap case ${index}`).toEqual(js);
    });
  });

  it('uses UTF-8 byte ordering, not UTF-16 ordering for producer IDs', () => {
    const ordered = ['a', 'é', '\ue000', '😀'].map(view);
    const messages = [
      snapshot({ snapshots: ordered }),
      snapshot({ snapshots: [view('😀'), view('\ue000')] }),
    ];
    const results = native(
      messages.map((message) => ({ domain: 'presentation-protocol', message })),
    );
    expect(results[0]).toEqual({ ok: true, value: messages[0] });
    expect(results[1]).toEqual({ ok: false, reason: 'producer-order' });
    messages.forEach((message, i) =>
      expect(decodePresentationRequestLine(JSON.stringify(message))).toEqual(results[i]),
    );
  });

  it('matches source ownership, leases, and deterministic event sequences', () => {
    const notice = (revision: number, overrides: Json = {}) => {
      const message = snapshot({
        kind: 'notify',
        sourceGeneration: 1,
        revision,
        notification: { producer: 'p', title: 'Done' },
        ...overrides,
      });
      delete message.snapshots;
      return { op: 'notify', message };
    };
    const scenarios: Json[] = [
      {
        actions: [
          notice(1),
          action(snapshot({ snapshots: [] })),
          notice(1),
          notice(1),
          notice(2),
          { op: 'close' },
          notice(3),
        ],
      },
      {
        actions: [
          action(snapshot()),
          notice(1),
          action(snapshot({ sourceGeneration: 1, revision: 1 })),
          { ...notice(2), probe: 'reused' },
          notice(2),
          { op: 'goodbye', message: goodbye({ revision: 3 }) },
          notice(4),
        ],
      },
      {
        actions: [
          action(snapshot()),
          action(snapshot({ sourceGeneration: 1, revision: 1 }), { socket: 'new' }),
          notice(2),
          { ...notice(2), socket: 'new' },
          { op: 'close', socket: 'socket-a' },
          { ...notice(3), socket: 'new' },
        ],
      },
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
          action(snapshot({ snapshots: [] })),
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
                    snapshots: random() % 5 === 0 ? [] : [view(`p${random() % 3}`)],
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
    results.forEach((result, index) => {
      expect(result[0].result).toMatchObject({ ok: true, acceptedGeneration: 1 });
      expect(result.at(-1).quiescent).toBe(true);
      expect(result).toEqual(legacyPresentation(JSON.parse(inputs[index]!)));
    });
  });
});
