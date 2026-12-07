import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { globSync } from 'glob';
import { Type } from '@sinclair/typebox';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';
import { Text } from '@mariozechner/pi-tui';
import type {
  ObservedRunArgs,
  ParsedFailure,
  ParsedResult,
  ParsedSkipped,
  RunContext,
} from './types';
import { ensureRunDir } from './storage/log-store';
import { runNative } from './native';
import { resolveParser } from './config/registry';
import { readTail } from './parsers/utils';
import tailFallback from './parsers/tail-fallback';

export default function structuredReturn(pi: ExtensionAPI) {
  pi.registerTool({
    name: 'structured_return',
    label: 'Structured Return',
    description:
      'Run a command, store full logs, apply a built-in parser when available, and fall back to tail + log path.',
    promptGuidelines: [
      'Choose by invocation: use bash for already-short native output and structured_return for noisy supported formats or saved-log access. Preserve scope and check the structured-return skill for verified recipes, limitations, and parseAs IDs. Structured results can be larger on small runs.',
    ],
    parameters: Type.Object({
      command: Type.String(),
      cwd: Type.Optional(Type.String()),
      parseAs: Type.Optional(Type.String()),
      artifactPaths: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(
      _toolCallId: string,
      args: ObservedRunArgs,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: ExtensionContext,
    ) {
      // Resolve through the filesystem before normalizing symlink/.. components.
      const cwd = fs.realpathSync.native(args.cwd ?? ctx.cwd ?? process.cwd());
      const runDir = ensureRunDir(cwd);
      const runId = randomUUID();
      const argv = shellSplit(args.command);
      const before = snapshotArtifacts(args.artifactPaths ?? [], cwd);
      const {
        exitCode,
        terminationSignal,
        cancelled: captureCancelled,
        ...logs
      } = await runNative(args.command, cwd, runDir, runId, signal);
      let parserId = 'unknown';
      let reportPaths = (args.artifactPaths ?? []).map((file) => path.resolve(cwd, file));
      let result: ParsedResult = {
        tool: parserId,
        status: 'error',
        summary: 'command cancelled',
        exitCode,
        cwd,
        logPath: logs.logPath,
      };
      if (!captureCancelled && !signal?.aborted) {
        try {
          const parser = resolveParser({ parseAs: args.parseAs, argv });
          parserId = parser.id;
          const consumesArtifacts = parser.id === 'junit-xml' || parser.id === 'checkstyle-xml';
          const artifactPaths = expandArtifactPaths(args.artifactPaths ?? [], cwd);
          reportPaths = artifactPaths;
          const stale = consumesArtifacts
            ? artifactPaths.filter((file) => {
                const previous = before.get(file);
                return previous !== undefined && previous === artifactStamp(file);
              })
            : [];
          const freshPaths = artifactPaths.filter((file) => !stale.includes(file));
          const runCtx: RunContext = {
            command: args.command,
            argv,
            cwd,
            artifactPaths: freshPaths,
            signal,
            ...logs,
          };
          if (!signal?.aborted) {
            // Successful fallback output is summary-only. Do not read and transmit a
            // potentially enormous tail just to discard it in formatResult.
            let parsed =
              consumesArtifacts && artifactPaths.length > 0 && freshPaths.length === 0
                ? { tool: parser.id, status: 'error' as const, summary: 'no fresh reports' }
                : parser === tailFallback && exitCode === 0
                  ? {
                      tool: 'unknown',
                      status: 'pass' as const,
                      summary: 'command completed; no parser matched',
                    }
                  : await parser.parse(runCtx);
            if (stale.length > 0) {
              parsed = {
                ...parsed,
                status: 'error',
                summary: `${parsed.summary}; report freshness unverified; stale reports (unchanged since before command): ${stale.map((file) => JSON.stringify(file)).join(', ')}`,
              };
            }
            result = finalizeResult(parsed, exitCode, logs.logPath, cwd);
          }
        } catch (error) {
          // Capture succeeded. Parsing failures must not hide its
          // exit status or logs, nor reread an oversized log into the response.
          result = {
            ...result,
            tool: parserId,
            summary: `could not parse command output: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
      const cancelled = captureCancelled || Boolean(signal?.aborted);
      if (cancelled) {
        result = {
          tool: parserId,
          status: 'error',
          summary: 'command cancelled',
          exitCode,
          cwd,
          logPath: logs.logPath,
        };
      }
      result.terminationSignal = terminationSignal;
      result.cancelled = cancelled;
      result.reportPaths = reportPaths;
      const resultText = formatResult(result);

      return {
        // The tool call (and renderCall) already retains the full invocation.
        content: [{ type: 'text' as const, text: resultText }],
        details: {
          exitCode,
          ...logs,
          parser: parserId,
          cancelled,
          terminationSignal,
          reportPaths: result.reportPaths,
        },
      };
    },
    renderCall(args: ObservedRunArgs) {
      return new Text(`structured_return ${args.command}`, 0, 0);
    },
    renderResult(result: { content?: Array<{ type: string; text?: string }> }) {
      const text = result?.content?.[0]?.text ?? 'structured_return complete';
      return new Text(text, 0, 0);
    },
  });
}

export function formatResult(result: ParsedResult): string {
  const lines: string[] = [];
  if (result.cwd) lines.push(`cwd: ${result.cwd}`);
  lines.push(result.summary);
  if (result.cancelled && result.summary !== 'command cancelled') lines.push('command cancelled');
  if (result.terminationSignal !== undefined && result.terminationSignal !== null)
    lines.push(`command terminated by signal ${result.terminationSignal}`);
  if (result.exitCode !== 0 || result.status !== 'pass' || result.cancelled) {
    lines.push(`exit: ${result.exitCode}`);
  }
  const findings = [...(result.failures ?? []), ...(result.skipped ?? [])];
  for (let start = 0; start < findings.length; ) {
    const file = findings[start].file;
    let end = start + 1;
    while (file && end < findings.length && findings[end].file === file) end++;
    const group = findings.slice(start, end);
    const flat = group.map((f) => formatFailure(f)).join('\n');
    if (file && group.length > 1) {
      const grouped = [
        `  file: ${JSON.stringify(file)}`,
        ...group.map((f) => formatFailure(f, false)),
      ].join('\n');
      // All other returned text is identical. Compare UTF-8, not JS code units.
      lines.push(Buffer.byteLength(grouped) <= Buffer.byteLength(flat) ? grouped : flat);
    } else {
      lines.push(flat);
    }
    start = end;
  }
  // Reports can contain evidence that was never printed to the console.
  for (const file of result.reportPaths ?? []) lines.push(`report: ${JSON.stringify(file)}`);
  if (result.status !== 'pass' || result.exitCode !== 0 || result.cancelled) {
    if (result.logPath) lines.push(`log: ${result.logPath}`);
  }
  if (
    (result.status === 'fail' || result.status === 'error') &&
    !(result.failures ?? []).some(
      (f) =>
        f.problemKind !== 'flakyFailure' &&
        f.problemKind !== 'flakyError' &&
        f.severity !== 'warning' &&
        f.severity !== 'info',
    )
  ) {
    if (result.rawTail) lines.push(result.rawTail);
  } else if (result.tool === 'dbt' && result.rawTail) {
    // DBT returns compiled SQL (and test diffs) here even when diagnostics exist.
    lines.push(result.rawTail);
  }
  return lines.join('\n');
}

function formatFailure(f: ParsedFailure | ParsedSkipped, includeFile = true): string {
  const lines: string[] = [];
  const location = [includeFile ? f.file : undefined, f.line, f.column].filter(Boolean).join(':');
  const severity = f.severity ? `  [${f.severity}]` : '';
  const rule = f.rule ? `  [${f.rule}]` : '';
  if (f.testName !== undefined) lines.push(`  test: ${JSON.stringify(f.testName)}`);
  if (f.className !== undefined) lines.push(`  class: ${JSON.stringify(f.className)}`);
  if (f.testId !== undefined) lines.push(`  test id: ${JSON.stringify(f.testId)}`);
  const kind = f.problemKind ? `  [${f.problemKind}]` : '';
  const msgLines = (f.message ?? '').split('\n');
  const message = [
    `  ${location}  ${msgLines[0]}${severity}${rule}${kind}`,
    ...msgLines.slice(1).map((line) => `    ${line}`),
  ];
  const origin = f.origin
    ? [`    origin: ${[f.origin.file, f.origin.line, f.origin.column].filter(Boolean).join(':')}`]
    : [];
  const details =
    f.details && f.details !== f.message ? f.details.split('\n').map((line) => `    ${line}`) : [];
  const render = (parts: string[]) => {
    const text = parts.join('\n');
    return includeFile ? text : text.replace(/^/gm, '  ');
  };
  const full = render([...lines, ...message, ...origin, ...details]);
  // Reuse only exact complete lines, and name which part is the primary message.
  const offset =
    f.message && f.details && details.length > 0
      ? `\n${f.details}\n`.indexOf(`\n${f.message}\n`)
      : -1;
  if (offset < 0) return full;
  const first = f.details!.slice(0, offset).split('\n').length;
  const last = first + msgLines.length - 1;
  const range = first === last ? `line ${first}` : `lines ${first}-${last}`;
  const referenced = render([
    ...lines,
    `  ${location}  message: detail ${range}${severity}${rule}${kind}`,
    ...origin,
    '  details:',
    ...details,
  ]);
  return Buffer.byteLength(referenced) <= Buffer.byteLength(full) ? referenced : full;
}

// Metadata detects unchanged reports and identical rewrites with observable
// metadata changes. It cannot prove who wrote a shared report path.
function artifactStamp(file: string): string | undefined {
  try {
    const stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile()) return undefined;
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch {
    return undefined;
  }
}

function snapshotArtifacts(raw: string[], cwd: string): Map<string, string | undefined> {
  return new Map(expandArtifactPaths(raw, cwd).map((file) => [file, artifactStamp(file)]));
}

/** Resolve and glob-expand artifact paths. Patterns that match nothing are kept as-is (parser handles missing files). */
export function expandArtifactPaths(raw: string[], cwd: string): string[] {
  return [
    ...new Set(
      raw.flatMap((p) => {
        const resolved = path.isAbsolute(p) ? p : path.join(cwd, p);
        // Existing directories are literal, even when their names contain glob
        // punctuation. Expand only the suffix that can contain a pattern.
        let base = path.dirname(resolved);
        let pattern = path.basename(resolved);
        while (!fs.existsSync(base) && path.dirname(base) !== base) {
          pattern = path.join(path.basename(base), pattern);
          base = path.dirname(base);
        }
        const expanded = fs.existsSync(resolved)
          ? [resolved]
          : globSync(pattern, { cwd: base, absolute: true });
        return expanded.length > 0 ? expanded.sort() : [resolved];
      }),
    ),
  ];
}

function shellSplit(command: string): string[] {
  return (
    command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((s) => s.replace(/^['"]|['"]$/g, '')) ?? []
  );
}

export function finalizeResult(
  result: Omit<ParsedResult, 'exitCode'>,
  exitCode: number,
  logPath: string,
  cwd: string,
): ParsedResult {
  if (
    result.tool === 'unknown' &&
    result.status === 'error' &&
    result.summary === 'no parser matched; returning tail + log path' &&
    exitCode === 0
  ) {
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
  if (exitCode !== 0 && finalized.status === 'pass') {
    finalized.status = 'error';
    finalized.summary = `command exited ${exitCode}; ${finalized.summary}`;
  }
  // Surface catastrophic failures (command not found, permission denied, missing
  // interpreter, etc.) — the combined log contains the actual diagnostic.
  if (finalized.status === 'error' && !finalized.rawTail) {
    finalized.rawTail = readTail(logPath);
  }
  // Safety net: if the parser reports failures but couldn't extract any details
  // (e.g., tool output format changed), append the log tail so the model isn't
  // left with "2 failed" and nothing actionable.
  if (
    finalized.status === 'fail' &&
    (finalized.failures ?? []).length === 0 &&
    !finalized.rawTail
  ) {
    finalized.rawTail = readTail(logPath);
  }
  return finalized;
}
