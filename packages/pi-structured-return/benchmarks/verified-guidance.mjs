// Run from a source checkout with installed workspace dependencies and a built helper.
// Usage: node packages/pi-structured-return/benchmarks/verified-guidance.mjs /absolute/new-results
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const pkg = fileURLToPath(new URL('../', import.meta.url));
assert.equal(process.argv.length, 3, 'supply exactly one new output directory');
const root = path.resolve(process.argv[2]);
// Exclusive creation refuses existing files/directories before any evidence is touched.
fs.mkdirSync(root);
console.error(`evidence: ${root}`);
const workspaceRequire = createRequire(path.join(pkg, 'package.json'));
const require = createRequire(fs.realpathSync(workspaceRequire.resolve('vitest/package.json')));
const { createServer } = await import(require.resolve('vite'));
const server = await createServer({
  root: pkg,
  configFile: false,
  server: { middlewareMode: true },
});
try {
  const {
    default: register,
    formatResult,
    finalizeResult,
  } = await server.ssrLoadModule('/extensions/structured-return/index.ts');
  const { nativeParse } = await server.ssrLoadModule('/__tests__/native-parity-helper.ts');
  let tool;
  register({
    registerTool(value) {
      tool = value;
    },
  });
  const measurements = [];
  for (const [name, fixture, command, parseAs, version] of [
    [
      'node-spec',
      'test-runners/node-test/test_math.mjs',
      'node --test --test-reporter=spec test_math.mjs',
      'node-test-text',
      execFileSync('node', ['--version'], { encoding: 'utf8' }).trim(),
    ],
    [
      'ruff-json',
      'linters/lint_check.py',
      'ruff check --isolated --output-format=json lint_check.py',
      'ruff-json',
      execFileSync('ruff', ['--version'], { encoding: 'utf8' }).trim(),
    ],
  ]) {
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd, { recursive: true });
    fs.copyFileSync(path.join(pkg, 'benchmarks', fixture), path.join(cwd, path.basename(fixture)));
    const args = { command, cwd, parseAs };
    fs.writeFileSync(path.join(cwd, 'invocation.json'), JSON.stringify(args, null, 2));
    // Each producer runs once. Save evidence before validating its outcome so an
    // unexpected exit/report leaves an inspectable capture, not published metrics.
    const result = await tool.execute(name, args, undefined, undefined, { cwd });
    const native = fs.readFileSync(result.details.logPath);
    const returned = result.content[0].text;
    fs.writeFileSync(path.join(cwd, 'native.txt'), native);
    fs.writeFileSync(path.join(cwd, 'returned.txt'), returned);
    fs.writeFileSync(path.join(cwd, 'result.json'), JSON.stringify(result, null, 2));
    assert.equal(result.details.exitCode, 1);
    assert.equal(result.details.cancelled, false);
    assert.equal(result.details.terminationSignal, null);
    assert.equal(result.details.parser, parseAs);
    if (name === 'node-spec') {
      assert.match(native.toString(), /ℹ tests 3\nℹ suites 1\nℹ pass 1\nℹ fail 2\n/);
      assert.match(returned, /\n2 failed, 1 passed\nexit: 1\n/);
      for (const identity of ['multiplies two numbers correctly', 'does not divide by zero']) {
        assert.ok(
          native.toString().includes(`✖ ${identity} (`),
          `missing native failure: ${identity}`,
        );
      }
      const failures = native
        .toString()
        .split('✖ failing tests:\n\n')[1]
        .trimEnd()
        .split(/\n\ntest at /);
      assert.equal(failures.length, 2);
      const bodies = failures.map((block) => block.slice(block.indexOf('  AssertionError')));
      assert.equal(
        returned,
        [
          `cwd: ${fs.realpathSync(cwd)}`,
          '2 failed, 1 passed',
          'exit: 1',
          '  test: "multiplies two numbers correctly"',
          '  test_math.mjs:9:3  message: detail lines 1-3  [ERR_ASSERTION]',
          '    origin: test_math.mjs:10',
          '  details:',
          ...bodies[0].split('\n').map((line) => `    ${line}`),
          '  test: "does not divide by zero"',
          '  test_math.mjs:13:3  message: detail lines 1-3  [ERR_ASSERTION]',
          '    origin: test_math.mjs:15',
          '  details:',
          ...bodies[1].split('\n').map((line) => `    ${line}`),
          `log: ${result.details.logPath}`,
        ].join('\n'),
      );
    } else {
      const findings = JSON.parse(native);
      assert.equal(findings.length, 1);
      assert.equal(findings[0].code, 'F841');
      assert.deepEqual(findings[0].location, { row: 2, column: 5 });
      assert.equal(findings[0].fix.applicability, 'unsafe');
      assert.deepEqual(findings[0].fix.edits, [
        {
          content: '',
          location: { row: 2, column: 1 },
          end_location: { row: 3, column: 1 },
        },
      ]);
      assert.match(returned, /\n1 lint errors\nexit: 1\n/);
      assert.ok(returned.includes(`  lint_check.py:2:5  ${findings[0].message}  [F841]\n`));
      const displayed = JSON.parse(
        returned.slice(returned.indexOf('    {'), returned.lastIndexOf('\nlog:')),
      );
      assert.deepEqual(displayed.fix, findings[0].fix);
      assert.deepEqual(displayed.end_location, findings[0].end_location);
    }
    measurements.push({
      name,
      version,
      command,
      cwd: fs.realpathSync(cwd),
      exit: result.details.exitCode,
      nativeBytes: native.length,
      returnedBytes: Buffer.byteLength(returned),
      logPath: result.details.logPath,
    });
  }
  // Controlled replays reproduce the corrected phase-4 measurements, not a live producer run.
  for (const [name, fixture, parseAs, exit, stderr] of [
    ['cargo-replay', 'cargo-test/native-1.88.0.txt', 'cargo-test', 101, false],
    ['unittest-replay', 'unittest/diagnostics.txt', 'unittest-text', 1, true],
  ]) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const native = fs.readFileSync(path.join(pkg, '__tests__/fixtures', fixture));
    const ctx = {
      command: '',
      argv: [],
      cwd: '/project',
      artifactPaths: [],
      stdoutPath: path.join(dir, 'stdout'),
      stderrPath: path.join(dir, 'stderr'),
      logPath: path.join(dir, 'native.txt'),
    };
    fs.writeFileSync(ctx.stdoutPath, stderr ? '' : native);
    fs.writeFileSync(ctx.stderrPath, stderr ? native : '');
    fs.writeFileSync(ctx.logPath, native);
    const parsed = await nativeParse(parseAs, ctx);
    const returned = formatResult(
      finalizeResult(parsed, exit, '/benchmark/combined.log', '/project'),
    );
    fs.writeFileSync(path.join(dir, 'returned.txt'), returned);
    fs.writeFileSync(path.join(dir, 'parsed.json'), JSON.stringify(parsed, null, 2));
    // Checked expectations include every identity, location, kind and complete body.
    assert.equal(
      returned,
      JSON.parse(
        fs.readFileSync(path.join(pkg, '__tests__/fixtures', `${fixture}.returned.json`), 'utf8'),
      ).join('\n'),
    );
    measurements.push({
      name,
      kind: 'saved fixture replay, not live execution',
      fixture,
      exit,
      nativeBytes: native.length,
      returnedBytes: Buffer.byteLength(returned),
    });
  }
  fs.writeFileSync(path.join(root, 'measurements.json'), JSON.stringify(measurements, null, 2));
  console.log(JSON.stringify(measurements, null, 2));
} finally {
  await server.close();
}
