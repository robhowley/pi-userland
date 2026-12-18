// The attachment advertises this protocol independently of its Pi version.
export const CONTROL_PROTOCOL = 1;
export const THINKING_LEVELS = /** @type {const} */ ([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

/** @typedef {(typeof THINKING_LEVELS)[number]} ThinkingLevel */
/** @typedef {{percent: number | null, contextWindow: number}} ContextUsage */
/** @typedef {{provider: string, modelId: string, level: ThinkingLevel, contextUsage?: ContextUsage}} SessionReadout */
/** @typedef {{action: 'steer' | 'followUp', text: string} | {action: 'clearQueue' | 'status' | 'compact'} | {action: 'rename', name: string} | {action: 'thinking', level: ThinkingLevel} | {action: 'model', provider: string, modelId: string}} Control */
/** @typedef {'busy' | 'idle' | 'unsupported' | 'unverified' | 'failed' | 'timeout' | 'disconnected' | 'needs-reply' | 'stale' | 'unknown' | 'settings-unconfirmed' | 'settings-read' | 'settings-empty'} ControlError */
/** @typedef {{ok: false, error: ControlError}} Failure */
/** @typedef {{ok: true} | {ok: true, level: ThinkingLevel} | {ok: true, disposition: 'started' | 'queued' | 'handled' | 'submitted'} | {ok: true, steering: number, followUp: number} | {ok: true, busy: boolean, level: ThinkingLevel, reloadIdle?: boolean} | {ok: true, busy: boolean, compacting: boolean, level: ThinkingLevel, levels: ThinkingLevel[] | null, pending: number, messages: number, toolCalls: number, tokens: number} | Failure} ControlResult */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is ThinkingLevel} */
export function isThinkingLevel(value) {
  return THINKING_LEVELS.some((level) => level === value);
}

/** @param {unknown} value @returns {value is number} */
export function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** @param {unknown} value @returns {value is string} */
export function isControlId(value) {
  return typeof value === 'string' && /^troutline-control-[0-9a-f-]{36}$/.test(value);
}

/** @param {unknown} version */
export function supportsSessionSettings(version) {
  // 1.2 is the oldest verified release. Do not assume the side effects of older,
  // unidentifiable or differently versioned hosts are the same.
  const match = typeof version === 'string' && /^1\.(\d+)\.\d+$/.exec(version);
  return !!match && Number(match[1]) >= 2;
}

/** @param {unknown} version */
export function supportsWorkerSessionCommands(version) {
  // Keep in sync with the self-contained, digest-checked reload-worker.mjs.
  return typeof version === 'string' && /^1\.(?:9|[1-9]\d+)\.(?:0|[1-9]\d*)$/.test(version);
}

/** @param {string} text */
export function isPlainPrompt(text) {
  const trimmed = text.trimStart();
  return trimmed !== '' && !/^[/!]/.test(trimmed) && !trimmed.includes('!{');
}

/** @param {unknown} provider @param {unknown} modelId */
function modelIdentity(provider, modelId) {
  if (
    typeof provider === 'string' &&
    /^[\w.-]{1,64}$/.test(provider) &&
    typeof modelId === 'string' &&
    modelId.length <= 192 &&
    /^[\w.-]+(?:[/:][\w.-]+)*$/.test(modelId)
  ) {
    return { provider, modelId };
  }
}

/** @param {unknown} provider @param {unknown} modelId @param {unknown} level @param {unknown} [contextUsage] @returns {SessionReadout | null} */
export function sessionReadout(provider, modelId, level, contextUsage) {
  const model = modelIdentity(provider, modelId);
  if (!model || !isThinkingLevel(level)) return null;
  if (isRecord(contextUsage)) {
    const { percent, contextWindow } = contextUsage;
    if (
      isCount(contextWindow) &&
      contextWindow > 0 &&
      (percent === null ||
        (typeof percent === 'number' && Number.isFinite(percent) && percent >= 0))
    )
      return { ...model, level, contextUsage: { percent, contextWindow } };
  }
  return { ...model, level };
}

/** @param {unknown} input @returns {Control | undefined} */
export function parseControl(input) {
  if (!isRecord(input)) return;
  switch (input['action']) {
    case 'steer':
    case 'followUp': {
      const text = typeof input['text'] === 'string' && input['text'].trim();
      if (text && text.length <= 8_192 && isPlainPrompt(text))
        return { action: input['action'], text };
      return;
    }
    case 'status':
    case 'clearQueue':
    case 'compact':
      return { action: input['action'] };
    case 'rename': {
      const name = typeof input['name'] === 'string' && input['name'].trim();
      if (name && name.length <= 120 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name))
        return { action: 'rename', name };
      return;
    }
    case 'thinking':
      if (isThinkingLevel(input['level'])) return { action: 'thinking', level: input['level'] };
      return;
    case 'model': {
      const model = modelIdentity(input['provider'], input['modelId']);
      if (model) return { action: 'model', ...model };
    }
  }
}

/** @param {ControlError} error @returns {Failure} */
export function failed(error) {
  return { ok: false, error };
}

/** @param {string} action @param {unknown} result @returns {ControlResult | undefined} */
export function parseAttachedResult(action, result) {
  if (!isRecord(result)) return;
  if (result['ok'] === false) {
    switch (result['error']) {
      case 'busy':
      case 'idle':
      case 'unsupported':
      case 'unverified':
      case 'failed':
        return failed(result['error']);
    }
  }
  if (result['ok'] !== true) return;
  switch (action) {
    case 'steer':
    case 'followUp':
      if (result['disposition'] === 'submitted') return { ok: true, disposition: 'submitted' };
      return;
    case 'rename':
    case 'compact':
    case 'model':
      return { ok: true };
    case 'status':
      if (typeof result['busy'] === 'boolean' && isThinkingLevel(result['level'])) {
        return {
          ok: true,
          busy: result['busy'],
          level: result['level'],
          ...(result['reloadIdle'] === true && !result['busy'] ? { reloadIdle: true } : {}),
        };
      }
      return;
    case 'thinking':
      if (isThinkingLevel(result['level'])) return { ok: true, level: result['level'] };
  }
}
