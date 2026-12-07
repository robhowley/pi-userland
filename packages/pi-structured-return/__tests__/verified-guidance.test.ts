import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { nativeParse } from './native-parity-helper';
import { finalizeResult, formatResult } from '../extensions/structured-return/index';

const benchmark = fileURLToPath(new URL('../benchmarks/verified-guidance.mjs', import.meta.url));

it('requires exactly one new output directory and leaves existing evidence untouched', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-guidance-destination-'));
  try {
    const destination = path.join(parent, 'results');
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(destination, 'sentinel'), 'keep sentinel');
    fs.writeFileSync(path.join(destination, 'measurements.json'), 'keep measurements');
    fs.mkdirSync(path.join(destination, 'node-spec'));
    fs.writeFileSync(path.join(destination, 'node-spec/returned.txt'), 'keep result');
    for (const args of [[], [destination], [destination, 'extra']]) {
      const run = spawnSync(process.execPath, [benchmark, ...args], { encoding: 'utf8' });
      expect(run.status).toBe(1);
    }
    expect(fs.readdirSync(destination).sort()).toEqual([
      'measurements.json',
      'node-spec',
      'sentinel',
    ]);
    expect(fs.readFileSync(path.join(destination, 'sentinel'), 'utf8')).toBe('keep sentinel');
    expect(fs.readFileSync(path.join(destination, 'measurements.json'), 'utf8')).toBe(
      'keep measurements',
    );
    expect(fs.readFileSync(path.join(destination, 'node-spec/returned.txt'), 'utf8')).toBe(
      'keep result',
    );
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

it('saves evidence but refuses metrics for an unrelated producer exit 1', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-guidance-unexpected-'));
  try {
    const bin = path.join(parent, 'bin');
    const destination = path.join(parent, 'results');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'ruff'),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "ruff stub"; exit 0; fi\necho "unrelated failure"\nexit 1\n',
      { mode: 0o755 },
    );
    const run = spawnSync(process.execPath, [benchmark, destination], {
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    expect(run.error).toBeUndefined();
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`evidence: ${destination}`);
    expect(fs.existsSync(path.join(destination, 'measurements.json'))).toBe(false);
    const evidence = path.join(destination, 'ruff-json');
    expect(
      JSON.parse(fs.readFileSync(path.join(evidence, 'invocation.json'), 'utf8')).parseAs,
    ).toBe('ruff-json');
    expect(fs.readFileSync(path.join(evidence, 'native.txt'), 'utf8')).toBe('unrelated failure\n');
    const result = JSON.parse(fs.readFileSync(path.join(evidence, 'result.json'), 'utf8'));
    expect(result.details.exitCode).toBe(1);
    expect(result.details.parser).toBe('ruff-json');
    expect(fs.readFileSync(path.join(evidence, 'returned.txt'), 'utf8')).toBe(
      result.content[0].text,
    );
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
}, 20000);

it('retains the complete Ruff 0.15.6 diagnostic and unsafe edit in the published recipe', async () => {
  // Captured with --isolated --output-format=json against benchmarks/linters/lint_check.py.
  // Only the absolute filename is normalized in the fixture.
  const raw = fs.readFileSync(
    new URL('./fixtures/ruff/native-0.15.6.json', import.meta.url),
    'utf8',
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-guidance-'));
  try {
    const stdoutPath = path.join(dir, 'stdout');
    fs.writeFileSync(stdoutPath, raw);
    const parsed = await nativeParse('ruff-json', {
      command: 'ruff check --isolated --output-format=json lint_check.py',
      argv: [],
      cwd: '/project',
      artifactPaths: [],
      stdoutPath,
      stderrPath: path.join(dir, 'stderr'),
      logPath: path.join(dir, 'log'),
    });
    const details = JSON.stringify(
      {
        end_location: { column: 13, row: 2 },
        fix: {
          applicability: 'unsafe',
          edits: [
            { content: '', end_location: { column: 1, row: 3 }, location: { column: 1, row: 2 } },
          ],
          message: 'Remove assignment to unused variable `discount`',
        },
      },
      null,
      2,
    );
    expect(parsed).toEqual({
      tool: 'ruff',
      logPath: path.join(dir, 'log'),
      status: 'fail',
      summary: '1 lint errors',
      failures: [
        {
          id: 'lint_check.py:2:F841',
          file: 'lint_check.py',
          line: 2,
          column: 5,
          message: 'Local variable `discount` is assigned to but never used',
          rule: 'F841',
          details,
        },
      ],
    });
    expect(formatResult(finalizeResult(parsed, 1, '/benchmark/combined.log', '/project'))).toBe(
      [
        'cwd: /project',
        '1 lint errors',
        'exit: 1',
        '  lint_check.py:2:5  Local variable `discount` is assigned to but never used  [F841]',
        ...details.split('\n').map((line) => `    ${line}`),
        'log: /benchmark/combined.log',
      ].join('\n'),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
