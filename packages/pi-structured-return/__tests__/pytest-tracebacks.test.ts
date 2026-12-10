import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import { expect, it } from 'vitest';
import { finalizeResult, formatResult } from '../extensions/structured-return/index';
import parser from '../extensions/structured-return/parsers/junit-xml';

function context(report: string) {
  return {
    command: 'pytest',
    argv: [],
    cwd: '/fixture',
    artifactPaths: [report],
    stdoutPath: '/missing',
    stderrPath: '/missing',
    logPath: '/run.log',
  };
}

it.each(['short', 'long'])(
  'recovers pytest --tb=%s locations without mistaking message lines for frames',
  async (mode) => {
    // Python 3.13.18, pytest 9.0.2, pytest -q --tb=<mode> --junitxml=report.xml.
    // Default xunit2. Removed timestamp/hostname and XML-escaped trailing spaces.
    const report = path.join(import.meta.dirname, 'fixtures/junit/pytest', `traceback-${mode}.xml`);
    const { testsuites } = new XMLParser({
      ignoreAttributes: false,
      trimValues: false,
      htmlEntities: true,
    }).parse(fs.readFileSync(report, 'utf8'));
    const parsed = await parser.parse(context(report));
    expect(parsed).toMatchObject({ status: 'fail', summary: '3 failed, 0 passed' });
    expect(parsed.failures).toHaveLength(3);
    for (const [index, line, origin] of [
      [0, 7, 5],
      [1, 10, 9],
      [2, 14, 9],
    ]) {
      const tc = testsuites.testsuite.testcase[index];
      expect(parsed.failures?.[index]).toEqual({
        id: `test_evidence.py:${line}:${tc['@_name']}`,
        file: 'test_evidence.py',
        line,
        origin: { file: 'helpers.py', line: origin },
        testName: tc['@_name'],
        className: tc['@_classname'],
        message: tc.failure['@_message'],
        details: tc.failure['#text'],
        problemKind: 'failure',
      });
    }
    const text = formatResult(
      finalizeResult({ ...parsed, reportPaths: [report] }, 1, '/run.log', '/fixture'),
    );
    expect(text).not.toContain('test id:');
    expect(text).toContain('exit: 1\n');
    expect(text).toContain(`report: ${JSON.stringify(report)}\nlog: /run.log`);
  },
);

it.each([
  {
    name: 'another function with frame-shaped source and exception text',
    body: 'helpers.py:9: in forge\n    fake.py:58: in test_case\nE   ValueError: real\nE   fake.py:58: in test_case',
    origin: { file: 'helpers.py', line: 9 },
  },
  {
    name: 'a named frame only in the earlier exception',
    body: 'test_case.py:14: in test_case\n    forge()\nE   ValueError: first\n\nDuring handling of the above exception, another exception occurred:\nhelpers.py:9: in forge\n    raise ValueError()\nE   ValueError: real',
    origin: { file: 'helpers.py', line: 9 },
  },
  {
    name: 'two plausible test call sites',
    body: 'test_case.py:14: in test_case\n    forge()\nwrapper.py:12: in test_case\n    forge()\nhelpers.py:9: in forge\n    raise ValueError()\nE   ValueError: real',
    origin: { file: 'helpers.py', line: 9 },
  },
  {
    name: 'only an indented frame-shaped line',
    body: '    fake.py:58: in test_case\nE   ValueError: real\nE   fake.py:58: payload',
    origin: undefined,
  },
  {
    name: 'a frame with no source or exception of its own',
    body: 'test_case.py:14: in test_case\n    forge()\nfake.py:58: in helper\nE   ValueError: real',
    origin: undefined,
  },
  {
    name: 'a bare location after the short exception',
    body: 'test_case.py:14: in test_case\n    forge()\nE   ValueError: real\nfake.py:58: payload',
    origin: undefined,
  },
])('does not invent a pytest test call for $name', async ({ body, origin }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-pytest-tracebacks-'));
  const report = path.join(dir, 'report.xml');
  try {
    fs.writeFileSync(
      report,
      `<testsuites name="pytest tests"><testsuite name="pytest">
      <testcase name="test_case"><failure message="ValueError: real"><![CDATA[${body}]]></failure></testcase>
    </testsuite></testsuites>`,
    );
    const result = await parser.parse(context(report));
    expect(result.failures).toEqual([
      {
        id: 'test_case',
        testName: 'test_case',
        problemKind: 'failure',
        message: 'ValueError: real',
        details: body,
        ...(origin ? { origin } : {}),
      },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
