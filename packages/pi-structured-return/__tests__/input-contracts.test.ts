import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ParserModule, RunContext } from '../extensions/structured-return/types';
import { nativeParse } from './native-parity-helper';

const legacyModules = import.meta.glob<{ default?: ParserModule }>('./legacy-parsers/*.ts', { eager: true });
const parsers = Object.values(legacyModules)
  .flatMap((module) => module.default ? [module.default] : [])
  .sort((a, b) => a.id.localeCompare(b.id));
const byId = new Map(parsers.map((parser) => [parser.id, parser]));
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function context(logs?: { stdout?: string; stderr?: string }): RunContext {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-input-contract-'));
  directories.push(directory);
  const stdoutPath = path.join(directory, 'stdout.log');
  const stderrPath = path.join(directory, 'stderr.log');
  const logPath = path.join(directory, 'combined.log');
  if (logs) {
    const stdout = logs.stdout ?? '';
    const stderr = logs.stderr ?? '';
    fs.writeFileSync(stdoutPath, stdout);
    fs.writeFileSync(stderrPath, stderr);
    fs.writeFileSync(logPath, [stdout, stderr].filter(Boolean).join('\n'));
  }
  return {
    command: 'input-contract', argv: ['input-contract'], cwd: '/project',
    artifactPaths: [], stdoutPath, stderrPath, logPath,
  };
}

function normalize(value: unknown): unknown {
  // Native JSON and the tool response both omit JavaScript undefined properties.
  return JSON.parse(JSON.stringify(value));
}

async function expectParity(parser: ParserModule, ctx: RunContext, legacyCtx = ctx): Promise<void> {
  const [legacy, native] = await Promise.allSettled([
    parser.parse(legacyCtx), nativeParse(parser.id, ctx),
  ]);
  if (legacy.status !== native.status) {
    const describe = (outcome: PromiseSettledResult<unknown>) => outcome.status === 'rejected'
      ? `rejected: ${String(outcome.reason)}`
      : `returned: ${JSON.stringify(normalize(outcome.value))}`;
    throw new Error(`${parser.id} input contract mismatch\nLegacy ${describe(legacy)}\nNative ${describe(native)}`);
  }
  // Error wording differs between Node and Rust. Rejecting on both sides is parity.
  if (legacy.status === 'fulfilled' && native.status === 'fulfilled') {
    const expected = normalize(legacy.value);
    const actual = normalize(native.value);
    expect(actual, `${parser.id} input contract mismatch\nLegacy: ${JSON.stringify(expected)}\nNative: ${JSON.stringify(actual)}`).toEqual(expected);
  }
}

describe('missing and empty input contracts for every built-in parser', () => {
  for (const parser of parsers) {
    if (parser.id === 'checkstyle-xml' || parser.id === 'junit-xml') {
      // Absent XML is not a valid clean report.
      it.each([undefined, {}])(`${parser.id}: missing or empty files (%j)`, async (logs) => {
        const parsed = await nativeParse(parser.id, context(logs));
        expect(parsed).toMatchObject({ status: 'error', failures: [] });
        expect(parsed.summary).toContain(logs ? 'empty report' : 'missing report');
      });
      continue;
    }
    if (parser.id === 'cargo-test') {
      it.each([undefined, {}])('cargo-test: missing or empty files (%j)', async (logs) => {
        const ctx = context(logs);
        const parsed = await nativeParse(parser.id, ctx);
        expect(parsed).toEqual({
          tool: 'cargo', status: 'error', failures: [], logPath: ctx.logPath,
          summary: 'no test summary; inspect the log, or for ordinary test targets use `cargo test --no-run --message-format=json` with the same package/features/target selection',
        });
      });
      continue;
    }
    it(`${parser.id}: missing files`, async () => { await expectParity(parser, context()); });
    it(`${parser.id}: empty files`, async () => { await expectParity(parser, context({})); });
  }
});

type JsonFixture = { id: string; report: unknown; channel?: 'stdout' | 'stderr' };
const jsonFixtures: JsonFixture[] = [
  { id: 'bandit-json', report: { results: [], errors: [], metrics: {} } },
  {
    id: 'cargo-build', report: {
      reason: 'compiler-message',
      message: { message: 'input contract diagnostic', level: 'error', code: null, spans: [] },
    },
  },
  {
    id: 'dbt-json', report: {
      data: { elapsed_time: 0 },
      info: { name: 'EndOfRunSummary', level: 'info', msg: 'PASS=0 WARN=0 ERROR=0 SKIP=0 TOTAL=0' },
    },
  },
  { id: 'eslint-json', report: [] },
  { id: 'go-test-json', report: { Action: 'pass', Package: 'fixture', Test: 'TestInputContract', Elapsed: 0 } },
  { id: 'hadolint-json', report: [] },
  { id: 'htmlhint-json', report: [], channel: 'stderr' },
  { id: 'markdownlint-json', report: [] },
  { id: 'mocha-json', report: { stats: { passes: 0, failures: 0 }, failures: [] } },
  {
    id: 'mypy-json', channel: 'stderr', report: {
      file: 'src/types.py', line: 1, column: 1, message: 'Missing return statement',
      hint: null, code: 'return', severity: 'error',
    },
  },
  {
    id: 'npm-audit-json', report: {
      auditReportVersion: 2, vulnerabilities: {},
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 } },
    },
  },
  { id: 'pylint-json', report: [] },
  {
    id: 'pyright-json', report: {
      generalDiagnostics: [], summary: { errorCount: 0, warningCount: 0, informationCount: 0 },
    },
  },
  { id: 'rspec-json', report: { examples: [], summary: { example_count: 0, failure_count: 0, pending_count: 0 } } },
  { id: 'rubocop-json', report: { files: [], summary: { offense_count: 0 } } },
  { id: 'ruff-json', report: [] },
  { id: 'shellcheck-json', report: [] },
  { id: 'stylelint-json', report: [] },
  { id: 'vale-json', report: {} },
  { id: 'vitest-json', report: { numPassedTests: 0, numFailedTests: 0, testResults: [] } },
];

describe('valid JSON report encoding contracts', () => {
  for (const { id, report, channel = 'stdout' } of jsonFixtures) {
    const parser = byId.get(id)!;
    for (const prefix of ['', '\uFEFF']) {
      it(`${id}: ${prefix ? 'BOM-prefixed' : 'plain'} JSON report`, async () => {
        const plain = JSON.stringify(report) + '\n';
        const ctx = context({ [channel]: prefix + plain });
        if (id === 'cargo-build' || id === 'mypy-json') {
          // These lanes retain diagnostic facts that the frozen legacy parser loses.
          // Assert the same complete result for plain and BOM-prefixed input.
          const failure = id === 'cargo-build'
            ? { id: ':0', severity: 'error', message: 'input contract diagnostic' }
            : {
              id: 'src/types.py:1:1:return:0', file: 'src/types.py', line: 1, column: 2,
              severity: 'error', message: 'Missing return statement', rule: 'return',
            };
          expect(await nativeParse(id, ctx)).toEqual({
            tool: id === 'cargo-build' ? 'cargo' : 'mypy', status: 'fail',
            summary: id === 'cargo-build' ? '1 error' : '1 type errors',
            failures: [failure], logPath: ctx.logPath,
          });
        } else if (prefix && id === 'dbt-json') {
          // SR-018/SR-019 deliberately correct legacy first-record omissions.
          const legacyCtx = { ...context({ [channel]: plain }), logPath: ctx.logPath };
          await expectParity(parser, ctx, legacyCtx);
        } else {
          await expectParity(parser, ctx);
        }
      });
    }
  }
});
