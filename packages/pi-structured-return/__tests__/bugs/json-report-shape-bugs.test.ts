import { describe, it } from 'vitest';
import audit from '../legacy-parsers/npm-audit-json';
import eslint from '../legacy-parsers/eslint-json';
import { verifySharedFormatBug } from './shared-format-fixture';

const cases = [
  {
    id: 'SR-014', parser: 'npm-audit-json', legacy: audit, fixed: true,
    title: 'surface npm audit error envelopes',
    input: JSON.stringify({ error: { code: 'ENOAUDIT', summary: 'Your configured registry does not support audit requests.', detail: '' } }),
    prior: { tool: 'npm audit', status: 'pass', summary: 'no vulnerabilities found', failures: [] },
    expectedAfterFix: { tool: 'npm audit', status: 'error', summary: 'npm audit error ENOAUDIT: Your configured registry does not support audit requests.', failures: [] },
  },
  {
    id: 'SR-015', parser: 'eslint-json', legacy: eslint, fixed: true,
    title: 'reject non-array ESLint reports',
    input: JSON.stringify({ error: 'runner could not start' }),
    prior: { tool: 'eslint', status: 'pass', summary: 'no lint errors', failures: [] },
    expectedAfterFix: { tool: 'eslint', status: 'error', summary: 'invalid eslint JSON report: expected an array', failures: [] },
  },
];

describe('JSON report-shape regressions with frozen legacy evidence', () => {
  for (const bug of cases) {
    it(`${bug.id}: ${bug.title}`, async () => {
      await verifySharedFormatBug(bug.parser, bug.legacy, bug.input, bug.prior,
        bug.fixed ? bug.expectedAfterFix : bug.prior);
    });
  }
});
