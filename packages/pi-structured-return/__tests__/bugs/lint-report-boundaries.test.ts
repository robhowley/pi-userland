import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';
import structuredReturn, { expandArtifactPaths } from '../../extensions/structured-return';
import type { RunContext } from '../../extensions/structured-return/types';
import { nativeParse } from '../native-parity-helper';

vi.mock('../../extensions/structured-return/storage/session-stats', () => ({
  appendRun: vi.fn(),
  readLifetimeStats: vi.fn(),
  formatStatsBlock: vi.fn(),
}));

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-lint-boundaries-'));
afterAll(() => fs.rmSync(temporary, { recursive: true, force: true }));
function context(stdout = '', stderr = '', artifacts: string[] = []): RunContext {
  const directory = fs.mkdtempSync(path.join(temporary, 'case-'));
  const ctx: RunContext = {
    command: 'fixture',
    argv: [],
    cwd: '/project',
    artifactPaths: [],
    stdoutPath: path.join(directory, 'stdout'),
    stderrPath: path.join(directory, 'stderr'),
    logPath: path.join(directory, 'combined'),
  };
  fs.writeFileSync(ctx.stdoutPath, stdout);
  fs.writeFileSync(ctx.stderrPath, stderr);
  fs.writeFileSync(ctx.logPath, stdout + '\n' + stderr);
  for (const [index, xml] of artifacts.entries()) {
    const artifact = path.join(directory, `${index}.xml`);
    fs.writeFileSync(artifact, xml);
    ctx.artifactPaths.push(artifact);
  }
  return ctx;
}
const checkstyle =
  '<checkstyle><file name="A.java"><error line="7" severity="error" message="Avoid star imports"/></file></checkstyle>';
const junit =
  '<testsuite tests="1" failures="1"><testcase name="broken"><failure message="bad"/></testcase></testsuite>';

// The acceptance change is limited to invalid reports, not a new XML schema,
// entity policy, or JUnit counter policy.
describe('R033 XML completeness and R099-R100 Checkstyle artifacts', () => {
  it.each([
    '<checkstyle><file name="A.java">',
    '<checkstyle><file name="A.java"></checkstyle></file>',
    '<checkstyle><file name="A.java"',
  ])('does not declare incomplete or mismatched Checkstyle clean: %s', async (xml) => {
    expect(await nativeParse('checkstyle-xml', context(xml))).toMatchObject({ status: 'error' });
  });

  it.each([
    '<testsuite tests="1"><testcase name="pass"/>',
    '<testsuite tests="1"><testcase name="pass"/></testsuites>',
  ])('does not declare incomplete or mismatched JUnit clean: %s', async (xml) => {
    await expect(nativeParse('junit-xml', context('', '', [xml]))).rejects.toThrow();
  });

  it.each(['missing', 'blank', 'wrong-root'])('R099 rejects a %s report', async (kind) => {
    const ctx = context('', '', kind === 'wrong-root' ? [junit] : ['']);
    if (kind === 'missing') fs.unlinkSync(ctx.artifactPaths[0]);
    expect(await nativeParse('checkstyle-xml', ctx)).toMatchObject({ status: 'error' });
  });

  it('accepts a complete empty Checkstyle report', async () => {
    expect(await nativeParse('checkstyle-xml', context('<checkstyle/>'))).toMatchObject({
      status: 'pass',
      summary: 'no lint errors',
      failures: [],
    });
  });

  it.each(['<checkstyle><file', '<checkstyle><file name="B.java">', '', '<testsuite/>'])(
    'R100 keeps earlier findings and continues after a broken artifact: %s',
    async (broken) => {
      const ctx = context('', '', [checkstyle, broken, checkstyle.replaceAll('A.java', 'B.java')]);
      const result = await nativeParse('checkstyle-xml', ctx);
      expect(result.status).toBe('error');
      expect(result.failures?.map(({ file, message }) => ({ file, message }))).toEqual([
        { file: 'A.java', message: 'Avoid star imports' },
        { file: 'B.java', message: 'Avoid star imports' },
      ]);
    },
  );
});

describe('R034 overlapping artifact patterns', () => {
  it.each(['junit-xml', 'checkstyle-xml'])(
    'aggregates %s reports once, in first-seen order',
    async (parser) => {
      const xml = parser === 'junit-xml' ? junit : checkstyle;
      const ctx = context('', '', [xml, xml]);
      const directory = path.dirname(ctx.stdoutPath);
      const expanded = expandArtifactPaths(
        ['1.xml', '*.xml', path.join(directory, '0.xml'), 'missing-*.xml', 'missing-*.xml'],
        directory,
      );
      expect(expanded).toEqual([
        path.join(directory, '1.xml'),
        path.join(directory, '0.xml'),
        path.join(directory, 'missing-*.xml'),
      ]);
      ctx.artifactPaths = expanded.slice(0, 2);
      const result = await nativeParse(parser, ctx);
      expect(result.failures).toHaveLength(2);
      if (parser === 'junit-xml') expect(result.summary).toBe('2 failed, 0 passed');
    },
  );
});

const lineCases = [
  { parser: 'clang-text', stderr: 'a.c:1:1: error: bad\n1 error generated.\n' },
  { parser: 'javac-text', stderr: 'A.java:1: error: bad\n1 error\n' },
  { parser: 'swiftc-text', stderr: 'a.swift:1:1: error: bad\nfooter\n' },
  {
    parser: 'minitest-text',
    stdout:
      'Run options: --seed 1\n\n  1) Failure:\nfails [test_a.rb:4]:\nExpected: 1\n  Actual: 2\n\n1 runs, 1 assertions, 1 failures, 0 errors, 0 skips\n',
  },
  {
    parser: 'ava-text',
    stdout:
      "  ✘ [fail]: fails Error thrown in test\n  ─\n\n  fails\n\n  Error thrown in test:\n    message: 'bad',\n    at Context.<anonymous> (/project/foo.mjs:5:3)\n  ─\n  1 test failed\n",
  },
  { parser: 'black-text', stderr: 'would reformat bad.py\nOh no!\n' },
  {
    parser: 'prettier-text',
    stderr:
      '[warn] bad.js\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.\n',
  },
  {
    parser: 'jsonlint-text',
    stderr: "Error: Parse error on line 2:\n{bad\nExpecting 'STRING', got 'undefined'\n",
  },
  {
    parser: 'tidy-text',
    stderr: 'line 1 column 1 - Error: bad\n0 warnings, 1 error were found!\n',
  },
];
describe('R035 diagnostic line endings', () => {
  it.each(lineCases)(
    '$parser retains the LF findings, summary and status under CRLF',
    async ({ parser, stdout = '', stderr = '' }) => {
      const lf = await nativeParse(parser, context(stdout, stderr));
      const crlf = await nativeParse(
        parser,
        context(stdout.replaceAll('\n', '\r\n'), stderr.replaceAll('\n', '\r\n')),
      );
      expect(lf.failures).toHaveLength(1);
      expect({ ...crlf, logPath: '' }).toEqual({ ...lf, logPath: '' });
    },
  );
});

describe('R036 stream boundaries', () => {
  it('does not prepend stdout chatter to a .NET diagnostic path', async () => {
    const result = await nativeParse(
      'dotnet-build-text',
      context('Restoring...', '/project/A.cs(1,1): error CS1000: bad'),
    );
    expect(result.failures).toEqual([
      { id: 'A.cs:1:CS1000', file: 'A.cs', line: 1, rule: 'CS1000', message: 'bad' },
    ]);
  });
  it('retains Node test failure counts when stdout has no final newline', async () => {
    const result = await nativeParse(
      'node-test-text',
      context('user progress...', 'ℹ pass 2\nℹ fail 1\n'),
    );
    expect(result).toMatchObject({ status: 'fail', summary: '1 failed, 2 passed' });
  });
});

const banditError = { filename: './bad.py', reason: 'syntax error while parsing AST from file' };
describe('R102 Bandit scan errors', () => {
  it.each(['syntax error while parsing AST from file', 'No such file or directory'])(
    'retains %s with empty security results',
    async (reason) => {
      const result = await nativeParse(
        'bandit-json',
        context(JSON.stringify({ errors: [{ ...banditError, reason }], results: [] })),
      );
      expect(result).toMatchObject({ status: 'error', summary: '1 scan error' });
      expect(result.failures?.[0]).toMatchObject({ file: 'bad.py', message: reason });
    },
  );
  it('keeps security findings alongside scan errors', async () => {
    const result = await nativeParse(
      'bandit-json',
      context(
        JSON.stringify({
          errors: [banditError],
          results: [
            {
              filename: './unsafe.py',
              line_number: 2,
              test_id: 'B101',
              test_name: 'assert_used',
              issue_text: 'Use of assert detected.',
              issue_severity: 'LOW',
            },
          ],
        }),
      ),
    );
    expect(result).toMatchObject({ status: 'error', summary: '1 issue (1 low); 1 scan error' });
    expect(result.failures?.map(({ file }) => file)).toEqual(['unsafe.py', 'bad.py']);
  });
  it('never formats an exit-zero stock Bandit scan error as clean', async () => {
    const cwd = path.dirname(context().stdoutPath);
    let execute!: (
      id: string,
      args: object,
      signal: undefined,
      update: undefined,
      ctx: ExtensionContext,
    ) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }>;
    structuredReturn({
      registerCommand() {},
      registerTool(value: { execute: typeof execute }) {
        execute = value.execute;
      },
    } as unknown as ExtensionAPI);
    const report = JSON.stringify({ errors: [banditError], results: [] });
    fs.writeFileSync(path.join(cwd, 'report.json'), report);
    const result = await execute(
      'bandit',
      { command: 'cat report.json', parseAs: 'bandit-json' },
      undefined,
      undefined,
      { cwd, sessionManager: {} } as ExtensionContext,
    );
    expect(result.details.exitCode).toBe(0);
    expect(result.content[0].text).toContain('1 scan error');
    expect(result.content[0].text).toContain(banditError.reason);
    expect(result.content[0].text).not.toContain('no security issues');
  });
});

describe('R104 HTMLHint independent streams', () => {
  it.each([false, true])(
    'keeps JSON on stderr: %s despite other-stream chatter',
    async (onStderr) => {
      const json = JSON.stringify([
        {
          file: '/project/a.html',
          messages: [{ line: 1, message: 'bad tag', rule: { id: 'tag-pair' } }],
        },
      ]);
      const result = await nativeParse(
        'htmlhint-json',
        context(
          onStderr ? 'wrapper: lint started' : json,
          onStderr ? json : 'wrapper: lint started',
        ),
      );
      expect(result).toMatchObject({ status: 'fail', summary: '1 lint error' });
      expect(result.failures?.[0]).toMatchObject({
        file: 'a.html',
        line: 1,
        message: 'bad tag',
        rule: 'tag-pair',
      });
    },
  );
});

describe('R105 multi-file Tidy reports', () => {
  it.each(['classic', 'modern'])(
    'attributes each %s diagnostic and counts observed errors, not cumulative summaries',
    async (format) => {
      const summary = (warnings: number) =>
        format === 'classic'
          ? `${warnings} warnings, 1 error were found!`
          : `Tidy found ${warnings} warnings and 1 error!`;
      const stderr = [
        'line 1 column 1 - Warning: missing <!DOCTYPE> declaration',
        'line 1 column 18 - Error: <broken> is not recognized!',
        'line 1 column 18 - Warning: discarding unexpected <broken>',
        'line 1 column 35 - Warning: discarding unexpected </broken>',
        "line 1 column 9 - Warning: inserting missing 'title' element",
        'Info: Document content looks like HTML 3.2',
        summary(4),
        '',
        'This document has errors that must be fixed before using HTML Tidy.',
        '',
        'line 1 column 1 - Warning: missing <!DOCTYPE> declaration',
        "line 1 column 9 - Warning: inserting missing 'title' element",
        'Info: Document content looks like HTML 3.2',
        summary(2),
        '',
      ].join('\n');
      const ctx = context('', stderr);
      ctx.argv = ['tidy', '-errors', 'a.html', 'b.html'];
      const result = await nativeParse('tidy-text', ctx);
      expect(result).toMatchObject({ status: 'fail', summary: '1 error, 6 warnings' });
      expect(result.failures?.map(({ file }) => file)).toEqual([
        'a.html',
        'a.html',
        'a.html',
        'a.html',
        'a.html',
        'b.html',
        'b.html',
      ]);
    },
  );
  it('advances past a clean file before the next file has diagnostics', async () => {
    const ctx = context(
      '',
      'No warnings or errors were found.\nline 2 column 1 - Warning: missing title\n1 warning, 0 errors were found!\n',
    );
    ctx.argv = ['tidy', '-errors', 'clean.html', 'warning.html'];
    const result = await nativeParse('tidy-text', ctx);
    expect(result).toMatchObject({ status: 'pass', summary: '1 warning' });
    expect(result.failures?.[0].file).toBe('warning.html');
  });
  it('preserves a single-file explicit zero summary and warning-only success', async () => {
    const ctx = context(
      '',
      'line 1 column 1 - Error: suppressed\n0 warnings, 0 errors were found!\n',
    );
    ctx.argv = ['tidy', '-errors', 'a.html'];
    expect(await nativeParse('tidy-text', ctx)).toMatchObject({
      status: 'pass',
      summary: 'no issues found',
    });
  });
});

describe('R106-R107 formatter details', () => {
  it('retains Prettier filenames beginning with footer prefixes', async () => {
    const ctx = context(
      '',
      '[warn] Run Prettier.md\n[warn] Code style issues.md\n[warn] Code style issues found in 2 files. Run Prettier with --write to fix.\n',
    );
    const result = await nativeParse('prettier-text', ctx);
    expect(result).toMatchObject({ status: 'fail', summary: '2 files have formatting issues' });
    expect(result.failures?.map(({ file }) => file)).toEqual([
      'Run Prettier.md',
      'Code style issues.md',
    ]);
  });
  it('keeps Black 24 parse errors distinct from reformatting, including colons in filenames', async () => {
    const ctx = context(
      '',
      'error: cannot format bad.py: Cannot parse: 1:11: def broken(:\nerror: cannot format a: b.py: Cannot parse: 1:11: def broken(:\n\nOh no! 💥 💔 💥\n2 files would fail to reformat.\n',
    );
    const result = await nativeParse('black-text', ctx);
    expect(result).toMatchObject({ status: 'fail', summary: '2 files failed to format' });
    expect(result.failures?.map(({ file, message }) => ({ file, message }))).toEqual([
      { file: 'bad.py', message: 'Cannot parse: 1:11: def broken(:' },
      { file: 'a: b.py', message: 'Cannot parse: 1:11: def broken(:' },
    ]);
  });
  it('counts mixed Black reformats and parse failures separately', async () => {
    const result = await nativeParse(
      'black-text',
      context(
        '',
        'would reformat good.py\nerror: cannot format bad.py: Cannot parse: 1:0: bad\nfooter\n',
      ),
    );
    expect(result.summary).toBe('1 file would be reformatted, 1 file failed to format');
    expect(result.failures).toHaveLength(2);
  });
});
