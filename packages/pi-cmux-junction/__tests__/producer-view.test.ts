import { describe, expect, it, vi } from 'vitest';
import {
  createStatusStore,
  normalizeStatusSnapshot,
  normalizeNotificationRequest,
} from '../extensions/cmux-junction/producer-view.js';

const status = (producer = 'p', value = 'ready') => ({ producer, statuses: [{ key: 'k', value }] });
const notification = (overrides = {}) => ({ producer: 'p', title: 'Ready', ...overrides });

describe('public event validation', () => {
  it('copies and freezes accepted data, omits undefined, and does not insert output defaults', () => {
    const input = {
      producer: ' Exact 🟢 ',
      statuses: [{ key: ' Key ', value: ' final ', icon: undefined, priority: undefined }],
    };
    const result = normalizeStatusSnapshot(input);
    expect(result).toEqual({
      ok: true,
      value: { producer: ' Exact 🟢 ', statuses: [{ key: ' Key ', value: ' final ' }] },
    });
    if (!result.ok) throw new Error('valid snapshot rejected');
    input.statuses[0]!.value = 'changed';
    expect(result.value.statuses[0]?.value).toBe(' final ');
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.statuses)).toBe(true);
    expect(Object.isFrozen(result.value.statuses[0])).toBe(true);
    const effects = { desktop: false, command: undefined, sound: true };
    const notify = normalizeNotificationRequest(notification({ subtitle: undefined, effects }));
    effects.desktop = true;
    expect(notify).toEqual({
      ok: true,
      value: notification({ effects: { desktop: false, sound: true } }),
    });
    if (notify.ok) expect(Object.isFrozen(notify.value.effects)).toBe(true);
  });

  it.each([
    status('', 'ready'),
    status('   '),
    status('a\tb'),
    status('a\u2028b'),
    status('\ud800'),
    { ...status(), extra: undefined },
    { ...status(), statuses: [null] },
    { ...status(), statuses: [{ key: 'k', value: 'ready', extra: true }] },
    { ...status(), statuses: [{ key: 'k', value: 'ready', format: null }] },
    { ...status(), statuses: [{ key: 'k', value: 'ready', icon: null }] },
    { ...status(), statuses: [{ key: 'k', value: 'ready', color: 'red' }] },
    { ...status(), statuses: [{ key: 'k', value: 'ready', priority: 1.5 }] },
    { ...status(), statuses: [{ key: 'k', value: 'ready', priority: 10000 }] },
    { ...status(), statuses: [{ key: 'k', value: 'ready', priority: NaN }] },
    { ...status(), statuses: [{ key: 'k', value: 'ready', format: 'md' }] },
    { ...status(), statuses: [status().statuses[0], status().statuses[0]] },
    {
      ...status(),
      statuses: Array.from({ length: 33 }, (_, i) => ({ key: String(i), value: 'v' })),
    },
  ])('rejects invalid status data %#', (value) =>
    expect(normalizeStatusSnapshot(value).ok).toBe(false),
  );

  it.each(['\0', '\t', '\n', '\r', '\u0007', '\u001b', '\u0085', '\u2028', '\u2029'])(
    'rejects single-line control or separator %j',
    (separator) => {
      expect(normalizeStatusSnapshot(status('p', `a${separator}b`)).ok).toBe(false);
      expect(normalizeNotificationRequest(notification({ title: `a${separator}b` })).ok).toBe(
        false,
      );
      expect(normalizeNotificationRequest(notification({ subtitle: `a${separator}b` })).ok).toBe(
        false,
      );
    },
  );

  it.each(['--', '--deploy', '---', '--🚀'])(
    'rejects only the native option prefix in status values: %j',
    (value) => {
      expect(normalizeStatusSnapshot(status('p', value))).toEqual({
        ok: false,
        field: 'statuses[0].value',
        reason: 'unsupported-native-value',
      });
      expect(normalizeNotificationRequest(notification({ title: value })).ok).toBe(true);
    },
  );

  it.each([
    '-',
    '-deploy',
    ' --deploy',
    'x--deploy',
    '—deploy',
    String.raw`literal \n \r \t \ ' "`,
  ])('preserves ordinary text without widening the native limitation: %j', (value) =>
    expect(normalizeStatusSnapshot(status('p', value))).toEqual({
      ok: true,
      value: status('p', value),
    }),
  );

  it('accepts tab, LF and CRLF only in multiline body', () => {
    expect(normalizeNotificationRequest(notification({ body: ' a\tb\nc\r\nd ' })).ok).toBe(true);
    for (const body of ['a\rb', 'a\0b', 'a\u001bb', 'a\u0085b', 'a\u2028b', 'a\u2029b', ' ']) {
      expect(normalizeNotificationRequest(notification({ body })).ok).toBe(false);
    }
  });

  it.each([
    'http://example.com/a',
    'https://example.com/a?q=1',
    'HTTP://EXAMPLE.COM/path',
    'https://example.com/\ufeff',
  ])('preserves absolute credential-free HTTP(S) %s', (url) => {
    const input = { ...status(), statuses: [{ key: 'k', value: 'v', url }] };
    expect(normalizeStatusSnapshot(input)).toEqual({ ok: true, value: input });
  });
  it.each([
    'https:example.com',
    '/relative',
    'ftp://example.com',
    'https://user:pass@example.com',
    'https://@example.com',
    ' https://example.com',
    'https://example.com/a\tb',
    'https://example.com/\u00a0',
    null,
  ])('rejects invalid URL %j', (url) => {
    expect(
      normalizeStatusSnapshot({ ...status(), statuses: [{ key: 'k', value: 'v', url }] }).ok,
    ).toBe(false);
  });

  it('enforces UTF-8 and escaped compact JSON budgets after omission', () => {
    for (const [bytes, make] of [
      [128, (v: string) => normalizeStatusSnapshot(status(v))],
      [1024, (v: string) => normalizeStatusSnapshot(status('p', v))],
      [256, (v: string) => normalizeNotificationRequest(notification({ title: v }))],
      [256, (v: string) => normalizeNotificationRequest(notification({ subtitle: v }))],
      [4096, (v: string) => normalizeNotificationRequest(notification({ body: v }))],
    ] as const) {
      expect(make('é'.repeat(bytes / 2)).ok).toBe(true);
      expect(make('é'.repeat(bytes / 2) + 'a').ok).toBe(false);
    }
    const exact = {
      producer: 'p',
      statuses: Array.from({ length: 8 }, (_, i) => ({ key: String(i), value: 'x'.repeat(990) })),
    };
    let extra = 8192 - Buffer.byteLength(JSON.stringify(exact));
    for (const entry of exact.statuses) {
      const added = Math.min(extra, 1024 - entry.value.length);
      entry.value += 'x'.repeat(added);
      extra -= added;
    }
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(8192);
    expect(normalizeStatusSnapshot(exact).ok).toBe(true);
    exact.statuses.at(-1)!.value += 'a';
    expect(normalizeStatusSnapshot(exact)).toMatchObject({
      ok: false,
      field: '$',
      reason: 'event-limit',
    });
    const escaped = {
      producer: 'p',
      statuses: Array.from({ length: 8 }, (_, i) => ({ key: String(i), value: '"'.repeat(600) })),
    };
    expect(normalizeStatusSnapshot(escaped)).toMatchObject({ ok: false, reason: 'event-limit' });
    expect(
      normalizeStatusSnapshot(status('p', `[link](https://example.com/${'a'.repeat(1024)})`)).ok,
    ).toBe(false);
  });

  it('enforces exact key, icon and URL byte boundaries and the normalized notification JSON budget', () => {
    for (const field of ['key', 'icon']) {
      const accepted = {
        producer: 'p',
        statuses: [{ key: 'k', value: 'v', [field]: 'é'.repeat(64) }],
      };
      expect(normalizeStatusSnapshot(accepted).ok).toBe(true);
      accepted.statuses[0]![field] += 'x';
      expect(normalizeStatusSnapshot(accepted).ok).toBe(false);
    }
    const url = 'http://example.com/' + 'a'.repeat(2048 - 'http://example.com/'.length);
    expect(
      normalizeStatusSnapshot({ producer: 'p', statuses: [{ key: 'k', value: 'v', url }] }).ok,
    ).toBe(true);
    expect(
      normalizeStatusSnapshot({
        producer: 'p',
        statuses: [{ key: 'k', value: 'v', url: url + 'a' }],
      }).ok,
    ).toBe(false);
    expect(normalizeNotificationRequest(notification({ body: '"'.repeat(4096) }))).toMatchObject({
      ok: false,
      field: '$',
      reason: 'event-limit',
    });
    const omitted = normalizeNotificationRequest(
      notification({ effects: undefined, subtitle: undefined, body: 'x'.repeat(4096) }),
    );
    expect(omitted).toEqual({ ok: true, value: notification({ body: 'x'.repeat(4096) }) });
  });

  it('accepts native styling and every boolean effect without defaulting omitted members', () => {
    const input = {
      producer: 'p',
      statuses: [
        {
          key: 'k',
          value: 'v',
          icon: 'sf:checkmark',
          color: '#aBcD09',
          priority: -9999,
          format: 'markdown',
          url: 'http://example.com',
        },
      ],
    };
    expect(normalizeStatusSnapshot(input)).toEqual({ ok: true, value: input });
    for (const field of [
      'desktop',
      'sound',
      'record',
      'markUnread',
      'reorderWorkspace',
      'paneFlash',
      'command',
    ]) {
      for (const value of [false, true])
        expect(normalizeNotificationRequest(notification({ effects: { [field]: value } }))).toEqual(
          { ok: true, value: notification({ effects: { [field]: value } }) },
        );
      expect(normalizeNotificationRequest(notification({ effects: { [field]: null } })).ok).toBe(
        false,
      );
      expect(normalizeNotificationRequest(notification({ effects: { [field]: 'true' } })).ok).toBe(
        false,
      );
    }
    for (const bad of [
      { effects: null },
      { effects: { extra: undefined } },
      { command: 'exec' },
      { body: null },
      { subtitle: null },
      { workspaceId: 'w' },
    ])
      expect(normalizeNotificationRequest(notification(bad)).ok).toBe(false);
  });

  it('rejects hostile records, getters, proxies, sparse arrays, exotic arrays and cycles without disclosure', () => {
    const getter = vi.fn(() => {
      throw new Error('private');
    });
    const accessor = Object.defineProperty({}, 'producer', { enumerable: true, get: getter });
    const arrayGetter = Object.defineProperty([{}], '0', { enumerable: true, get: getter });
    const proxy = new Proxy(
      {},
      {
        ownKeys() {
          throw new Proxy(
            {},
            {
              get() {
                throw new Error('private');
              },
            },
          );
        },
      },
    );
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const cycle: Record<string, unknown> = { producer: 'p' };
    cycle['statuses'] = [cycle];
    for (const value of [
      accessor,
      proxy,
      revoked.proxy,
      new Date(),
      [],
      null,
      cycle,
      { ...status(), [Symbol()]: 1 },
      { ...status(), statuses: new Array(1) },
      { ...status(), statuses: arrayGetter },
      { ...status(), statuses: Object.assign([], { extra: true }) },
      Object.create({ producer: 'p', statuses: [] }),
    ]) {
      expect(() => normalizeStatusSnapshot(value)).not.toThrow();
      expect(normalizeStatusSnapshot(value).ok).toBe(false);
      expect(JSON.stringify(normalizeStatusSnapshot(value))).not.toContain('private');
    }
    expect(getter).not.toHaveBeenCalled();
    expect(normalizeStatusSnapshot(Object.assign(Object.create(null), status())).ok).toBe(true);
  });
});

describe('status state', () => {
  it('preserves the complete previous snapshot after unsupported native text and accepts recovery', () => {
    const store = createStatusStore();
    const changed = vi.fn();
    store.subscribe(changed);
    store.accept({ producer: 'p', statuses: [{ key: 'k', value: 'good', icon: 'text:CI' }] });
    const before = store.snapshot();
    expect(
      store.accept({
        producer: 'p',
        statuses: [
          { key: 'new', value: 'valid' },
          { key: 'k', value: '--deploy' },
        ],
      }),
    ).toEqual({ accepted: false, field: 'statuses[1].value', reason: 'unsupported-native-value' });
    expect(store.snapshot()).toEqual(before);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(store.accept(status('other'))).toEqual({ accepted: true, action: 'replaced' });
    expect(store.accept(status('p', 'recovered'))).toEqual({ accepted: true, action: 'replaced' });
    expect(store.snapshot()).toEqual([status('other'), status('p', 'recovered')]);
    expect(store.accept({ producer: 'p', statuses: [] }).accepted).toBe(true);
  });

  it('replaces the entire producer, resets styling, rejects atomically and clears', () => {
    const store = createStatusStore();
    store.accept({
      producer: 'p',
      statuses: [
        { key: 'k', value: 'v', icon: 'text:ok' },
        { key: 'other', value: 'other' },
      ],
    });
    const before = store.snapshot();
    expect(store.accept({ ...status(), extra: true }).accepted).toBe(false);
    expect(store.snapshot()).toEqual(before);
    store.accept(status());
    expect(store.snapshot()).toEqual([status()]);
    expect(store.accept(status())).toEqual({ accepted: true, action: 'none' });
    expect(store.accept({ producer: 'p', statuses: [] })).toEqual({
      accepted: true,
      action: 'withdrawn',
    });
    expect(store.accept({ producer: 'p', statuses: [] })).toEqual({
      accepted: true,
      action: 'none',
    });
  });

  it('subtracts replacements from 512 statuses and permits clearing at saturation', () => {
    const store = createStatusStore();
    const snapshot = (p: string, count: number) => ({
      producer: p,
      statuses: Array.from({ length: count }, (_, i) => ({ key: String(i), value: 'v' })),
    });
    for (let i = 0; i < 16; i++) expect(store.accept(snapshot(String(i), 32)).accepted).toBe(true);
    expect(store.accept(status('overflow'))).toMatchObject({ accepted: false, reason: 'capacity' });
    expect(store.accept(snapshot('0', 32)).accepted).toBe(true);
    store.accept(snapshot('0', 31));
    expect(store.accept(status('overflow')).accepted).toBe(true);
    expect(store.accept(snapshot('0', 32))).toMatchObject({ accepted: false, reason: 'capacity' });
    store.accept(snapshot('overflow', 0));
    expect(store.accept(snapshot('0', 32)).accepted).toBe(true);
    store.clear();
    expect(store.snapshot()).toEqual([]);
  });

  it('limits only nonempty status producers and keeps exact case-sensitive UTF-8 ordering', () => {
    const store = createStatusStore();
    for (let i = 0; i < 64; i++) store.accept(status(String(i)));
    expect(store.accept(status('overflow')).accepted).toBe(false);
    expect(store.accept({ producer: 'absent', statuses: [] }).accepted).toBe(true);
    store.accept({ producer: '0', statuses: [] });
    expect(store.accept(status('overflow')).accepted).toBe(true);
    store.clear();
    for (const p of ['𐀀', '\ue000', 'p', 'P', ' p ']) store.accept(status(p));
    expect(store.snapshot().map((s) => s.producer)).toEqual([' p ', 'P', 'p', '\ue000', '𐀀']);
  });

  it('delivers captured snapshots in order under reentrancy and subscriber failure', () => {
    const store = createStatusStore();
    const observed: string[][] = [];
    let reentered = false;
    store.subscribe(() => {
      if (!reentered) {
        reentered = true;
        store.accept(status('b'));
      }
      throw new Error('private');
    });
    const unsubscribe = store.subscribe((snapshot) =>
      observed.push(snapshot.map((s) => s.producer)),
    );
    store.accept(status('a'));
    expect(observed).toEqual([['a'], ['a', 'b']]);
    unsubscribe();
    unsubscribe();
    store.clear();
    expect(observed).toHaveLength(2);
  });
});
