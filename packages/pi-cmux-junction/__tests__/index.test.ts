import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { LifecycleDependencies } from '../extensions/cmux-junction/lifecycle.js';
import cmuxJunction from '../extensions/cmux-junction/index.js';
import { attachPresentationClient } from '../extensions/cmux-junction/presentation-client.js';
import {
  createPresentationAck,
  createPresentationRejection,
} from '../extensions/cmux-junction/presentation-protocol.mjs';

const mocks = vi.hoisted(() => ({
  observeSession: vi.fn(),
  notify: vi.fn(),
  lifecycle: vi.fn(),
  command: vi.fn(),
}));
vi.mock('../extensions/cmux-junction/lifecycle.js', () => ({
  registerJunctionLifecycle: mocks.lifecycle,
}));
vi.mock('../extensions/cmux-junction/command.js', () => ({
  registerJunctionCommand: mocks.command,
}));
afterEach(() => vi.clearAllMocks());

function harness(startNow = true) {
  const events = new Map<string, (value: unknown) => void>();
  const starts: Array<(event: unknown, ctx: ExtensionContext) => void> = [];
  let dependencies!: LifecycleDependencies;
  mocks.lifecycle.mockImplementation((_pi: ExtensionAPI, options: LifecycleDependencies) => {
    dependencies = options;
    return { observeSession: mocks.observeSession, notify: mocks.notify };
  });
  cmuxJunction({
    events: { on: (name: string, handler: (value: unknown) => void) => events.set(name, handler) },
    on: (name: string, handler: any) => {
      if (name === 'session_start') starts.push(handler);
    },
  } as unknown as ExtensionAPI);
  const notify = vi.fn();
  const fg = vi.fn((_color: string, text: string) => `dim(${text})`);
  let sessionId = 'session';
  const ctx = {
    hasUI: true,
    mode: 'tui',
    sessionManager: { getSessionId: () => sessionId },
    ui: { notify, theme: { fg } },
  } as unknown as ExtensionContext;
  const start = () => starts.forEach((handler) => handler({}, ctx));
  if (startNow) start();
  return {
    events,
    dependencies,
    notify,
    fg,
    start,
    setSessionId: (id: string) => {
      sessionId = id;
    },
  };
}

describe('public event ingress', () => {
  it('shows earlier startup validation diagnostics in the session UI and suppresses identical later warnings', () => {
    const h = harness(false);
    const status = h.events.get('pi-cmux-junction:status')!;
    const invalid = { producer: 'p', statuses: [{ key: 'k', value: 'private\ntext' }] };
    const notification = h.events.get('pi-cmux-junction:notify')!;
    for (let i = 0; i < 1000; i++) {
      status(invalid);
      notification({ producer: 'p', title: 'private\ntext' });
    }
    expect(h.notify).not.toHaveBeenCalled();
    h.start();
    expect(h.notify.mock.calls).toEqual([
      [
        'dim(pi-cmux-junction:status producer="p" field=statuses[0].value reason=invalid-string)',
        'info',
      ],
      ['dim(pi-cmux-junction:notify producer="p" field=title reason=invalid-string)', 'info'],
    ]);
    status(invalid);
    notification({ producer: 'p', title: 'different\nprivate' });
    expect(h.notify).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(h.notify.mock.calls)).not.toContain('private');
    h.setSessionId('next-session');
    h.start();
    status(invalid);
    expect(h.notify).toHaveBeenCalledTimes(3);
  });
  it('registers only status and notify, observes identity before intake, and never notifies from status', () => {
    const h = harness();
    expect([...h.events.keys()]).toEqual(['pi-cmux-junction:status', 'pi-cmux-junction:notify']);
    expect(h.events.has('pi-cmux-junction:update')).toBe(false);
    mocks.observeSession.mockImplementationOnce(() =>
      expect(h.dependencies.statusStore?.snapshot()).toEqual([]),
    );
    h.events.get('pi-cmux-junction:status')!({
      producer: 'p',
      statuses: [{ key: 'k', value: 'v' }],
    });
    expect(h.dependencies.statusStore?.snapshot()).toHaveLength(1);
    expect(mocks.notify).not.toHaveBeenCalled();
    h.events.get('pi-cmux-junction:notify')!({
      producer: 'p',
      title: 'title',
      effects: { desktop: false },
    });
    expect(mocks.observeSession).toHaveBeenCalledTimes(2);
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith({
      producer: 'p',
      title: 'title',
      effects: { desktop: false },
    });
  });

  it('reports rejected snapshots without losing state, suppresses by tuple not rejected text, and resets per session', () => {
    const h = harness();
    const status = h.events.get('pi-cmux-junction:status')!;
    status({ producer: 'p', statuses: [{ key: 'k', value: 'good' }] });
    status({ producer: 'p', statuses: [{ key: 'k', value: 'private\ntext' }] });
    status({ producer: 'p', statuses: [{ key: 'k', value: 'different\nprivate' }] });
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]?.[0]).toContain(
      'pi-cmux-junction:status producer="p" field=statuses[0].value reason=invalid-string',
    );
    expect(JSON.stringify(h.notify.mock.calls)).not.toContain('private');
    expect(h.dependencies.statusStore?.snapshot()[0]?.statuses[0]?.value).toBe('good');
    h.setSessionId('next-session');
    h.start();
    status({ producer: 'p', statuses: [{ key: 'k', value: '\n' }] });
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it('does not reset suppression again after an earlier new-session handler reports an invalid event', () => {
    const h = harness();
    const status = h.events.get('pi-cmux-junction:status')!;
    const invalid = { producer: 'p', statuses: [{ key: 'k', value: '--invalid' }] };
    status(invalid);
    expect(h.notify).toHaveBeenCalledTimes(1);
    h.setSessionId('next-session');
    // An earlier extension's session_start runs before Junction's handler.
    status(invalid);
    expect(h.notify).toHaveBeenCalledTimes(2);
    h.start();
    status(invalid);
    expect(h.notify).toHaveBeenCalledTimes(2);
    h.start();
    status(invalid);
    expect(h.notify).toHaveBeenCalledTimes(2);
  });

  it('diagnoses unsupported native values without losing state or stopping later events', () => {
    const h = harness();
    const status = h.events.get('pi-cmux-junction:status')!;
    status({ producer: 'p', statuses: [{ key: 'k', value: 'good' }] });
    for (const value of ['--deploy', '--different'])
      expect(() => status({ producer: 'p', statuses: [{ key: 'k', value }] })).not.toThrow();
    expect(h.dependencies.statusStore?.snapshot()[0]?.statuses[0]?.value).toBe('good');
    expect(h.notify).toHaveBeenCalledExactlyOnceWith(
      'dim(pi-cmux-junction:status producer="p" field=statuses[0].value reason=unsupported-native-value)',
      'info',
    );
    expect(mocks.notify).not.toHaveBeenCalled();
    status({ producer: 'other', statuses: [{ key: 'k', value: 'still works' }] });
    status({ producer: 'p', statuses: [{ key: 'k', value: String.raw`recovered \n` }] });
    expect(h.dependencies.statusStore?.snapshot().map((s) => s.statuses[0]?.value)).toEqual([
      'still works',
      String.raw`recovered \n`,
    ]);
    h.events.get('pi-cmux-junction:notify')!({ producer: 'p', title: '--allowed title' });
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith({
      producer: 'p',
      title: '--allowed title',
    });
  });

  it('drops a late capacity rejection before observing a session-manager-only switch and preserves the new session warning', async () => {
    const { registerJunctionLifecycle } = await vi.importActual<
      typeof import('../extensions/cmux-junction/lifecycle.js')
    >('../extensions/cmux-junction/lifecycle.js');
    const events = new Map<string, (value: unknown) => void>();
    const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => unknown>>();
    const pending: Array<{ sessionId: string; reject: () => void }> = [];
    const report = vi.fn<NonNullable<LifecycleDependencies['onDiagnostic']>>();
    const observeSession = vi.fn();
    const scheduleInterval = vi.fn(() => ({}) as ReturnType<typeof setInterval>);
    mocks.lifecycle.mockImplementationOnce((pi: ExtensionAPI, options: LifecycleDependencies) => {
      report.mockImplementation(options.onDiagnostic!);
      const lifecycle = registerJunctionLifecycle(pi, {
        ...options,
        env: {
          CMUX_SOCKET_PATH: '/tmp/cmux.sock',
          CMUX_WORKSPACE_ID: 'workspace',
          CMUX_SURFACE_ID: 'surface',
        },
        coordinatorPath: '/synthetic/coordinator',
        loadConfig: () => ({ disableStatus: true }),
        resolveTarget: async (_cwd, target) => ({ ok: true, ...target }),
        observeProcessStart: async () => 1_700_000_000_000,
        setInterval: scheduleInterval,
        clearInterval: vi.fn(),
        onDiagnostic: report,
        attachPresentation: (store, clientOptions) =>
          attachPresentationClient(store, {
            ...clientOptions,
            preparePaths: async () => undefined,
            setInterval: scheduleInterval as typeof setInterval,
            clearInterval: vi.fn(),
            connect: () => {
              const socket = Object.assign(new EventEmitter(), {
                destroyed: false,
                setEncoding() {},
                write(line: string) {
                  const message = JSON.parse(line);
                  const reply = (response: unknown) =>
                    socket.emit('data', `${JSON.stringify(response)}\n`);
                  if (message.kind === 'notify') {
                    pending.push({
                      sessionId: message.sessionId,
                      reject: () =>
                        reply(createPresentationRejection(message, 'notification-capacity')),
                    });
                  } else {
                    queueMicrotask(() => reply(createPresentationAck(message, 7)));
                  }
                  return true;
                },
                destroy() {
                  socket.destroyed = true;
                  queueMicrotask(() => socket.emit('close'));
                  return socket;
                },
              });
              queueMicrotask(() => socket.emit('connect'));
              return socket as unknown as Socket;
            },
          }),
      });
      observeSession.mockImplementation(() => lifecycle.observeSession());
      return { ...lifecycle, observeSession };
    });
    cmuxJunction({
      events: {
        on: (name: string, handler: (value: unknown) => void) => events.set(name, handler),
      },
      on: (name: string, handler: any) => {
        const registered = handlers.get(name) ?? [];
        registered.push(handler);
        handlers.set(name, registered);
      },
    } as unknown as ExtensionAPI);
    let sessionId = 'session-a';
    const notify = vi.fn();
    const ctx = {
      cwd: '/repo',
      hasUI: true,
      mode: 'tui',
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => sessionId },
      ui: { notify, theme: { fg: (_color: string, text: string) => text } },
    } as unknown as ExtensionContext;
    for (const handler of handlers.get('session_start')!) await handler({}, ctx);
    try {
      const notification = events.get('pi-cmux-junction:notify')!;
      notification({ producer: 'p', title: 'old' });
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      expect(pending[0]!.sessionId).toBe('session-a');
      observeSession.mockClear();

      // No event or changeSession call tells the client about B before A's reply.
      sessionId = 'session-b';
      pending[0]!.reject();
      await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
      expect(report.mock.calls[0]?.[1]).toBe('session-a');
      expect(observeSession).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();

      notification({ producer: 'p', title: 'current' });
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      expect(pending[1]!.sessionId).toBe('session-b');
      pending[1]!.reject();
      await vi.waitFor(() =>
        expect(notify).toHaveBeenCalledExactlyOnceWith(
          'pi-cmux-junction:notify producer="p" field=$ reason=notification-capacity',
          'info',
        ),
      );
      expect(report.mock.calls[1]?.[1]).toBe('session-b');
    } finally {
      for (const handler of handlers.get('session_shutdown')!) await handler({}, ctx);
    }
  });

  it('keeps hostile payloads inside the listener and reports coordinator queue overflow locally', () => {
    const h = harness();
    const getter = vi.fn(() => {
      throw new Error('private');
    });
    const hostile = Object.defineProperty({}, 'producer', { get: getter, enumerable: true });
    for (const handler of h.events.values()) {
      expect(() => handler(hostile)).not.toThrow();
      expect(() =>
        handler(
          new Proxy(
            {},
            {
              ownKeys() {
                throw new Error('private');
              },
            },
          ),
        ),
      ).not.toThrow();
    }
    expect(getter).not.toHaveBeenCalled();
    h.dependencies.onDiagnostic?.(
      {
        event: 'pi-cmux-junction:notify',
        producer: 'p',
        field: '$',
        reason: 'notification-capacity',
      },
      'session',
    );
    expect(h.notify.mock.calls.at(-1)).toEqual([
      'dim(pi-cmux-junction:notify producer="p" field=$ reason=notification-capacity)',
      'info',
    ]);
    expect(mocks.notify).not.toHaveBeenCalled();
  });
});
