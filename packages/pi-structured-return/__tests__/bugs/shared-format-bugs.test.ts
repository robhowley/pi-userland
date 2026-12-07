import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import junit from '../legacy-parsers/junit-xml';
import { nativeParse } from '../native-parity-helper';

const cases = [
  {
    id: 'SR-008',
    fixed: true,
    title: 'empty JUnit failure elements disappear from failure details',
    xml: '<testsuite tests="1" failures="1"><testcase name="test_empty"><failure/></testcase></testsuite>',
    prior: {
      tool: 'junit', status: 'fail', summary: '1 failed, 0 passed', failures: [],
    },
    // After the individually documented fix, keep the failing testcase even
    // though its failure element carries neither attributes nor body text.
    expectedAfterFix: {
      tool: 'junit', status: 'fail', summary: '1 failed, 0 passed',
      failures: [{ id: 'test_empty', testName: 'test_empty', problemKind: 'failure', message: 'test failed' }],
    },
  },
  {
    id: 'SR-009',
    fixed: true,
    title: 'qualified JUnit Java class names fail to select their matching stack frame',
    xml: `<testsuite tests="1" failures="1"><testcase name="test_total" classname="com.example.CheckoutTest"><failure message="wrong total">java.lang.AssertionError: wrong total
at com.example.CheckoutAssertions.check(CheckoutAssertions.java:8)
at com.example.CheckoutTest.test_total(CheckoutTest.java:42)
</failure></testcase></testsuite>`,
    prior: {
      tool: 'junit', status: 'fail', summary: '1 failed, 0 passed',
      failures: [{ id: 'CheckoutAssertions.java:8:test_total', file: 'CheckoutAssertions.java', line: 8, message: 'wrong total' }],
    },
    // Preserve the explicitly named test frame and the throwing helper frame.
    expectedAfterFix: {
      tool: 'junit', status: 'fail', summary: '1 failed, 0 passed',
      failures: [{ id: 'CheckoutTest.java:42:test_total', file: 'CheckoutTest.java', line: 42,
        testName: 'test_total', className: 'com.example.CheckoutTest', problemKind: 'failure',
        message: 'wrong total', origin: { file: 'CheckoutAssertions.java', line: 8 },
        details: 'java.lang.AssertionError: wrong total\nat com.example.CheckoutAssertions.check(CheckoutAssertions.java:8)\nat com.example.CheckoutTest.test_total(CheckoutTest.java:42)\n' }],
    },
  },
];

describe('shared-format regressions with frozen legacy evidence', () => {
  for (const bug of cases) {
    it(`${bug.id}: ${bug.title}`, async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-shared-bug-'));
      try {
        const stdoutPath = path.join(directory, 'stdout.xml');
        const logPath = path.join(directory, 'combined.log');
        fs.writeFileSync(stdoutPath, bug.xml);
        const context = {
          command: 'pytest --junitxml=stdout.xml', argv: [], cwd: '/project',
          artifactPaths: [stdoutPath], stdoutPath,
          stderrPath: path.join(directory, 'stderr.log'), logPath,
        };
        const expected = { ...bug.prior, logPath };
        expect(JSON.parse(JSON.stringify(await junit.parse(context)))).toEqual(expected);
        expect(await nativeParse('junit-xml', context)).toEqual({
          ...(bug.fixed ? bug.expectedAfterFix : bug.prior), logPath,
        });
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});
