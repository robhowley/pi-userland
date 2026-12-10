import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';
import { afterEach, expect, it } from 'vitest';
import structuredReturn from '../extensions/structured-return/index';
import parser from '../extensions/structured-return/parsers/junit-xml';
import type { ObservedRunArgs } from '../extensions/structured-return/types';

// Real Python 3.13.18 / pytest 9.0.2 captures: CI=true, plugin autoload off,
// pytest --junitxml=report.xml. Only cwd, XML timestamp and hostname were removed.
// expanded-extra reran the expanded source with an extra error_reason key in the fixture.
// Replay through the handler without requiring Python/pytest on test hosts.
const captures = JSON.parse(
  fs.readFileSync(new URL('fixtures/junit/pytest/compact-display.json', import.meta.url), 'utf8'),
) as Record<
  'expanded' | 'expanded-extra' | 'ordinary' | 'chain',
  { xml: string[]; stdout: string[] }
>;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function replay(
  name: keyof typeof captures,
  options: {
    xml?: (text: string) => string;
    stdout?: (text: string) => string;
    stale?: boolean;
    unrelated?: boolean;
    stderr?: string;
    exit?: number;
    multi?: boolean;
  } = {},
) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sr-pytest-display-')));
  dirs.push(cwd);
  const fixture = captures[name];
  const xml = fixture.xml.join('\n');
  const stdout = fixture.stdout.join('\n');
  const command = `${options.unrelated ? './other' : './pytest'} --junitxml=report.xml`;
  fs.writeFileSync(path.join(cwd, 'fixture.xml'), options.xml ? options.xml(xml) : xml);
  fs.writeFileSync(
    path.join(cwd, 'stdout'),
    (options.stdout ? options.stdout(stdout) : stdout).replaceAll('@cwd@', cwd),
  );
  fs.writeFileSync(path.join(cwd, 'stderr'), options.stderr ?? '');
  const report = path.join(cwd, 'report.xml');
  if (options.stale) fs.copyFileSync(path.join(cwd, 'fixture.xml'), report);
  fs.writeFileSync(
    path.join(cwd, options.unrelated ? 'other' : 'pytest'),
    '#!/bin/sh\n' +
      (options.stale ? '' : 'cp fixture.xml "${1#--junitxml=}"\n') +
      (options.multi ? 'printf \'<testsuite tests="0"/>\' > second.xml\n' : '') +
      `cat stdout\ncat stderr >&2\nexit ${options.exit ?? 1}\n`,
    { mode: 0o700 },
  );
  let execute!: (
    id: string,
    args: ObservedRunArgs,
    signal: undefined,
    update: undefined,
    ctx: ExtensionContext,
  ) => Promise<{
    content: { text: string }[];
    details: {
      exitCode: number;
      stdoutPath: string;
      stderrPath: string;
      logPath: string;
      reportPaths: string[];
    };
  }>;
  structuredReturn({
    registerTool(value: { execute: typeof execute }) {
      execute = value.execute;
    },
  } as unknown as ExtensionAPI);
  const run = () =>
    execute(
      'compact',
      {
        cwd,
        command,
        parseAs: 'junit-xml',
        artifactPaths: options.multi ? ['report.xml', 'second.xml'] : ['report.xml'],
      },
      undefined,
      undefined,
      { cwd } as ExtensionContext,
    );
  return { cwd, command, report, run };
}

it.each([
  ['expanded', ''],
  ['expanded-extra', "'error_reason': 'retry exhausted', "],
] as const)(
  'keeps the call diff, locals, separate teardown, warning and one capture for %s',
  async (fixture, extra) => {
    const { cwd, report, run } = replay(fixture);
    const { content, details } = await run();
    expect(content[0].text).toBe(
      [
        cwd,
        'test_job_readiness.py::test_export_is_ready:25 AssertionError',
        '    job: daily-export',
        '  - status: ready',
        '  + status: pending',
        `  export_snapshot = {${extra}'lease_owner': 'worker-2', 'source': 'replica-b', 'state': 'pending'}`,
        '  teardown :11 RuntimeError: export lease still held by worker-2',
        "  :24 UserWarning: worker snapshot uses legacy 'state'; publish 'status' instead",
        '  stdout (call): readiness snapshot source: replica-b',
        '1 failed, 1 error, 1 warning; exit: 1',
      ].join('\n'),
    );
    expect(details).toMatchObject({ exitCode: 1, reportPaths: [report], cancelled: false });
    expect(fs.readFileSync(details.logPath, 'utf8')).toContain('Captured stdout call');
    expect(fs.readFileSync(report, 'utf8')).toContain('<error message=');
  },
);

it.each([false, true])(
  'keeps literal helper operands and exact origins (distinct=%s)',
  async (distinct) => {
    const moveSecondOrigin = (text: string) =>
      text.replace(
        /(checks\.py:2: AssertionError[\s\S]+)checks\.py:2: AssertionError/,
        '$1checks.py:17: AssertionError',
      );
    const { cwd, run } = replay(
      'ordinary',
      distinct ? { xml: moveSecondOrigin, stdout: moveSecondOrigin } : {},
    );
    const { content } = await run();
    expect(content[0].text).toBe(
      [
        cwd,
        ...(distinct ? [] : ['origin: checks.py:2']),
        'test_checks.py::test_delta:4 AssertionError: wanted 42; received -21' +
          (distinct ? ' (origin: checks.py:2)' : ''),
        'test_checks.py::test_zero:7 AssertionError: wanted -7; received 0' +
          (distinct ? ' (origin: checks.py:17)' : ''),
        '2 failed, 1 passed; exit: 1',
      ].join('\n'),
    );
  },
);

it('renders the explicit cause and its location without changing parsed details', async () => {
  const { cwd, command, report, run } = replay('chain');
  const { content, details } = await run();
  expect(content[0].text).toBe(
    [
      cwd,
      'test_config.py::test_config:3 ValueError: invalid config (origin: test_config.py:5)',
      "  caused by: test_config.py:3 KeyError: 'DATABASE_URL'",
      '1 failed, 0 passed; exit: 1',
    ].join('\n'),
  );
  const parsed = await parser.parse({
    ...details,
    command,
    argv: [],
    cwd,
    artifactPaths: [report],
  });
  expect(parsed.failures?.[0].details).toContain('The above exception was the direct cause');
  expect(parsed.failures?.[0].details).toContain("KeyError: 'DATABASE_URL'");
});

it.each([
  [
    'different owners',
    {
      xml: (text: string) =>
        text.replace(
          /name="test_export_is_ready"(?![\s\S]*name="test_export_is_ready")/,
          'name="another_test"',
        ),
    },
  ],
  [
    'native class',
    {
      xml: (text: string) =>
        text.replaceAll(
          'classname="test_job_readiness"',
          'classname="test_job_readiness.TestExport"',
        ),
    },
  ],
  [
    'parametrization',
    {
      xml: (text: string) =>
        text.replaceAll('name="test_export_is_ready"', 'name="test_export_is_ready[blue]"'),
    },
  ],
  [
    'another capture',
    {
      stdout: (text: string) =>
        text.replace(
          'readiness snapshot source: replica-b',
          'readiness snapshot source: replica-b\nsecond event',
        ),
    },
  ],
  [
    'different stdout',
    {
      stdout: (text: string) =>
        text.replace('readiness snapshot source: replica-b', 'different event'),
    },
  ],
  [
    'wrong warning owner',
    {
      stdout: (text: string) =>
        text.replace('test_job_readiness.py:24: UserWarning', 'other.py:24: UserWarning'),
    },
  ],
  [
    'ambiguous warning',
    { stdout: (text: string) => text.replace('\n-- Docs:', '\nextra warning\n\n-- Docs:') },
  ],
  [
    'console note',
    {
      stdout: (text: string) =>
        text.replace(
          'test_job_readiness.py:25: AssertionError',
          'E       note\n\ntest_job_readiness.py:25: AssertionError',
        ),
    },
  ],
  [
    'unmatched JUnit announcement',
    { stdout: (text: string) => text.replace('/report.xml -', '/other.xml -') },
  ],
  ['reordered phases', { stdout: (text: string) => text.replace('.py FE ', '.py EF ') }],
  ['unexpected stderr', { stderr: 'another diagnostic\n' }],
  ['large stdout', { stdout: (text: string) => text + ' '.repeat(256 * 1024) }],
  ['not pytest command', { unrelated: true }],
  [
    'not pytest report',
    { xml: (text: string) => text.replace('name="pytest tests"', 'name="other tests"') },
  ],
  ['mixed reports', { multi: true }],
  ['unexpected exit', { exit: 2 }],
] as const)('keeps the fallback and artifact links for %s', async (_reason, changes) => {
  const { cwd, report, run } = replay('expanded', changes);
  const { content, details } = await run();
  expect(content[0].text).toContain(`cwd: ${cwd}\n`);
  expect(content[0].text).toContain('export lease still held by worker-2');
  expect(content[0].text).toContain('status: pending');
  expect(content[0].text).toContain(`report: ${JSON.stringify(report)}`);
  expect(content[0].text).toContain(`log: ${details.logPath}`);
});

it.each([
  { stdout: (text: string) => text.replace(' FF. ', ' FFX ') },
  { xml: (text: string) => text.replace('tests="3"', 'tests="4"') },
  {
    xml: (text: string) =>
      text.replace(
        /(name="test_valid" time="[^"]+" )\/>/,
        '$1><system-out>not an ordinary pass</system-out></testcase>',
      ),
  },
])('does not compact unaccounted outcomes or report content (%#)', async (changes) => {
  const { run } = replay('ordinary', changes);
  const { content, details } = await run();
  expect(content[0].text).toContain('AssertionError: wanted 42; received -21');
  expect(content[0].text).toContain(`log: ${details.logPath}`);
});

it('falls back when only the passing XML classname contradicts console progress', async () => {
  const { report, run } = replay('ordinary', {
    xml: (text) =>
      text.replace(
        'classname="test_checks" name="test_valid"',
        'classname="other_module" name="test_valid"',
      ),
  });
  const { content, details } = await run();
  expect(fs.readFileSync(report, 'utf8')).toContain('classname="other_module" name="test_valid"');
  expect(fs.readFileSync(details.stdoutPath, 'utf8')).toMatch(/^test_checks\.py FF\. +\[100%\]$/m);
  expect(content[0].text).toContain('2 failed, 1 passed\nexit: 1');
  expect(content[0].text).toContain(`report: ${JSON.stringify(report)}`);
  expect(content[0].text).toContain(`log: ${details.logPath}`);
});

it('does not use an unchanged report even when the new console matches it', async () => {
  const { report, run } = replay('expanded', { stale: true });
  const { content, details } = await run();
  expect(content[0].text).toContain('no fresh reports');
  expect(content[0].text).toContain(`log: ${details.logPath}`);
  expect(content[0].text).toContain(`report: ${JSON.stringify(report)}`);
});

it.each([
  [
    'diagnostic note',
    (text: string) =>
      text.replace(
        'checks.py:2: AssertionError',
        'E       keep this note\n\nchecks.py:2: AssertionError',
      ),
    'keep this note',
  ],
  ['nonredundant caret', (text: string) => text.replace(/\^{2,}/, '^^'), '^^'],
  [
    'missing operand evidence',
    (text: string) => text.replace('{observed}', 'a number'),
    'received a number',
  ],
] as const)('preserves unknown ordinary details: %s', async (_reason, change, evidence) => {
  const { run } = replay('ordinary', { xml: change, stdout: change });
  const { content, details } = await run();
  expect(content[0].text).toContain(evidence);
  expect(content[0].text).toContain(`log: ${details.logPath}`);
});

it('keeps an implicit exception chain inline instead of marking it as a cause', async () => {
  const implicit = (text: string) =>
    text.replace(
      'The above exception was the direct cause of the following exception:',
      'During handling of the above exception, another exception occurred:',
    );
  const { run } = replay('chain', { xml: implicit, stdout: implicit });
  const { content, details } = await run();
  expect(content[0].text).toContain('During handling of the above exception');
  expect(content[0].text).not.toContain('caused by:');
  expect(content[0].text).toContain(`log: ${details.logPath}`);
});
