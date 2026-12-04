import { Buffer } from 'node:buffer';
import { URL } from 'node:url';

export const PRESENTATION_PROTOCOL = 'pi-junction.presentation.v2';
export const PRESENTATION_ACK_KIND = 'ack';
export const PRESENTATION_REJECTION_KIND = 'rejection';
export const PRESENTATION_MESSAGE_KINDS = ['snapshot', 'notify', 'goodbye', 'retire'];
export const PRESENTATION_REJECTION_REASONS = [
  'wrong-target',
  'fenced',
  'stale-revision',
  'dead-source',
  'source-limit',
  'identity-collision',
  'capacity',
  'notification-capacity',
];

export const MAX_PRESENTATION_IDENTITY_BYTES = 256;
export const MAX_PRESENTATION_CONNECTION_ID_BYTES = 64;
export const MAX_PRESENTATION_REQUEST_LINE_BYTES = 528 * 1024;
export const MAX_PRESENTATION_RESPONSE_LINE_BYTES = 4 * 1024;
export const MAX_PRESENTATION_PRODUCERS = 64;
export const MAX_PRESENTATION_STATUSES = 512;
export const MAX_EVENT_BYTES = 8_192;

export const PRESENTATION_COMMON_FIELDS = [
  'protocol',
  'kind',
  'workspaceId',
  'surfaceId',
  'sessionId',
  'runtimeId',
  'pid',
  'processStartedAt',
  'connectionId',
  'sourceGeneration',
  'revision',
];
export const PRESENTATION_SNAPSHOT_FIELDS = [...PRESENTATION_COMMON_FIELDS, 'snapshots'];
export const PRESENTATION_NOTIFY_FIELDS = [...PRESENTATION_COMMON_FIELDS, 'notification'];
export const PRESENTATION_ACK_FIELDS = [
  'protocol',
  'kind',
  'workspaceId',
  'surfaceId',
  'sessionId',
  'runtimeId',
  'pid',
  'processStartedAt',
  'connectionId',
  'acceptedGeneration',
  'acceptedRevision',
  'acceptedKind',
];
export const PRESENTATION_REJECTION_FIELDS = [
  'protocol',
  'kind',
  'workspaceId',
  'surfaceId',
  'sessionId',
  'runtimeId',
  'pid',
  'processStartedAt',
  'connectionId',
  'rejectedGeneration',
  'rejectedRevision',
  'rejectedKind',
  'reason',
];

const STATUS_FIELDS = ['key', 'value', 'icon', 'color', 'priority', 'format', 'url'];
const EFFECT_FIELDS = [
  'desktop',
  'sound',
  'record',
  'markUnread',
  'reorderWorkspace',
  'paneFlash',
  'command',
];
const CONNECTION_ID_PATTERN = /^[\x21-\x7e]{1,64}$/u;
// eslint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u;
const URL_WHITESPACE_PATTERN = /\p{White_Space}/u;
const BLANK_PATTERN = /^\p{White_Space}*$/u;

export function decodePresentationRequestLine(line) {
  const parsed = parseLine(line, MAX_PRESENTATION_REQUEST_LINE_BYTES);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (value.protocol !== PRESENTATION_PROTOCOL) return fail('protocol');
  if (!PRESENTATION_MESSAGE_KINDS.includes(value.kind)) return fail('kind');
  if (
    !exactFields(
      value,
      value.kind === 'snapshot'
        ? PRESENTATION_SNAPSHOT_FIELDS
        : value.kind === 'notify'
          ? [
              ...PRESENTATION_NOTIFY_FIELDS,
              ...(Object.hasOwn(value, 'automationOrigin') ? ['automationOrigin'] : []),
            ]
          : PRESENTATION_COMMON_FIELDS,
    )
  ) {
    return fail('fields');
  }
  if (!validCommon(value)) return fail('identity');
  if (value.kind === 'retire') return { ok: true, value: Object.freeze({ ...value }) };
  if (value.kind === 'goodbye') {
    if (value.sourceGeneration === null) return fail('generation');
    return { ok: true, value: Object.freeze({ ...value }) };
  }

  if (value.kind === 'notify') {
    if (value.sourceGeneration === null) return fail('generation');
    if (Object.hasOwn(value, 'automationOrigin')) {
      const origin = value.automationOrigin;
      if (
        !plainRecord(origin) ||
        !exactFields(origin, ['rule_id', 'chain']) ||
        typeof origin.rule_id !== 'string' ||
        !origin.rule_id ||
        !Array.isArray(origin.chain) ||
        !origin.chain.every((item) => typeof item === 'string' && item.length > 0)
      )
        return fail('automation-origin');
    }
    const notification = normalizePublicNotificationRequest(value.notification);
    if (!notification.ok) return fail('notification');
    return { ok: true, value: Object.freeze({ ...value, notification: notification.value }) };
  }
  const snapshots = normalizeSnapshots(value.snapshots);
  if (!snapshots.ok) return snapshots;
  return { ok: true, value: Object.freeze({ ...value, snapshots: snapshots.value }) };
}

export function decodePresentationRequest(value) {
  let line;
  try {
    line = JSON.stringify(value);
  } catch {
    return fail('json');
  }
  return decodePresentationRequestLine(line);
}

export function createPresentationAck(message, acceptedGeneration) {
  return Object.freeze({
    ...responseIdentity(message),
    kind: PRESENTATION_ACK_KIND,
    acceptedGeneration,
    acceptedRevision: message.revision,
    acceptedKind: message.kind,
  });
}

export function createPresentationRejection(message, reason) {
  return Object.freeze({
    ...responseIdentity(message),
    kind: PRESENTATION_REJECTION_KIND,
    rejectedGeneration: message.sourceGeneration,
    rejectedRevision: message.revision,
    rejectedKind: message.kind,
    reason,
  });
}

export function decodePresentationResponseLine(line, expected) {
  const parsed = parseLine(line, MAX_PRESENTATION_RESPONSE_LINE_BYTES);
  if (!parsed.ok) return null;
  const value = parsed.value;
  if (value.protocol !== PRESENTATION_PROTOCOL || !responseIdentityMatches(value, expected)) {
    return null;
  }

  if (value.kind === PRESENTATION_ACK_KIND) {
    if (
      !exactFields(value, PRESENTATION_ACK_FIELDS) ||
      !positiveSafeInteger(value.acceptedGeneration) ||
      !nonnegativeSafeInteger(value.acceptedRevision) ||
      value.acceptedRevision !== expected.revision ||
      value.acceptedKind !== expected.kind ||
      (expected.sourceGeneration !== null &&
        expected.kind !== 'snapshot' &&
        value.acceptedGeneration !== expected.sourceGeneration)
    ) {
      return null;
    }
    return Object.freeze({ ...value });
  }

  if (
    value.kind !== PRESENTATION_REJECTION_KIND ||
    !exactFields(value, PRESENTATION_REJECTION_FIELDS) ||
    !PRESENTATION_REJECTION_REASONS.includes(value.reason) ||
    value.rejectedGeneration !== expected.sourceGeneration ||
    value.rejectedRevision !== expected.revision ||
    value.rejectedKind !== expected.kind
  ) {
    return null;
  }
  return Object.freeze({ ...value });
}

function responseIdentity(message) {
  return {
    protocol: PRESENTATION_PROTOCOL,
    workspaceId: message.workspaceId,
    surfaceId: message.surfaceId,
    sessionId: message.sessionId,
    runtimeId: message.runtimeId,
    pid: message.pid,
    processStartedAt: message.processStartedAt,
    connectionId: message.connectionId,
  };
}

function responseIdentityMatches(value, expected) {
  return (
    value.workspaceId === expected.workspaceId &&
    value.surfaceId === expected.surfaceId &&
    value.sessionId === expected.sessionId &&
    value.runtimeId === expected.runtimeId &&
    value.pid === expected.pid &&
    value.processStartedAt === expected.processStartedAt &&
    value.connectionId === expected.connectionId
  );
}

function validCommon(value) {
  return (
    validIdentity(value.workspaceId) &&
    validIdentity(value.surfaceId) &&
    validIdentity(value.sessionId) &&
    validIdentity(value.runtimeId) &&
    positiveSafeInteger(value.pid) &&
    typeof value.processStartedAt === 'number' &&
    Number.isFinite(value.processStartedAt) &&
    value.processStartedAt >= 0 &&
    validConnectionId(value.connectionId) &&
    (value.sourceGeneration === null || positiveSafeInteger(value.sourceGeneration)) &&
    nonnegativeSafeInteger(value.revision)
  );
}

function validIdentity(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !hasLoneSurrogate(value) &&
    !CONTROL_PATTERN.test(value) &&
    Buffer.byteLength(value, 'utf8') <= MAX_PRESENTATION_IDENTITY_BYTES
  );
}

function validConnectionId(value) {
  return (
    typeof value === 'string' &&
    CONNECTION_ID_PATTERN.test(value) &&
    Buffer.byteLength(value, 'utf8') <= MAX_PRESENTATION_CONNECTION_ID_BYTES
  );
}

function normalizeSnapshots(value) {
  if (!Array.isArray(value) || value.length > MAX_PRESENTATION_PRODUCERS) return fail('snapshots');
  const snapshots = [];
  let previous = null;
  let count = 0;
  for (const candidate of value) {
    const parsed = normalizePublicStatusSnapshot(candidate);
    if (!parsed.ok || parsed.value.statuses.length === 0) return fail('snapshot');
    if (
      previous !== null &&
      Buffer.compare(Buffer.from(previous), Buffer.from(parsed.value.producer)) >= 0
    )
      return fail('producer-order');
    previous = parsed.value.producer;
    count += parsed.value.statuses.length;
    if (count > MAX_PRESENTATION_STATUSES) return fail('capacity');
    snapshots.push(parsed.value);
  }
  return { ok: true, value: Object.freeze(snapshots) };
}

// Shared by process-local ingress and the JSON wire decoder. Never read a publisher getter.
function record(value, field, allowed, required) {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    invalid(field, 'invalid-type');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(field, 'invalid-record');
  const result = new Map();
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value'))
      invalid(field, 'invalid-record');
    if (!allowed.includes(key)) invalid(field, 'unknown-field');
    result.set(key, descriptor.value);
  }
  for (const key of required)
    if (!result.has(key)) invalid(field === '$' ? key : field + '.' + key, 'required-field');
  return result;
}

function array(value, field) {
  if (!Array.isArray(value)) invalid(field, 'invalid-type');
  if (Object.getPrototypeOf(value) !== Array.prototype) invalid(field, 'invalid-record');
  const length = Object.getOwnPropertyDescriptor(value, 'length');
  if (!length || !Object.hasOwn(length, 'value') || !Number.isSafeInteger(length.value))
    invalid(field, 'invalid-record');
  if (length.value > 32) invalid(field, 'event-limit');
  if (Reflect.ownKeys(value).length !== length.value + 1) invalid(field, 'invalid-record');
  const copied = [];
  for (let i = 0; i < length.value; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value'))
      invalid(field, 'invalid-record');
    copied.push(descriptor.value);
  }
  return copied;
}

const validationFailures = new WeakMap();
function invalid(field, reason) {
  const error = {};
  validationFailures.set(error, { field, reason });
  throw error;
}

// CR is accepted only as part of CRLF; C0/C1 controls other than body tab/LF are forbidden.
// eslint-disable-next-line no-control-regex
const BODY_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/u;
const LINE_SEPARATOR_PATTERN = /[\u2028\u2029]/u;

function text(value, field, maximumBytes, reason = 'invalid-string', multiline = false) {
  if (typeof value !== 'string') invalid(field, 'invalid-type');
  if (
    BLANK_PATTERN.test(value) ||
    hasLoneSurrogate(value) ||
    (multiline ? BODY_CONTROL_PATTERN : CONTROL_PATTERN).test(value) ||
    LINE_SEPARATOR_PATTERN.test(value) ||
    Buffer.byteLength(value, 'utf8') > maximumBytes
  )
    invalid(field, reason);
  return value;
}

function optionalText(input, output, key, field, maximumBytes, multiline = false) {
  const value = input.get(key);
  if (value !== undefined)
    output[key] = text(value, field, maximumBytes, 'invalid-string', multiline);
}

function url(value, field) {
  text(value, field, 2048, 'invalid-url');
  if (URL_WHITESPACE_PATTERN.test(value) || !/^https?:\/\//iu.test(value))
    invalid(field, 'invalid-url');
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    invalid(field, 'invalid-url');
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    value
      .slice(value.indexOf('://') + 3)
      .split(/[/?#]/u)[0]
      .includes('@')
  )
    invalid(field, 'invalid-url');
  return value;
}

function validate(operation) {
  try {
    const value = operation();
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_EVENT_BYTES)
      invalid('$', 'event-limit');
    return { ok: true, value: Object.freeze(value) };
  } catch (error) {
    const failure =
      typeof error === 'object' && error !== null ? validationFailures.get(error) : undefined;
    return { ok: false, ...(failure ?? { field: '$', reason: 'invalid-record' }) };
  }
}

export function normalizePublicStatusSnapshot(value) {
  return validate(() => {
    const input = record(value, '$', ['producer', 'statuses'], ['producer', 'statuses']);
    const producer = text(input.get('producer'), 'producer', 128, 'invalid-identifier');
    const seen = new Set();
    const statuses = array(input.get('statuses'), 'statuses').map((candidate, index) => {
      const path = 'statuses[' + index + ']';
      const entry = record(candidate, path, STATUS_FIELDS, ['key', 'value']);
      const key = text(entry.get('key'), path + '.key', 128, 'invalid-identifier');
      if (seen.has(key)) invalid(path + '.key', 'duplicate-key');
      seen.add(key);
      const output = { key, value: text(entry.get('value'), path + '.value', 1024) };
      // cmux 0.65.2 parses a leading -- as an option, even inside quotes.
      if (output.value.startsWith('--')) invalid(path + '.value', 'unsupported-native-value');
      optionalText(entry, output, 'icon', path + '.icon', 128);
      const color = entry.get('color');
      if (color !== undefined) {
        if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/iu.test(color))
          invalid(path + '.color', 'invalid-string');
        output.color = color;
      }
      const priority = entry.get('priority');
      if (priority !== undefined) {
        if (
          typeof priority !== 'number' ||
          !Number.isInteger(priority) ||
          priority < -9999 ||
          priority > 9999
        )
          invalid(path + '.priority', 'invalid-number');
        output.priority = Object.is(priority, -0) ? 0 : priority;
      }
      const format = entry.get('format');
      if (format !== undefined) {
        if (format !== 'plain' && format !== 'markdown')
          invalid(path + '.format', 'invalid-string');
        output.format = format;
      }
      if (entry.get('url') !== undefined) output.url = url(entry.get('url'), path + '.url');
      return Object.freeze(output);
    });
    return { producer, statuses: Object.freeze(statuses) };
  });
}

export function normalizePublicNotificationRequest(value) {
  return validate(() => {
    const input = record(
      value,
      '$',
      ['producer', 'title', 'subtitle', 'body', 'effects'],
      ['producer', 'title'],
    );
    const output = {
      producer: text(input.get('producer'), 'producer', 128, 'invalid-identifier'),
      title: text(input.get('title'), 'title', 256),
    };
    optionalText(input, output, 'subtitle', 'subtitle', 256);
    optionalText(input, output, 'body', 'body', 4096, true);
    if (input.get('effects') !== undefined) {
      const effects = record(input.get('effects'), 'effects', EFFECT_FIELDS, []);
      const copied = {};
      for (const key of EFFECT_FIELDS) {
        const effect = effects.get(key);
        if (effect === undefined) continue;
        if (typeof effect !== 'boolean') invalid('effects.' + key, 'invalid-type');
        copied[key] = effect;
      }
      output.effects = Object.freeze(copied);
    }
    return output;
  });
}

function parseLine(line, maximumBytes) {
  if (
    typeof line !== 'string' ||
    Buffer.byteLength(line, 'utf8') > maximumBytes ||
    line.includes('\n') ||
    line.includes('\r') ||
    line.includes('\0')
  ) {
    return fail('line');
  }
  try {
    const value = JSON.parse(line);
    return plainRecord(value) ? { ok: true, value } : fail('type');
  } catch {
    return fail('json');
  }
}

function plainRecord(value) {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function exactFields(value, expected) {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((field, index) => field === wanted[index]);
}

function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function nonnegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function hasLoneSurrogate(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return true;
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function fail(reason) {
  return { ok: false, reason };
}
