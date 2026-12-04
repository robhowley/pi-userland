import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  createStatusStore,
  normalizeNotificationRequest,
  STATUS_EVENT,
  NOTIFY_EVENT,
} from './producer-view.js';
import { createEventDiagnostics, diagnosticProducer } from './diagnostics.js';
import { registerJunctionCommand } from './command.js';
import { registerJunctionLifecycle, type JunctionLifecycle } from './lifecycle.js';

export default function (pi: ExtensionAPI): void {
  const statusStore = createStatusStore();
  const diagnostics = createEventDiagnostics();
  let lifecycle: JunctionLifecycle | undefined = undefined;
  let context: ExtensionContext | undefined;
  let sessionId: string | undefined;
  const observeDiagnosticSession = () => {
    if (!context) return;
    const current = context.sessionManager.getSessionId();
    if (current !== sessionId) {
      sessionId = current;
      diagnostics.startSession(context);
    }
  };
  const observeSession = () => {
    observeDiagnosticSession();
    lifecycle?.observeSession();
  };
  pi.events.on(STATUS_EVENT, (value) => {
    observeSession();
    const result = statusStore.accept(value);
    if (!result.accepted) {
      const producer = diagnosticProducer(value);
      diagnostics.report({
        event: STATUS_EVENT,
        ...(producer === undefined ? {} : { producer }),
        field: result.field,
        reason: result.reason,
      });
    }
  });
  pi.events.on(NOTIFY_EVENT, (value) => {
    observeSession();
    const result = normalizeNotificationRequest(value);
    if (result.ok) {
      lifecycle?.notify(result.value);
    } else {
      const producer = diagnosticProducer(value);
      diagnostics.report({
        event: NOTIFY_EVENT,
        ...(producer === undefined ? {} : { producer }),
        field: result.field,
        reason: result.reason,
      });
    }
  });
  pi.on('session_start', (_event, ctx) => {
    context = ctx;
    observeDiagnosticSession();
  });
  registerJunctionCommand(pi);
  lifecycle = registerJunctionLifecycle(pi, {
    statusStore,
    onDiagnostic(diagnostic, originatingSessionId) {
      if (!context || originatingSessionId !== context.sessionManager.getSessionId()) return;
      observeSession();
      diagnostics.report(diagnostic);
    },
  });
}
