import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  createStatusStore,
  normalizeNotificationRequest,
  STATUS_EVENT,
  NOTIFY_EVENT,
} from './producer-view.js';
import { createEventDiagnostics, diagnosticProducer, type EventDiagnostic } from './diagnostics.js';
import { registerJunctionCommand } from './command.js';
import { registerJunctionLifecycle, type JunctionLifecycle } from './lifecycle.js';

export default function (pi: ExtensionAPI): void {
  const statusStore = createStatusStore();
  const diagnostics = createEventDiagnostics();
  let lifecycle: JunctionLifecycle | undefined = undefined;
  let context: ExtensionContext | undefined;
  let sessionId: string | undefined;
  const startupDiagnostics: EventDiagnostic[] = [];
  const reportDiagnostic = (diagnostic: EventDiagnostic) => {
    if (context) diagnostics.report(diagnostic);
    else startupDiagnostics.push(diagnostic);
  };
  const observeDiagnosticSession = () => {
    const current = context?.sessionManager.getSessionId();
    if (current !== sessionId) {
      sessionId = current;
      diagnostics.reset(context);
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
      reportDiagnostic({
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
      reportDiagnostic({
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
    for (const diagnostic of startupDiagnostics.splice(0)) diagnostics.report(diagnostic);
  });
  registerJunctionCommand(pi);
  lifecycle = registerJunctionLifecycle(pi, {
    statusStore,
    onDiagnostic(diagnostic) {
      observeSession();
      diagnostics.report(diagnostic);
    },
  });
}
