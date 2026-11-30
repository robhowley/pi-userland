import type { ParsedResult } from '../extensions/structured-return/types';
import { safeReadFile } from './legacy-parsers/utils';
export function finalizeResult(
  result: Omit<ParsedResult, 'exitCode'>,
  exitCode: number,
  logPath: string,
  cwd: string,
): ParsedResult {
  if (result.status === 'error' && exitCode === 0) {
    return {
      ...result,
      exitCode,
      cwd,
      status: 'pass',
      summary:
        result.summary === 'no parser matched; returning tail + log path'
          ? 'command completed; no parser matched'
          : result.summary,
      logPath,
    };
  }
  const finalized: ParsedResult = { ...result, exitCode, cwd, logPath };
  // Surface catastrophic failures (command not found, permission denied, missing
  // interpreter, etc.) — the combined log contains the actual diagnostic.
  if (finalized.status === 'error' && exitCode !== 0 && !finalized.rawTail) {
    const log = safeReadFile(logPath);
    const lines = log.split(/\r?\n/);
    finalized.rawTail = lines.slice(-200).join('\n');
  }
  // Safety net: if the parser reports failures but couldn't extract any details
  // (e.g., tool output format changed), append the log tail so the model isn't
  // left with "2 failed" and nothing actionable.
  if (
    finalized.status === 'fail' &&
    (finalized.failures ?? []).length === 0 &&
    !finalized.rawTail
  ) {
    const log = safeReadFile(logPath);
    const lines = log.split(/\r?\n/);
    finalized.rawTail = lines.slice(-200).join('\n');
  }
  return finalized;
}
