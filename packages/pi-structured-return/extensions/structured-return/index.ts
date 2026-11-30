import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { globSync } from 'glob';
import { Type } from '@sinclair/typebox';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';
import { Text } from '@mariozechner/pi-tui';
import type { ObservedRunArgs, ParsedResult, RunContext } from './types';
import { ensureRunDir } from './storage/log-store';
import { runNative } from './native';
import { loadProjectConfig } from './config/project-config';
import { resolveParser, listParsers } from './config/registry';
import { readTail } from './parsers/utils';
import tailFallback from './parsers/tail-fallback';
import {
  appendRun,
  readLifetimeStats,
  formatStatsBlock,
  type AggregatedStats,
} from './storage/session-stats';

export default function structuredReturn(pi: ExtensionAPI) {
  pi.registerCommand('sr-parsers', {
    description: 'List all structured-return parsers: built-ins and project-local registrations',
    handler: async (_args, ctx) => {
      const lines: string[] = ['structured-return parsers', ''];

      lines.push('built-in:');
      for (const { id, autoDetect } of listParsers()) {
        lines.push(`  ${id}${autoDetect ? '  (auto-detect)' : ''}`);
      }

      const projectRegistrations = loadProjectConfig(ctx.cwd);
      lines.push('');
      lines.push('project-local (.pi/structured-return.json):');
      if (projectRegistrations.length === 0) {
        lines.push('  (none)');
      } else {
        for (const reg of projectRegistrations) {
          const via = reg.parseAs
            ? `→ ${reg.parseAs}`
            : reg.module
              ? `→ module: ${reg.module}`
              : '';
          const match = reg.match?.argvIncludes
            ? `argv includes [${reg.match.argvIncludes.join(', ')}]`
            : reg.match?.regex
              ? `regex: ${reg.match.regex}`
              : '(no match rule)';
          lines.push(`  ${reg.id}  ${match}  ${via}`);
        }
      }

      ctx.ui.notify(lines.join('\n'), 'info');
    },
  });

  pi.registerCommand('sr-stats', {
    description:
      'Show token savings from structured-return (current session + cwd lifetime + lifetime)',
    handler: async (_args, ctx) => {
      const currentCwd = ctx.cwd ?? process.cwd();

      // Current session: walk session entries for our tool results
      const sessionStats: AggregatedStats = { runs: 0, rawBytes: 0, parsedBytes: 0 };
      try {
        const entries = ctx.sessionManager?.getEntries?.() ?? [];
        for (const entry of entries) {
          if (entry.type !== 'message') continue;
          const msg = (
            entry as {
              message?: {
                role?: string;
                toolName?: string;
                details?: { rawBytes?: number; parsedBytes?: number };
              };
            }
          ).message;
          if (msg?.role !== 'toolResult' || msg?.toolName !== 'structured_return') continue;
          const details = msg.details;
          if (details?.rawBytes !== undefined && details?.parsedBytes !== undefined) {
            sessionStats.runs++;
            sessionStats.rawBytes += details.rawBytes;
            sessionStats.parsedBytes += details.parsedBytes;
          }
        }
      } catch {
        // session access may fail in some modes
      }

      const cwdLifetime = readLifetimeStats({ cwd: currentCwd });

      // Lifetime: read all JSONL files
      const lifetime = readLifetimeStats();

      const lines: string[] = ['structured-return stats', ''];
      lines.push(...formatStatsBlock('session', sessionStats));
      lines.push('');
      lines.push(...formatStatsBlock('cwd lifetime', cwdLifetime));
      lines.push('');
      lines.push(...formatStatsBlock('lifetime', lifetime));

      ctx.ui.notify(lines.join('\n'), 'info');
    },
  });

  pi.registerTool({
    name: 'structured_return',
    label: 'Structured Return',
    description:
      'Run a command, store full logs, apply an explicit or registered parser when available, and fall back to tail + log path.',
    promptGuidelines: [
      'Prefer structured_return over bash for test suites, linters, type checkers, and build commands - it returns compact results. Check the structured-return skill for the right flags and parseAs value for each tool.',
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
      const {
        exitCode,
        rawBytes,
        cancelled: captureCancelled,
        ...logs
      } = await runNative(args.command, cwd, runDir, runId, signal);
      let parserId = 'unknown';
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
          const artifactPaths = expandArtifactPaths(args.artifactPaths ?? [], cwd);
          const runCtx: RunContext = {
            command: args.command,
            argv,
            cwd,
            artifactPaths,
            signal,
            ...logs,
          };
          const registrations = loadProjectConfig(cwd);
          const parser = await resolveParser({ cwd, parseAs: args.parseAs, argv, registrations });
          parserId = parser.id;
          if (!signal?.aborted) {
            // Successful fallback output is summary-only. Do not read and transmit a
            // potentially enormous tail just to discard it in formatResult.
            const parsed =
              parser === tailFallback && exitCode === 0
                ? {
                    tool: 'unknown',
                    status: 'pass' as const,
                    summary: 'command completed; no parser matched',
                  }
                : await parser.parse(runCtx);
            result = finalizeResult(parsed, exitCode, logs.logPath, cwd);
          }
        } catch (error) {
          // Capture succeeded. Parsing/configuration failures must not hide its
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
      const resultText = formatResult(result);

      const parsedBytes = Buffer.byteLength(resultText, 'utf8');
      try {
        appendRun({
          ts: new Date().toISOString(),
          session: ctx.sessionManager?.getSessionFile?.() ?? undefined,
          parser: parserId,
          rawBytes,
          parsedBytes,
          command: stripCdPrefix(args.command),
          cwd,
        });
      } catch {
        // stats are best-effort — never block the tool result
      }

      return {
        content: [
          { type: 'text' as const, text: `${stripCdPrefix(args.command)} → ${resultText}` },
        ],
        details: {
          exitCode,
          ...logs,
          parser: parserId,
          rawBytes,
          parsedBytes,
          cancelled,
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
  } else if (result.tool === 'dbt' && result.rawTail) {
    // DBT returns compiled SQL (and test diffs) here even when diagnostics exist.
    lines.push(result.rawTail);
  }
  return lines.join('\n');
}

/** Resolve and glob-expand artifact paths. Patterns that match nothing are kept as-is (parser handles missing files). */
export function expandArtifactPaths(raw: string[], cwd: string): string[] {
  return [
    ...new Set(
      raw.flatMap((p) => {
        const resolved = path.isAbsolute(p) ? p : path.join(cwd, p);
        const expanded = globSync(resolved);
        return expanded.length > 0 ? expanded.sort() : [resolved];
      }),
    ),
  ];
}

export function stripCdPrefix(command: string): string {
  return command.replace(/^cd\s+\S+\s*&&\s*/, '');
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
