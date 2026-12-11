import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';
import structuredReturn, {
  finalizeResult,
  formatResult,
} from '../extensions/structured-return/index';
import type { NativeRun } from '../extensions/structured-return/native';
import parser from '../extensions/structured-return/parsers/go-test-json';
import type { ObservedRunArgs } from '../extensions/structured-return/types';

const fixture = (name: string) =>
  fs.readFileSync(new URL(`./fixtures/go-test-json/compact-${name}`, import.meta.url), 'utf8');
const captured = (name: string) => fixture(`${name}-1.26.1.jsonl`);
const five = fixture('five-1.26.1.jsonl');
const nested = fixture('nested-1.26.1.jsonl');
const nestedTree = `4 failed, probe_test.go
TestTree
  4 parent: building policy for workspace red
  /group
    6 group: enabled policy A
    /parallel_leaf [parallel]
      9 leaf: fixture comes from staging
      10 denied restart, want allowed
    /parallel_peer [parallel]
      14 allowed delete, want denied
  17 parent: refill cache before next policy lookup`;
const packageName = 'example.com/contracts';
const skip = {
  package: packageName,
  testId: 'TestSkipped',
  file: 'probe_test.go',
  line: 4,
  reason: 'fixture CA is missing',
  elapsed: 0,
};
const driverStderr = fixture('driver-1.26.1.stderr');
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

// Same frozen 000 producer, reduced to one pass in the fixture. Replay the
// entire original capture separately (counts, timings, and raw bytes intact).
function allPassingTests() {
  const [start, ...rows] = captured('000').trimEnd().split('\n');
  const footer = rows.splice(-3);
  const tests = Array.from({ length: 500 }, (_, i) =>
    rows.map((row) =>
      row.replaceAll('TestContract000', `TestContract${String(i).padStart(3, '0')}`),
    ),
  );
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
    expectedSkip = false,
    cwd = makeDirectory(),
    invocationCwd = cwd,
  }: {
    err?: string;
    exitCode?: number;
    report?: boolean;
    expectedSkip?: boolean;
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
    ...(expectedSkip ? { goSkipped: [skip] } : {}),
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
  const result = { ...finalizeResult(parsed, exitCode, details.logPath, cwd), ...details };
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
  const invocationCwd = requestedCwd(cwd);
  for (const [stdout, golden] of [
    [five, 'five'],
    [captured('slow'), 'slow'],
  ]) {
    const { text } = await replay(stdout, { cwd, invocationCwd });
    expect(text).toBe(`cwd: ${cwd}\n${fixture(`${golden}.expected`)}`);
  }
});

it('renders the approved nested tree from frozen Go 1.26.1 events', async () => {
  const { text, parsed, goDisplay } = await replay(nested);
  expect(text).toBe(nestedTree);
  expect(Buffer.byteLength(text)).toBe(345);
  expect(goDisplay?.tree?.file).toBe('probe_test.go');
  expect(parsed.failures?.map(({ testId }) => testId)).toEqual([
    'TestTree/group/parallel_leaf',
    'TestTree/group/parallel_peer',
    'TestTree/group',
    'TestTree',
  ]);
  const implicit = await replay(nested, { invocationCwd: null });
  expect(implicit.text).toBe(`cwd: ${implicit.cwd}\n${nestedTree}`);
});

it('keeps detailed output when two resumed siblings interleave useful diagnostics', async () => {
  // Captured with Go 1.26.1 -parallel 2. Channels force left, right, left
  // in the wire stream; one heading per child cannot preserve that order.
  const { text, goDisplay, detailed } = await replay(fixture('interleaved-1.26.1.jsonl'));
  expect(goDisplay).toBeUndefined();
  expect(text).toBe(detailed);
  expect(text).toContain('probe_test.go:10: left started with generation 1');
  expect(text).toContain('probe_test.go:18: right now sees generation 2');
  expect(text).toContain('probe_test.go:13: left still sees generation 1');
});

it.each([
  [
    'flat',
    five,
    'expected 101, got 100',
    'contract0_test.go:3',
    '5 failed, 1 passed\nexit: 1\n  test: "TestContract000" (0.00s)',
  ],
  [
    'nested',
    nested,
    'leaf: fixture comes from staging',
    'probe_test.go:9',
    '4 failed, 0 passed\nexit: 1\n  test: "TestTree/group/parallel_leaf"',
  ],
  [
    'multiline diff',
    captured('diff'),
    'config mismatch (-want +got):',
    'probe_test.go:6',
    '1 failed, 0 passed\nexit: 1\n  test: "TestDiff"',
  ],
  [
    'TestMain and separate stderr',
    captured('side-output'),
    'expected policy 4, got 3',
    'probe_test.go:11',
    '1 failed, 0 passed\nexit: 1\n  test: "TestPolicy" (0.00s)',
    { err: 'wrapper evidence\n' },
  ],
] as const)(
  'keeps %s details at the 16 MiB native frame limit',
  async (_name, stdout, needle, location, header, options) => {
    const normal = await replay(stdout, options);
    expect(normal.goDisplay).toBeDefined();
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
    const message = needle + 'é'.repeat(Math.floor(padding / 2)) + 'x'.repeat(padding % 2);
    const { text, detailed, parsed, goDisplay } = await replay(stdout.replace(needle, message), {
      ...options,
      cwd,
    });
    expect(wireBytes(parsed)).toBe(limit);
    expect(goDisplay).toBeUndefined();
    expect(text === detailed).toBe(true);
    expect(text.includes(header)).toBe(true);
    expect(text.includes(`  ${location}  ${message}\n`)).toBe(true);
  },
  30000,
);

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

it.each([
  ['000', 33],
  ['build', 187],
  ['cleanup', 1295],
  ['diff', 156],
  ['driver', 93],
  ['mixed-skip', 106],
  ['pass-skip', 33],
  ['side-output', 243],
  ['slow', 80],
] as const)('returns the exact compact %s display and saved evidence', async (name, bytes) => {
  const stdout = name === '000' ? allPassingTests() : name === 'driver' ? '' : captured(name);
  const { text, goDisplay, parsed } = await replay(stdout, {
    err: name === 'driver' ? driverStderr : '',
    exitCode: name === '000' || name === 'pass-skip' ? 0 : 1,
    expectedSkip: name === 'mixed-skip' || name === 'pass-skip',
  });
  expect(goDisplay?.compact?.body).toBe(text);
  expect(text).toBe(fixture(`${name}.expected`));
  expect(Buffer.byteLength(text)).toBe(bytes);
  expect(text.endsWith('\n')).toBe(false);
  if (name === 'build')
    expect(parsed.failures?.map(({ id }) => id)).toEqual([`package::${packageName}`]);
  if (name === 'driver') expect(parsed.status).toBe('error');
});

it('keeps useful passing t.Log text in saved stdout, not the summary', async () => {
  const stdout = allPassingTests().replace(
    /([^\n]*"Output":"--- PASS: TestContract000[^\n]*\n)/,
    (_, row: string) => {
      const log = { ...JSON.parse(row), Output: '    probe_test.go:5: seed took (0.08s)\n' };
      return `${JSON.stringify(log)}\n${row}`;
    },
  );
  const { text, details } = await replay(stdout, { exitCode: 0 });
  expect(text).toBe(fixture('000.expected'));
  expect(fs.readFileSync(details.stdoutPath, 'utf8')).toContain('seed took (0.08s)');
});

it('does not remove timings or marker-looking text from the actual diagnosis', async () => {
  const clue = 'literal --- FAIL: TestDiff (0.00s) and duration (0.08s)';
  const { text } = await replay(captured('diff').replace('résumé worker toggle', clue));
  expect(text).toBe(fixture('diff.expected').replace('résumé worker toggle', clue));
});

it('keeps the linked compiler failure compact when package start precedes compiler events', async () => {
  const rows = captured('build').trimEnd().split('\n');
  const [start] = rows.splice(4, 1);
  const { text } = await replay([start, ...rows, ''].join('\n'));
  expect(text).toBe(fixture('build.expected'));
});

it.each([
  ['wrapper stderr', captured('build').split('\n').slice(0, 4).join('\n') + '\n'],
  ['saved wrapper stdout and stderr', fixture('incomplete-build-wrapper.stdout')],
])('keeps the raw compiler and %s evidence for an incomplete failed build', async (_, stdout) => {
  const err = fixture('incomplete-build-wrapper.stderr');
  const { goDisplay, parsed, text, cwd, details } = await replay(stdout, { err });
  expect(goDisplay).toBeUndefined();
  expect(parsed.failures).toEqual([]);
  expect(text).toBe(
    `cwd: ${cwd}\ncommand exited 1; 0 passed\nexit: 1\nlog: ${details.logPath}\n${stdout}\n${err}`,
  );
});

it.each([
  { Test: 'TestFake', Package: 'different.example/pkg' },
  { Output: 'unproved terminal payload\n' },
  { Extra: 'future evidence' },
])('keeps raw fallback for an unclassified compiler terminal %j', async (fields) => {
  const rows = captured('build').split('\n').slice(0, 4);
  const terminal = JSON.parse(rows[3]);
  const malformed = JSON.stringify({ ...terminal, ...fields });
  const stdout = [...rows.slice(0, 3), malformed, ''].join('\n');
  const { text, detailed, parsed, goDisplay, details } = await replay(stdout);
  expect(goDisplay).toBeUndefined();
  expect(parsed.failures).toEqual([]);
  expect(text).toBe(detailed);
  expect(text).toContain('command exited 1; 0 passed');
  expect(text).toContain('undefined: missingPolicy');
  expect(text).toContain('undefined: anotherMissingPolicy');
  expect(text).toContain(malformed);
  expect(text).toContain(`log: ${details.logPath}`);
});

it('keeps TestMain lines and a bounded, separate command stderr tail when compact declines', async () => {
  const wrapper = 'wrapper stderr: dump pending (0.08s)\n';
  const err = 'outside the tail: ' + 'x'.repeat(20 * 1024) + '\n' + wrapper;
  const { text, goDisplay, details } = await replay(captured('side-output'), { err });
  expect(goDisplay?.compact).toBeUndefined();
  expect(text).toContain('expected policy 4, got 3');
  expect(text).toContain(`log: ${details.logPath}`);
  const head = `Go package output from stdout (${packageName}):\n`;
  const [side, stderr] = goDisplay!.fallback!.split('command stderr (tail):\n');
  expect(side).toBe(
    head +
      [
        'TestMain stdout: seed workspace green before running tests',
        'TestMain stderr: loaded stale policy set 3',
        'TestMain stderr: retained policy dump at fixture/policy.json',
        '',
      ].join('\n'),
  );
  expect(stderr.endsWith(wrapper)).toBe(true);
  expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(16 * 1024);
  expect(text).not.toContain('outside the tail:');
  expect(text.endsWith(goDisplay!.fallback!)).toBe(true);
});

const ordinaryOne = five
  .split('\n')
  .filter((row) => !row.includes('"Test":') || row.includes('TestContract000'))
  .join('\n');
it.each([
  ['pass', captured('000'), ['PASS\n'], 0],
  ['ordinary failure', ordinaryOne, ['FAIL\n', 'exit status 1\n'], 1],
  ['slow', captured('slow'), ['FAIL\n', 'exit status 1\n'], 1],
  ['diff', captured('diff'), ['FAIL\n', 'exit status 1\n'], 1],
  ['cleanup', captured('cleanup'), [`FAIL\t${packageName}\t0.230s\n`], 1],
] as const)(
  'does not discard footer lines emitted before a %s test starts',
  async (_, stdout, outputs, exitCode) => {
    const [start, ...rows] = stdout.trimEnd().split('\n');
    const early = rows.filter((row) => {
      const event = JSON.parse(row);
      return (
        event.Action === 'output' &&
        !event.Test &&
        (outputs as readonly string[]).includes(event.Output)
      );
    });
    expect(early).toHaveLength(outputs.length);
    const moved = [start, ...early, ...rows.filter((row) => !early.includes(row)), ''].join('\n');
    const { goDisplay, text, detailed, details } = await replay(moved, { exitCode });
    expect(goDisplay).toBeUndefined();
    expect(text).toBe(detailed);
    if (exitCode !== 0) expect(text).toContain(`log: ${details.logPath}`);
  },
);

it.each([
  ['diff without Go indentation', 'diff', '        + enabled=false', '+ enabled=false'],
  ['slow marker/elapsed mismatch', 'slow', '(0.08s)', '(0.07s)'],
  ['skip with an unproved location', 'mixed-skip', 'probe_test.go:4: ', ''],
  ['skip with a different diagnostic file', 'mixed-skip', 'probe_test.go:4', 'different_test.go:4'],
  [
    'passing terminal masking a fail',
    'slow',
    '"Action":"fail","Package":"example.com/contracts","Elapsed":',
    '"Action":"pass","Package":"example.com/contracts","Elapsed":',
  ],
  ['unclassified package output', 'side-output', 'TestMain stderr: retained', 'unrelated retained'],
  ['cleanup without test binary exit 2', 'cleanup', 'exit status 2', 'exit status 1'],
  [
    'cleanup with a truncated stack',
    'cleanup',
    'created by testing.(*T).Run in goroutine 1',
    'truncated',
  ],
  [
    'compiler with conflicting ownership',
    'build',
    '"FailedBuild":"example.com/contracts',
    '"FailedBuild":"other.test/package',
  ],
] as const)('leaves %s detailed', async (_, name, from, to) => {
  const original = captured(name);
  const stdout = original.replace(from, to);
  expect(stdout).not.toBe(original);
  const { goDisplay, text, details, detailed } = await replay(stdout);
  expect(goDisplay).toBeUndefined();
  expect(text).toBe(detailed);
  expect(text).toContain(`log: ${details.logPath}`);
});

it.each([
  { out: ' ' },
  { err: driverStderr + 'additional stderr\n' },
  { err: driverStderr.slice(0, -1) },
  { err: 'go: different driver error\n' },
  { exitCode: 0 },
  { exitCode: 2 },
  { report: true },
])('keeps driver fallback with %j', async ({ out = '', ...options }) => {
  const { text, detailed, details } = await replay(out, { err: driverStderr, ...options });
  expect(text).toBe(detailed);
  expect(text).toContain('no output');
  expect(text).toContain(`log: ${details.logPath}`);
});

it.each([{ err: 'extra stderr\n' }, { report: true }, { exitCode: 2 }])(
  'does not hide the normal detailed result for a rich failure with %j',
  async (options) => {
    const { text, detailed, details } = await replay(captured('diff'), options);
    expect(text).toBe(detailed);
    expect(text).toContain(`log: ${details.logPath}`);
  },
);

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
  for (const stdout of [five, nested]) {
    const { goDisplay, text, detailed } = await replay(stdout, options);
    expect(Boolean(goDisplay)).toBe('exitCode' in options);
    expect(text).toBe(detailed);
  }
});
