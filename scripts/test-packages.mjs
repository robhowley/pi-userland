import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDirectory = path.join(root, 'packages');
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const supportedTest = 'vitest run __tests__';
const ordinaryTestJob = 'ordinary-package-tests';
const args = process.argv.slice(2).filter((argument) => argument !== '--');
const ciMode = ['--ci', '--ci-plan'].includes(args[0]) ? args.shift() : undefined;
if (ciMode && args.length > 0) throw new Error(`${ciMode} does not accept package selectors.`);
const requestedPackages = new Set(args);

function* packages() {
  for (const entry of readdirSync(packagesDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const directory = entry.name;
    const packageJsonPath = path.join(packagesDirectory, directory, 'package.json');
    if (!existsSync(packageJsonPath)) continue;
    yield { directory, manifest: JSON.parse(readFileSync(packageJsonPath, 'utf8')) };
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ciPackages() {
  const testPackages = [];
  for (const { directory, manifest } of packages()) {
    if (manifest.ci !== undefined && !isObject(manifest.ci)) {
      throw new Error(`${directory}: ci must be an object.`);
    }
    const testJob = manifest.ci?.testJob;
    if (testJob !== undefined) {
      if (
        typeof testJob !== 'string' ||
        !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(testJob) ||
        testJob === 'changes' ||
        testJob === ordinaryTestJob
      ) {
        throw new Error(`${directory}: invalid ci.testJob.`);
      }
      if (manifest.scripts?.test !== supportedTest) {
        throw new Error(`${directory}: ci.testJob requires the supported package test script.`);
      }
    } else {
      if (!manifest.scripts?.test) continue;
      requireSupportedTest(manifest);
    }
    testPackages.push({ directory, testJob: testJob ?? ordinaryTestJob });
  }
  // Changes detection and test execution may enumerate different checkout filesystems.
  return testPackages.sort((left, right) => (left.directory < right.directory ? -1 : 1));
}

function changedPackages(testPackages) {
  const lockfile = 'pnpm-lock.yaml';
  const { GITHUB_EVENT_NAME: event, GITHUB_SHA: head, TEST_PACKAGE_BASE: base } = process.env;
  const isSha = (value) => /^[0-9a-f]{40}$/.test(value ?? '') && value !== '0'.repeat(40);
  if (!isSha(head) || !isSha(base)) return null;

  const options = { cwd: root, maxBuffer: 8 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] };
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const git = (...args) =>
    utf8.decode(execFileSync('git', ['--no-replace-objects', ...args], options));
  try {
    if (git('rev-parse', 'HEAD', '--is-shallow-repository') !== `${head}\nfalse\n`) return null;
    if (event === 'pull_request') {
      // GitHub tests the synthetic merge, not the PR head or today's target branch.
      const prHead = process.env.TEST_PACKAGE_PR_HEAD;
      if (git('rev-list', '--parents', '-1', head) !== `${head} ${base} ${prHead}\n`) return null;
    } else if (event === 'push') {
      git('merge-base', '--is-ancestor', base, head);
    } else {
      return null;
    }

    const directories = new Set(testPackages.map(({ directory }) => directory));
    const changed = new Set();
    let lockChanged = false;
    const fields = git(
      'diff',
      '--raw',
      '-z',
      '--no-renames',
      '--ignore-submodules=none',
      base,
      head,
      '--',
    ).split('\0');
    if (fields.pop() !== '' || fields.length % 2 !== 0) return null;
    for (let i = 0; i < fields.length; i += 2) {
      const [change, file] = [fields[i], fields[i + 1]];
      // Only additions/modifications of regular files. A rename includes a deletion.
      const status = /^:(?:000000|100644|100755) 100(?:644|755) [0-9a-f]+ [0-9a-f]+ ([AM])$/.exec(
        change,
      )?.[1];
      if (!status) return null;
      if (file === lockfile && status === 'M') {
        lockChanged = true;
      } else {
        const directory = /^packages\/([^/]+)\//.exec(file)?.[1];
        if (!directories.has(directory)) return null;
        changed.add(directory);
      }
    }
    if (lockChanged) {
      const owner = execFileSync('ruby', ['scripts/lockfile-test-scope.rb'], {
        ...options,
        input: JSON.stringify(
          [base, head].map((sha) => git('cat-file', 'blob', `${sha}:${lockfile}`)),
        ),
        encoding: 'utf8',
      }).trim();
      if (!directories.has(owner)) return null;
      changed.add(owner);
    }
    return changed;
  } catch {
    // If Git or the lockfile proof is unavailable, run all suites.
    return null;
  }
}

function readJsonEnv(name) {
  try {
    return JSON.parse(process.env[name]);
  } catch {
    throw new Error(`${name} must contain valid JSON.`);
  }
}

function selectedTests(selections) {
  const jobs = new Set();
  const ordinaryTests = [];
  for (const { directory, testJob, changed } of selections) {
    if (!changed) continue;
    if (testJob === ordinaryTestJob) ordinaryTests.push(directory);
    else jobs.add(testJob);
  }
  return { jobs: [...jobs], ordinaryTests };
}

function requireSupportedTest(manifest) {
  if (manifest.scripts.test !== supportedTest) {
    throw new Error(`${manifest.name} has an unsupported test script: ${manifest.scripts.test}`);
  }
}

function validateCi(testPackages) {
  const needs = readJsonEnv('TEST_PACKAGE_NEEDS');
  if (!isObject(needs) || needs.changes?.result !== 'success') {
    throw new Error('Package changes detection must succeed.');
  }
  let plan;
  try {
    plan = JSON.parse(needs.changes.outputs['test-plan']);
  } catch {
    throw new Error('Missing or malformed package test plan.');
  }
  if (
    !isObject(plan) ||
    !Array.isArray(plan.packages) ||
    plan.packages.length !== testPackages.length
  ) {
    throw new Error('Invalid package test plan.');
  }
  for (const [index, { directory, testJob }] of testPackages.entries()) {
    const selection = plan.packages[index];
    if (
      !isObject(selection) ||
      selection.directory !== directory ||
      selection.testJob !== testJob ||
      typeof selection.changed !== 'boolean'
    ) {
      throw new Error(`Invalid package test selection for ${directory}.`);
    }
  }
  const { jobs, ordinaryTests } = selectedTests(plan.packages);
  if (JSON.stringify(plan.jobs) !== JSON.stringify(jobs)) {
    throw new Error('Selected CI jobs do not match the package test plan.');
  }
  if (JSON.stringify(plan.ordinaryTests) !== JSON.stringify(ordinaryTests)) {
    throw new Error('Ordinary packages do not match the package test plan.');
  }
  for (const { directory, testJob } of testPackages) {
    if (testJob === ordinaryTestJob) continue;
    const required = jobs.includes(testJob);
    const result = needs[testJob]?.result;
    if (required ? result !== 'success' : !['success', 'skipped'].includes(result)) {
      throw new Error(
        `${directory}: CI job ${testJob} must ${required ? 'succeed' : 'succeed or intentionally skip'}; got ${result ?? 'missing dependency'}.`,
      );
    }
  }
  const expected = ordinaryTests.length > 0 ? 'success' : 'skipped';
  const result = needs[ordinaryTestJob]?.result;
  if (result !== expected) {
    throw new Error(
      `CI job ${ordinaryTestJob} must be ${expected}; got ${result ?? 'missing dependency'}.`,
    );
  }
}

if (ciMode === '--ci-plan') {
  const testPackages = ciPackages();
  const changed = changedPackages(testPackages);
  if (changed === null) {
    console.error('Cannot safely scope package changes; running all package test suites.');
  }
  const selections = testPackages.map((pkg) => ({
    ...pkg,
    changed: changed === null || changed.has(pkg.directory),
  }));
  console.log(JSON.stringify({ packages: selections, ...selectedTests(selections) }));
} else if (ciMode === '--ci') {
  validateCi(ciPackages());
} else {
  let testPackageCount = 0;
  for (const { directory, manifest: packageJson } of packages()) {
    if (
      requestedPackages.size > 0 &&
      !requestedPackages.has(directory) &&
      !requestedPackages.has(packageJson.name)
    ) {
      continue;
    }
    if (!packageJson.scripts?.test) continue;
    requireSupportedTest(packageJson);

    testPackageCount += 1;
    console.log(`\n> ${packageJson.name}`);

    const result = spawnSync(
      pnpm,
      ['exec', 'vitest', 'run', '__tests__', '--maxWorkers=1', '--minWorkers=1'],
      {
        cwd: path.join(packagesDirectory, directory),
        stdio: 'inherit',
      },
    );

    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
  }

  if (testPackageCount === 0) throw new Error('No package test scripts found.');
}
