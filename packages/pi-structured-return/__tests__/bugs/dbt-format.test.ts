import { expect, it } from 'vitest';
import { formatResult as prior } from '../legacy-format';
import { formatResult } from '../../extensions/structured-return/index';

for (const status of ['pass', 'fail'] as const) {
  it(`SR-017 renders compiled DBT SQL alongside ${status} diagnostics`, () => {
    const input = { tool: 'dbt', status, exitCode: status === 'pass' ? 0 : 1, summary: 'compiled 1 model', rawTail: 'select 1 as id',
      failures: status === 'pass' ? [] : [{ id: 'bad.sql', message: 'bad model' }] };
    expect(prior(input)).not.toContain('select 1 as id');
    expect(formatResult(input)).toContain('select 1 as id');
    if (status === 'fail') expect(formatResult(input)).toContain('bad model');
  });
}
