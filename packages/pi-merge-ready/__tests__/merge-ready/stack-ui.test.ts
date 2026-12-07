import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from '@earendil-works/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderMergeReadyStatus } from '../../extensions/merge-ready/commands.js';
import { createMergeReadyStatus } from '../../extensions/merge-ready/status.js';
import { showMergeReadyStackPopup } from '../../extensions/merge-ready/stack-ui.js';
import type { MergeReadyStackSnapshot } from '../../extensions/merge-ready/stack.js';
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
type SnapshotReader = NonNullable<Parameters<typeof showMergeReadyStackPopup>[0]['readSnapshot']>;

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

function openPopup(readSnapshot: SnapshotReader, rows = 30) {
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
    readSnapshot,
  });
  return { component, terminal, requestRender, done, controller, completion, customOptions };
}

async function settle() {
  for (let index = 0; index < 6; index++) await Promise.resolve();
}

function readAll(component: Component, width = 80): string {
  const seen = new Set<string>();
  for (let index = 0; index < 500; index++) {
    const lines = component.render(width);
    for (const line of lines) {
      if (width < 80) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      seen.add(line);
    }
    component.handleInput?.('\u001b[B');
  }
  return [...seen].join('\n');
}

afterEach(() => vi.useRealTimers());

describe('merge-ready stack popup', () => {
  it('returns a synchronous loading component before starting blocked reads', async () => {
    const reader = vi.fn<SnapshotReader>(() => new Promise(() => {}));
    const popup = openPopup(reader);
    expect(popup.component.render(80).join('\n')).toContain('Loading stack through current PR…');
    expect(popup.customOptions).toEqual({
      overlay: true,
      overlayOptions: { width: 80, maxHeight: 24, margin: 1 },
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
      const readSnapshot = vi.fn<SnapshotReader>();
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
        readSnapshot,
      });
      if (cancelled) controller.abort();
      finish();
      expect(await completion).toBe(cancelled ? undefined : 'unavailable');
      expect(readSnapshot).not.toHaveBeenCalled();
      expect(controller.signal.aborted).toBe(true);
    },
  );

  it('does not start a read if dismissed before admission', async () => {
    const reader = vi.fn<SnapshotReader>();
    const popup = openPopup(reader);
    popup.component.handleInput?.('\u001b');
    await popup.completion;
    await settle();
    expect(reader).not.toHaveBeenCalled();
  });

  it.each(['escape', 'configured cancel', 'dispose', 'session shutdown'])(
    '%s aborts loading work and closes only once',
    async (method) => {
      vi.useFakeTimers();
      const reader = vi.fn<SnapshotReader>(
        ({ signal }) =>
          new Promise(() => {
            const deadline = setTimeout(() => {}, 20_000);
            signal.addEventListener('abort', () => clearTimeout(deadline), { once: true });
          }),
      );
      const popup = openPopup(reader);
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
    const text = readAll(popup.component);
    for (const result of [ready, blocked]) {
      for (const line of renderMergeReadyStatus(result).message.split('\n'))
        expect(text).toContain(line);
    }
    expect(text).toContain('✅ Ready to merge');
    expect(text).toContain('State: ready');
    expect(text).toContain('Open items: none');
    expect(text).toContain('Lifecycle: open');
    expect(text).toContain('#42 · Ready change · first unmerged');
    expect(text).toContain('#44 · current checkout');
    expect(text).toContain('non-atomic snapshot');
    expect(text).toContain(READ_AT);
    popup.controller.abort();
    await popup.completion;
  });

  it('keeps unknown/absent statuses and unavailable reads at their member positions, and omits merged rows', async () => {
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
    const merged = status(40);
    merged.pr!.lifecycle = 'merged';
    const closed = status(44);
    closed.pr!.lifecycle = 'closed';
    const popup = openPopup(
      async () =>
        stack([
          { number: 40, title: 'Merged predecessor', result: { kind: 'status', status: merged } },
          { number: 41, result: { kind: 'unavailable', reason: 'Permission denied' } },
          { number: 42, result: { kind: 'status', status: absent } },
          { number: 43, result: { kind: 'status', status: unknown } },
          { number: 44, result: { kind: 'status', status: closed } },
        ]),
      10,
    );
    await settle();
    const text = readAll(popup.component);
    expect(text).not.toContain('Merged predecessor');
    expect(text).not.toContain('#40');
    expect(text).not.toContain('first unmerged');
    expect(text).toContain('1 PR read(s) unavailable');
    expect(text).toContain('Unavailable: Permission denied');
    expect(text).toContain(renderMergeReadyStatus(absent).message.split('\n')[0]);
    expect(text).toContain(renderMergeReadyStatus(unknown).message.split('\n')[0]);
    expect(text).toContain('State: unknown');
    expect(text).toContain('Lifecycle: closed');
    const headings = ['#41', '#42', '#43', '#44 · current checkout'];
    expect(headings.map((heading) => text.indexOf(heading))).toEqual(
      headings.map((heading) => text.indexOf(heading)).sort((a, b) => a - b),
    );
    popup.controller.abort();
    await popup.completion;
  });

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
    const text = readAll(popup.component);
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
    const text = readAll(popup.component);
    expect(text).not.toContain('PR: #');
    expect(text).toContain('ambient read failed');
    popup.controller.abort();
    await popup.completion;
  });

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
    const text = readAll(popup.component, 20);
    expect(text).toContain('界面😀');
    for (let index = 0; index < 30; index++) {
      expect(text).toContain(`item-${index}`);
      expect(text).toContain(`detail-${index}`);
    }
    popup.component.handleInput?.('\u001b[5~');
    popup.terminal.rows = 50;
    const resized = popup.component.render(80);
    expect(resized.length).toBeLessThanOrEqual(24);
    for (const line of resized) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
    popup.component.handleInput?.('\u001b[6~');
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
