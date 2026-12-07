import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { nativeParse } from './native-parity-helper';
import { nativeExecutable } from '../extensions/structured-return/native';
import { finalizeResult, formatResult } from '../extensions/structured-return/index';

const benchmark = fileURLToPath(new URL('../benchmarks/verified-guidance.mjs', import.meta.url));

function fixtureBin(parent: string) {
  const bin = path.join(parent, 'bin');
  fs.mkdirSync(bin);
  const findings = fs.readFileSync(
    new URL('./fixtures/ruff/native-0.15.6.json', import.meta.url),
    'utf8',
  );
  fs.writeFileSync(
    path.join(bin, 'ruff'),
    `#!${process.execPath}
if (process.argv[2] === '--version') console.log('ruff 0.15.6 fixture');
else {
  const findings = ${findings};
  for (const finding of findings) finding.filename = require('node:path').join(process.cwd(), 'lint_check.py');
  console.log(JSON.stringify(findings));
  process.exitCode = 1;
}
`,
    { mode: 0o755 },
  );
  return bin;
}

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

it.each([
  ['node-spec', 'node-test-text', 'body'],
  ['cargo-replay', 'cargo-test', 'failure'],
  ['cargo-replay', 'cargo-test', 'body'],
  ['unittest-replay', 'unittest-text', 'failure'],
  ['unittest-replay', 'unittest-text', 'body'],
])(
  'retains evidence but refuses metrics for %s with a missing %s %s',
  (name, parser, omission) => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-guidance-retention-'));
    try {
      const bin = fixtureBin(parent);
      // Delegate to the built helper, changing only a benign fixture's parsed result.
      const helper = path.join(parent, 'helper.cjs');
      fs.writeFileSync(
        helper,
        `#!${process.execPath}
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const child = spawn(${JSON.stringify(nativeExecutable())}, [], { stdio: ['pipe', 'pipe', 'pipe'] });
let request;
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!request) request = JSON.parse(line);
  child.stdin.write(line + '\\n');
}).on('close', () => child.stdin.end());
createInterface({ input: child.stdout }).on('line', (line) => {
  const message = JSON.parse(line);
  if (request?.parser === ${JSON.stringify(parser)} && message.result) {
    if (${JSON.stringify(omission)} === 'failure') message.result.failures.pop();
    else message.result.failures[0].details = message.result.failures[0].details.split('\\n')[0];
  }
  process.stdout.write(JSON.stringify(message) + '\\n');
});
child.stderr.pipe(process.stderr);
child.on('close', (code) => process.stdout.end(() => process.exit(code ?? 1)));
`,
        { mode: 0o755 },
      );
      const destination = path.join(parent, 'results');
      const run = spawnSync(process.execPath, [benchmark, destination], {
        encoding: 'utf8',
        timeout: 15000,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          STRUCTURED_RETURN_NATIVE: helper,
        },
      });
      fs.writeFileSync(path.join(parent, 'stdout.log'), run.stdout);
      fs.writeFileSync(path.join(parent, 'stderr.log'), run.stderr);
      expect(run.error).toBeUndefined();
      expect(run.status, run.stderr).toBe(1);
      expect(run.stderr).toContain('AssertionError');
      expect(fs.existsSync(path.join(destination, 'measurements.json'))).toBe(false);
      const evidence = path.join(destination, name);
      expect(fs.readFileSync(path.join(evidence, 'native.txt'), 'utf8').length).toBeGreaterThan(0);
      const returned = fs.readFileSync(path.join(evidence, 'returned.txt'), 'utf8');
      if (name === 'node-spec') {
        // Counts and identities still survive. Only the first diagnostic body is shortened.
        expect(returned).toContain('2 failed, 1 passed');
        expect(returned).toContain('test: "multiplies two numbers correctly"');
        expect(returned).toContain('test: "does not divide by zero"');
        const result = JSON.parse(fs.readFileSync(path.join(evidence, 'result.json'), 'utf8'));
        expect(returned).toBe(result.content[0].text);
      } else {
        const parsed = JSON.parse(fs.readFileSync(path.join(evidence, 'parsed.json'), 'utf8'));
        expect(parsed.summary).toBe(
          name === 'cargo-replay' ? '1 failed, 0 passed, 1 ignored' : '2 failed, 0 passed',
        );
        if (omission === 'failure')
          expect(parsed.failures).toHaveLength(name === 'cargo-replay' ? 0 : 1);
        else expect(parsed.failures[0].details.split('\n')).toHaveLength(1);
        expect(returned).toContain('log: /benchmark/combined.log');
      }
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  },
  20000,
);

it('publishes intact fixture measurements with the PATH-selected Node producer version', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-guidance-version-'));
  try {
    const bin = fixtureBin(parent);
    const version = 'v24.0.0-guidance-producer';
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(
      path.join(bin, 'node'),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo ${quote(version)}; exit 0; fi
exec ${quote(process.execPath)} "$@"
`,
      { mode: 0o755 },
    );
    const destination = path.join(parent, 'results');
    const run = spawnSync(process.execPath, [benchmark, destination], {
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    fs.writeFileSync(path.join(parent, 'stdout.log'), run.stdout);
    fs.writeFileSync(path.join(parent, 'stderr.log'), run.stderr);
    expect(run.error).toBeUndefined();
    expect(run.status, run.stderr).toBe(0);
    const measurements = JSON.parse(
      fs.readFileSync(path.join(destination, 'measurements.json'), 'utf8'),
    );
    expect(measurements.map((item: { name: string }) => item.name)).toEqual([
      'node-spec',
      'ruff-json',
      'cargo-replay',
      'unittest-replay',
    ]);
    expect(measurements[0]).toMatchObject({
      version,
      command: 'node --test --test-reporter=spec test_math.mjs',
      exit: 1,
    });
    expect(version).not.toBe(process.version);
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
