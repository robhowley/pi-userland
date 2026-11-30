import type { ParsedResult } from '../extensions/structured-return/types';
export function formatResult(result: ParsedResult): string {
  const lines: string[] = [];
  if (result.cwd) lines.push(`cwd: ${result.cwd}`);
  lines.push(result.summary);
  for (const f of result.failures ?? []) {
    const location = [f.file, f.line, f.column].filter(Boolean).join(':');
    const severity = f.severity ? `  [${f.severity}]` : '';
    const rule = f.rule ? `  [${f.rule}]` : '';
    const msgLines = (f.message ?? '').split('\n');
    lines.push(`  ${location}  ${msgLines[0]}${severity}${rule}`);
    for (const extra of msgLines.slice(1)) lines.push(`    ${extra}`);
  }
  // If the parser detected failures but couldn't extract details, surface the
  // log path and raw tail so the model has a path forward instead of a dead end.
  if (
    (result.status === 'fail' || result.status === 'error') &&
    (result.failures ?? []).length === 0
  ) {
    if (result.logPath) lines.push(`log: ${result.logPath}`);
    if (result.rawTail) lines.push(result.rawTail);
  }
  return lines.join('\n');
}

