import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { createConnection, type Socket } from 'node:net';
import type {
  NormalizedStatusSnapshot,
  NormalizedNotificationRequest,
  StatusStore,
} from './producer-view.js';
import type { EventDiagnostic } from './diagnostics.js';
import {
  coordinatorLaunchArgs,
  lifecycleClientPaths,
  prepareLifecycleTarget,
  type LifecycleClientPaths,
  type LifecycleTarget,
} from './lifecycle-client.js';
import {
  decodePresentationResponseLine,
  MAX_PRESENTATION_REQUEST_LINE_BYTES,
  MAX_PRESENTATION_RESPONSE_LINE_BYTES,
  PRESENTATION_PROTOCOL,
} from './presentation-protocol.mjs';

export { PRESENTATION_PROTOCOL };
export const PRESENTATION_ACK_TIMEOUT_MS = 2_000;
export const PRESENTATION_HEARTBEAT_MS = 10_000;
export const PRESENTATION_CONNECT_ATTEMPTS = 20;
export const PRESENTATION_CONNECT_RETRY_MS = 50;
export const MAX_PRESENTATION_MALFORMED_REPLIES = 3;

export type PresentationTarget = LifecycleTarget;
export type PresentationClientPaths = LifecycleClientPaths;
export const presentationClientPaths = lifecycleClientPaths;
export const preparePresentationTarget = prepareLifecycleTarget;
export const presentationCoordinatorLaunchArgs = coordinatorLaunchArgs;

export interface PresentationSourceIdentity {
  sessionId: string;
  runtimeId: string;
  pid: number;
  processStartedAt: number;
}

interface SnapshotMessage {
  protocol: typeof PRESENTATION_PROTOCOL;
  kind: 'snapshot';
  workspaceId: string;
  surfaceId: string;
  sessionId: string;
  runtimeId: string;
  pid: number;
  processStartedAt: number;
  connectionId: string;
  sourceGeneration: number | null;
  revision: number;
  snapshots: readonly NormalizedStatusSnapshot[];
}

interface NotifyMessage extends Omit<SnapshotMessage, 'kind' | 'snapshots' | 'sourceGeneration'> {
  kind: 'notify';
  sourceGeneration: number;
  notification: NormalizedNotificationRequest;
  automationOrigin?: { rule_id: string; chain: string[] };
}

interface GoodbyeMessage extends Omit<SnapshotMessage, 'kind' | 'snapshots' | 'sourceGeneration'> {
  kind: 'goodbye';
  sourceGeneration: number;
}

interface RetireMessage extends Omit<SnapshotMessage, 'kind' | 'snapshots'> {
  kind: 'retire';
}

type WireMessage = SnapshotMessage | NotifyMessage | GoodbyeMessage | RetireMessage;

type PresentationResponse =
  | {
      kind: 'ack';
      acceptedGeneration: number;
      acceptedRevision: number;
      acceptedKind: WireMessage['kind'];
    }
  | {
      kind: 'rejection';
      rejectedGeneration: number | null;
      rejectedRevision: number;
      rejectedKind: WireMessage['kind'];
      reason: string;
    };

type SpawnProcess = (
  file: string,
  args: readonly string[],
  options: {
    shell: false;
    detached: true;
    stdio: 'ignore';
    env: NodeJS.ProcessEnv;
  },
) => Pick<ChildProcess, 'unref'> & {
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null) => void): unknown;
};

type ConnectSocket = (path: string) => Socket;

export interface PresentationClientOptions {
  target: PresentationTarget;
  source: PresentationSourceIdentity;
  coordinatorPath: string;
  onCoordinatorError?: () => void;
  onDiagnostic?: (diagnostic: EventDiagnostic, sessionId: string) => void;
  env?: NodeJS.ProcessEnv;
  home?: string;
  randomId?: () => string;
  spawn?: SpawnProcess;
  connect?: ConnectSocket;
  createPaths?: (target: PresentationTarget, home: string) => PresentationClientPaths;
  preparePaths?: (paths: PresentationClientPaths) => Promise<void>;
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
  setInterval?: typeof globalThis.setInterval;
  clearInterval?: typeof globalThis.clearInterval;
  connectAttempts?: number;
  connectRetryMs?: number;
}

export interface PresentationClient {
  notify(request: NormalizedNotificationRequest): void;
  changeSession(sessionId: string): Promise<void>;
  goodbye(): Promise<boolean>;
  diagnostics(): {
    generation: number | null;
    revision: number;
    connected: boolean;
    dirty: boolean;
  };
}

export function attachPresentationClient(
  store: StatusStore,
  options: PresentationClientOptions,
): PresentationClient {
  const client = new AttachedPresentationClient(options);
  client.attach(store);
  return client;
}

class AttachedPresentationClient implements PresentationClient {
  private readonly options: Required<
    Pick<
      PresentationClientOptions,
      | 'randomId'
      | 'spawn'
      | 'connect'
      | 'createPaths'
      | 'preparePaths'
      | 'setTimeout'
      | 'clearTimeout'
      | 'setInterval'
      | 'clearInterval'
    >
  > &
    PresentationClientOptions;
  private readonly paths: PresentationClientPaths;
  private sessionId: string;
  private connectionId: string;
  private sourceGeneration: number | null = null;
  private revision = -1;
  private latestSnapshots: readonly NormalizedStatusSnapshot[] = Object.freeze([]);
  private readonly notifications: NormalizedNotificationRequest[] = [];
  private bound = false;
  private notificationTurn = false;
  private snapshotSent = false;
  private dirty = false;
  private closing = false;
  private resetting = false;
  private pendingSessionId: string | null = null;
  private sessionChangePromise: Promise<boolean> | null = null;
  private readonly rolloverNotifications: NormalizedNotificationRequest[] = [];
  private unsubscribe: (() => void) | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private socket: Socket | null = null;
  private connectPromise: Promise<Socket | null> | null = null;
  private pumpPromise: Promise<void> | null = null;
  private triggerNumber = 0;
  private lastAttemptTrigger = -1;
  private waiting: {
    socket: Socket;
    message: WireMessage;
    resolve: (response: PresentationResponse | null) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private buffer = '';
  private malformedReplies = 0;
  private goodbyePromise: Promise<boolean> | null = null;

  constructor(options: PresentationClientOptions) {
    this.options = {
      ...options,
      randomId: options.randomId ?? randomUUID,
      spawn:
        options.spawn ?? ((file, args, spawnOptions) => nodeSpawn(file, [...args], spawnOptions)),
      connect: options.connect ?? ((path) => createConnection(path)),
      createPaths: options.createPaths ?? presentationClientPaths,
      preparePaths: options.preparePaths ?? preparePresentationTarget,
      setTimeout: options.setTimeout ?? globalThis.setTimeout,
      clearTimeout: options.clearTimeout ?? globalThis.clearTimeout,
      setInterval: options.setInterval ?? globalThis.setInterval,
      clearInterval: options.clearInterval ?? globalThis.clearInterval,
    };
    this.sessionId = options.source.sessionId;
    this.connectionId = this.options.randomId();
    this.paths = this.options.createPaths(options.target, options.home ?? homedir());
  }

  attach(store: StatusStore): void {
    this.unsubscribe = store.subscribe((snapshots) => this.replaceLatest(snapshots));
    this.latestSnapshots = store.snapshot();
    this.dirty = true;
    this.heartbeat = this.options.setInterval(() => {
      if (this.closing || this.resetting) return;
      this.dirty = true;
      this.trigger();
    }, PRESENTATION_HEARTBEAT_MS);
    this.trigger();
  }

  notify(request: NormalizedNotificationRequest): void {
    if (this.closing) return;
    // A rollover's new source cannot use the retiring source's physical binding.
    (this.resetting ? this.rolloverNotifications : this.notifications).push(request);
    this.trigger();
  }

  async changeSession(sessionId: string): Promise<void> {
    if (this.closing) return;
    if (sessionId !== (this.pendingSessionId ?? this.sessionId)) {
      this.resetting = true;
      this.pendingSessionId = sessionId;
      this.notifications.length = 0;
      this.rolloverNotifications.length = 0;
      this.sessionChangePromise ??= this.finishSessionChange();
    }
    await this.sessionChangePromise;
  }

  private async finishSessionChange(): Promise<boolean> {
    await this.waitForPump();
    const retired = await this.retire();
    this.disconnect(false);
    this.sourceGeneration = null;
    this.revision = -1;
    this.snapshotSent = false;
    this.notificationTurn = false;
    this.dirty = !this.closing;
    if (!this.closing) {
      this.sessionId = this.pendingSessionId!;
      this.connectionId = this.options.randomId();
      for (const request of this.rolloverNotifications.splice(0)) this.notifications.push(request);
    }
    this.pendingSessionId = null;
    this.resetting = false;
    this.sessionChangePromise = null;
    if (!this.closing) this.trigger();
    return retired;
  }

  goodbye(): Promise<boolean> {
    if (this.goodbyePromise) return this.goodbyePromise;
    this.closing = true;
    this.notifications.length = 0;
    this.rolloverNotifications.length = 0;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.heartbeat !== null) this.options.clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.goodbyePromise = this.finishGoodbye();
    return this.goodbyePromise;
  }

  diagnostics() {
    return {
      generation: this.sourceGeneration,
      revision: this.revision,
      connected: this.socket !== null && !this.socket.destroyed,
      dirty: this.dirty,
    };
  }

  private replaceLatest(snapshots: readonly NormalizedStatusSnapshot[]): void {
    if (this.closing) return;
    this.latestSnapshots = snapshots;
    this.dirty = true;
    this.trigger();
  }

  private trigger(): void {
    this.triggerNumber += 1;
    if (this.closing || this.resetting || this.pumpPromise) return;
    const pump = this.runPump();
    this.pumpPromise = pump;
    void pump.finally(() => {
      if (this.pumpPromise !== pump) return;
      this.pumpPromise = null;
      if (
        (this.dirty || this.notifications.length > 0) &&
        !this.closing &&
        !this.resetting &&
        this.triggerNumber > this.lastAttemptTrigger
      ) {
        this.trigger();
      }
    });
  }

  private async runPump(): Promise<void> {
    while ((this.dirty || this.notifications.length > 0) && !this.closing && !this.resetting) {
      this.lastAttemptTrigger = this.triggerNumber;
      if (
        !this.bound ||
        (this.dirty && (!this.notificationTurn || this.notifications.length === 0))
      ) {
        this.dirty = false;
        this.notificationTurn = true;
        const delivered = await this.deliver(this.createSnapshot());
        if (!delivered) {
          this.notifications.length = 0;
          this.dirty = true;
          if (this.triggerNumber <= this.lastAttemptTrigger) return;
        }
        continue;
      }
      const notification = this.notifications.shift();
      if (!notification || this.sourceGeneration === null) continue;
      this.notificationTurn = false;
      this.revision += 1;
      const env = this.options.env ?? process.env;
      const rule = env['CMUX_AUTOMATION_RULE_ID'];
      let automationOrigin: NotifyMessage['automationOrigin'];
      if (rule) {
        const raw = env['CMUX_AUTOMATION_CHAIN'] ?? rule;
        let chain: unknown;
        try {
          chain = JSON.parse(raw);
        } catch {
          chain = raw.split(',');
        }
        const entries =
          Array.isArray(chain) && chain.every((item) => typeof item === 'string')
            ? (chain.filter((item) => item.length > 0) as string[])
            : raw.split(',').filter(Boolean);
        automationOrigin = { rule_id: rule, chain: entries.length > 0 ? entries : [rule] };
      }
      await this.deliver({
        ...this.common('notify'),
        kind: 'notify',
        sourceGeneration: this.sourceGeneration,
        notification,
        ...(automationOrigin ? { automationOrigin } : {}),
      });
    }
  }

  private async waitForPump(): Promise<void> {
    while (this.pumpPromise) await this.pumpPromise;
  }

  private async finishGoodbye(): Promise<boolean> {
    const retired = await this.sessionChangePromise;
    await this.waitForPump();
    const goodbyeDelivered = await this.retire();
    this.disconnect(false);
    return retired !== false && goodbyeDelivered;
  }

  private async retire(): Promise<boolean> {
    if (!this.snapshotSent) return true;
    if (this.bound && this.sourceGeneration !== null && this.socket && !this.socket.destroyed) {
      const delivered = await this.deliver(this.createGoodbye());
      if (delivered || (this.socket && !this.socket.destroyed)) return delivered;
    }
    // One dial to an existing coordinator, never launch or rebind just to retire.
    // The connection token also fences a snapshot whose admission ACK was lost.
    const socket = this.socket && !this.socket.destroyed ? this.socket : await this.trySocket();
    if (!socket) return false;
    this.revision += 1;
    return await this.deliver({
      ...this.common('retire'),
      kind: 'retire',
      sourceGeneration: this.sourceGeneration,
    });
  }

  private createSnapshot(): SnapshotMessage {
    this.revision += 1;
    return {
      ...this.common('snapshot'),
      kind: 'snapshot',
      sourceGeneration: this.sourceGeneration,
      snapshots: this.latestSnapshots,
    };
  }

  private createGoodbye(): GoodbyeMessage {
    const generation = this.sourceGeneration;
    if (generation === null) throw new Error('goodbye requires an accepted generation');
    this.revision += 1;
    return {
      ...this.common('goodbye'),
      kind: 'goodbye',
      sourceGeneration: generation,
    };
  }

  private common(kind: WireMessage['kind']) {
    return {
      protocol: PRESENTATION_PROTOCOL,
      kind,
      workspaceId: this.options.target.workspaceId,
      surfaceId: this.options.target.surfaceId,
      sessionId: this.sessionId,
      runtimeId: this.options.source.runtimeId,
      pid: this.options.source.pid,
      processStartedAt: this.options.source.processStartedAt,
      connectionId: this.connectionId,
      revision: this.revision,
    } as const;
  }

  private async deliver(message: WireMessage): Promise<boolean> {
    let line: string;
    try {
      line = JSON.stringify(message);
    } catch {
      return false;
    }
    if (Buffer.byteLength(line, 'utf8') > MAX_PRESENTATION_REQUEST_LINE_BYTES) return false;
    let socket: Socket | null;
    if (message.kind !== 'snapshot') {
      // A notification may use only the physical binding established by a snapshot.
      // In particular, do not reconnect between selecting it and writing it.
      socket = message.kind === 'retire' || this.bound ? this.socket : null;
      if (!socket || socket.destroyed) {
        this.disconnect(true);
        return false;
      }
    } else {
      try {
        socket = await this.ensureConnected();
      } catch {
        return false;
      }
    }
    if (!socket) return false;
    if (message.kind === 'snapshot') this.snapshotSent = true;
    const response = await new Promise<PresentationResponse | null>((resolve) => {
      const timer = this.options.setTimeout(() => {
        if (this.waiting?.message !== message) return;
        this.waiting = null;
        resolve(null);
        this.disconnect(true);
      }, PRESENTATION_ACK_TIMEOUT_MS);
      this.waiting = { socket, message, resolve, timer };
      const failed = (error: unknown) => {
        if (!error || this.waiting?.message !== message) return;
        this.options.clearTimeout(timer);
        this.waiting = null;
        resolve(null);
        this.disconnect(true);
      };
      try {
        socket.write(`${line}\n`, failed);
      } catch (error) {
        failed(error);
      }
    });
    if (!response || response.kind !== 'ack') {
      if (
        message.kind === 'notify' &&
        response?.kind === 'rejection' &&
        response.reason === 'notification-capacity' &&
        !this.closing &&
        !this.resetting &&
        message.sessionId === this.sessionId
      ) {
        try {
          this.options.onDiagnostic?.(
            {
              event: 'pi-cmux-junction:notify',
              producer: message.notification.producer,
              field: '$',
              reason: 'notification-capacity',
            },
            message.sessionId,
          );
        } catch {
          /* A diagnostic cannot block later requests. */
        }
      }
      if (
        message.kind === 'notify' &&
        response?.kind === 'rejection' &&
        response.reason !== 'notification-capacity'
      ) {
        this.sourceGeneration = null;
        this.disconnect(true, true);
      }
      return false;
    }
    this.bound = message.kind === 'snapshot' || message.kind === 'notify';
    this.sourceGeneration = response.acceptedGeneration;
    return true;
  }

  private async ensureConnected(): Promise<Socket | null> {
    if (this.socket && !this.socket.destroyed) return this.socket;
    if (this.connectPromise) return await this.connectPromise;
    this.connectPromise = this.openSocket();
    try {
      return await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  private async openSocket(): Promise<Socket | null> {
    try {
      await this.options.preparePaths(this.paths);
    } catch {
      return null;
    }
    const existing = await this.trySocket();
    if (existing) return existing;
    this.launchCoordinator();
    const attempts = this.options.connectAttempts ?? PRESENTATION_CONNECT_ATTEMPTS;
    const retryMs = this.options.connectRetryMs ?? PRESENTATION_CONNECT_RETRY_MS;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) await this.pause(retryMs);
      const socket = await this.trySocket();
      if (socket) return socket;
    }
    return null;
  }

  private trySocket(): Promise<Socket | null> {
    return new Promise((resolve) => {
      let settled = false;
      let socket: Socket;
      try {
        socket = this.options.connect(this.paths.socketPath);
      } catch {
        resolve(null);
        return;
      }
      const finish = (value: Socket | null) => {
        if (settled) return;
        settled = true;
        socket.removeListener('connect', connected);
        socket.removeListener('error', failed);
        resolve(value);
      };
      const connected = () => {
        this.attachSocket(socket);
        finish(socket);
      };
      const failed = () => {
        socket.destroy();
        finish(null);
      };
      socket.once('connect', connected);
      socket.once('error', failed);
    });
  }

  private launchCoordinator(): void {
    try {
      const child = this.options.spawn(
        this.options.coordinatorPath,
        presentationCoordinatorLaunchArgs(this.paths, this.options.target),
        {
          shell: false,
          detached: true,
          stdio: 'ignore',
          env: { ...(this.options.env ?? process.env) },
        },
      );
      // Spawn failures are emitted asynchronously, outside the surrounding catch.
      child.once('error', () => this.options.onCoordinatorError?.());
      child.once('exit', (code) => {
        if (code !== 0) this.options.onCoordinatorError?.();
      });
      child.unref();
    } catch {
      this.options.onCoordinatorError?.();
      // A later update or heartbeat retries without interrupting Pi.
    }
  }

  private pause(delay: number): Promise<void> {
    return new Promise((resolve) => this.options.setTimeout(resolve, delay));
  }

  private attachSocket(socket: Socket): void {
    this.socket = socket;
    this.buffer = '';
    this.malformedReplies = 0;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string | Buffer) => this.receive(socket, String(chunk)));
    socket.on('close', () => this.socketClosed(socket));
    socket.on('error', () => undefined);
  }

  private socketClosed(socket: Socket): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.bound = false;
    this.notifications.length = 0;
    if (this.waiting?.socket === socket) {
      this.options.clearTimeout(this.waiting.timer);
      this.waiting.resolve(null);
      this.waiting = null;
    }
    if (!this.closing && !this.resetting) {
      this.dirty = true;
      this.trigger();
    }
  }

  private receive(socket: Socket, chunk: string): void {
    if (this.socket !== socket) return;
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const pending = this.waiting;
      if (!pending || pending.socket !== socket) continue;
      const response = decodePresentationResponseLine(
        line,
        pending.message,
      ) as PresentationResponse | null;
      if (!response) {
        this.malformedReplies += 1;
        if (this.malformedReplies >= MAX_PRESENTATION_MALFORMED_REPLIES) {
          this.disconnect(true);
          return;
        }
        continue;
      }
      this.options.clearTimeout(pending.timer);
      this.waiting = null;
      pending.resolve(response);
    }
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_PRESENTATION_RESPONSE_LINE_BYTES) {
      this.disconnect(true);
    }
  }

  private disconnect(replay: boolean, keepUnsent = false): void {
    const socket = this.socket;
    this.socket = null;
    this.bound = false;
    if (!keepUnsent) this.notifications.length = 0;
    if (this.waiting) {
      this.options.clearTimeout(this.waiting.timer);
      this.waiting.resolve(null);
      this.waiting = null;
    }
    socket?.destroy();
    if (replay && !this.closing && !this.resetting) {
      this.dirty = true;
      this.trigger();
    }
  }
}
