import fs from 'node:fs';
import path from 'node:path';
import type { NativeRun } from './native';
import type { ParsedResult } from './types';

const sideLimit = 16 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function indent(value: string, spaces = '  ') {
  return value
    .split('\n')
    .map((line) => (line ? spaces + line : ''))
    .join('\n');
}

function field(label: string, value: string) {
  return value.replace(/\n$/, '').includes('\n')
    ? `${label}:\n${indent(value)}`
    : `${label}: ${value}`;
}

// Report offsets are bytes in the saved stdout, never JS string positions.
// Read an exact span, or an explicitly labeled excerpt even on a parser error
// or cancellation (when there may be no native parser response at all).
function source(label: string, file: string, start = 0, end?: number) {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    end ??= stat.size;
    if (
      !stat.isFile() ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start > end ||
      end > stat.size
    )
      throw Error('invalid source span');
    const size = end - start;
    const bytes = Buffer.alloc(Math.min(size, sideLimit));
    if (fs.readSync(fd, bytes, 0, bytes.length, end - bytes.length) !== bytes.length)
      throw Error('incomplete read');
    const omitted = size - bytes.length;
    const notes = omitted ? [`${omitted} earlier bytes omitted`] : [];
    let value: string;
    try {
      value = decoder.decode(bytes);
    } catch {
      notes.push('invalid UTF-8 replaced in excerpt');
      value = bytes.toString('utf8');
    }
    // Show the useful text around control characters, without executing them.
    // eslint-disable-next-line no-control-regex
    const controls = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\p{Cf}]/gu;
    if (controls.test(value)) {
      notes.push('control characters escaped');
      value = value.replace(controls, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
    }
    const note = notes.length ? ` (${notes.join('; ')}; ${file})` : '';
    return {
      text: size ? field(label + note, value) : '',
      value: notes.length ? undefined : value,
    };
  } catch {
    return { text: `${label}: unreadable or invalid UTF-8; see ${file}`, value: undefined };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function reportMessage(message: string) {
  if (/^Run options: (?:include|exclude) \{[^\n]+\}$/.test(message) && !message.endsWith('\n'))
    return `filter: ${message.slice('Run options: '.length)}`;
  if (message === '\nAll examples were filtered out')
    return 'filter: All examples were filtered out';
  return field('runner', message);
}

export function rspecText(
  result: ParsedResult,
  logs: Pick<NativeRun, 'stdoutPath' | 'stderrPath' | 'logPath'>,
  argv: string[],
  invocationCwd: string | undefined,
  detailed: () => string,
) {
  const { rspecDisplay: view, exitCode, cancelled, terminationSignal, cwd, reportPaths } = result;
  const notices = (result.rspecMessages ?? []).map(reportMessage);
  const stderr = source('stderr', logs.stderrPath);
  const paths = [cwd, logs.stdoutPath, logs.stderrPath, logs.logPath];
  const ordinary =
    !cancelled &&
    (terminationSignal === null || terminationSignal === undefined) &&
    !reportPaths?.length &&
    paths.every((p) => p && path.isAbsolute(p) && !/[\p{C}\u2028\u2029\ufffd]/u.test(p));
  const cwdLine = `cwd: ${cwd}`;
  const compactCwd = invocationCwd === cwd ? [] : [cwdLine];
  if (!view) {
    const stdout = source('stdout', logs.stdoutPath);
    const cli =
      argv[0] === 'rspec' || (argv[0] === 'bundle' && argv[1] === 'exec' && argv[2] === 'rspec');
    const option = stderr.value?.match(
      /^(invalid option: --?[A-Za-z0-9][A-Za-z0-9_-]*(?:=[^\s]+)?)\n\nPlease use --help for a listing of valid options\n(?![\s\S])/,
    );
    if (
      ordinary &&
      cli &&
      exitCode === 1 &&
      result.summary === 'no RSpec report on stdout' &&
      stdout.value === '' &&
      option
    ) {
      return [
        ...compactCwd,
        'no report; exit 1',
        `stderr: ${option[1]}`,
        '  --help lists options',
      ].join('\n');
    }
    return [
      detailed(),
      ...notices,
      ...(result.status === 'pass' ? [`exit: ${exitCode}`, `log: ${logs.logPath}`] : []),
      ...(result.status === 'error' &&
      argv.some((a) => a === '--out' || a.startsWith('--out=') || a.startsWith('-o'))
        ? ['Check which formatter the output option selects; JSON may have been written to a file.']
        : []),
      `RSpec display incomplete; see full stdout (report or driver output): ${logs.stdoutPath}`,
      stdout.text,
      stderr.text,
    ]
      .filter(Boolean)
      .join('\n');
  }

  const before = source('stdout before report', logs.stdoutPath, 0, view.start);
  const after = source('stdout after report', logs.stdoutPath, view.end);
  const rows: string[] = [];
  if (view.seed !== null) rows.push(`seed: ${view.seed}`);
  if (view.profile) rows.push(`profile: see ${logs.stdoutPath}`);
  for (const notice of notices) rows.push(notice);
  let index = 0;
  for (const { pending, definitionFile, reason } of view.entries) {
    const failure = pending ? undefined : result.failures![index++];
    const id = pending?.id ?? failure!.testId;
    const name = pending?.name ?? failure!.testName;
    const line = pending?.line ?? failure!.line;
    rows.push(`${id} def:${definitionFile ? `${definitionFile}:` : ''}${line}  ${name}`);
    if (failure) {
      rows.push(`  ${failure.rule}:`, indent(failure.message!, '    '));
      if (failure.details)
        for (const frame of failure.details.split('\n')) rows.push(`  at ${frame}`);
    }
    if (reason !== undefined)
      rows.push(indent(field(pending ? 'pending' : 'pending reason', reason)));
    else if (pending) rows.push('  pending');
  }
  for (const s of [before, after, stderr]) if (s.text) rows.push(s.text);
  const body = rows.length ? `\n${rows.join('\n')}` : '';
  const normalExit =
    (result.status === 'pass' && exitCode === 0) || (result.status === 'fail' && exitCode === 1);
  const heading = result.summary;
  const fullHeader = [cwdLine, heading];
  if (cancelled) fullHeader.push('command cancelled');
  if (terminationSignal !== null && terminationSignal !== undefined)
    fullHeader.push(`command terminated by signal ${terminationSignal}`);
  fullHeader.push(`exit: ${exitCode}`);
  const footer = [
    ...(reportPaths ?? []).map((p) => `report: ${JSON.stringify(p)}`),
    `log: ${logs.logPath}`,
  ];
  const fullFrame = `${fullHeader.join('\n')}\n${footer.join('\n')}`;
  const compactHeader = [...compactCwd, heading + (exitCode ? `; exit ${exitCode}` : '')].join(
    '\n',
  );
  // The body is identical in both spellings. Compare only the changing bytes.
  if (
    ordinary &&
    normalExit &&
    [before, after, stderr].every((s) => s.value !== undefined) &&
    Buffer.byteLength(compactHeader) < Buffer.byteLength(fullFrame)
  )
    return compactHeader + body;
  return fullHeader.join('\n') + body + '\n' + footer.join('\n');
}
