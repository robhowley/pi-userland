import { describe, expect, it } from 'vitest';
import { captureErrorDetail } from '../extensions/remembrancer/capture-diagnostics.js';
import { CaptureHandoffError } from '../extensions/remembrancer/capture-handoff.js';

const secret = 'provider-body-credential-command-secret';

describe('capture failure diagnostics', () => {
  it.each([
    ['Reviewer did not submit a terminal result', 'Reviewer did not submit a terminal result'],
    [
      `Reviewer tool failed (remembrancer_tasks): ${secret}`,
      'Reviewer tool failed (remembrancer_tasks)',
    ],
    [
      `Reviewer ${secret} exceeds context budget (80000 estimated input tokens, 60000 available after reserves)`,
      'Reviewer context budget exceeded (80000 estimated, 60000 available)',
    ],
    [`Provider returned error: 401 ${secret}`, 'HTTP 401'],
    [`HTTP/1.1 429 ${secret}`, 'HTTP 429'],
    [`OpenAI API error (503): ${secret}`, 'HTTP 503'],
    [`{"status":403,"body":"${secret}"}`, 'HTTP 403'],
    [`No API key found for ${secret}`, 'Authentication unavailable or rejected'],
    [`PermissionDenied: ${secret}`, 'Permission denied'],
    [`context overflow: ${secret}`, 'Model context limit exceeded'],
    [`rate_limit_error: ${secret}`, 'Provider rate limit'],
    [`Request timed out: ${secret}`, 'Request timed out'],
    [secret, 'message withheld'],
  ])('summarizes %s without copying arbitrary text', (message, expected) => {
    const detail = captureErrorDetail(new Error(message));
    expect(detail).toContain(expected);
    expect(detail).not.toContain(secret);
  });

  it('retains known error codes and source locations, not names, paths, functions or raw stacks', () => {
    const failure = Object.assign(new Error(secret), {
      name: secret,
      code: 'ERR_MODULE_NOT_FOUND',
      stack: `${secret}\n    at ${secret} (file:///private/${secret}/extensions/remembrancer/capture-worker.ts:249:17)\n    at /private/${secret}/extensions/remembrancer/${secret}.ts:1:2\n    at /private/${secret}/other.ts:3:4`,
      cause: Object.assign(new TypeError(secret), { code: secret }),
    });
    const detail = new CaptureHandoffError('sdk-import', 'execution-failure', 'job', failure)
      .message;
    expect(detail).toContain('Capture sdk-import: execution-failure [job]');
    expect(detail).toContain('ERR_MODULE_NOT_FOUND');
    expect(detail).toContain('at capture-worker.ts:249:17');
    expect(detail).toContain('caused by TypeError: message withheld');
    expect(detail).not.toContain(secret);
    expect(detail).not.toContain('/private');
    expect(detail).not.toContain('other.ts');
  });

  it('bounds source locations and cyclic causes', () => {
    const failure = new Error(secret);
    failure.cause = failure;
    failure.stack =
      `${secret}\n` + '    at /extensions/remembrancer/reviewer.ts:240:17\n'.repeat(100);
    const detail = captureErrorDetail(failure);
    expect(detail.split('; caused by ')).toHaveLength(3);
    expect(detail.match(/reviewer.ts/g)).toHaveLength(9);
    expect(detail.length).toBeLessThan(500);
    expect(detail).not.toContain(secret);
  });

  it.each([undefined, null, secret, { message: secret, code: secret }])(
    'does not serialize non-Error values',
    (value) => {
      expect(captureErrorDetail(value)).toBe('Non-Error failure (details withheld)');
    },
  );

  it('preserves local I/O codes and does not add details when there is no exception', () => {
    const failure = Object.assign(new Error(secret), { code: 'ENOSPC' });
    expect(new CaptureHandoffError('snapshot-copy', 'local-failure', 'job', failure).message).toBe(
      'Capture snapshot-copy: local-failure (ENOSPC) [job]; Error: message withheld',
    );
    expect(new CaptureHandoffError('evidence-preparation', 'invalid', 'job').message).toBe(
      'Capture evidence-preparation: invalid [job]',
    );
  });
});
