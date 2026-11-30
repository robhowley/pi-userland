import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { finalizeResult as prior } from '../legacy-finalize';
import { finalizeResult } from '../../extensions/structured-return/index';

it('SR-016 does not report a failed command as passing when no diagnostic matched', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-finalize-bug-'));
  try {
    const log = path.join(dir, 'combined');
    fs.writeFileSync(log, "Error: Cannot find module '/project/missing-test.mjs'\n");
    const input = { tool: 'node:test', status: 'pass' as const, summary: 'tests completed', failures: [] };
    expect(prior(input, 1, log, '/project')).toMatchObject({ status: 'pass', summary: 'tests completed' });
    expect(finalizeResult(input, 1, log, '/project')).toMatchObject({ status: 'error', summary: 'command exited 1; parser reported no failures', rawTail: "Error: Cannot find module '/project/missing-test.mjs'\n" });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('SR-016 does not turn a parser error into success merely because the command exited zero', () => {
  const input = { tool: 'npm audit', status: 'error' as const, summary: 'registry unavailable', failures: [] };
  expect(prior(input, 0, '/missing/log', '/project').status).toBe('pass');
  expect(finalizeResult(input, 0, '/missing/log', '/project').status).toBe('error');
});
