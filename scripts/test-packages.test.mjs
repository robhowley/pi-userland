import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { URL } from 'node:url';

const runner = readFileSync(new URL('./test-packages.mjs', import.meta.url), 'utf8');
const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const supportedTest = 'vitest run __tests__';

function fixture(
  t,
  entries = {
    ordinary: {},
    native: { ci: { testJob: 'native-tests' } },
    future: { ci: { testJob: 'future-tests' } },
  },
) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'test-packages-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const addPackage = (directory, manifest) =>
    write(
      `packages/${directory}/package.json`,
      JSON.stringify({
        name: `@fixture/${directory}`,
        scripts: { test: supportedTest },
        ...manifest,
      }),
    );
  mkdirSync(path.join(root, 'packages'));
  for (const [directory, manifest] of Object.entries(entries)) addPackage(directory, manifest);
  write('scripts/test-packages.mjs', runner);
  write(
    'bin/pnpm',
    `#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.TEST_CALLS, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n');
if (process.env.STUB_SIGNAL) process.kill(process.pid, 'SIGTERM');
process.exit(Number(process.env.STUB_STATUS ?? 0));
`,
  );
  chmodSync(path.join(root, 'bin/pnpm'), 0o755);
  const env = {
    ...process.env,
    PATH: `${path.join(root, 'bin')}${path.delimiter}${path.dirname(process.execPath)}`,
    TEST_CALLS: path.join(root, 'calls.jsonl'),
    TEST_PACKAGE_FILTERS: '',
    TEST_PACKAGE_NEEDS: '',
  };
  const run = (args = [], extraEnv = {}) =>
    spawnSync(process.execPath, ['scripts/test-packages.mjs', ...args], {
      cwd: root,
      env: { ...env, ...extraEnv },
      encoding: 'utf8',
    });
  const calls = () => {
    try {
      return readFileSync(env.TEST_CALLS, 'utf8').trim().split('\n').map(JSON.parse);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  };
  const filters = () => {
    const result = run(['--ci-filters']);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const plan = (files = ['packages/native/test.ts', 'packages/ordinary/test.ts']) => {
    const result = run(['--ci-plan'], {
      TEST_PACKAGE_FILTERS: JSON.stringify(filterResults(filters(), files)),
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const needs = (
    selection = plan(),
    results = { 'future-tests': 'skipped', 'native-tests': 'success' },
  ) => ({
    changes: { result: 'success', outputs: { 'test-plan': JSON.stringify(selection) } },
    'ordinary-package-tests': { result: selection.ordinaryTests.length ? 'success' : 'skipped' },
    ...Object.fromEntries(Object.entries(results).map(([job, result]) => [job, { result }])),
  });
  const ci = (dependencies = needs()) =>
    run(['--ci'], { TEST_PACKAGE_NEEDS: JSON.stringify(dependencies) });
  return { root, write, addPackage, env, run, calls, filters, plan, needs, ci };
}

function filterResults(filters, files) {
  return Object.fromEntries(
    Object.entries(filters).map(([key, [pattern]]) => [
      key,
      String(
        files.some((file) =>
          pattern.startsWith('!')
            ? !path.matchesGlob(file, pattern.slice(1))
            : path.matchesGlob(file, pattern),
        ),
      ),
    ]),
  );
}

function failsBeforeTests(f, result, expected) {
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, expected);
  assert.deepEqual(f.calls(), []);
}

test('CI discovers ordinary test packages separately from declared jobs', (t) => {
  const f = fixture(t);
  f.addPackage('shared', { ci: { testJob: 'future-tests' } });
  f.addPackage('looks-native', { scripts: { test: supportedTest, 'test:native': 'cargo test' } });
  f.addPackage('no-tests', { scripts: {} });
  f.write('packages/looks-native/native/Cargo.toml', 'not routing metadata');
  f.write('packages/no-manifest/README.md', 'not a package');
  f.write('packages/not-a-directory', 'not a package');
  assert.deepEqual(f.filters(), {
    root: ['!packages/**'],
    'package-future': ['packages/future/**'],
    'package-looks-native': ['packages/looks-native/**'],
    'package-native': ['packages/native/**'],
    'package-ordinary': ['packages/ordinary/**'],
    'package-shared': ['packages/shared/**'],
  });
  assert.deepEqual(f.plan(['packages/native/native/src/main.rs', 'packages/shared/README.md']), {
    packages: [
      { directory: 'future', testJob: 'future-tests', changed: false },
      { directory: 'looks-native', testJob: 'ordinary-package-tests', changed: false },
      { directory: 'native', testJob: 'native-tests', changed: true },
      { directory: 'ordinary', testJob: 'ordinary-package-tests', changed: false },
      { directory: 'shared', testJob: 'future-tests', changed: true },
    ],
    jobs: ['native-tests', 'future-tests'],
    ordinaryTests: [],
  });
  assert.deepEqual(f.plan(['pnpm-lock.yaml']).jobs, ['future-tests', 'native-tests']);
  assert.deepEqual(f.calls(), []);
});

for (const [files, ordinaryTests, jobs] of [
  [['packages/pi-troutline/server/board.mjs'], ['pi-troutline'], []],
  [['packages/pi-merge-ready/README.md'], ['pi-merge-ready'], []],
  [['packages/pi-proc/a.ts', 'packages/pi-troutline/b.ts'], ['pi-proc', 'pi-troutline'], []],
  [['packages/native/native/src/main.rs'], [], ['native-tests']],
  [['packages/no-tests/README.md'], [], []],
  [[], [], []],
  ...['pnpm-lock.yaml', '.github/workflows/ci.yml', 'scripts/test-packages.mjs'].map((file) => [
    [file],
    ['pi-merge-ready', 'pi-proc', 'pi-troutline'],
    ['native-tests'],
  ]),
]) {
  test(`CI selects only affected suites for ${files.join(', ') || 'no changed paths'}`, (t) => {
    const f = fixture(t, {
      'pi-proc': {},
      'pi-troutline': {},
      'pi-merge-ready': {},
      native: { ci: { testJob: 'native-tests' } },
      'no-tests': { scripts: {} },
    });
    const plan = f.plan(files);
    assert.deepEqual(plan.ordinaryTests, ordinaryTests);
    assert.deepEqual(plan.jobs, jobs);
    const result = f.ci(f.needs(plan, { 'native-tests': jobs.length ? 'success' : 'skipped' }));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.calls(), []);
  });
}

for (const hasOrdinary of [false, true]) {
  for (const result of ['success', 'skipped', 'failure', 'cancelled', 'unknown', undefined]) {
    test(`CI with ${hasOrdinary ? 'a nonempty' : 'an empty'} matrix reports ${result}`, (t) => {
      const f = fixture(t, { ordinary: {} });
      const needs = f.needs(f.plan(hasOrdinary ? ['packages/ordinary/test.ts'] : []), {});
      if (result === undefined) delete needs['ordinary-package-tests'];
      else needs['ordinary-package-tests'].result = result;
      const run = f.ci(needs);
      if (result === (hasOrdinary ? 'success' : 'skipped')) {
        assert.equal(run.status, 0, run.stderr);
        assert.deepEqual(f.calls(), []);
      } else {
        failsBeforeTests(f, run, /ordinary-package-tests must be/);
      }
    });
  }
}

test('CI permits intentionally unchanged skipped jobs and an empty generic selection', (t) => {
  const f = fixture(t, { native: { ci: { testJob: 'native-tests' } } });
  for (const [changed, result] of [
    [false, 'skipped'],
    [false, 'success'],
    [true, 'success'],
  ]) {
    const selection = f.plan(changed ? ['packages/native/test.ts'] : []);
    const run = f.ci(f.needs(selection, { 'native-tests': result }));
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(f.calls(), []);
  }
});

test('CI with no declared jobs still requires a complete, successful changes plan', (t) => {
  const f = fixture(t, { ordinary: {} });
  const selection = f.plan();
  assert.deepEqual(selection, {
    packages: [{ directory: 'ordinary', testJob: 'ordinary-package-tests', changed: true }],
    jobs: [],
    ordinaryTests: ['ordinary'],
  });
  const run = f.ci(f.needs(selection, {}));
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(f.calls(), []);
});

for (const changed of [false, true]) {
  for (const result of ['success', 'skipped', 'failure', 'cancelled', 'unknown', undefined]) {
    test(`CI ${changed ? 'changed' : 'unchanged'} job result ${result}`, (t) => {
      const f = fixture(t);
      const selection = f.plan(changed ? ['packages/native/test.ts'] : []);
      const dependencies = f.needs(selection, {
        'future-tests': 'skipped',
        'native-tests': result,
      });
      if (result === undefined) delete dependencies['native-tests'];
      const run = f.ci(dependencies);
      if (result === 'success' || (!changed && result === 'skipped')) {
        assert.equal(run.status, 0, run.stderr);
        assert.deepEqual(f.calls(), []);
      } else {
        failsBeforeTests(f, run, /native: CI job native-tests must/);
      }
    });
  }
}

test('a newly declared but unwired job fails even if unchanged', (t) => {
  const f = fixture(t);
  f.addPackage('new-package', { ci: { testJob: 'not-in-needs' } });
  const selection = f.plan();
  failsBeforeTests(f, f.ci(f.needs(selection)), /not-in-needs.*missing dependency/);
});

for (const value of [
  null,
  [],
  'native-tests',
  { testJob: '' },
  { testJob: null },
  { testJob: 1 },
  { testJob: 'bad job' },
  { testJob: 'changes' },
  { testJob: 'ordinary-package-tests' },
]) {
  test(`CI rejects malformed metadata ${JSON.stringify(value)} but local tests ignore it`, (t) => {
    const f = fixture(t, { ordinary: { ci: value } });
    for (const mode of ['--ci-filters', '--ci-plan', '--ci'])
      failsBeforeTests(f, f.run([mode]), /ci must be an object|invalid ci.testJob/);
    const local = f.run();
    assert.equal(local.status, 0, local.stderr);
    assert.equal(f.calls().length, 1);
  });
}

test('an empty ci object leaves a package on the generic path', (t) => {
  const f = fixture(t, { ordinary: { ci: {} } });
  assert.deepEqual(f.plan().ordinaryTests, ['ordinary']);
});

test('CI declarations require the supported full package test script', (t) => {
  const f = fixture(t, { native: { ci: { testJob: 'native-tests' }, scripts: {} } });
  failsBeforeTests(f, f.run(['--ci-filters']), /requires the supported package test script/);
});

test('the ordinary matrix refuses an unsupported test command rather than omitting it', (t) => {
  const f = fixture(t, { ordinary: { scripts: { test: 'different runner' } } });
  failsBeforeTests(
    f,
    f.run(['--ci-plan'], { TEST_PACKAGE_FILTERS: '{}' }),
    /ordinary has an unsupported test script: different runner/,
  );
});

for (const value of [
  '',
  'null',
  '[]',
  '{',
  '{}',
  '{"root":true}',
  '{"root":"false","package-future":"false","package-native":"true","package-ordinary":true}',
  '{"root":"true","package-future":"false","package-native":"true"}',
]) {
  test(`plan rejects incomplete or malformed filter evidence ${value}`, (t) => {
    const f = fixture(t);
    failsBeforeTests(
      f,
      f.run(['--ci-plan'], { TEST_PACKAGE_FILTERS: value }),
      /JSON|filters must be an object|Missing or invalid change result/,
    );
  });
}

const corruptions = {
  'failed detection': (needs) => {
    needs.changes.result = 'failure';
  },
  'cancelled detection': (needs) => {
    needs.changes.result = 'cancelled';
  },
  'skipped detection': (needs) => {
    needs.changes.result = 'skipped';
  },
  'absent detection': (needs) => {
    delete needs.changes;
  },
  'missing plan': (needs) => {
    delete needs.changes.outputs['test-plan'];
  },
  'broken JSON plan': (needs) => {
    needs.changes.outputs['test-plan'] = '{';
  },
  'null package selections': (_needs, plan) => {
    plan.packages = null;
  },
  'missing package': (_needs, plan) => {
    plan.packages.pop();
  },
  'extra package': (_needs, plan) => {
    plan.packages.push({ directory: 'unknown', testJob: 'other', changed: false });
  },
  'duplicate package': (_needs, plan) => {
    plan.packages[1] = plan.packages[0];
  },
  'wrong job assignment': (_needs, plan) => {
    plan.packages[0].testJob = 'other';
  },
  'missing unchanged evidence': (_needs, plan) => {
    delete plan.packages[0].changed;
  },
  'string unchanged evidence': (_needs, plan) => {
    plan.packages[0].changed = 'false';
  },
  'missing jobs': (_needs, plan) => {
    delete plan.jobs;
  },
  'inconsistent jobs': (_needs, plan) => {
    plan.jobs = [];
  },
  'unknown job': (_needs, plan) => {
    plan.jobs.push('unknown');
  },
  'duplicate job': (_needs, plan) => {
    plan.jobs.push('native-tests');
  },
  'missing ordinary matrix': (_needs, plan) => {
    delete plan.ordinaryTests;
  },
  'omitted ordinary package': (_needs, plan) => {
    plan.ordinaryTests.pop();
  },
  'duplicate ordinary package': (_needs, plan) => {
    plan.ordinaryTests.push('ordinary');
  },
  'declared package in ordinary matrix': (_needs, plan) => {
    plan.ordinaryTests.push('native');
  },
};
for (const [name, corrupt] of Object.entries(corruptions)) {
  test(`CI rejects ${name} before ordinary tests`, (t) => {
    const f = fixture(t);
    const plan = f.plan();
    const needs = f.needs(plan);
    corrupt(needs, plan);
    if (name !== 'missing plan' && name !== 'broken JSON plan' && needs.changes)
      needs.changes.outputs['test-plan'] = JSON.stringify(plan);
    failsBeforeTests(
      f,
      f.ci(needs),
      /changes detection|package test plan|package test selection|Selected CI jobs/,
    );
  });
}

for (const value of ['', '{', 'null', '[]', 'true', '{}']) {
  test(`CI rejects malformed dependency data ${value}`, (t) => {
    const f = fixture(t);
    failsBeforeTests(f, f.run(['--ci'], { TEST_PACKAGE_NEEDS: value }), /JSON|changes detection/);
  });
}

for (const value of ['null', '[]', 'true', '"plan"']) {
  test(`CI rejects a non-object plan ${value}`, (t) => {
    const f = fixture(t);
    const needs = f.needs();
    needs.changes.outputs['test-plan'] = value;
    failsBeforeTests(f, f.ci(needs), /Invalid package test plan/);
  });
}

test('an empty generic selection cannot hide a required dedicated job failure', (t) => {
  const f = fixture(t, { native: { ci: { testJob: 'native-tests' } } });
  const selection = f.plan();
  failsBeforeTests(
    f,
    f.ci(f.needs(selection, { 'native-tests': 'skipped' })),
    /must succeed; got skipped/,
  );
});

test('default local execution includes declared suites and preserves directory/name selectors', (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    f.calls().map(({ cwd }) => path.basename(cwd)),
    ['future', 'native', 'ordinary'],
  );
  for (const args of [['native'], ['--', '@fixture/native'], ['native', '@fixture/native']]) {
    const result = f.run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(path.basename(f.calls().at(-1).cwd), 'native');
  }
  assert.equal(f.calls().length, 6);
});

test('local no-match and empty selections retain their error', (t) => {
  const f = fixture(t, { noTests: { scripts: {} } });
  for (const args of [[], ['missing'], ['noTests']])
    failsBeforeTests(f, f.run(args), /No package test scripts found/);
});

test('local unsupported scripts fail only when reached, including selector bypass', (t) => {
  const f = fixture(t, { a: {}, z: { scripts: { test: 'different runner' } } });
  let result = f.run(['a']);
  assert.equal(result.status, 0, result.stderr);
  result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unsupported test script: different runner/);
  assert.deepEqual(
    f.calls().map(({ cwd }) => path.basename(cwd)),
    ['a', 'a'],
  );
});

test('local execution propagates subprocess failure, spawn error and signal exit', (t) => {
  const f = fixture(t);
  assert.equal(f.run([], { STUB_STATUS: '17' }).status, 17);
  assert.equal(f.calls().length, 1);
  assert.equal(f.run([], { STUB_SIGNAL: '1' }).status, 1);
  assert.equal(f.calls().length, 2);
  const result = f.run([], { PATH: path.join(f.root, 'missing-bin') });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ENOENT/);
  assert.equal(f.calls().length, 2);
});

test('CI modes reject selectors rather than silently narrowing validation', (t) => {
  const f = fixture(t);
  for (const mode of ['--ci', '--ci-plan', '--ci-filters'])
    failsBeforeTests(f, f.run([mode, 'ordinary']), /does not accept package selectors/);
});

test('workflow plans, runs and verifies an ordinary job per changed test package', (t) => {
  const f = fixture(t);
  f.addPackage('added-without-ci-config', {});
  const changes = workflow.match(/^ {2}changes:\n[\s\S]*?(?=^ {2}junction-native:)/m)[0];
  const output = path.join(f.root, 'github-output');
  const runStep = (name, env = {}) => {
    const run = changes
      .match(new RegExp(`- name: ${name}[\\s\\S]*?        run: \\|\\n((?:          .+\\n)+)`))[1]
      .replace(/^ {10}/gm, '');
    return spawnSync('/bin/bash', ['-e', '-c', run], {
      cwd: f.root,
      env: { ...f.env, GITHUB_OUTPUT: output, ...env },
      encoding: 'utf8',
    });
  };
  let result = runStep('Read package test filters');
  assert.equal(result.status, 0, result.stderr);
  const filters = JSON.parse(readFileSync(output, 'utf8').trim().slice('filters='.length));
  assert.deepEqual(filters, {
    root: ['!packages/**'],
    'package-added-without-ci-config': ['packages/added-without-ci-config/**'],
    'package-future': ['packages/future/**'],
    'package-native': ['packages/native/**'],
    'package-ordinary': ['packages/ordinary/**'],
  });
  result = runStep('Plan package tests', {
    TEST_PACKAGE_FILTERS: JSON.stringify(
      filterResults(filters, [
        'packages/added-without-ci-config/test.ts',
        'packages/native/test.ts',
      ]),
    ),
  });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(readFileSync(output, 'utf8').trim().split('\n')[1].slice('plan='.length));
  assert.deepEqual(plan.ordinaryTests, ['added-without-ci-config']);
  const matrix = workflow.match(
    /^ {2}ordinary-package-tests:\n[\s\S]*?(?=^ {2}package-tests:)/m,
  )[0];
  assert.match(matrix, /^ {4}needs: changes$/m);
  assert.match(
    matrix,
    /^ {4}if: fromJSON\(needs\.changes\.outputs\.test-plan\)\.ordinaryTests\[0\]$/m,
  );
  assert.match(
    matrix,
    /package: \$\{\{ fromJSON\(needs\.changes\.outputs\.test-plan\)\.ordinaryTests \}\}/,
  );
  assert.match(matrix, /working-directory: packages\/\$\{\{ matrix\.package \}\}/);
  const suite = matrix.match(/- name: Run package suite\n[\s\S]*? {8}run: (.+)/)[1];
  const suiteResults = plan.ordinaryTests.map((directory) =>
    spawnSync('/bin/bash', ['-e', '-c', suite], {
      cwd: path.join(f.root, 'packages', directory),
      env: f.env,
      encoding: 'utf8',
    }),
  );
  for (const suiteResult of suiteResults) assert.equal(suiteResult.status, 0, suiteResult.stderr);
  assert.deepEqual(
    f.calls(),
    plan.ordinaryTests.map((directory) => ({
      cwd: path.join(f.root, 'packages', directory),
      args: ['test', '--maxWorkers=1', '--minWorkers=1'],
    })),
  );

  const gate = workflow.match(/^ {2}package-tests:\n[\s\S]*$/m)[0];
  assert.match(
    gate,
    /^ {4}needs:\s+\[changes, junction-native, remembrancer-native, chronicles-native, ordinary-package-tests\]$/m,
  );
  assert.match(gate, /^ {4}if: always\(\)$/m);
  const verify = gate.match(/- name: Verify package test results\n([\s\S]*)$/)[1];
  assert.match(verify, /TEST_PACKAGE_NEEDS: \$\{\{ toJSON\(needs\) \}\}/);
  result = spawnSync('/bin/bash', ['-e', '-c', verify.match(/ {8}run: (.+)/)[1]], {
    cwd: f.root,
    env: { ...f.env, TEST_PACKAGE_NEEDS: JSON.stringify(f.needs(plan)) },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.calls().length, plan.ordinaryTests.length);
  assert.match(changes, /filters: \$\{\{ steps.filters.outputs.filters \}\}/);
  assert.match(changes, /TEST_PACKAGE_FILTERS: \$\{\{ toJSON\(steps.paths.outputs\) \}\}/);
  assert.match(changes, /test-plan: \$\{\{ steps.plan.outputs.plan \}\}/);
  assert.match(workflow, /run: node --test .*scripts\/test-packages.test.mjs/);
});
