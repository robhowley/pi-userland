import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { normalizeStatusSnapshot, type STATUS_EVENT, type NOTIFY_EVENT } from './producer-view.js';

export interface EventDiagnostic {
  event: typeof STATUS_EVENT | typeof NOTIFY_EVENT;
  producer?: string;
  field: string;
  reason: string;
}

export function diagnosticProducer(value: unknown): string | undefined {
  try {
    if (typeof value !== 'object' || value === null) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, 'producer');
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return undefined;
    const parsed = normalizeStatusSnapshot({ producer: descriptor.value, statuses: [] });
    return parsed.ok ? parsed.value.producer : undefined;
  } catch {
    return undefined;
  }
}

export function createEventDiagnostics() {
  const seen = new Set<string>();
  let context: ExtensionContext | undefined;
  return {
    reset(ctx?: ExtensionContext): void {
      context = ctx;
      seen.clear();
    },
    report(diagnostic: EventDiagnostic): void {
      const key = JSON.stringify([
        diagnostic.event,
        diagnostic.producer ?? null,
        diagnostic.field,
        diagnostic.reason,
      ]);
      if (seen.has(key)) return;
      seen.add(key);
      const line = `${diagnostic.event} producer=${JSON.stringify(diagnostic.producer ?? '(unknown)')} field=${diagnostic.field} reason=${diagnostic.reason}`;
      try {
        if (context?.hasUI) {
          context.ui.notify(
            context.mode === 'tui' ? context.ui.theme.fg('dim', line) : line,
            'info',
          );
        } else {
          process.stderr.write(`${line}\n`);
        }
      } catch {
        // Diagnostics must not interrupt event intake or transport.
      }
    },
  };
}
