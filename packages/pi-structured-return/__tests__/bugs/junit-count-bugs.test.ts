import { describe, it } from 'vitest';
import legacy from '../legacy-parsers/junit-xml';
import { verifySharedFormatBug } from './shared-format-fixture';

const cases = [
  {
    id: 'SR-012', fixed: true,
    title: 'derive missing suite totals from testcase elements',
    input: '<testsuite><testcase name="failed"><failure message="boom"/></testcase></testsuite>',
    prior: { tool: 'junit', status: 'pass', summary: '0 passed', failures: [{ id: 'failed', message: 'boom' }] },
    expectedAfterFix: { tool: 'junit', status: 'fail', summary: '1 failed, 0 passed', failures: [{ id: 'failed', message: 'boom' }] },
  },
  {
    id: 'SR-012', fixed: true,
    title: 'honor top-level container totals when child suites omit theirs',
    input: '<testsuites tests="2" failures="1"><testsuite><testcase name="ok"/><testcase name="failed"><failure message="boom"/></testcase></testsuite></testsuites>',
    prior: { tool: 'junit', status: 'pass', summary: '0 passed', failures: [{ id: 'failed', message: 'boom' }] },
    expectedAfterFix: { tool: 'junit', status: 'fail', summary: '1 failed, 1 passed', failures: [{ id: 'failed', message: 'boom' }] },
  },
  {
    id: 'SR-012', fixed: true,
    title: 'count empty failure elements when aggregate attributes are absent',
    input: '<testsuite><testcase name="failed"><failure/></testcase></testsuite>',
    prior: { tool: 'junit', status: 'pass', summary: '0 passed', failures: [] },
    expectedAfterFix: { tool: 'junit', status: 'fail', summary: '1 failed, 0 passed', failures: [{ id: 'failed', message: 'test failed' }] },
  },
  {
    id: 'SR-012', fixed: true,
    title: 'retain container-only summary counts without testcase records',
    input: '<testsuites tests="2" failures="1"><testsuite/></testsuites>',
    prior: { tool: 'junit', status: 'pass', summary: '0 passed', failures: [] },
    expectedAfterFix: { tool: 'junit', status: 'fail', summary: '1 failed, 1 passed', failures: [] },
  },
  {
    id: 'SR-012', fixed: true,
    title: 'derive outer totals without counting nested aggregates twice',
    input: '<testsuite><testsuite tests="2" failures="1"><testsuite tests="2" failures="1"><testcase name="ok"/><testcase name="failed"><failure message="boom"/></testcase></testsuite></testsuite></testsuite>',
    prior: { tool: 'junit', status: 'pass', summary: '0 passed', failures: [{ id: 'failed', message: 'boom' }] },
    expectedAfterFix: { tool: 'junit', status: 'fail', summary: '1 failed, 1 passed', failures: [{ id: 'failed', message: 'boom' }] },
  },
  {
    id: 'SR-013', fixed: true,
    title: 'report skipped cases separately from passes',
    input: '<testsuite tests="3" failures="1" skipped="1"><testcase name="ok"/><testcase name="failed"><failure message="boom"/></testcase><testcase name="not_run"><skipped/></testcase></testsuite>',
    prior: { tool: 'junit', status: 'fail', summary: '1 failed, 2 passed', failures: [{ id: 'failed', message: 'boom' }] },
    expectedAfterFix: { tool: 'junit', status: 'fail', summary: '1 failed, 1 passed, 1 skipped', failures: [{ id: 'failed', message: 'boom' }] },
  },
  {
    id: 'SR-013', fixed: true,
    title: 'derive omitted skip totals from skipped testcase elements',
    input: '<testsuite tests="2"><testcase name="ok"/><testcase name="not_run"><skipped/></testcase></testsuite>',
    prior: { tool: 'junit', status: 'pass', summary: '2 passed', failures: [] },
    expectedAfterFix: { tool: 'junit', status: 'pass', summary: '1 passed, 1 skipped', failures: [] },
  },
  {
    id: 'SR-013', fixed: true,
    title: 'retain skip counts declared only on the container',
    input: '<testsuites tests="2" skipped="1"><testsuite><testcase name="ok"/><testcase name="not_run"><skipped/></testcase></testsuite></testsuites>',
    prior: { tool: 'junit', status: 'pass', summary: '0 passed', failures: [] },
    expectedAfterFix: { tool: 'junit', status: 'pass', summary: '1 passed, 1 skipped', failures: [] },
  },
  {
    id: 'SR-013', fixed: true,
    title: 'avoid subtracting nested declared skip totals twice',
    input: '<testsuite tests="2" skipped="1"><testsuite tests="2" skipped="1"><testcase name="ok"/><testcase name="not_run"><skipped/></testcase></testsuite></testsuite>',
    prior: { tool: 'junit', status: 'pass', summary: '2 passed', failures: [] },
    expectedAfterFix: { tool: 'junit', status: 'pass', summary: '1 passed, 1 skipped', failures: [] },
  },
];

describe('JUnit count regressions with frozen legacy evidence', () => {
  for (const bug of cases) {
    it(`${bug.id}: ${bug.title}`, async () => {
      const expected = bug.fixed ? bug.expectedAfterFix : bug.prior;
      await verifySharedFormatBug('junit-xml', legacy, bug.input, bug.prior, {
        ...expected,
        failures: expected.failures.map((failure) => ({
          ...failure, testName: failure.id, problemKind: 'failure',
        })),
        ...(bug.input.includes('<skipped') ? {
          skipped: [{ id: 'not_run', testName: 'not_run', problemKind: 'skipped', message: 'test skipped' }],
        } : {}),
      });
    });
  }
});
