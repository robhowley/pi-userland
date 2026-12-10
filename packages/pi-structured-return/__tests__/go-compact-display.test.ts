import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';
import structuredReturn, { formatResult } from '../extensions/structured-return/index';
import type { NativeRun } from '../extensions/structured-return/native';
import parser from '../extensions/structured-return/parsers/go-test-json';
import type { ObservedRunArgs } from '../extensions/structured-return/types';

const fixture = (name: string) =>
  fs.readFileSync(new URL(`./fixtures/go-test-json/compact-${name}`, import.meta.url), 'utf8');
const golden = (name: string, cwd: string, logPath: string) =>
  fixture(`${name}.expected`).replace('@cwd@', cwd).replace('@log@', logPath);
const five = fixture('five-1.26.1.jsonl');
const packageName = 'example.com/contracts';
const operands = [101, 102, 103, 101, 102];
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// Go 1.26.1 `go test -json` local-mode capture. Keep the five failures and
// footer verbatim; reconstruct the other 494 bare passing occurrences from
// the saved pass to avoid checking in ~290 KiB of repetitive records.
function expandPassingTests() {
  const [start, ...records] = five.trimEnd().split('\n');
  const footer = records.splice(-4);
  const passing = records.filter((row) => row.includes('TestContract001'));
  const tests = Array.from({ length: 500 }, (_, i) => {
    const name = `TestContract${String(i).padStart(3, '0')}`;
    return i % 100 === 0
      ? records.filter((row) => row.includes(name))
      : passing.map((row) => row.replaceAll('TestContract001', name));
  });
  return [start, ...tests.flat(), ...footer, ''].join('\n');
}

function makeDirectory() {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sr-go-display-')));
  directories.push(cwd);
  return cwd;
}

async function replay(
  out: string | Buffer,
  {
    err = '',
    exitCode = 1,
    report = false,
    cwd = makeDirectory(),
    invocationCwd = cwd,
  }: {
    err?: string;
    exitCode?: number;
    report?: boolean;
    cwd?: string;
    invocationCwd?: string | null;
  } = {},
) {
  fs.writeFileSync(path.join(cwd, 'stdout'), out);
  fs.writeFileSync(path.join(cwd, 'stderr'), err);
  const artifactPaths = report ? [path.join(cwd, 'report.txt')] : [];
  if (report) fs.writeFileSync(artifactPaths[0], 'report evidence\n');
  const command = `cat stdout; cat stderr >&2; exit ${exitCode}`;
  let execute!: (
    id: string,
    args: ObservedRunArgs,
    signal: undefined,
    update: undefined,
    ctx: ExtensionContext,
  ) => Promise<{
    content: { type: string; text: string }[];
    details: NativeRun & { parser: string; reportPaths: string[] };
  }>;
  structuredReturn({
    registerTool(value: { execute: typeof execute }) {
      execute = value.execute;
    },
  } as unknown as ExtensionAPI);
  const { content, details } = await execute(
    'capture',
    {
      ...(invocationCwd === null ? {} : { cwd: invocationCwd }),
      command,
      parseAs: parser.id,
      artifactPaths,
    },
    undefined,
    undefined,
    { cwd } as ExtensionContext,
  );
  expect(content).toEqual([{ type: 'text', text: expect.any(String) }]);
  const stem = details.logPath.slice(0, -'.combined.log'.length);
  expect(path.dirname(stem)).toBe(path.join(cwd, '.pi', 'structured-returns'));
  expect(path.basename(stem)).toMatch(/^[0-9a-f-]{36}$/);
  expect(details).toEqual({
    exitCode,
    cancelled: false,
    terminationSignal: null,
    parser: parser.id,
    logPath: `${stem}.combined.log`,
    stdoutPath: `${stem}.stdout.log`,
    stderrPath: `${stem}.stderr.log`,
    reportPaths: artifactPaths,
  });
  const stdout = Buffer.from(out);
  expect(fs.readFileSync(details.stdoutPath).equals(stdout)).toBe(true);
  expect(fs.readFileSync(details.stderrPath, 'utf8')).toBe(err);
  const combined = Buffer.concat([stdout, Buffer.from(stdout.length && err ? `\n${err}` : err)]);
  expect(fs.readFileSync(details.logPath).equals(combined)).toBe(true);
  const { goDisplay, ...parsed } = await parser.parse({
    ...details,
    command,
    argv: [],
    cwd,
    artifactPaths,
  });
  const result = { ...parsed, ...details, cwd };
  return {
    cwd,
    parsed,
    goDisplay,
    result,
    details,
    text: content[0].text,
    detailed: formatResult(result, parser.id),
  };
}

it('renders the exact five-row transcript from the real handler without changing native facts', async () => {
  const { parsed, goDisplay, details, text, detailed, result } = await replay(expandPassingTests());
  expect(goDisplay).toEqual({ package: packageName, failed: 5, passed: 495 });
  expect(text).toBe(fixture('five.expected'));
  expect(Buffer.byteLength(text)).toBeLessThan(Buffer.byteLength(detailed));
  expect(parsed).toEqual({
    tool: 'go test',
    status: 'fail',
    summary: '5 failed, 495 passed',
    logPath: details.logPath,
    failures: operands.map((operand, i) => {
      const testName = `TestContract${i}00`;
      const file = `contract${i}_test.go`;
      const message = `expected ${operand}, got 100`;
      return {
        id: testName,
        testId: testName,
        testName,
        file,
        line: 3,
        message,
        details: `package: ${packageName}\n=== RUN   ${testName}\n    ${file}:3: ${message}\n--- FAIL: ${testName} (0.00s)\n`,
      };
    }),
  });
  const [first, ...rest] = parsed.failures!;
  for (const changed of [
    { summary: '5 failed, 494 passed' },
    { failures: rest },
    { failures: [{ ...first, message: 'changed diagnostic' }, ...rest] },
    { failures: [{ ...first, column: 1 }, ...rest] },
    { rawTail: 'extra evidence' },
    { terminationSignal: 15 },
    { cancelled: true },
  ]) {
    const updated = { ...result, ...changed };
    expect(formatResult({ ...updated, goDisplay }, parser.id)).toBe(
      formatResult(updated, parser.id),
    );
  }
});

it.each([
  ['implicit', () => null],
  ['relative', (cwd: string) => path.relative(process.cwd(), cwd)],
  [
    'absolute symlink',
    (cwd: string) => {
      const alias = path.join(cwd, 'alias');
      fs.symlinkSync(cwd, alias);
      return alias;
    },
  ],
] as const)('keeps the resolved cwd when invocation cwd is %s', async (_label, requestedCwd) => {
  const cwd = makeDirectory();
  const { text } = await replay(five, { cwd, invocationCwd: requestedCwd(cwd) });
  expect(text).toBe(`cwd: ${cwd}\n${fixture('five.expected')}`);
});

it('keeps the complete detailed response at the 16 MiB native frame limit', async () => {
  const normal = await replay(five);
  expect(normal.goDisplay).toEqual({ package: packageName, failed: 5, passed: 1 });
  const { version } = JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  );
  const wireBytes = (result: unknown) =>
    Buffer.byteLength(JSON.stringify({ result, protocol: 1, version }) + '\n');
  const limit = 16 * 1024 * 1024;
  const bytes = wireBytes(normal.parsed);
  // Pad in a child directory so the required growth is even: each diagnostic
  // byte is serialized twice, in message and details. The UUID has fixed width.
  const directory = bytes % 2 === 0 ? 'b' : 'bb';
  const cwd = path.join(normal.cwd, directory);
  fs.mkdirSync(cwd);
  const padding = (limit - bytes - Buffer.byteLength(path.sep + directory)) / 2;
  const needle = 'expected 101, got 100';
  const message = needle + 'é'.repeat(Math.floor(padding / 2)) + 'x'.repeat(padding % 2);
  const { text, detailed, parsed, goDisplay } = await replay(five.replace(needle, message), {
    cwd,
  });
  expect(wireBytes(parsed)).toBe(limit);
  expect(goDisplay).toBeUndefined();
  expect(text === detailed).toBe(true);
  expect(text.includes('5 failed, 1 passed\nexit: 1\n  test: "TestContract000" (0.00s)')).toBe(
    true,
  );
  expect(text.includes(`  contract0_test.go:3  ${message}\n`)).toBe(true);
}, 30000);

it('checks the whole concatenated output, not event chunk boundaries', async () => {
  const stdout = five
    .split('\n')
    .flatMap((line) => {
      if (!line.includes('contract0_test.go:3') && !line.includes('exit status 1')) return [line];
      const event = JSON.parse(line);
      return [event.Output.slice(0, 9), event.Output.slice(9)].map((Output) =>
        JSON.stringify({ ...event, Output }),
      );
    })
    .join('\n');
  const { goDisplay, text } = await replay(stdout);
  expect(goDisplay).toEqual({ package: packageName, failed: 5, passed: 1 });
  expect(text).toBe(fixture('five.expected'));
});

it.each(['diff', 'side-output'])('keeps the exact captured detailed %s response', async (name) => {
  const { text, goDisplay, cwd, details } = await replay(fixture(`${name}-1.26.1.jsonl`));
  expect(goDisplay).toBeUndefined();
  expect(text).toBe(golden(name, cwd, details.logPath));
});

const lines = five.trimEnd().split('\n');
const terminal = lines.at(-1)!;
const pkgOutput = JSON.parse(lines.at(-2)!);
const injectPackageOutput = (output: string) =>
  five.replace(terminal, `${JSON.stringify({ ...pkgOutput, Output: output })}\n${terminal}`);

it.each([
  ['extra marker-like package output', injectPackageOutput(`FAIL\t${packageName}\t0.213s\n`)],
  ['wrong footer package', five.replace(`FAIL\\t${packageName}`, 'FAIL\\tother.test/package')],
  ['duplicate package terminal', five + terminal + '\n'],
  ['unexpected record field', five.replace(terminal, terminal.replace(/}$/, ',"Extra":"clue"}'))],
  ['duplicate record field', five.replace(terminal, terminal.replace(/}$/, ',"Elapsed":0}'))],
  [
    'explicit empty field on terminal',
    five.replace(terminal, terminal.replace(/}$/, ',"Test":""}')),
  ],
  ['nonzero elapsed despite (0.00s)', five.replace('"Elapsed":0}', '"Elapsed":0.01}')],
  ['nonzero display despite Elapsed:0', five.replace('(0.00s)', '(0.01s)')],
  [
    'more output on passing test',
    five.replace('--- PASS: TestContract001', 'pass log\\n--- PASS: TestContract001'),
  ],
  [
    'baseline-only source basename',
    five.replace('contract0_test.go:3', 'subdir/contract0_test.go:3'),
  ],
  ['repeated top-level name', five.replaceAll('TestContract100', 'TestContract000')],
  ['malformed NDJSON', five.replace(terminal, `not JSON\n${terminal}`)],
  ['blank NDJSON record', five.replace(terminal, `\n${terminal}`)],
  ['invalid UTF-8', Buffer.concat([Buffer.from(five), Buffer.from([0xff])])],
  ['incomplete package', five.replace(`${terminal}\n`, '')],
  ['truncated terminal JSON', five.slice(0, -4)],
  ['missing final LF', five.slice(0, -1)],
] as const)('keeps detailed fallback for %s', async (_label, stdout) => {
  const { goDisplay, text, detailed } = await replay(stdout);
  expect(goDisplay).toBeUndefined();
  expect(text).toBe(detailed);
});

it.each([
  { err: 'Go driver: keep compiler evidence\n' },
  { err: ' ' },
  { report: true },
  { exitCode: 2 },
])('keeps detailed fallback with %j', async (options) => {
  const { goDisplay, text, detailed } = await replay(five, options);
  expect(Boolean(goDisplay)).toBe('exitCode' in options);
  expect(text).toBe(detailed);
});
