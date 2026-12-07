import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  KeybindingsManager,
  TUI_KEYBINDINGS,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderMergeReadyStatus } from '../../extensions/merge-ready/commands.js';
import { createMergeReadyStatus } from '../../extensions/merge-ready/status.js';
import { showMergeReadyStackPopup } from '../../extensions/merge-ready/stack-ui.js';
import {
  readMergeReadyStackSnapshot,
  type MergeReadyStackSnapshot,
} from '../../extensions/merge-ready/stack.js';
import type { MergeReadyStatus } from '../../extensions/merge-ready/types.js';
import { CURRENT_BRANCH_TARGET } from './test-fixtures.js';

vi.mock('../../extensions/merge-ready/stack.js', () => ({
  readMergeReadyStackSnapshot: vi.fn(),
}));

const READ_AT = '2026-12-07T00:00:00.000Z';
type Component = {
  render: (width: number) => string[];
  handleInput?: (data: string) => void;
  dispose?: () => void;
  invalidate: () => void;
};
const reader = vi.mocked(readMergeReadyStackSnapshot);

function status(number = 42, overrides: Partial<MergeReadyStatus> = {}): MergeReadyStatus {
  return {
    ...createMergeReadyStatus({
      generatedAt: READ_AT,
      target: CURRENT_BRANCH_TARGET,
      pr: {
        lifecycle: 'open',
        number,
        title: `Change ${number}`,
        url: `https://github.com/robhowley/pi-userland/pull/${number}`,
        headRefName: `change-${number}`,
        baseRefName: 'main',
      },
      signals: {
        draft: false,
        mergeability: 'mergeable',
        checks: 'passing',
        review: 'approved',
        unresolvedConversations: false,
        unresolvedConversationRequirement: 'optional',
      },
    }),
    ...overrides,
  };
}

function stack(
  rows: Extract<MergeReadyStackSnapshot, { kind: 'stack' }>['rows'],
): MergeReadyStackSnapshot {
  return { kind: 'stack', current: 44, readAt: READ_AT, rows };
}

function openPopup(readSnapshot?: typeof readMergeReadyStackSnapshot, rows = 30) {
  if (readSnapshot) reader.mockImplementation(readSnapshot);
  let component!: Component;
  const terminal = { rows };
  const requestRender = vi.fn();
  const done = vi.fn();
  const controller = new AbortController();
  const keybindings = new KeybindingsManager(TUI_KEYBINDINGS, { 'tui.select.cancel': 'ctrl+x' });
  let customOptions: unknown;
  const custom: ExtensionContext['ui']['custom'] = (factory, options) => {
    customOptions = options;
    return new Promise((resolve) => {
      const built = factory(
        { terminal, requestRender } as unknown as Parameters<typeof factory>[0],
        { fg: (_color: string, text: string) => text } as Parameters<typeof factory>[1],
        keybindings as Parameters<typeof factory>[2],
        (value) => {
          done(value);
          // Exercise Pi's reentrant disposal from done().
          component?.dispose?.();
          resolve(value);
        },
      );
      expect(built).not.toBeInstanceOf(Promise);
      component = built as Component;
    });
  };
  const completion = showMergeReadyStackPopup({
    ui: { custom },
    controller,
    cwd: '/repo',
    exec: vi.fn(),
    getStatus: vi.fn(),
    createUrlStatusReader: vi.fn(),
  });
  return { component, terminal, requestRender, done, controller, completion, customOptions };
}

async function settle() {
  for (let index = 0; index < 6; index++) await Promise.resolve();
}

function readAll({ component, terminal }: ReturnType<typeof openPopup>, width = 80): string {
  const sidePadding = Math.min(4, Math.floor((Math.max(1, width) - 1) / 2));
  const end = wrapTextWithAnsi(
    'Rerun /merge-ready stack for a new snapshot.',
    width - sidePadding * 2,
  );
  const seen: string[] = [];
  for (let index = 0; index < 500; index++) {
    const lines = component.render(width);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    const content = lines
      .filter((line) => line !== '') // Outer padding, not blank content rows.
      .map((line) => line.slice(sidePadding))
      .filter((line) => !line.startsWith('↑↓'));
    // Keep the first viewport, then only the row revealed by each down key.
    seen.push(...(index === 0 ? content : content.slice(-1)));
    const text = seen.join('\n');
    if (text.includes(end.join('\n'))) return text;
    component.handleInput?.('\u001b[B');
  }
  throw new Error(
    `Did not reach the final rerun instruction within 500 frames at ${terminal.rows} rows, ${width} columns`,
  );
}

beforeEach(() => {
  reader.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('merge-ready stack popup', () => {
  it('returns a synchronous loading component before starting blocked reads', async () => {
    reader.mockImplementation(() => new Promise(() => {}));
    const popup = openPopup();
    expect(popup.component.render(80).join('\n')).toContain('Loading stack through current PR…');
    expect(popup.customOptions).toEqual({
      overlay: true,
      overlayOptions: {
        anchor: 'bottom-center',
        width: '88%',
        margin: { top: 1, right: 1, bottom: 7, left: 1 },
      },
    });
    expect(reader).not.toHaveBeenCalled();
    await settle();
    expect(reader).toHaveBeenCalledOnce();
    expect(reader.mock.calls[0]?.[0].signal).toBe(popup.controller.signal);
    popup.component.handleInput?.('\u001b');
    await popup.completion;
  });

  it.each([false, true])(
    'reports a noop custom factory only if not cancelled (%s)',
    async (cancelled) => {
      const controller = new AbortController();
      let finish!: () => void;
      const completion = showMergeReadyStackPopup({
        ui: {
          custom: (() =>
            new Promise<void>((resolve) => {
              finish = resolve;
            })) as ExtensionContext['ui']['custom'],
        },
        controller,
        cwd: '/repo',
        exec: vi.fn(),
        getStatus: vi.fn(),
        createUrlStatusReader: vi.fn(),
      });
      if (cancelled) controller.abort();
      finish();
      expect(await completion).toBe(cancelled ? undefined : 'unavailable');
      expect(reader).not.toHaveBeenCalled();
      expect(controller.signal.aborted).toBe(true);
    },
  );

  it('does not start a read if dismissed before admission', async () => {
    const popup = openPopup();
    popup.component.handleInput?.('\u001b');
    await popup.completion;
    await settle();
    expect(reader).not.toHaveBeenCalled();
  });

  it.each(['escape', 'configured cancel', 'dispose', 'session shutdown'])(
    '%s aborts loading work and closes only once',
    async (method) => {
      vi.useFakeTimers();
      reader.mockImplementation(
        ({ signal }) =>
          new Promise(() => {
            const deadline = setTimeout(() => {}, 20_000);
            signal.addEventListener('abort', () => clearTimeout(deadline), { once: true });
          }),
      );
      const popup = openPopup();
      await settle();
      expect(vi.getTimerCount()).toBe(1);
      if (method === 'escape') popup.component.handleInput?.('\u001b');
      else if (method === 'configured cancel') popup.component.handleInput?.('\u0018');
      else if (method === 'dispose') popup.component.dispose?.();
      else popup.controller.abort();
      popup.component.dispose?.();
      popup.controller.abort();
      popup.component.handleInput?.('\u001b');
      await popup.completion;
      expect(popup.done).toHaveBeenCalledTimes(1);
      expect(popup.controller.signal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['resolve', 'reject'])(
    'ignores late %s after close without rendering or an unhandled rejection',
    async (outcome) => {
      let resolve!: (snapshot: MergeReadyStackSnapshot) => void;
      let reject!: (error: Error) => void;
      const popup = openPopup(
        () =>
          new Promise((yes, no) => {
            resolve = yes;
            reject = no;
          }),
      );
      await settle();
      popup.controller.abort();
      await popup.completion;
      if (outcome === 'resolve') resolve(stack([]));
      else reject(new Error('late read failure'));
      await settle();
      expect(popup.requestRender).not.toHaveBeenCalled();
      expect(popup.done).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves every single-PR display line, readiness state, lifecycle and item detail', async () => {
    const ready = status();
    const blocked = status(44, {
      state: 'blocked',
      summary: 'Checks failing',
      openItems: [
        {
          id: 'ci_failing',
          summary: 'Required build failed',
          details: [
            { label: 'build', status: 'failing', url: 'https://example.com/build' },
            { label: 'test', status: 'running' },
            { label: 'lint', status: 'missing' },
            { label: 'unknown', status: 'unknown' },
          ],
        },
      ],
    });
    const popup = openPopup(
      async () =>
        stack([
          { number: 42, title: 'Ready change', result: { kind: 'status', status: ready } },
          { number: 44, result: { kind: 'status', status: blocked } },
        ]),
      12,
    );
    await settle();
    const text = readAll(popup, 96);
    expect(text).toContain(
      [
        '#42 · Ready change · first unmerged',
        renderMergeReadyStatus(ready).message,
        'Lifecycle: open',
        '',
        '#44 · current checkout',
        renderMergeReadyStatus(blocked).message,
        'Lifecycle: open',
      ].join('\n'),
    );
    expect(text).toContain('non-atomic snapshot');
    expect(text).toContain(READ_AT);
    popup.controller.abort();
    await popup.completion;
  });

  it('keeps unknown/absent statuses and unavailable reads at their member positions', async () => {
    const absent = createMergeReadyStatus({
      generatedAt: READ_AT,
      target: CURRENT_BRANCH_TARGET,
      hasPr: false,
    });
    const unknown = createMergeReadyStatus({
      generatedAt: READ_AT,
      target: CURRENT_BRANCH_TARGET,
      pr: status(43).pr,
      forceStatusAmbiguous: true,
    });
    const closed = status(44);
    closed.pr!.lifecycle = 'closed';
    const popup = openPopup(
      async () =>
        stack([
          { number: 41, result: { kind: 'unavailable', reason: 'Permission denied' } },
          { number: 42, result: { kind: 'status', status: absent } },
          { number: 43, result: { kind: 'status', status: unknown } },
          { number: 44, result: { kind: 'status', status: closed } },
        ]),
      10,
    );
    await settle();
    const text = readAll(popup);
    expect(text).not.toContain('first unmerged');
    expect(text).toContain('1 PR read(s) unavailable');
    expect(text).toContain(
      [
        '#41',
        'Unavailable: Permission denied',
        '',
        '#42',
        renderMergeReadyStatus(absent).message,
        '',
        '#43',
        renderMergeReadyStatus(unknown).message,
        'Lifecycle: open',
        '',
        '#44 · current checkout',
        renderMergeReadyStatus(closed).message,
        'Lifecycle: closed',
      ].join('\n'),
    );
    popup.controller.abort();
    await popup.completion;
  });

  it.each(['absent', 'unknown', 'unavailable', 'closed'] as const)(
    'labels only a verified first member as first unmerged (%s)',
    async (kind) => {
      const first = createMergeReadyStatus({
        generatedAt: READ_AT,
        target: CURRENT_BRANCH_TARGET,
        ...(kind === 'absent' ? { hasPr: false } : { pr: status(42).pr }),
        forceStatusAmbiguous: kind === 'unknown',
      });
      if (kind === 'closed') first.pr!.lifecycle = 'closed';
      const popup = openPopup(async () =>
        stack([
          {
            number: 42,
            result:
              kind === 'unavailable'
                ? { kind: 'unavailable', reason: 'read failed' }
                : { kind: 'status', status: first },
          },
          { number: 44, result: { kind: 'status', status: status(44) } },
        ]),
      );
      await settle();
      const headings = readAll(popup)
        .split('\n')
        .filter((line) => line.startsWith('#'));
      expect(headings).toEqual([
        kind === 'unknown' || kind === 'closed' ? '#42 · first unmerged' : '#42',
        '#44 · current checkout',
      ]);
      popup.controller.abort();
      await popup.completion;
    },
  );

  it.each([
    'Not in a published native stack',
    'Stack source unsupported',
    'Stack membership unavailable: ambiguous order',
  ])('renders current-only fallback without a stack verdict (%s)', async (reason) => {
    const current = status();
    const popup = openPopup(async () => ({
      kind: 'current',
      reason,
      status: current,
      readAt: READ_AT,
    }));
    await settle();
    const text = readAll(popup);
    expect(text).toContain(reason);
    expect(text).toContain('Current PR only');
    expect(text).toContain(renderMergeReadyStatus(current).message);
    expect(text).not.toContain('first unmerged');
    expect(text).not.toContain('bottom first');
    popup.controller.abort();
    await popup.completion;
  });

  it('does not invent a current PR when the ambient read is unavailable', async () => {
    const popup = openPopup(async () => ({
      kind: 'current',
      reason: 'Stack membership unavailable: ambient read failed',
      readAt: READ_AT,
    }));
    await settle();
    const text = readAll(popup);
    expect(text).not.toContain('PR: #');
    expect(text).toContain('ambient read failed');
    popup.controller.abort();
    await popup.completion;
  });

  it.each([
    [1, 40, 1, 0],
    [9, 40, 1, 0],
    [10, 40, 1, 0],
    [11, 80, 2, 0],
    [12, 80, 3, 0],
    [18, 84, 9, 0],
    [30, 96, 21, 4],
    [50, 144, 37, 4],
    [100, 160, 75, 4],
  ])(
    'uses the supplied width and height ceiling at %i rows, %i columns',
    async (rows, width, height, paddingRows) => {
      const popup = openPopup(
        async () =>
          stack([
            {
              number: 44,
              result: {
                kind: 'status',
                status: status(44, { summary: 'x'.repeat(10_000) }),
              },
            },
          ]),
        rows,
      );
      await settle();
      const rendered = popup.component.render(width);
      expect(rendered).toHaveLength(height);
      expect(rendered.length).toBeLessThanOrEqual(
        Math.max(1, Math.min(Math.floor(rows * 0.75), rows - 9)),
      );
      expect(rendered.slice(0, paddingRows / 2)).toEqual(Array(paddingRows / 2).fill(''));
      if (paddingRows) expect(rendered.slice(-paddingRows / 2)).toEqual(['', '']);
      // The compositor supplies right padding; text reserves four cells on both sides.
      for (const line of rendered.filter(Boolean)) {
        expect(line.startsWith('    ')).toBe(true);
        expect(visibleWidth(line)).toBeLessThanOrEqual(width - 4);
      }
      const text = readAll(popup, width);
      expect(text).toContain('x'.repeat(width - 8));
      expect(text).toContain('Rerun /merge-ready stack for a');
      const finalPage = popup.component.render(width);
      expect(finalPage).toHaveLength(height);
      if (height - paddingRows >= 3)
        expect(finalPage[finalPage.length - 1 - paddingRows / 2]).toContain('Esc close');
      else expect(finalPage.join('\n')).not.toContain('Esc close');
      popup.controller.abort();
      await popup.completion;
    },
  );

  it.each([
    [12, 4, 0],
    [18, 10, 0],
    [25, 13, 4],
    [30, 16, 4],
    [50, 27, 4],
    [100, 54, 4],
  ])('keeps the current-only content budget at %i rows', async (rows, height, padding) => {
    const popup = openPopup(
      async () => ({
        kind: 'current',
        reason: 'x'.repeat(10_000),
        readAt: READ_AT,
      }),
      rows,
    );
    await settle();
    const lines = popup.component.render(96);
    expect(lines).toHaveLength(height + padding);
    expect(lines[Math.ceil(padding / 2)]).toBe('    Current PR only');
    expect(lines[lines.length - 1 - Math.floor(padding / 2)]).toContain('Esc close');
    expect(readAll(popup, 96)).toContain('Rerun /merge-ready stack for a new snapshot.');
    popup.controller.abort();
    await popup.completion;
  });

  it.each([false, true])(
    'keeps loading and short stacks at the single-PR floor (with row: %s)',
    async (withRow) => {
      const popup = openPopup(
        async () =>
          stack(
            withRow ? [{ number: 44, result: { kind: 'unavailable', reason: 'read failed' } }] : [],
          ),
        100,
      );
      const loading = popup.component.render(96);
      expect(loading).toHaveLength(17);
      expect(loading[14]).toContain('1-1/1');
      popup.component.handleInput?.('\u001b[6~');
      expect(popup.component.render(96)).toEqual(loading);
      expect(loading.slice(0, 3)).toEqual(['', '', '    Loading stack through current PR…']);
      expect(loading.slice(-2)).toEqual(['', '']);
      await settle();
      const lines = popup.component.render(96);
      expect(lines).toHaveLength(17);
      expect(lines[14]).toContain(withRow ? '1-8/8' : '1-4/4');
      popup.component.handleInput?.('\u001b[6~');
      expect(popup.component.render(96)).toEqual(lines);
      expect(lines.slice(0, 2)).toEqual(['', '']);
      expect(lines.slice(-2)).toEqual(['', '']);
      expect(lines[2]).toContain('Stack through #44');
      expect(lines.at(-3)).toContain('Esc close');
      popup.controller.abort();
      await popup.completion;
    },
  );

  it.each([25, 30, 100])(
    'keeps pending and ordinary full current-only PR height and footer stable at %i rows',
    async (rows) => {
      let resolve!: (snapshot: MergeReadyStackSnapshot) => void;
      reader.mockImplementation(
        () =>
          new Promise((yes) => {
            resolve = yes;
          }),
      );
      const popup = openPopup(undefined, rows);
      const loading = popup.component.render(120);
      expect(loading).toHaveLength(17);
      expect(loading[2]).toContain('Loading stack through current PR…');
      expect(loading[14]).toContain('1-1/1');
      expect(loading.slice(3, 14)).toEqual(Array(11).fill('    '));
      await settle();
      const current = status();
      resolve({
        kind: 'current',
        reason: 'Not in a published native stack',
        readAt: READ_AT,
        status: current,
      });
      await settle();
      const complete = popup.component.render(120);
      const body = [
        'Current PR only',
        'Not in a published native stack',
        `Snapshot · read ${READ_AT} · non-atomic`,
        '',
        ...renderMergeReadyStatus(current).message.split('\n'),
        'Lifecycle: open',
        '',
        'Rerun /merge-ready stack for a new snapshot.',
      ];
      expect(body).toHaveLength(12);
      expect(complete).toHaveLength(loading.length);
      expect(complete.slice(2, 14)).toEqual(body.map((line) => `    ${line}`));
      expect(complete[14]).toContain('1-12/12');
      popup.component.handleInput?.('\u001b[6~');
      expect(popup.component.render(120)).toEqual(complete);
      expect(reader).toHaveBeenCalledOnce();
      // Resizing clips padding first, then scrolls real rows; growing restores offset zero.
      popup.terminal.rows = 21;
      expect(popup.component.render(120)).toHaveLength(13);
      expect(popup.component.render(120)[0]).toContain('Current PR only');
      popup.terminal.rows = 12;
      popup.component.render(120);
      popup.component.handleInput?.('\u001b[6~');
      expect(popup.component.render(120).at(-1)).toContain('4-6/12');
      popup.terminal.rows = rows;
      expect(popup.component.render(120)).toEqual(complete);
      popup.component.handleInput?.('\u001b');
      await popup.completion;
    },
  );

  it.each(['failure', 'current'] as const)(
    'keeps short %s results at the floor without fake scrolling',
    async (kind) => {
      const popup = openPopup(async () => {
        if (kind === 'failure') throw new Error('read failed');
        return { kind: 'current', reason: 'Stack source unsupported', readAt: READ_AT };
      });
      await settle();
      const lines = popup.component.render(120);
      expect(lines).toHaveLength(17);
      expect(lines[2]).toContain(kind === 'failure' ? 'read failed' : 'Current PR only');
      expect(lines[14]).toContain(kind === 'failure' ? '1-1/1' : '1-6/6');
      popup.component.handleInput?.('\u001b[6~');
      expect(popup.component.render(120)).toEqual(lines);
      popup.controller.abort();
      await popup.completion;
    },
  );

  it.each([13, 14, 15, 16, 17])('trims padding before content at %i rows', async (rows) => {
    const popup = openPopup(async () => stack([]), rows);
    await settle();
    const lines = popup.component.render(96);
    expect(lines).toHaveLength(rows - 9);
    expect(lines[0]).toContain('Stack through #44');
    expect(lines[1]).toContain('GitHub native stack');
    expect(lines[2]).toBe('    ');
    expect(lines.at(-1)).toContain('Esc close');
    expect(readAll(popup, 96)).toContain('Rerun /merge-ready stack for a new snapshot.');
    popup.controller.abort();
    await popup.completion;
  });

  it.each([
    [1, 0],
    [2, 0],
    [3, 1],
    [4, 1],
    [5, 2],
    [7, 3],
    [8, 3],
    [9, 4],
    [84, 4],
  ])(
    'trims side padding at %i columns before losing the last content cell',
    async (width, padding) => {
      const popup = openPopup(() => new Promise(() => {}));
      const lines = popup.component.render(width);
      expect(lines[0]).toBe('');
      expect(lines.at(-1)).toBe('');
      expect(lines[1]).toBe('');
      expect(lines.at(-2)).toBe('');
      expect(lines[2]).toBe(
        ' '.repeat(padding) + 'Loading stack through current PR…'.slice(0, width - padding * 2),
      );
      for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width - padding);
      popup.controller.abort();
      await popup.completion;
    },
  );

  it('bounds ANSI and wide-character lines on tiny terminals and resize, keeping every item reachable', async () => {
    const current = status(44, {
      summary: '\u001b[31m界面😀\u001b[0m',
      openItems: Array.from({ length: 30 }, (_, index) => ({
        id: 'ci_failing' as const,
        summary: `item-${index}`,
        details: [{ label: `detail-${index}` }],
      })),
    });
    const popup = openPopup(
      async () => stack([{ number: 44, result: { kind: 'status', status: current } }]),
      3,
    );
    await settle();
    for (const width of [1, 2, 5, 20, 80]) {
      const lines = popup.component.render(width);
      expect(lines.length).toBeLessThanOrEqual(1);
      for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
    popup.terminal.rows = 10;
    popup.component.invalidate();
    const tinyFrame = popup.component.render(20);
    expect(tinyFrame).toHaveLength(1);
    expect(tinyFrame.join('\n')).not.toContain('Esc close');
    const text = readAll(popup, 20);
    expect(text).toContain('界面😀');
    for (let index = 0; index < 30; index++) {
      expect(text).toContain(`item-${index}`);
      expect(text).toContain(`detail-${index}`);
    }
    expect(text).toContain('Rerun');
    expect(text).toContain('/merge-ready');
    expect(text).toContain('snapshot.');
    popup.component.handleInput?.('\u001b[5~');
    popup.terminal.rows = 50;
    const resized = popup.component.render(120);
    expect(resized).toHaveLength(37);
    for (const line of resized) expect(visibleWidth(line)).toBeLessThanOrEqual(116);
    expect(resized[0]).toBe('');
    expect(resized.at(-1)).toBe('');
    expect(resized[1]).toBe('');
    expect(resized.at(-2)).toBe('');
    expect(resized.at(-3)).toContain('Esc close');
    popup.component.handleInput?.('\u001b[6~');
    expect(popup.component.render(120).join('\n')).toContain('detail-29');
    popup.terminal.rows = 12;
    popup.component.invalidate();
    expect(readAll(popup)).toContain('detail-29');
    const compact = popup.component.render(80);
    expect(compact).toHaveLength(3);
    expect(compact.join('\n')).toContain('Rerun /merge-ready stack for a new snapshot.');
    expect(compact.at(-1)).toContain('Esc close');
    popup.controller.abort();
    await popup.completion;
  });

  it('opens a fresh loading interaction after dismissal', async () => {
    const first = openPopup(async () => stack([]));
    await settle();
    first.controller.abort();
    await first.completion;
    const second = openPopup(() => new Promise(() => {}));
    expect(second.component).not.toBe(first.component);
    expect(second.component.render(80).join('\n')).toContain('Loading stack through current PR…');
    first.component.dispose?.();
    expect(second.done).not.toHaveBeenCalled();
    second.controller.abort();
    await second.completion;
  });
});
