import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RunContext } from '../../extensions/structured-return/types';
import { nativeParse } from '../native-parity-helper';

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-parser-compatibility-'));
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
  fs.writeFileSync(ctx.logPath, stdout + stderr);
  for (const [index, xml] of artifacts.entries()) {
    const artifact = path.join(directory, `${index}.xml`);
    fs.writeFileSync(artifact, xml);
    ctx.artifactPaths.push(artifact);
  }
  return ctx;
}

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, '../fixtures', name), 'utf8');

const junitFailure =
  '<testsuite tests="1" failures="1"><testcase name="broken"><failure message="ordinary failure"/></testcase></testsuite>';

describe('R031 JSON diagnostic compatibility', () => {
  it('retains a real Vitest failure with an unpaired surrogate, leaving the report bytes intact', async () => {
    // Captured Vitest 3.2.4 report, with only the stack and source path shortened.
    const report = fixture('vitest-surrogate.json');
    const ctx = context(report);
    const result = await nativeParse('vitest-json', ctx);
    expect(result).toMatchObject({ status: 'fail', summary: '1 failed, 0 passed' });
    expect(result.failures).toEqual([
      {
        id: 'surrogate in user error text',
        testId: 'surrogate in user error text',
        testName: 'surrogate in user error text',
        file: 'surrogate.test.js',
        origin: { file: 'surrogate.test.js', line: 1 },
        message: 'Error: \uFFFD\n    at /project/surrogate.test.js:1:52',
        details: 'Error: \uFFFD\n    at /project/surrogate.test.js:1:52',
      },
    ]);
    expect(fs.readFileSync(ctx.stdoutPath, 'utf8')).toBe(report);
  });

  it('retains Mocha assertion values and another ordinary failure', async () => {
    const ctx = context(
      JSON.stringify({
        stats: { failures: 2, passes: 0 },
        failures: [
          { fullTitle: 'surrogate assertion', err: { actual: '\ud800', expected: 'ok' } },
          { fullTitle: 'ordinary failure', err: { message: 'still broken' } },
        ],
      }),
    );
    const result = await nativeParse('mocha-json', ctx);
    expect(result).toMatchObject({ status: 'fail', summary: '2 failed, 0 passed' });
    expect(result.failures?.map(({ message }) => message)).toEqual([
      'test failed\nexpected "ok", got "\uFFFD"',
      'still broken',
    ]);
  });

  it('does not discard ESLint findings because unused source metadata contains a surrogate', async () => {
    const result = await nativeParse(
      'eslint-json',
      context(
        JSON.stringify([
          {
            filePath: '/project/source.js',
            source: '\udfff',
            messages: [
              {
                severity: 2,
                line: 1,
                column: 2,
                ruleId: 'no-undef',
                message: 'missing is not defined',
              },
            ],
          },
        ]),
      ),
    );
    expect(result.status).toBe('fail');
    expect(result.failures).toHaveLength(1);
    expect(result.failures?.[0].message).toBe('missing is not defined');
  });

  it('does not silently drop mypy NDJSON diagnostics containing a surrogate', async () => {
    const stderr = [
      {
        file: 'source.py',
        line: 1,
        column: 1,
        severity: 'error',
        message: 'bad \ud800',
        code: 'misc',
      },
      {
        file: 'source.py',
        line: 2,
        column: 1,
        severity: 'error',
        message: 'ordinary error',
        code: 'misc',
      },
    ]
      .map((item) => JSON.stringify(item))
      .join('\n');
    const result = await nativeParse('mypy-json', context('', stderr));
    expect(result).toMatchObject({ status: 'fail', summary: '2 type errors' });
    expect(result.failures?.map(({ message }) => message)).toEqual([
      'bad \uFFFD',
      'ordinary error',
    ]);
  });
});

describe('R032 internal XML entity compatibility', () => {
  it.each([false, true])(
    'keeps both JUnit artifacts when the entity report comes first: %s',
    async (entityFirst) => {
      const withEntity =
        '<!DOCTYPE testsuite [<!ENTITY local "hello">]><testsuite tests="1"><testcase name="pass"/><system-out>&local;</system-out></testsuite>';
      const artifacts = entityFirst ? [withEntity, junitFailure] : [junitFailure, withEntity];
      const result = await nativeParse('junit-xml', context('', '', artifacts));
      expect(result).toMatchObject({ status: 'fail', summary: '1 failed, 1 passed' });
      expect(result.failures).toHaveLength(1);
      expect(result.failures?.[0].message).toBe('ordinary failure');
    },
  );

  it('decodes internal entities in failure text and attributes, not CDATA or comments', async () => {
    const xml = `<!DOCTYPE testsuite [<!-- <!ENTITY fake "wrong"> -->
      <!ENTITY local 'hello'>]><testsuite tests="1" failures="1">
      <testcase name="broken"><failure message="&local; &amp; &#x21;">&local;</failure></testcase>
      <system-out><![CDATA[&local;]]></system-out></testsuite>`;
    const result = await nativeParse('junit-xml', context('', '', [xml]));
    expect(result.status).toBe('fail');
    expect(result.failures?.[0].message).toBe('hello & !');
  });

  it('decodes Checkstyle attribute entities', async () => {
    const xml =
      '<!DOCTYPE checkstyle [<!ENTITY local "hello">]><checkstyle><file name="source.java"><error line="1" severity="error" message="&local;"/></file></checkstyle>';
    const result = await nativeParse('checkstyle-xml', context(xml));
    expect(result.status).toBe('fail');
    expect(result.failures?.[0].message).toBe('hello');
  });

  it('never reads external file entities', async () => {
    const secret = path.join(temporary, 'secret.txt');
    fs.writeFileSync(secret, 'EXTERNAL_SECRET_MUST_NOT_APPEAR');
    const xml = `<!DOCTYPE checkstyle [<!ENTITY external SYSTEM "file://${secret}">]><checkstyle><file name="source.java"><error severity="error" message="&external;"/></file></checkstyle>`;
    const result = await nativeParse('checkstyle-xml', context(xml));
    expect(result.status).toBe('error');
    expect(JSON.stringify(result)).not.toContain('EXTERNAL_SECRET_MUST_NOT_APPEAR');
  });

  it('ignores an external DTD without fetching it', async () => {
    const xml =
      '<!DOCTYPE testsuite SYSTEM "http://127.0.0.1:1/must-not-fetch"><testsuite tests="1"><testcase name="pass"/></testsuite>';
    expect(await nativeParse('junit-xml', context('', '', [xml]))).toMatchObject({
      status: 'pass',
      summary: '1 passed',
    });
  });
});

describe('R062 Cargo reporter summary counts', () => {
  it('does not count a saved passing summary printed by an actually failing Cargo test', async () => {
    const result = await nativeParse('cargo-test', context(fixture('cargo-saved-summary.txt')));
    expect(result).toMatchObject({ status: 'fail', summary: '1 failed, 0 passed' });
    expect(result.failures).toEqual([
      {
        id: 'src/lib.rs:4:saved_summary',
        testId: 'saved_summary',
        testName: 'saved_summary',
        file: 'src/lib.rs',
        line: 4,
        column: 2,
        message: 'boom\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace',
        details: 'test result: ok. 7 passed; 0 failed; 0 ignored;\n\nthread \'saved_summary\' (291551084) panicked at src/lib.rs:4:2:\nboom\nnote: run with `RUST_BACKTRACE=1` environment variable to display a backtrace',
      },
    ]);
  });

  it('sums real target summaries around captured saved summaries', async () => {
    const log =
      'test result: ok. 2 passed; 0 failed; 0 ignored;\n' +
      fixture('cargo-saved-summary.txt') +
      '\nrunning 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored;\n' +
      '\nrunning 3 tests\ntest result: ok. 3 passed; 0 failed; 0 ignored;\n';
    expect(await nativeParse('cargo-test', context(log))).toMatchObject({
      status: 'fail',
      summary: '1 failed, 5 passed',
    });
  });

  it('distinguishes a zero-test reporter summary from no reporter summary', async () => {
    expect(
      await nativeParse('cargo-test', context('test result: ok. 0 passed; 0 failed; 0 ignored;')),
    ).toMatchObject({ status: 'pass', summary: '0 passed' });
  });
});
