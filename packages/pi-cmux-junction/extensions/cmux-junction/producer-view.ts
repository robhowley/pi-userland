import type { StatusEntry, NotificationEffects } from './events.js';
import {
  normalizePublicStatusSnapshot,
  normalizePublicNotificationRequest,
  MAX_PRESENTATION_PRODUCERS,
  MAX_PRESENTATION_STATUSES,
} from './presentation-protocol.mjs';

export const STATUS_EVENT = 'pi-cmux-junction:status' as const;
export const NOTIFY_EVENT = 'pi-cmux-junction:notify' as const;

export interface NormalizedStatusSnapshot {
  readonly producer: string;
  readonly statuses: readonly Readonly<StatusEntry>[];
}
export interface NormalizedNotificationRequest {
  readonly producer: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly body?: string;
  readonly effects?: Readonly<NotificationEffects>;
}
export interface ValidationFailure {
  readonly ok: false;
  readonly field: string;
  readonly reason: string;
}
export type ValidationResult<T> = { readonly ok: true; readonly value: T } | ValidationFailure;
export type StatusUpdateResult =
  | { readonly accepted: true; readonly action: 'replaced' | 'withdrawn' | 'none' }
  | { readonly accepted: false; readonly field: string; readonly reason: string };
export interface StatusStore {
  accept(value: unknown): StatusUpdateResult;
  snapshot(): readonly NormalizedStatusSnapshot[];
  subscribe(listener: (snapshot: readonly NormalizedStatusSnapshot[]) => void): () => void;
  clear(): void;
}

export function normalizeStatusSnapshot(
  value: unknown,
): ValidationResult<NormalizedStatusSnapshot> {
  return normalizePublicStatusSnapshot(value) as ValidationResult<NormalizedStatusSnapshot>;
}
export function normalizeNotificationRequest(
  value: unknown,
): ValidationResult<NormalizedNotificationRequest> {
  return normalizePublicNotificationRequest(
    value,
  ) as ValidationResult<NormalizedNotificationRequest>;
}

export function createStatusStore(): StatusStore {
  const entries = new Map<string, { snapshot: NormalizedStatusSnapshot; json: string }>();
  type Listener = (snapshot: readonly NormalizedStatusSnapshot[]) => void;
  const listeners = new Set<Listener>();
  const notifications: { snapshot: readonly NormalizedStatusSnapshot[]; listeners: Listener[] }[] =
    [];
  let total = 0;
  let notifying = false;
  const snapshot = (): readonly NormalizedStatusSnapshot[] =>
    Object.freeze(
      [...entries.values()]
        .map((entry) => entry.snapshot)
        .sort((a, b) => Buffer.compare(Buffer.from(a.producer), Buffer.from(b.producer))),
    );
  function publish(): void {
    notifications.push({ snapshot: snapshot(), listeners: [...listeners] });
    if (notifying) return;
    notifying = true;
    try {
      for (let next = notifications.shift(); next; next = notifications.shift()) {
        for (const listener of next.listeners) {
          try {
            listener(next.snapshot);
          } catch {
            // A subscriber cannot roll back committed state or block other subscribers.
          }
        }
      }
    } finally {
      notifying = false;
    }
  }
  return {
    accept(value) {
      const parsed = normalizeStatusSnapshot(value);
      if (!parsed.ok) return { accepted: false, field: parsed.field, reason: parsed.reason };
      const next = parsed.value;
      const previous = entries.get(next.producer);
      const count = total - (previous?.snapshot.statuses.length ?? 0) + next.statuses.length;
      if (next.statuses.length === 0) {
        if (!previous) return { accepted: true, action: 'none' };
        entries.delete(next.producer);
        total = count;
        publish();
        return { accepted: true, action: 'withdrawn' };
      }
      if (
        entries.size + (previous ? 0 : 1) > MAX_PRESENTATION_PRODUCERS ||
        count > MAX_PRESENTATION_STATUSES
      ) {
        return { accepted: false, field: '$', reason: 'capacity' };
      }
      const json = JSON.stringify(next);
      if (previous?.json === json) return { accepted: true, action: 'none' };
      entries.set(next.producer, { snapshot: next, json });
      total = count;
      publish();
      return { accepted: true, action: 'replaced' };
    },
    snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    clear() {
      if (!entries.size) return;
      entries.clear();
      total = 0;
      publish();
    },
  };
}
