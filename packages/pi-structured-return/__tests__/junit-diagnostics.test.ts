import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { afterEach, expect, it } from 'vitest';
import parser from '../extensions/structured-return/parsers/junit-xml';
import { finalizeResult, formatResult } from '../extensions/structured-return/index';
import type {
  ParsedFailure,
  ParsedSkipped,
  RunContext,
} from '../extensions/structured-return/types';

const fixtures = path.join(import.meta.dirname, 'fixtures/junit');
const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function context(file: string): RunContext {
  return {
    command: 'fixture',
    argv: [],
    cwd: '/fixture',
    artifactPaths: [file],
    stdoutPath: '/missing',
    stderrPath: '/missing',
    logPath: '/run.log',
  };
}
async function parseXml(xml: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-junit-diagnostics-'));
  directories.push(dir);
  const file = path.join(dir, 'report.xml');
  fs.writeFileSync(file, xml);
  return parser.parse(context(file));
}

// An independent XML reader checks every supplied message/body and association,
// not selected substrings. No native producer or network is needed in CI.
function reportedProblems(file: string, skipped = false) {
  const xml = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
    alwaysCreateTextNode: true,
    htmlEntities: true,
    isArray: (name) =>
      [
        'testsuite',
        'testcase',
        'failure',
        'error',
        'flakyFailure',
        'flakyError',
        'rerunFailure',
        'rerunError',
        'skipped',
      ].includes(name),
  }).parse(fs.readFileSync(file, 'utf8'));
  const suites = xml.testsuites?.testsuite ?? xml.testsuite;
  return suites.flatMap((suite: Record<string, any>) =>
    (suite.testcase ?? []).flatMap((tc: Record<string, any>) =>
      Object.entries(tc).flatMap(([kind, values]) => {
        if (
          !(
            skipped
              ? ['skipped']
              : ['failure', 'error', 'flakyFailure', 'flakyError', 'rerunFailure', 'rerunError']
          ).includes(kind)
        )
          return [];
        return (values as Record<string, any>[]).map((problem) => ({
          testName: tc['@_name'],
          className: tc['@_classname'],
          testId: tc['@_id'],
          problemKind:
            kind === 'skipped'
              ? problem['@_type'] === 'pytest.xfail'
                ? 'xfail'
                : 'skipped'
              : kind,
          message: problem['@_message'],
          rule: problem['@_type'],
          details: problem['#text']?.trim() ? problem['#text'] : problem.stackTrace?.['#text'],
        }));
      }),
    ),
  );
}
function ordinaryPytestAssertion(name: string, file: string, expected: number) {
  const call = `check_value(100, ${expected})`;
  const args = `actual = 100, expected = ${expected}`;
  const source = [
    '>       assert actual == expected, f"expected {expected}, got {actual}"',
    '               ^^^^^^^^^^^^^^^^^^',
  ];
  const message = `AssertionError: expected ${expected}, got 100`;
  // Pytest's normal long traceback when the assertion is in an imported helper.
  const details = [
    `def ${name}():`,
    `>       ${call}`,
    '',
    `${file}:4: `,
    '_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ ',
    '',
    args,
    '',
    '    def check_value(actual, expected):',
    ...source,
    `E       ${message}`,
    '',
    'helpers.py:2: AssertionError',
  ].join('\n');
  return { message, details, call, args, source };
}

it('compacts five ordinary pytest assertions without losing evidence or report and log links', async () => {
  const findings = [101, 102, 103, 101, 102].map((expected, i) => {
    const name = `test_contract_${i}00`;
    const className = `test_contract_${i}`;
    const file = `${className}.py`;
    return { name, className, file, ...ordinaryPytestAssertion(name, file, expected) };
  });
  const cases = findings.map(
    ({ name, className, message, details }) =>
      `<testcase name="${name}" classname="${className}"><failure message="${message}"><![CDATA[${details}]]></failure></testcase>`,
  );
  const xml = `<testsuites name="pytest tests"><testsuite name="pytest">${cases.join('')}</testsuite></testsuites>`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-junit-diagnostics-'));
  directories.push(dir);
  const report = path.join(dir, 'report.xml');
  fs.writeFileSync(report, xml);
  const parsed = await parser.parse(context(report));
  const result = finalizeResult({ ...parsed, reportPaths: [report] }, 1, '/run.log', '/fixture');
  expect(result.status).toBe('fail');
  expect(formatResult(result)).toBe(
    [
      'cwd: /fixture',
      '5 failed, 0 passed',
      'exit: 1',
      ...findings.flatMap(({ name, className, file, message, call, args, source }) => [
        `  test: "${name}"`,
        `  class: "${className}"`,
        `  ${file}:4  ${message}  [failure]`,
        '    origin: helpers.py:2',
        `    ${call}`,
        `    ${args}`,
        ...source.map((line) => `    ${line}`),
      ]),
      `report: ${JSON.stringify(report)}`,
      'log: /run.log',
    ].join('\n'),
  );
  expect(fs.readFileSync(report, 'utf8')).toBe(xml);
});

it.each([
  ['assert 100 == 101, "explicit reason"', 'assert 100 == 101', ''],
  [
    'assert (x := x - 1); assert (x := x - 1)',
    'assert (x := x - 1); assert (x := x - 1)',
    '                             ^^^^^^^^^^^^^^^^^^^',
  ],
])(
  'keeps the message and source for a direct pytest assertion: %s',
  async (assertion, comparison, caret) => {
    const source = `>       ${assertion}`;
    const details = [
      'def test_case():',
      source,
      ...(caret ? [caret] : []),
      'E       AssertionError: explicit reason',
      `E       ${comparison}`,
      '',
      'test_case.py:4: AssertionError',
    ].join('\n');
    const result = await parseXml(`<testsuites name="pytest tests"><testsuite name="pytest">
    <testcase name="test_case" classname="test_case">
      <failure message="AssertionError: explicit reason&#10;${comparison}"><![CDATA[${details}]]></failure>
    </testcase>
  </testsuite></testsuites>`);
    const text = formatResult({ ...result, exitCode: 1 });
    expect(text).toContain(
      `  test_case.py:4  AssertionError: explicit reason  [failure]\n    ${comparison}`,
    );
    expect(text).toContain(
      `    origin: test_case.py:4\n    ${caret ? `${source}\n    ${caret}` : assertion}`,
    );
    expect(text).not.toContain('def test_case');
    expect(text).not.toContain('E       ');
  },
);

it.each([
  'non-pytest',
  'chained',
  'multiple',
  'split call and teardown',
  'call and teardown in sibling suites',
  'mixed producers',
  'nested suite',
  'diff',
  'extra diagnostic',
  'different call site',
  'origin path with leading whitespace',
])('leaves a similar assertion body intact for %s', async (variant) => {
  let { details, message } = ordinaryPytestAssertion('test_case', 'test_case.py', 101);
  if (variant === 'chained') {
    details = `ValueError: original problem\n\nThe above exception was the direct cause of the following exception:\n\n${details}`;
  } else if (variant === 'diff') {
    details = details.replace(
      '\n\nhelpers.py',
      '\nE       Full diff:\nE         - 101\nE         + 100\n\nhelpers.py',
    );
    message += '&#10;Full diff:&#10;  - 101&#10;  + 100';
  } else if (variant === 'extra diagnostic') {
    details = details.replace('\n\nhelpers.py', '\nE       extra assertion note\n\nhelpers.py');
  } else if (variant === 'origin path with leading whitespace') {
    details = details.replace('helpers.py:2', ' leading/test_leading.py:2');
  }
  const attrs = variant === 'different call site' ? 'file="test_case.py" line="1"' : '';
  const testcase = (problems: string, className = 'test_case') =>
    `<testcase name="test_case" classname="${className}" ${attrs}>${problems}</testcase>`;
  const failure = `<failure message="${message}"><![CDATA[${details}]]></failure>`;
  const teardown = '<error message="failed on teardown">teardown evidence</error>';
  const cases = testcase(failure + (variant === 'multiple' ? teardown : ''));
  let suite = `<testsuite name="pytest">${cases}${variant === 'split call and teardown' ? testcase(teardown) : ''}</testsuite>`;
  if (variant === 'call and teardown in sibling suites') {
    suite += `<testsuite name="pytest">${testcase(teardown)}</testsuite>`;
  } else if (variant === 'mixed producers') {
    suite += `<testsuite name="custom junit">${testcase(failure, 'custom.test_case')}</testsuite>`;
  } else if (variant === 'nested suite') {
    suite = `<testsuite name="pytest">${suite}</testsuite>`;
  }
  const result = await parseXml(
    variant === 'non-pytest' ? suite : `<testsuites name="pytest tests">${suite}</testsuites>`,
  );
  expect(result.failures?.[0].details).toBe(details);
  if (variant === 'mixed producers') expect(result.failures?.[1].details).toBe(details);
  if (variant.includes('teardown') || variant === 'multiple') {
    expect(result.failures?.[1].details).toBe('teardown evidence');
  }
  expect(formatResult({ ...result, exitCode: 1 })).toContain(
    details
      .split('\n')
      .map((line) => `    ${line}`)
      .join('\n'),
  );
});

function diagnosticFacts(f: ParsedFailure | ParsedSkipped) {
  return {
    testName: f.testName,
    className: f.className,
    testId: f.testId,
    problemKind: f.problemKind,
    message: f.message,
    rule: f.rule,
    details: f.details,
  };
}

it.each(['diagnostics', 'xunit2'])(
  'retains every diagnostic from real pytest 9.0.2 %s, with paired locations and no guessed node ID',
  async (name) => {
    const file = path.join(fixtures, 'pytest', `${name}.xml`);
    const result = await parser.parse(context(file));
    expect(result.status).toBe('fail');
    expect(result.summary).toBe('reported: 7 tests, 3 failures, 2 errors, 2 skipped');
    expect(result.failures?.map(diagnosticFacts)).toEqual(reportedProblems(file));
    expect(
      result.failures?.map(({ testName, problemKind, file, line, origin, testId }) => ({
        testName,
        problemKind,
        file,
        line,
        origin,
        testId,
      })),
    ).toEqual([
      {
        testName: 'test_failure_and_teardown[x,y [z]::\\U0001f9ea]',
        problemKind: 'failure',
        file: 'test_diagnostics.py',
        line: name === 'diagnostics' ? 16 : 18,
        origin: { file: 'test_diagnostics.py', line: 18 },
        testId: undefined,
      },
      {
        testName: 'test_failure_and_teardown[x,y [z]::\\U0001f9ea]',
        problemKind: 'error',
        file: name === 'diagnostics' ? 'test_diagnostics.py' : undefined,
        line: name === 'diagnostics' ? 16 : undefined,
        origin: { file: 'service.py', line: 2 },
        testId: undefined,
      },
      {
        testName: 'test_origin',
        problemKind: 'failure',
        file: 'test_diagnostics.py',
        line: name === 'diagnostics' ? 24 : 25,
        origin: { file: 'service.py', line: 2 },
        testId: undefined,
      },
      {
        testName: 'test_setup',
        problemKind: 'error',
        file: name === 'diagnostics' ? 'test_diagnostics.py' : undefined,
        line: name === 'diagnostics' ? 28 : undefined,
        origin: { file: 'service.py', line: 2 },
        testId: undefined,
      },
      {
        testName: 'test_strict_xpass',
        problemKind: 'failure',
        file: name === 'diagnostics' ? 'test_diagnostics.py' : undefined,
        line: name === 'diagnostics' ? 42 : undefined,
        origin: undefined,
        testId: undefined,
      },
    ]);
    const text = formatResult({ ...result, exitCode: 1 });
    for (const f of result.failures ?? []) {
      expect(text).toContain(`test: ${JSON.stringify(f.testName)}`);
      if (f.details !== f.message) {
        expect(text).toContain(
          f
            .details!.split('\n')
            .map((line) => `    ${line}`)
            .join('\n')
            .trimEnd(),
        );
      }
    }
    expect(text).not.toContain('test id:');
  },
);

it.each([
  ['collection', 2, 'fail', 'reported: 1 tests, 0 failures, 1 errors, 0 skipped'],
  // Pytest emits an anonymous testcase despite declaring zero tests on interruption.
  // Keep the inherited count-validation error, not a successful zero-test result.
  [
    'interrupt',
    2,
    'error',
    `partial report results; reported: 0 tests, 0 failures, 0 errors, 0 skipped; partial report ${JSON.stringify(path.join(fixtures, 'pytest', 'interrupt.xml'))}: declared 0 tests, represented at least 1 distinct testcases/aggregate tests`,
  ],
  ['no-tests', 5, 'pass', '0 passed'],
  ['skips', 0, 'pass', '1 passed, 2 skipped'],
] as const)(
  'keeps real pytest %s evidence without inventing facts absent from XML',
  async (name, exitCode, status, summary) => {
    const file = path.join(fixtures, 'pytest', `${name}.xml`);
    const result = await parser.parse(context(file));
    expect(result.status).toBe(status);
    expect(result.summary).toBe(summary);
    expect(result.failures?.map(diagnosticFacts)).toEqual(reportedProblems(file));
    const final = finalizeResult(result, exitCode, '/run.log', '/fixture');
    expect(final.status).toBe(exitCode && status === 'pass' ? 'error' : status);
    if (exitCode) expect(formatResult(final)).toContain(`exit: ${exitCode}\n`);
    if (exitCode) expect(formatResult(final)).toContain('log: /run.log');
  },
);

it.each([
  [
    'report',
    'fail',
    'reported: 3 tests, 1 failures, 1 errors, 0 skipped',
    ['failure', 'rerunFailure', 'error', 'rerunError', 'flakyFailure'],
  ],
  ['recovered', 'pass', '1 passed', ['flakyFailure']],
] as const)(
  'retains Surefire 3.2.5 %s retry attempts without counting them as final outcomes',
  async (name, status, summary, kinds) => {
    const file = path.join(fixtures, 'maven', `${name}.xml`);
    const result = await parser.parse(context(file));
    expect(result.status).toBe(status);
    expect(result.summary).toBe(summary);
    expect(result.failures?.map(diagnosticFacts)).toEqual(reportedProblems(file));
    expect(result.failures?.map((f) => f.problemKind)).toEqual(kinds);
    expect(result.failures?.map(({ file, line }) => ({ file, line }))).toEqual(
      (name === 'report' ? [7, 7, 8, 8, 6] : [6]).map((line) => ({
        file: 'DiagnosticTest.java',
        line,
      })),
    );
    expect(result.failures?.map((f) => f.origin)).toEqual(
      name === 'report'
        ? [7, 7, 9, 9, 6].map((line) => ({ file: 'DiagnosticTest.java', line }))
        : [{ file: 'DiagnosticTest.java', line: 6 }],
    );
  },
);

it.each(['flakyFailure', 'flakyError'])(
  'renders command-error tails alongside recovered Surefire %s evidence',
  async (kind) => {
    const xml = fs.readFileSync(path.join(fixtures, 'maven', 'recovered.xml'), 'utf8');
    const result = await parseXml(xml.replaceAll('flakyFailure', kind));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-junit-command-error-'));
    directories.push(dir);
    const logPath = path.join(dir, 'run.log');
    const marker = 'command error: fixture report upload failed';
    fs.writeFileSync(logPath, `${marker}\n`);

    const failed = finalizeResult(result, 1, logPath, '/fixture');
    expect(failed.status).toBe('error');
    expect(failed.rawTail).toContain(marker);
    const text = formatResult(failed);
    expect(text).toContain('exit: 1\n');
    expect(text).toContain(`log: ${logPath}`);
    expect(text).toContain(`[${kind}]`);
    expect(text).toContain('retry evidence ==> expected: <1> but was: <0>');
    expect(text).toContain(marker);

    const passed = finalizeResult(result, 0, logPath, '/fixture');
    expect(passed.status).toBe('pass');
    expect(passed.rawTail).toBeUndefined();
    expect(formatResult(passed)).toContain(`[${kind}]`);
    expect(formatResult(passed)).not.toContain(marker);
    expect(formatResult(passed)).not.toContain(`log: ${logPath}`);
  },
);

it('keeps final Surefire failure diagnostics sufficient without a log tail', async () => {
  const result = await parser.parse(context(path.join(fixtures, 'maven', 'report.xml')));
  const marker = 'fixture console output already covered by final failures';
  const text = formatResult({ ...result, exitCode: 1, rawTail: marker });
  expect(result.status).toBe('fail');
  expect(text).toContain('[failure]');
  expect(text).toContain('[error]');
  expect(text).toContain('[flakyFailure]');
  expect(text).not.toContain(marker);
});

it('retains distinct problems, full changed values, literal entities and explicit identities exactly', async () => {
  const details =
    'first.py:4: caller\nservice.py:8: AssertionError\nExpected: {"a": [1, 2], "b": null}\nActual: {"a": [3, 4], "b": "🧪"}\n&#x1F9EA;';
  const result =
    await parseXml(`<testsuites name="pytest tests"><testsuite tests="1" failures="1" errors="1">
    <testcase id="explicit [id]::x,y" name="test[x,y [z]]" classname="ambiguous.module" file="tests/call.py">
      <failure message="test[x,y [z]] &amp;#x1F9EA; &#x1F9EA;" type="AssertionError"><![CDATA[${details}]]></failure>
      <error message="teardown" type="RuntimeError">other.py:9: RuntimeError</error>
      <failure message="second failure"/>
    </testcase></testsuite></testsuites>`);
  const shared = {
    id: 'tests/call.py:test[x,y [z]]',
    file: 'tests/call.py',
    testName: 'test[x,y [z]]',
    className: 'ambiguous.module',
    testId: 'explicit [id]::x,y',
  };
  expect(result).toEqual({
    tool: 'junit',
    status: 'fail',
    summary: 'reported: 1 tests, 1 failures, 1 errors, 0 skipped',
    logPath: '/run.log',
    failures: [
      {
        ...shared,
        problemKind: 'failure',
        rule: 'AssertionError',
        message: 'test[x,y [z]] &#x1F9EA; 🧪',
        details,
        origin: { file: 'service.py', line: 8 },
      },
      {
        ...shared,
        problemKind: 'error',
        rule: 'RuntimeError',
        message: 'teardown',
        details: 'other.py:9: RuntimeError',
        origin: { file: 'other.py', line: 9 },
      },
      { ...shared, problemKind: 'failure', message: 'second failure' },
    ],
  });
  expect(formatResult({ ...result, exitCode: 1 })).toContain('test id: "explicit [id]::x,y"');
});

it.each([
  ['JavaScript', 'at run (/fixture/a/shared.test.js:8:13)', 'a/shared.test.js', 8, 13],
  ['.NET', 'at Test.Run() in /fixture/a path/shared.cs:line 8', 'a path/shared.cs', 8, undefined],
  [
    'Java',
    'at app.Service.run(Service.java:8)\nat app.Test.test(Test.java:9)',
    'Service.java',
    8,
    undefined,
  ],
] as const)(
  'does not collapse %s origin paths or combine an origin line with a test file',
  async (_producer, details, file, line, column) => {
    const result = await parseXml(
      `<testsuite><testcase name="case" classname="unknown.Class" file="tests/call.file"><error><![CDATA[${details}]]></error></testcase></testsuite>`,
    );
    expect(result.failures).toEqual([
      {
        id: 'tests/call.file:case',
        file: 'tests/call.file',
        testName: 'case',
        className: 'unknown.Class',
        problemKind: 'error',
        message: details.split('\n')[0],
        details,
        origin: { file, line, ...(column === undefined ? {} : { column }) },
      },
    ]);
  },
);

it('retains significant whitespace in supplied identities, messages and diagnostic bodies', async () => {
  const result = await parseXml(
    '<testsuite><testcase id=" id " name=" name " classname=" class "><failure message=" message "><![CDATA[\n  first line\n    continuation\n]]></failure></testcase></testsuite>',
  );
  expect(result.failures).toEqual([
    {
      id: 'name',
      testId: ' id ',
      testName: ' name ',
      className: ' class ',
      problemKind: 'failure',
      message: ' message ',
      details: '\n  first line\n    continuation\n',
    },
  ]);
});

it.each([
  ['flakyError', 'test error'],
  ['flakyFailure', 'test failed'],
])('keeps an empty %s as historical evidence, not a final failed test', async (kind, message) => {
  const result = await parseXml(
    `<testsuite><testcase name="recovered"><${kind}/></testcase></testsuite>`,
  );
  expect(result).toEqual({
    tool: 'junit',
    status: 'pass',
    summary: '1 passed',
    logPath: '/run.log',
    failures: [{ id: 'recovered', testName: 'recovered', problemKind: kind, message }],
  });
});

it.each(['skips', 'diagnostics', 'xunit2'])(
  'retains real pytest %s skip/xfail identities, reasons and native bodies separately from failures',
  async (name) => {
    const file = path.join(fixtures, 'pytest', `${name}.xml`);
    const result = await parser.parse(context(file));
    expect(result.skipped?.map(diagnosticFacts)).toEqual(reportedProblems(file, true));
    const xfailSite = name === 'diagnostics' ? { file: 'test_diagnostics.py', line: 32 } : {};
    expect(result.skipped).toEqual([
      {
        id: name === 'diagnostics' ? 'test_diagnostics.py:32:test_xfail' : 'test_xfail',
        ...xfailSite,
        testName: 'test_xfail',
        className: 'test_diagnostics',
        problemKind: 'xfail',
        rule: 'pytest.xfail',
        message: 'known failure',
      },
      {
        id: 'test_diagnostics.py:47:test_skip',
        file: 'test_diagnostics.py',
        line: 47,
        testName: 'test_skip',
        className: 'test_diagnostics',
        problemKind: 'skipped',
        rule: 'pytest.skip',
        message: 'skip evidence',
        details: '/fixture/test_diagnostics.py:47: skip evidence',
      },
    ]);
    expect(result.status).toBe(name === 'skips' ? 'pass' : 'fail');
    if (name === 'skips') {
      expect(result.failures).toEqual([]);
      expect(formatResult({ ...result, exitCode: 0 })).toBe(
        [
          '1 passed, 2 skipped',
          '  test: "test_xfail"',
          '  class: "test_diagnostics"',
          '    known failure  [pytest.xfail]  [xfail]',
          '  test: "test_skip"',
          '  class: "test_diagnostics"',
          '  test_diagnostics.py:47  skip evidence  [pytest.skip]  [skipped]',
          '    /fixture/test_diagnostics.py:47: skip evidence',
        ].join('\n'),
      );
    }
  },
);

it('preserves skipped message/body whitespace and keeps skips alone successful', async () => {
  const details = '\n  native reason\n    continuation\n';
  const result = await parseXml(
    `<testsuite><testcase name=" skipped case "><skipped type="pytest.xfail" message=" reason "><![CDATA[${details}]]></skipped></testcase></testsuite>`,
  );
  expect(result).toEqual({
    tool: 'junit',
    status: 'pass',
    summary: '0 passed, 1 skipped',
    logPath: '/run.log',
    failures: [],
    skipped: [
      {
        id: 'skipped case',
        testName: ' skipped case ',
        problemKind: 'xfail',
        rule: 'pytest.xfail',
        message: ' reason ',
        details,
      },
    ],
  });
  expect(formatResult({ ...result, exitCode: 0 })).toBe(
    [
      '0 passed, 1 skipped',
      '  test: " skipped case "',
      '     reason   [pytest.xfail]  [xfail]',
      '    ',
      '      native reason',
      '        continuation',
      '    ',
    ].join('\n'),
  );
});

it.each([true, false])(
  'pairs a named pytest source block and its footer only for a recognized producer (pytest=%s)',
  async (pytest) => {
    const details =
      'def helper():\n> action()\nhelper.py:4: \n\ndef test_origin():\n> explode()\ncall site.py:25: \n\ndef explode():\n> raise RuntimeError()\nservice.py:2: RuntimeError';
    const testcase = `<testsuite><testcase name="test_origin[x,y [z]]" classname="${pytest ? 'ambiguous.py' : 'unknown.Class'}"><failure message="kept message"><![CDATA[${details}]]></failure></testcase></testsuite>`;
    const result = await parseXml(
      pytest ? `<testsuites name="pytest tests">${testcase}</testsuites>` : testcase,
    );
    const site = pytest ? { file: 'call site.py', line: 25 } : { file: 'helper.py', line: 4 };
    expect(result.failures).toEqual([
      {
        id: `${site.file}:${site.line}:test_origin[x,y [z]]`,
        ...site,
        testName: 'test_origin[x,y [z]]',
        className: pytest ? 'ambiguous.py' : 'unknown.Class',
        problemKind: 'failure',
        message: 'kept message',
        details,
        origin: pytest ? { file: 'service.py', line: 2 } : { file: 'helper.py', line: 4 },
      },
    ]);
  },
);

it('does not turn a pytest exception frame or path-like classname into an uncertain test location', async () => {
  const details = 'helper.py:4: caller\nservice.py:2: RuntimeError';
  const result = await parseXml(
    `<testsuites name="pytest tests"><testsuite><testcase name="test_origin" classname="ambiguous.py"><failure message="kept message"><![CDATA[${details}]]></failure></testcase></testsuite></testsuites>`,
  );
  expect(result.failures).toEqual([
    {
      id: 'test_origin',
      testName: 'test_origin',
      className: 'ambiguous.py',
      problemKind: 'failure',
      message: 'kept message',
      details,
      origin: { file: 'service.py', line: 2 },
    },
  ]);
});
