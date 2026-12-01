// Diagnostics are allowlisted summaries, never redacted copies of arbitrary
// messages/stacks: provider errors and Taskwarrior output can contain secrets.
const safeMessages = new Set([
  'Originating model headers are unavailable from Pi configuration',
  'Remembrancer reviewer requires the outgoing model',
  'Reviewer did not submit a terminal result',
  'Reviewer did not submit a result',
  'Submission must be alone in its tool batch',
  'Reviewer tools must return text-only results',
  'Reviewer reply exceeds output allowance',
  'Reviewer input is not serializable',
  'Reviewer requires positive model contextWindow and maxTokens',
  'Capture review context changed; reprepare',
  'Capture submission is terminal',
  'Taskwarrior command timed out',
]);
const safeNames = new Set([
  'Error',
  'TypeError',
  'SyntaxError',
  'RangeError',
  'ReferenceError',
  'AbortError',
  'ReviewerBudgetError',
]);
const safeCodes = new Set([
  'ERR_MODULE_NOT_FOUND',
  'MODULE_NOT_FOUND',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'ERR_DLOPEN_FAILED',
  'ERR_INVALID_ARG_TYPE',
  'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
]);
// Only known source basenames and bounded line/column numbers may leave a stack.
const sourceLocation =
  /\/extensions\/remembrancer\/((?:capture|capture-worker|capture-review|capture-artifacts|capture-submission|capture-matches|capture-sizing|capture-handoff|capture-jobs|reviewer|reviewer-budget|taskwarrior|proposals|proposal-read|review-pages|review-findings|review-plan|checkpoints|evidence|native-reader)\.[cm]?[jt]s:\d{1,7}:\d{1,5})\)?$/;

function reason(message: string): string | undefined {
  if (safeMessages.has(message)) return message;
  const budget =
    /exceeds context budget \((\d{1,12}) estimated input tokens, (\d{1,12}) available/.exec(
      message,
    );
  if (budget)
    return `Reviewer context budget exceeded (${budget[1]} estimated, ${budget[2]} available)`;
  const tool =
    /^Reviewer tool failed \((remembrancer_(?:read|context|tasks|proposals|submit))\)/.exec(
      message,
    );
  if (tool) return `Reviewer tool failed (${tool[1]})`;
  const status =
    /(?:^\s*|\bHTTP(?:\/\d(?:\.\d)?)?\s+|\bstatus(?:[_ -]?code)?["']?\s*[:=]?\s*|\bAPI error\s*\(|\bprovider returned (?:an? )?error:\s*)([45]\d{2})\b/i.exec(
      message,
    );
  if (status) return `HTTP ${status[1]}`;
  if (
    /\b(?:no api[_ -]?key|missing[_ -](?:api[_ -]?key|credentials?)|unauthorized|unauthenticated|authentication failed)\b/i.test(
      message,
    )
  )
    return 'Authentication unavailable or rejected';
  if (/\b(?:permission.?denied|forbidden|access.?denied)\b/i.test(message))
    return 'Permission denied';
  if (
    /\b(?:context (?:overflow|window|length)|prompt is too long|maximum context)\b/i.test(message)
  )
    return 'Model context limit exceeded';
  if (/\b(?:rate[_ -]?limit(?:[_ -]?error)?|too many requests)\b/i.test(message))
    return 'Provider rate limit';
  if (/\b(?:timed out|timeout)\b/i.test(message)) return 'Request timed out';
  return undefined;
}

/** A bounded summary of the error and its causes, safe for status and disk. */
export function captureErrorDetail(error: unknown): string {
  const details: string[] = [];
  for (let depth = 0; depth < 3 && error instanceof Error; depth++, error = error.cause) {
    const parts = [safeNames.has(error.name) ? error.name : 'Error'];
    const code = (error as NodeJS.ErrnoException).code;
    if (code && safeCodes.has(code)) parts.push(code);
    const summary = typeof error.message === 'string' ? reason(error.message) : undefined;
    parts.push(summary ?? 'message withheld');
    const locations =
      typeof error.stack === 'string'
        ? error.stack
            .split('\n', 40)
            .filter((line) => /^\s+at /.test(line))
            .map((line) => sourceLocation.exec(line)?.[1])
            .filter(Boolean)
            .slice(0, 3)
        : [];
    if (locations.length) parts.push(`at ${locations.join(' <- ')}`);
    details.push(parts.join(': '));
  }
  return details.join('; caused by ') || 'Non-Error failure (details withheld)';
}
