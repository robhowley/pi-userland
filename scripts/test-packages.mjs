import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDirectory = path.join(root, 'packages');
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const supportedTest = 'vitest run __tests__';
const ordinaryTestJob = 'ordinary-package-tests';
const args = process.argv.slice(2).filter((argument) => argument !== '--');
const ciMode = ['--ci', '--ci-filters', '--ci-plan'].includes(args[0]) ? args.shift() : undefined;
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

function packageFilter(directory) {
  return `package-${directory}`;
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

if (ciMode === '--ci-filters') {
  const filters = { root: ['!packages/**'] };
  for (const { directory } of ciPackages()) {
    filters[packageFilter(directory)] = [`packages/${directory}/**`];
  }
  console.log(JSON.stringify(filters));
} else if (ciMode === '--ci-plan') {
  const testPackages = ciPackages();
  const filters = readJsonEnv('TEST_PACKAGE_FILTERS');
  if (!isObject(filters)) throw new Error('Package change filters must be an object.');
  const changed = (key) => {
    if (!Object.hasOwn(filters, key) || !['true', 'false'].includes(filters[key])) {
      throw new Error(`Missing or invalid change result for ${key}.`);
    }
    return filters[key] === 'true';
  };
  const rootChanged = changed('root');
  const selections = testPackages.map((pkg) => {
    const packageChanged = changed(packageFilter(pkg.directory));
    return { ...pkg, changed: rootChanged || packageChanged };
  });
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
