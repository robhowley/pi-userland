import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { heldMaterialState, lifecycleOracle } from './native-helpers/lifecycle-oracle.js';
import { nativeParityDriver } from './native-helpers/native-parity-driver.js';

type Json = Record<string, any>;
interface Case {
  name: string;
  input: Json;
  held?: boolean;
  deviation?: 'B1' | 'B2';
}
const fixtures = JSON.parse(
  readFileSync(
    new URL('../extensions/cmux-junction/wire-fixtures/v1.json', import.meta.url),
    'utf8',
  ),
);
const target = fixtures.target;
const now = 1_700_000_001_000;
const snapshot = (overrides: Json = {}): Json => ({ ...fixtures.valid[0].message, ...overrides });
const goodbye = (overrides: Json = {}): Json => ({
  ...fixtures.valid[1].message,
  ownerGeneration: 1,
  ...overrides,
});
const owner = (state = 'idle', overrides: Json = {}): Json => ({
  workspaceId: target.workspaceId,
  surfaceId: 'surface-a',
  sessionId: 'session-a',
  runtimeId: 'runtime-a',
  pid: 4321,
  processStartedAt: 1_700_000_000_000,
  connectionId: 'connection-a',
  ownerGeneration: 1,
  acceptedRevision: 0,
  heartbeatAt: now,
  connected: true,
  replayPending: false,
  disconnectedAt: null,
  liveness: 'live',
  snapshot: {
    state,
    toolName: state === 'tool-running' ? 'bash' : null,
    transitionAt: now,
    lastEventAt: state === 'idle' || state === 'unknown' ? null : now,
    compactionAt: state === 'compacting' ? now : null,
  },
  ...overrides,
});
const cases: Case[] = [];
const add = (name: string, input: Json, held = false, deviation?: Case['deviation']) =>
  cases.push({ name, input, held, ...(deviation ? { deviation } : {}) });
const trace = (name: string, actions: Json[], held = false, deviation?: Case['deviation']) =>
  add(name, { target, now, actions }, held, deviation);
const decode = (name: string, message: Json) => add(name, { op: 'decode', target, message });

for (const fixture of [...fixtures.valid, ...fixtures.invalid])
  decode(`wire fixture: ${fixture.name}`, fixture.message);
for (const key of Object.keys(snapshot())) {
  const missing = snapshot();
  delete missing[key];
  decode(`missing ${key}`, missing);
}
for (const key of ['workspaceId', 'surfaceId', 'sessionId', 'runtimeId', 'connectionId']) {
  for (const [label, value] of [
    ['empty', ''],
    ['256 ASCII', 'a'.repeat(256)],
    ['257 ASCII', 'a'.repeat(257)],
    ['256 UTF16', '🙂'.repeat(128)],
    ['258 UTF16', '🙂'.repeat(129)],
    ['NUL', 'a\0b'],
    ['newline', 'a\nb'],
    ['DEL', 'a\x7fb'],
    ['C1', 'a\x9fb'],
    ['number', 1],
    ['null', null],
    ['object', {}],
    ['array', []],
  ] as Array<[string, unknown]>)
    decode(`${key}: ${label}`, snapshot({ [key]: value }));
}
for (const key of [
  'pid',
  'processStartedAt',
  'ownerGeneration',
  'revision',
  'sentAt',
  'transitionAt',
  'lastEventAt',
  'compactionAt',
]) {
  for (const value of [
    null,
    false,
    '',
    '1',
    -1,
    0,
    0.5,
    1,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1,
    1e100,
  ]) {
    decode(`${key}: ${JSON.stringify(value)}`, snapshot({ [key]: value }));
  }
}
for (const toolName of [
  '',
  'a',
  'a'.repeat(64),
  'a'.repeat(65),
  'bash',
  'a._:+/@-9',
  '-bad',
  'a b',
  '🙂',
]) {
  decode(
    `tool name ${JSON.stringify(toolName)}`,
    snapshot({ state: 'tool-running', lastEventAt: now, toolName }),
  );
}
const line = JSON.stringify(snapshot());
for (const [name, value] of [
  ['empty', ''],
  ['array', '[]'],
  ['null', 'null'],
  ['malformed', '{'],
  ['newline', `${line}\n`],
  ['CR', `${line}\r`],
  ['NUL', `${line}\0`],
  ['16 KiB', line.padEnd(16 * 1024)],
  ['16 KiB plus1', line.padEnd(16 * 1024 + 1)],
  ['duplicate key last wins', line.replace('"revision":0', '"revision":-1,"revision":0')],
])
  add(`line ${name}`, { op: 'decode', target, line: value });

const states = [
  'idle',
  'thinking',
  'tool-running',
  'awaiting-input',
  'error',
  'compacting',
  'unknown',
];
for (const left of states) {
  for (const right of states)
    add(`aggregate ${left}/${right}`, {
      op: 'aggregate',
      now,
      owners: [owner(left), owner(right)],
    });
  for (const live of ['live', 'stale', 'dead'])
    add(`aggregate ${left} ${live}`, {
      op: 'aggregate',
      now,
      owners: [owner(left, { liveness: live })],
    });
  for (const timestamp of ['transitionAt', 'lastEventAt', 'compactionAt']) {
    for (const offset of [-600001, -600000, -120001, -120000, 0, 5000, 5001]) {
      const candidate = owner(left);
      candidate['snapshot'][timestamp] = now + offset;
      add(`aggregate ${left} ${timestamp} ${offset}`, {
        op: 'aggregate',
        now,
        owners: [candidate],
      });
    }
  }
}
add('aggregate empty', { op: 'aggregate', now, owners: [] });
for (const probe of ['match', 'missing', 'reused', 'unverifiable']) {
  for (const age of [-10001, -10000, -1, 0, 30000, 30001, 300000, 300001]) {
    for (const disconnectedAt of [null, 0, now]) {
      add(
        `liveness ${probe} age${age} disconnected${disconnectedAt}`,
        {
          op: 'classify',
          now,
          probe,
          owner: owner('idle', { heartbeatAt: now - age, disconnectedAt }),
        },
        false,
        probe === 'match' && disconnectedAt === 0 && age >= -10000 && age <= 30000
          ? 'B2'
          : undefined,
      );
    }
  }
}

trace('receipt time and same-status heartbeat', [
  { op: 'snapshot', message: snapshot({ sentAt: 1 }) },
  {
    op: 'snapshot',
    advance: 10000,
    message: snapshot({ ownerGeneration: 1, revision: 1, sentAt: 1 }),
  },
]);
trace('reconnect old EOF and fenced goodbye', [
  { op: 'snapshot', socket: 'old', message: snapshot() },
  { op: 'snapshot', socket: 'new', message: snapshot({ ownerGeneration: 1, revision: 1 }) },
  { op: 'goodbye', socket: 'old', message: goodbye() },
  { op: 'close', socket: 'old' },
  { op: 'close', socket: 'new' },
  { op: 'maintain', advance: 4999 },
  { op: 'maintain', advance: 1 },
  { op: 'snapshot', socket: 'fresh', message: snapshot({ ownerGeneration: 1, revision: 2 }) },
]);
trace('rejected stale revisions preserve owner', [
  { op: 'snapshot', message: snapshot() },
  ...[0, -1, 0.5].map((revision) => ({
    op: 'snapshot',
    message: snapshot({ ownerGeneration: 1, revision }),
  })),
  { op: 'snapshot', message: snapshot({ ownerGeneration: 2, revision: 1 }) },
]);
trace('physical socket cannot change surface', [
  { op: 'snapshot', message: snapshot() },
  {
    op: 'snapshot',
    message: snapshot({ surfaceId: 'surface-b', sessionId: 'other', connectionId: 'other' }),
  },
]);
trace('live owner survives dead replacement', [
  { op: 'snapshot', message: snapshot() },
  {
    op: 'snapshot',
    socket: 'other',
    probe: { default: 'match', 99: 'missing' },
    message: snapshot({ pid: 99, sessionId: 'other', connectionId: 'other' }),
  },
]);
trace(
  'B1: dead current owner is removed before maintenance',
  [
    { op: 'snapshot', message: snapshot() },
    { op: 'snapshot', probe: 'missing', message: snapshot({ ownerGeneration: 1, revision: 1 }) },
    { op: 'maintain' },
  ],
  false,
  'B1',
);
trace('desired persistence failure leaves generation unconsumed', [
  { op: 'snapshot', failNextPersist: 1, message: snapshot() },
  { op: 'snapshot', message: snapshot() },
]);
trace('failed durable EOF then maintenance', [
  { op: 'snapshot', message: snapshot() },
  { op: 'close', failNextPersist: 1 },
  { op: 'maintain' },
  { op: 'close' },
  { op: 'maintain', advance: 5000 },
]);
trace('active publication waits for heartbeat retry', [
  { op: 'snapshot', publishResult: { ok: false, outcome: 'timed-out' }, message: snapshot() },
  { op: 'advance', advance: 1000 },
  { op: 'snapshot', advance: 9000, message: snapshot({ ownerGeneration: 1, revision: 1 }) },
]);
trace('failed active set still requires final clear', [
  { op: 'snapshot', publishResult: { ok: false }, message: snapshot() },
  { op: 'goodbye', message: goodbye() },
  { op: 'advance', advance: 4999 },
  { op: 'advance', advance: 1 },
]);
trace('successful final clear retries persistence without another command', [
  { op: 'snapshot', message: snapshot() },
  { op: 'goodbye', message: goodbye() },
  { op: 'advance', advance: 5000, failNextPersist: 1 },
  { op: 'reconcile' },
]);
trace('final clear has three bounded attempts', [
  { op: 'snapshot', message: snapshot() },
  { op: 'goodbye', message: goodbye() },
  ...[5000, 499, 1, 999, 1, 9999].map((advance) => ({
    op: 'advance',
    advance,
    publishResult: { ok: false, outcome: 'exit-failed' },
  })),
  { op: 'reconcile', publishResult: { ok: false } },
]);
trace('reconnect cancels final clear', [
  { op: 'snapshot', message: snapshot() },
  { op: 'goodbye', message: goodbye() },
  {
    op: 'snapshot',
    advance: 1000,
    socket: 'fresh',
    message: snapshot({ ownerGeneration: 1, revision: 5 }),
  },
  { op: 'advance', advance: 4000 },
]);
trace('restored owner requires strictly newer revision', [
  { op: 'snapshot', message: snapshot() },
  { op: 'restart' },
  { op: 'snapshot', socket: 'fresh', message: snapshot({ ownerGeneration: 1 }) },
  { op: 'snapshot', socket: 'fresh', message: snapshot({ ownerGeneration: 1, revision: 1 }) },
]);
trace('restored owner without replay is cleared immediately at grace', [
  { op: 'snapshot', message: snapshot() },
  { op: 'restart' },
  { op: 'maintain', advance: 4999 },
  { op: 'maintain', advance: 1 },
]);
trace('live lease becomes stale then dead', [
  { op: 'snapshot', message: snapshot({ state: 'thinking', lastEventAt: now - 120001 }) },
  ...[30000, 1, 269999, 1].map((advance) => ({ op: 'maintain', advance })),
]);
trace('expired lease recovers on a fresh socket with a new generation', [
  { op: 'snapshot', message: snapshot() },
  { op: 'maintain', advance: 300001 },
  {
    op: 'snapshot',
    socket: 'fresh',
    message: snapshot({ ownerGeneration: 1, revision: 1 }),
  },
  { op: 'close', socket: 'socket-a' },
]);
trace(
  'held active publish completes after goodbye',
  [
    { op: 'snapshot', hold: true, message: snapshot() },
    { op: 'begin' },
    { op: 'goodbye', hold: true, message: goodbye() },
    { op: 'complete', result: { ok: true } },
    { op: 'advance', advance: 5000 },
  ],
  true,
);
trace(
  'held publish records attempted state before newer desired',
  [
    { op: 'snapshot', hold: true, message: snapshot() },
    { op: 'begin' },
    {
      op: 'snapshot',
      hold: true,
      message: snapshot({ ownerGeneration: 1, revision: 1, state: 'thinking', lastEventAt: now }),
    },
    { op: 'complete', result: { ok: true } },
  ],
  true,
);
trace(
  'successful set whose durable applied write fails is not repeated',
  [
    { op: 'snapshot', hold: true, message: snapshot() },
    { op: 'begin' },
    { op: 'complete', failNextPersist: 1, result: { ok: true } },
    { op: 'snapshot', message: snapshot({ ownerGeneration: 1, revision: 1 }) },
  ],
  true,
);

const validLedger = {
  schemaVersion: 1,
  target,
  nextGenerationBySurface: { 'surface-a': 1 },
  owners: [owner()],
  desired: { state: 'idle', label: 'Idle', revision: 1, transitionAt: now },
  applied: { state: 'idle', label: 'Idle', revision: 1, transitionAt: now },
  updatedAt: now,
};
add('valid initial ledger', { target, now, initialLedger: validLedger, actions: [] });
for (const [label, mutate] of [
  ['status field', (l: Json) => delete l['desired']['label']],
  ['status state', (l: Json) => (l['applied']['state'] = 'running')],
  ['status label', (l: Json) => (l['desired']['label'] = 'Definitely idle')],
  ['owner identity', (l: Json) => (l['owners'][0]['sessionId'] = '')],
  ['owner counter', (l: Json) => (l['nextGenerationBySurface']['surface-a'] = 0)],
  ['owner timestamp', (l: Json) => (l['owners'][0]['heartbeatAt'] = 'yesterday')],
  ['owner connection', (l: Json) => (l['owners'][0]['connected'] = false)],
  ['snapshot timestamp', (l: Json) => (l['owners'][0]['snapshot']['transitionAt'] = null)],
  ['snapshot shape', (l: Json) => delete l['owners'][0]['snapshot']['compactionAt']],
  ['target shape', (l: Json) => (l['target']['extra'] = true)],
  ['updatedAt', (l: Json) => (l['updatedAt'] = -1)],
  ['owner duplicate', (l: Json) => l['owners'].push(l['owners'][0])],
] as Array<[string, (value: Json) => unknown]>) {
  const ledger = structuredClone(validLedger);
  mutate(ledger);
  add(`corrupt ledger ${label}`, { target, now, initialLedger: ledger, actions: [] });
}
trace(
  'localeCompare order for Unicode and mixed case owners',
  ['z', 'A', 'a', '_', '-', 'é', 'e\u0301', '🙂', 'Ω'].map((surfaceId) => ({
    op: 'snapshot',
    socket: `socket-${surfaceId}`,
    message: snapshot({ surfaceId, sessionId: surfaceId, connectionId: surfaceId }),
  })),
);

// Surface and state choices repeat every lcm(3, 7) = 21 seeds.
for (let seed = 0; seed < 21; seed += 1) {
  const actions: Json[] = [];
  for (let index = 0; index < 12; index += 1) {
    const surface = (seed + index) % 3;
    const state = states[(seed * 3 + index) % states.length]!;
    actions.push({
      op: 'snapshot',
      advance: index * 37,
      socket: `s${surface}`,
      message: snapshot({
        surfaceId: `surface-${surface}`,
        sessionId: `session-${surface}`,
        connectionId: `connection-${surface}`,
        ownerGeneration: index < 3 ? null : 1,
        revision: index,
        state,
        toolName: state === 'tool-running' ? `tool-${index}` : null,
        lastEventAt: state === 'idle' || state === 'unknown' ? null : now,
        compactionAt: state === 'compacting' ? now : null,
      }),
    });
    if (index % 4 === 3) actions.push({ op: 'maintain' });
  }
  trace(`generated owner/state sequence ${seed}`, actions);
}

let expected: any[] = [];
let actual: any[] = [];
beforeAll(async () => {
  const executable = nativeParityDriver();
  const run = spawnSync(executable, [], {
    input:
      cases.map(({ input }) => JSON.stringify({ domain: 'lifecycle', ...input })).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 100 * 1024 * 1024,
  });
  if (run.error || run.status !== 0)
    throw new Error(`Native parity driver failed: ${run.error?.message ?? run.stderr}`);
  actual = run.stdout
    .trim()
    .split('\n')
    .map((text) => JSON.parse(text));
  expect(actual).toHaveLength(cases.length);
  expected = await Promise.all(cases.map(({ input }) => lifecycleOracle(input)));
}, 240_000);

describe(`native lifecycle parity (${cases.length} cases from existing fixtures and behavior)`, () => {
  it.each(cases.map((test, index) => ({ ...test, index })))(
    '$name',
    ({ index, held, deviation }) => {
      if (deviation === 'B2') {
        // The parity checkpoint reproduced !0 === true. Zero is now a real
        // disconnect timestamp; all other liveness boundary cases remain equal.
        expect(expected[index]).toBe('live');
        expect(actual[index]).toBe('stale');
        return;
      }
      if (deviation === 'B1') {
        const legacy = expected[index];
        expect(legacy.steps[1].result).toEqual({ ok: false, reason: 'dead' });
        expect(legacy.steps[1].ledger.owners).toHaveLength(1);
        expect(legacy.steps[1].ledger.desired.state).toBe('idle');
        expect(legacy.steps[1].ledger).toEqual(legacy.steps[0].ledger);

        const corrected = structuredClone(legacy);
        const removalLedger = {
          ...legacy.steps[1].ledger,
          owners: [],
          desired: { state: null, label: null, revision: 2, transitionAt: now },
        };
        // Removal now performs the state transition that previously waited for
        // maintenance. The ordinary clear grace and publication remain unchanged.
        expect(legacy.steps[2].ledger).toEqual(removalLedger);
        corrected.steps[1] = {
          ...corrected.steps[2],
          result: legacy.steps[1].result,
          ledger: removalLedger,
          writes: legacy.steps[1].writes + 1,
        };
        corrected.steps[2].writes += 1;
        corrected.events.splice(3, 0, { type: 'persist', ledger: removalLedger });
        expect(actual[index]).toEqual(corrected);
        return;
      }
      expect(held ? heldMaterialState(actual[index]) : actual[index]).toEqual(
        held ? heldMaterialState(expected[index]) : expected[index],
      );
    },
  );
});
