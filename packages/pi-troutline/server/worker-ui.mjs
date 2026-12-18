/* global setTimeout, clearTimeout */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { stripVTControlCharacters } from 'node:util';
import { isRecord } from './control-protocol.mjs';

export const UI_WAIT_LIMIT = 5 * 60_000;
export const UI_TEXT_LIMIT = 16_384;
const MAX_DIALOGS = 8;
const MAX_OPTIONS = 64;
const MAX_FEEDBACK_KEYS = 12;
const NOTICE_DURATION = 12_000;
const dialogMethods = new Set(['select', 'confirm', 'input', 'editor']);
export const isDialogMethod = (method) => dialogMethods.has(method);

const text = (value, max) => typeof value === 'string' && value.length <= max;
function display(value) {
  // Remove terminal control strings before stripping remaining VT escapes and controls.
  const controlStrings =
    // eslint-disable-next-line no-control-regex
    /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g;
  // eslint-disable-next-line no-control-regex
  const controls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
  return stripVTControlCharacters(value.replace(controlStrings, '')).replace(controls, '');
}

function normalizeDialog({ method, title, message, options, placeholder = '', prefill = '' }) {
  if (!text(title, 2048)) return;
  const base = { token: randomUUID(), method, title: display(title) };
  if (method === 'confirm' && text(message, UI_TEXT_LIMIT))
    return { ...base, message: display(message) };
  if (method === 'input' && text(placeholder, 2048))
    return { ...base, placeholder: display(placeholder) };
  if (method === 'editor' && text(prefill, UI_TEXT_LIMIT))
    return { ...base, prefill, prefillDisplay: display(prefill) };
  if (
    method === 'select' &&
    Array.isArray(options) &&
    options.length > 0 &&
    options.length <= MAX_OPTIONS &&
    options.every((value) => text(value, 1024)) &&
    options.reduce((length, value) => length + value.length, 0) <= UI_TEXT_LIMIT
  )
    return { ...base, options: options.map((value) => ({ value, label: display(value) })) };
}

function normalizeAnswer(dialog, answer) {
  if (!isRecord(answer) || Object.keys(answer).length !== 1) return;
  if (answer.cancelled === true) return { cancelled: true };
  if (dialog.method === 'confirm') {
    if (typeof answer.confirmed === 'boolean') return { confirmed: answer.confirmed };
  } else if (text(answer.value, UI_TEXT_LIMIT)) {
    if (dialog.method !== 'select' || dialog.options.some(({ value }) => value === answer.value))
      return { value: answer.value };
  }
}

export function createWorkerUi(changed, write) {
  const dialogs = new Map();
  const seen = new Set();
  const statuses = new Map();
  const widgets = new Map();
  let revision = 0;
  let notice = null;
  let noticeTimer;
  const first = () => dialogs.values().next().value;

  function publish() {
    revision++;
    changed();
  }

  function send(id, answer) {
    return write({ type: 'extension_ui_response', id, ...answer });
  }

  function remove(entry) {
    clearTimeout(entry.timer);
    dialogs.delete(entry.id);
  }

  function expire(entry) {
    if (dialogs.get(entry.id) !== entry) return;
    remove(entry);
    if (!entry.piDeadline) void send(entry.id, { cancelled: true });
    publish();
  }

  function setFeedback(entries, key, value) {
    if (!text(key, 128) || !key) return;
    if (value === undefined) {
      if (entries.delete(key)) publish();
    } else if (entries.has(key) || entries.size < MAX_FEEDBACK_KEYS) {
      entries.set(key, value);
      publish();
    }
  }

  return {
    get waiting() {
      return dialogs.size > 0;
    },
    get revision() {
      return revision;
    },
    snapshot() {
      const entry = first();
      return {
        // Reading must not reveal an expired request or run its cancellation.
        dialog: entry && performance.now() < entry.deadline ? entry.dialog : null,
        pending: dialogs.size,
        notice,
        statuses: [...statuses.values()],
        widgets: [...widgets.values()],
      };
    },
    receive(record, scope) {
      const { id, method, message, notifyType, statusKey, statusText, widgetKey, widgetLines } =
        record;
      if (isDialogMethod(method)) {
        if (!text(id, 128) || !id || dialogs.has(id) || seen.has(id)) return;
        seen.add(id);
        if (seen.size > 128) seen.delete(seen.values().next().value);
        const dialog = dialogs.size < MAX_DIALOGS && normalizeDialog(record);
        if (!dialog) {
          void send(id, { cancelled: true });
          return;
        }
        const timeout = record.timeout;
        const piDeadline =
          method !== 'editor' &&
          Number.isFinite(timeout) &&
          timeout > 0 &&
          timeout <= UI_WAIT_LIMIT;
        const duration = piDeadline ? Math.max(1, Math.trunc(timeout)) : UI_WAIT_LIMIT;
        const entry = { id, dialog, scope, piDeadline, deadline: performance.now() + duration };
        entry.timer = setTimeout(() => expire(entry), duration);
        dialogs.set(id, entry);
        publish();
      } else if (method === 'notify' && text(message, 2048)) {
        clearTimeout(noticeTimer);
        notice = {
          severity: ['warning', 'error'].includes(notifyType) ? notifyType : 'info',
          text: display(message),
        };
        noticeTimer = setTimeout(() => {
          notice = null;
          publish();
        }, NOTICE_DURATION);
        publish();
      } else if (method === 'setStatus' && (statusText === undefined || text(statusText, 1024))) {
        setFeedback(
          statuses,
          statusKey,
          statusText === undefined ? undefined : display(statusText),
        );
      } else if (
        method === 'setWidget' &&
        (widgetLines === undefined ||
          (Array.isArray(widgetLines) &&
            widgetLines.length <= 12 &&
            widgetLines.every((line) => text(line, 512))))
      ) {
        setFeedback(widgets, widgetKey, widgetLines?.map(display));
      }
    },
    expireDue() {
      const now = performance.now();
      for (const entry of dialogs.values()) if (now >= entry.deadline) expire(entry);
    },
    retainScope(scope) {
      for (const entry of dialogs.values()) if (entry.scope !== scope) entry.scope = undefined;
    },
    settle(scope) {
      if (scope === undefined) return;
      const before = dialogs.size;
      for (const entry of dialogs.values()) if (entry.scope === scope) remove(entry);
      if (dialogs.size !== before) publish();
    },
    cancel() {
      const entries = [...dialogs.values()];
      for (const entry of entries) remove(entry);
      for (const entry of entries) {
        if (!entry.piDeadline || performance.now() < entry.deadline)
          void send(entry.id, { cancelled: true });
      }
      if (entries.length) publish();
    },
    clear() {
      for (const entry of dialogs.values()) remove(entry);
      seen.clear();
      statuses.clear();
      widgets.clear();
      clearTimeout(noticeTimer);
      notice = null;
      revision++;
    },
    async answer(token, answer) {
      const entry = first();
      if (!entry || entry.dialog.token !== token) return 'stale';
      if (performance.now() >= entry.deadline) {
        expire(entry);
        return 'stale';
      }
      const reply = normalizeAnswer(entry.dialog, answer);
      if (!reply) return 'invalid';
      remove(entry);
      publish();
      return (await send(entry.id, reply)) ? undefined : 'failed';
    },
  };
}
