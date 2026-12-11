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
import { rspecText } from './rspec';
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
      const before = snapshotArtifacts(args.artifactPaths ?? [], cwd);
      const {
        exitCode,
        terminationSignal,
        cancelled: captureCancelled,
        ...logs
      } = await runNative(args.command, cwd, runDir, runId, signal);
      const parser = resolveParser({ parseAs: args.parseAs, argv });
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
      const go = parserId === 'go-test-json' ? provenGoDisplay(result, args.cwd) : undefined;
      const detailed = () => formatResult(result, parserId, args.cwd);
      const resultText =
        parser.id === 'rspec-json'
          ? rspecText(result, logs, argv, args.cwd, detailed)
          : (go?.text ?? detailed());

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
          ...(go?.skip ? { goSkipped: [go.skip] } : {}),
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

export function formatResult(
  result: ParsedResult,
  parserId?: string,
  invocationCwd?: string,
): string {
  if (
    parserId === 'junit-xml' &&
    result.tool === 'junit' &&
    typeof result.pytestDisplay === 'string' &&
    result.status === 'fail' &&
    result.exitCode === 1 &&
    !result.cancelled &&
    (result.terminationSignal === null || result.terminationSignal === undefined) &&
    result.reportPaths?.length === 1 &&
    result.cwd
  ) {
    return `${result.cwd}\n${result.pytestDisplay}; exit: ${result.exitCode}`;
  }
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
    const flat = group.map((f) => formatFailure(f, parserId, result.cwd)).join('\n');
    if (file && group.length > 1) {
      const grouped = [
        `  file: ${JSON.stringify(file)}`,
        ...group.map((f) => formatFailure(f, parserId, result.cwd, false)),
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
  if (parserId === 'go-test-json' && result.goDisplay?.fallback) {
    lines.push(result.goDisplay.fallback);
  }
  const detailed = lines.join('\n');
  if (parserId === 'go-test-json') {
    const compact = formatCompactGo(result, invocationCwd);
    if (compact !== undefined && Buffer.byteLength(compact) < Buffer.byteLength(detailed))
      return compact;
  }
  if (
    parserId === 'unittest-text' &&
    result.tool === 'unittest' &&
    result.unittestDisplay === true &&
    result.status === 'fail' &&
    result.exitCode === 1 &&
    !result.cancelled &&
    (result.terminationSignal === null || result.terminationSignal === undefined) &&
    result.failures?.length &&
    /^([1-9]\d*) failed, (?:0|[1-9]\d*) passed$/.exec(result.summary)?.[1] ===
      String(result.failures.length) &&
    !result.skipped?.length &&
    !result.reportPaths?.length &&
    !result.rawTail &&
    typeof result.cwd === 'string' &&
    path.isAbsolute(result.cwd) &&
    typeof result.logPath === 'string' &&
    path.isAbsolute(result.logPath)
  ) {
    const findings = formatUnittestFindings(result.failures, result.cwd);
    if (findings !== undefined) {
      const compact = `cwd: ${result.cwd}\nunittest: ${result.summary}\nexit: ${result.exitCode}\n\n${findings}\n\nlog: ${result.logPath}`;
      if (Buffer.byteLength(compact) < Buffer.byteLength(detailed)) return compact;
    }
  }
  return detailed;
}

// Native proves the raw envelope. Render only from the exact surviving facts,
// not from a replacement string that could drop or substitute a finding.
function formatUnittestFindings(failures: ParsedFailure[], cwd: string): string | undefined {
  const entries: string[] = [];
  const span = /^ {4} *(?=[~^]*\^)[~^]+$/;
  let sharedOrigin: string | undefined;
  for (const f of failures) {
    const rows = f.details?.split('\n');
    if (
      rows?.length !== 8 ||
      !f.testName ||
      !f.className ||
      f.testId !== `${f.className}.${f.testName}` ||
      f.id !== f.testId ||
      typeof f.file !== 'string' ||
      !f.file ||
      typeof f.line !== 'number' ||
      !f.line ||
      typeof f.origin?.file !== 'string' ||
      !f.origin.file ||
      typeof f.origin.line !== 'number' ||
      !f.origin.line ||
      f.column !== undefined ||
      f.origin.column !== undefined ||
      f.severity !== undefined ||
      f.rule !== 'assertion' ||
      f.problemKind !== 'failure'
    )
      return;
    const [trace, call, callSource, callSpan, origin, originSource, originSpan, message] = rows;
    const originPrefix = `  File "${path.join(cwd, f.origin.file)}", line ${f.origin.line}, in `;
    const originFunction = origin.startsWith(originPrefix) && origin.slice(originPrefix.length);
    if (
      trace !== 'Traceback (most recent call last):' ||
      call !== `  File "${path.join(cwd, f.file)}", line ${f.line}, in ${f.testName}` ||
      !originFunction ||
      !/^\w+$/.test(originFunction) ||
      !/^ {4}\S/.test(callSource) ||
      !/^ {4}\S/.test(originSource) ||
      !span.test(callSpan) ||
      !span.test(originSpan) ||
      message !== f.message ||
      !message.startsWith('AssertionError: ')
    )
      return;
    const originText = `${f.origin.file}:${f.origin.line} in ${originFunction}\n${originSource.slice(2)}\n${originSpan.slice(2)}`;
    if (sharedOrigin !== undefined && sharedOrigin !== originText) return;
    sharedOrigin = originText;
    entries.push(
      `  test id: ${JSON.stringify(f.testId)}\n  ${f.file}:${f.line}  ${message}\n${callSource}\n${callSpan}`,
    );
  }
  if (sharedOrigin === undefined) return;
  const scope =
    failures.length === 1
      ? '1 [assertion] [failure] finding'
      : `all ${failures.length} [assertion] [failure] findings`;
  return [`Origin for ${scope}: ${sharedOrigin}`, ...entries].join('\n\n');
}

// Go's ordinary top-level failure repeats the name twice and the entire located
// message. Only fold the complete envelope, never filter marker-like user output.
function ordinaryGoTime(f: ParsedFailure | ParsedSkipped, rows: string[]): string | undefined {
  if (
    rows.length !== 4 ||
    !f.details?.endsWith('\n') ||
    !/^package: \S+$/.test(rows[0]) ||
    !f.testName ||
    f.testName.includes('/') ||
    f.testName !== f.testId ||
    (f.id !== f.testId && f.id !== `${rows[0].slice('package: '.length)}::${f.testId}`) ||
    !f.file ||
    !f.line ||
    f.column !== undefined ||
    !f.message ||
    rows[1] !== `=== RUN   ${f.testName}` ||
    rows[2] !== `    ${f.file}:${f.line}: ${f.message}`
  )
    return undefined;
  const time = rows[3].match(/\(\d+\.\d{2}s\)$/)?.[0];
  return time && rows[3] === `--- FAIL: ${f.testName} ${time}` ? time : undefined;
}

// The native proof covers the saved streams; only the handler knows the
// command's outcome and that the raw log paths will accompany the display.
function provenGoDisplay(result: ParsedResult, invocationCwd?: string) {
  const { goDisplay, cwd, logPath, rawTail } = result;
  const view = goDisplay?.compact;
  if (
    !view ||
    result.tool !== 'go test' ||
    result.status !== view.status ||
    result.exitCode !== (view.status === 'pass' ? 0 : 1) ||
    result.cancelled ||
    (result.terminationSignal !== null && result.terminationSignal !== undefined) ||
    result.reportPaths?.length ||
    (view.status === 'error' ? rawTail !== `${view.body}\n` : rawTail !== undefined) ||
    typeof cwd !== 'string' ||
    !path.isAbsolute(cwd) ||
    typeof logPath !== 'string' ||
    !path.isAbsolute(logPath) ||
    /[\p{Cc}\u2028\u2029\ufffd]/u.test(cwd + logPath)
  )
    return;
  return { text: invocationCwd === cwd ? view.body : `cwd: ${cwd}\n${view.body}`, skip: view.skip };
}

function formatCompactGo(result: ParsedResult, invocationCwd?: string): string | undefined {
  const { goDisplay: proof, failures, summary, cwd, logPath } = result;
  if (
    !proof ||
    !('package' in proof) ||
    typeof proof.package !== 'string' ||
    result.tool !== 'go test' ||
    result.status !== 'fail' ||
    result.exitCode !== 1 ||
    result.cancelled ||
    (result.terminationSignal !== null && result.terminationSignal !== undefined) ||
    !failures?.length ||
    proof.failed !== failures.length ||
    !Number.isSafeInteger(proof.passed) ||
    proof.passed < 0 ||
    summary !== `${proof.failed} failed, ${proof.passed} passed` ||
    result.skipped?.length ||
    result.reportPaths?.length ||
    result.rawTail !== undefined ||
    typeof cwd !== 'string' ||
    !path.isAbsolute(cwd) ||
    typeof logPath !== 'string' ||
    !path.isAbsolute(logPath) ||
    /[\p{Cc}\u2028\u2029\ufffd]/u.test(cwd + logPath)
  )
    return;
  // Only omit the cwd when the invocation names the exact resolved absolute path.
  const lines = invocationCwd === cwd ? [] : [`cwd: ${cwd}`];
  if (proof.tree !== undefined) {
    // Native checked the entire stream and derived the body in wire order.
    const { file, body } = proof.tree ?? {};
    if (
      proof.passed !== 0 ||
      !file ||
      typeof body !== 'string' ||
      !body ||
      !failures.every((f) => f.file === file)
    )
      return;
    return [...lines, `${proof.failed} failed, ${file}`, body].join('\n');
  }
  const heading = `package: ${proof.package}`;
  lines.push(`${proof.failed} failed`);
  for (const f of failures) {
    const rows = f.details?.split('\n');
    if (
      Object.keys(f).length !== 7 || // No fields beyond the ordinary envelope.
      f.id !== f.testName ||
      !rows ||
      rows.pop() !== '' ||
      rows[0] !== heading ||
      ordinaryGoTime(f, rows) !== '(0.00s)'
    )
      return;
    lines.push(`${f.testName} ${f.file}:${f.line}: ${f.message}`);
  }
  return lines.join('\n');
}

// Limit this to spec's generated assertion inspection. Custom error messages,
// diffs and inspected properties can themselves contain stack-shaped text.
function shortenNodeStack(rows: string[], msgLines: string[], cwd: string) {
  if (
    !cwd.startsWith('/') ||
    cwd.endsWith('/') ||
    !msgLines[0].startsWith('  AssertionError [ERR_ASSERTION]: ') ||
    !msgLines.every((line, i) => rows[i] === line)
  )
    return;
  let start = msgLines.length;
  while (rows[start] === '' || rows[start] === '  ') start++;
  let end = start;
  while (rows[end]?.startsWith('      at ')) end++;
  if (
    end === start ||
    !rows[end - 1].endsWith(' {') ||
    rows[end] !== '    generatedMessage: true,' ||
    rows[end + 1] !== "    code: 'ERR_ASSERTION',"
  )
    return;
  for (let i = start; i < end; i++) {
    const frame =
      /^ {6}at (?:[\w.$<>]+ \((\/[^()\r\n]+):\d+:\d+\)|(\/[^()\r\n]+):\d+:\d+)(?: \{)?$/.exec(
        rows[i],
      );
    const file = frame?.[1] ?? frame?.[2];
    if (file?.startsWith(cwd + '/') && path.posix.normalize(file) === file) {
      rows[i] = rows[i].replace(cwd + '/', './');
    }
  }
}

function shortenSwiftAnnotation(rows: string[], f: ParsedFailure | ParsedSkipped) {
  if (
    !f.file ||
    !f.line ||
    !f.column ||
    !f.message ||
    (f.severity !== 'error' && f.severity !== 'warning')
  )
    return;
  // Only the leading numbered excerpt belongs to this header, not a later note.
  for (let i = 0; i + 1 < rows.length; i++) {
    const source = /^ *(\d+) \| /.exec(rows[i]);
    if (!source) return;
    if (source[1] !== String(f.line)) continue;
    const marker = /^( *)\|( +)`-/.exec(rows[i + 1]);
    if (
      marker &&
      marker[1].length === source[0].indexOf('|') &&
      marker[2].length === f.column &&
      rows[i + 1] === `${marker[0]} ${f.severity}: ${f.message}`
    )
      rows[i + 1] = marker[0];
    return;
  }
}

function formatFailure(
  f: ParsedFailure | ParsedSkipped,
  parserId?: string,
  cwd?: string,
  includeFile = true,
): string {
  const lines: string[] = [];
  const location = [includeFile ? f.file : undefined, f.line, f.column].filter(Boolean).join(':');
  const severity = f.severity ? `  [${f.severity}]` : '';
  const rule = f.rule ? `  [${f.rule}]` : '';
  const rows = f.details && f.details !== f.message ? f.details.split('\n') : [];
  if (rows.at(-1) === '') rows.pop(); // A final LF terminates the last row.
  const goTime = parserId === 'go-test-json' ? ordinaryGoTime(f, rows) : undefined;
  if (goTime) rows.length = 1; // Keep the package under this test, even when grouped by file.
  const idIncludesClassAndTest =
    f.testName &&
    f.className &&
    ((parserId === 'minitest-text' &&
      !f.className.includes('#') &&
      f.testId === `${f.className}#${f.testName}`) ||
      (parserId === 'unittest-text' &&
        !f.testName.includes('.') &&
        f.testId === `${f.className}.${f.testName}`));
  if (f.testName !== undefined && !idIncludesClassAndTest)
    lines.push(`  test: ${JSON.stringify(f.testName)}${goTime ? ` ${goTime}` : ''}`);
  if (f.className !== undefined && !idIncludesClassAndTest)
    lines.push(`  class: ${JSON.stringify(f.className)}`);
  if (f.testId !== undefined && !goTime) lines.push(`  test id: ${JSON.stringify(f.testId)}`);
  const kind = f.problemKind ? `  [${f.problemKind}]` : '';
  const msgLines = (f.message ?? '').split('\n');
  const message = [
    `  ${location}  ${msgLines[0]}${severity}${rule}${kind}`,
    ...msgLines.slice(1).map((line) => `    ${line}`),
  ];
  const origin = f.origin
    ? [`    origin: ${[f.origin.file, f.origin.line, f.origin.column].filter(Boolean).join(':')}`]
    : [];
  if (parserId === 'node-test-text' && cwd && f.rule === 'ERR_ASSERTION')
    shortenNodeStack(rows, msgLines, cwd);
  if (parserId === 'swiftc-text') shortenSwiftAnnotation(rows, f);
  const detailBody = rows.join('\n');
  const details = rows.map((line) => `    ${line}`);
  const render = (parts: string[]) => {
    const text = parts.join('\n');
    return includeFile ? text : text.replace(/^/gm, '  ');
  };
  const full = render([...lines, ...message, ...origin, ...details]);
  // Reuse only exact complete lines, and name which part is the primary message.
  const offset = f.message && detailBody ? `\n${detailBody}\n`.indexOf(`\n${f.message}\n`) : -1;
  if (offset < 0) return full;
  const first = detailBody.slice(0, offset).split('\n').length;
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
  // RSpec shows both saved sources independently, including on an error or a
  // pass with nonzero exit. Do not read an unbounded combined line for it.
  if (result.tool === 'rspec') {
    if (result.summary === 'no output') finalized.summary = 'no RSpec report on stdout';
    return finalized;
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
