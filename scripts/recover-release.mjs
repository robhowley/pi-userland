import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const registry = 'https://registry.npmjs.org';
const stableVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export function command(file, args, cwd) {
  const result = spawnSync(file, args, { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${file} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

const releaseTagPattern =
  /^(pi-[a-z0-9]+(?:-[a-z0-9]+)*)-v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;

export function selectReleases(input, root, run = command) {
  const releases = input
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((tag) => {
      if (!releaseTagPattern.test(tag)) throw new Error(`Invalid release tag: ${tag}`);
      return {
        tag,
        commit: run('git', ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`], root),
      };
    });
  return validatePinnedReleases(releases, root, run);
}

export function validatePinnedReleases(releases, root, run = command) {
  if (!Array.isArray(releases) || !releases.length) {
    throw new Error('Provide at least one existing release tag.');
  }
  const config = JSON.parse(readFileSync(path.join(root, '.github/release-please-config.json')));
  const seen = new Set();
  return releases.map((release) => {
    const { tag, commit } = release ?? {};
    // Only stable package release tags. Inputs are always passed as arguments, never shell code.
    const match = typeof tag === 'string' && releaseTagPattern.exec(tag);
    if (!match) throw new Error(`Invalid release tag: ${tag}`);
    const [, component, version] = match;
    const packagePath = `packages/${component}`;
    if (!Object.hasOwn(config.packages, packagePath)) {
      throw new Error(`Package is not allowlisted: ${packagePath}`);
    }
    if (seen.has(packagePath)) throw new Error(`Select only one tag per package: ${packagePath}`);
    seen.add(packagePath);
    if (typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit)) {
      throw new Error(`Invalid commit for ${tag}`);
    }
    const metadata = JSON.parse(
      run('git', ['show', `${commit}:${packagePath}/package.json`], root),
    );
    const name = `@robhowley/${component}`;
    if (metadata.name !== name || metadata.version !== version) {
      throw new Error(`Tag/package mismatch: ${tag}`);
    }
    const validated = {
      tag,
      commit,
      packagePath,
      name,
      version,
      private: metadata.private === true,
    };
    for (const key of ['packagePath', 'name', 'version']) {
      if (Object.hasOwn(release, key) && release[key] !== validated[key]) {
        throw new Error(`Pinned release ${key} mismatch: ${tag}`);
      }
    }
    return validated;
  });
}

export function selectCreatedReleases(outputs, root, run = command) {
  const paths = JSON.parse(outputs.paths_released);
  if (!Array.isArray(paths) || !paths.length || paths.some((value) => typeof value !== 'string')) {
    throw new Error('Expected released package paths from Release Please.');
  }
  const tags = paths.map((packagePath) => {
    const tag = outputs[`${packagePath}--tag_name`];
    if (typeof tag !== 'string' || !tag || /[\s,]/.test(tag)) {
      throw new Error(`Missing or invalid release tag for ${packagePath}`);
    }
    return tag;
  });
  const releases = selectReleases(tags.join(','), root, run);
  for (const [index, release] of releases.entries()) {
    if (release.packagePath !== paths[index]) {
      throw new Error(`Release tag does not match package path: ${paths[index]}`);
    }
    const reportedCommit = outputs[`${release.packagePath}--sha`];
    if (reportedCommit !== undefined && reportedCommit !== release.commit) {
      throw new Error(`Release tag does not match reported commit: ${release.tag}`);
    }
  }
  return releases.filter((release) => !release.private);
}

export function assembleNativeArtifacts(packageDirectory, artifacts, run = command) {
  const junction = existsSync(path.join(packageDirectory, 'scripts/verify-native.mjs'));
  if (!junction && !existsSync(path.join(packageDirectory, 'scripts/native-artifacts.mjs'))) return;
  if (!artifacts)
    throw new Error('Recovery requires tested native artifacts from the selected commit.');
  const destination = path.join(packageDirectory, 'native/bin');
  rmSync(destination, { recursive: true, force: true });
  cpSync(artifacts, destination, { recursive: true });
  for (const key of readdirSync(destination)) {
    chmodSync(
      path.join(
        destination,
        key,
        junction ? 'pi-junction-coordinator' : 'structured-return-native',
      ),
      0o755,
    );
  }
  if (junction) {
    // The reusable macOS workflow already ran the packed consumer on both targets.
    run('node', ['scripts/verify-native.mjs', '--release'], packageDirectory);
  } else {
    run('node', ['scripts/native-artifacts.mjs'], packageDirectory);
    run('node', ['scripts/pack-smoke.mjs'], packageDirectory);
  }
}

export function assembleRemembrancerArtifacts(packageDirectory, artifacts, run = command) {
  if (!existsSync(path.join(packageDirectory, 'scripts/verify-native.mjs'))) return;
  if (!artifacts)
    throw new Error('Recovery requires tested Remembrancer artifacts from the selected commit.');
  for (const key of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']) {
    const destination = path.join(packageDirectory, 'native', key);
    rmSync(destination, { recursive: true, force: true });
    cpSync(path.join(artifacts, key), destination, { recursive: true });
  }
  // The smoke runs npm pack (including prepack) and verifies the extracted package.
  run('node', ['scripts/pack-smoke.mjs'], packageDirectory);
}

function recoveryStatus({ name, version }, root, run) {
  // A successful versions response proves absence without treating auth/network errors
  // (including ambiguous package-level E404s) as permission to publish.
  const versions = JSON.parse(
    run('npm', ['view', name, 'versions', '--json', '--registry', registry], root),
  );
  const published = typeof versions === 'string' ? [versions] : versions;
  if (!Array.isArray(published) || !published.every((value) => typeof value === 'string')) {
    throw new Error(`Unexpected npm versions response for ${name}`);
  }
  if (published.includes(version)) {
    return { message: 'skipped (already published)', failed: false };
  }
  const targetParts = version.split('.').map(Number);
  const newer = published.find((publishedVersion) => {
    const match = stableVersionPattern.exec(publishedVersion);
    if (!match) return false;
    const publishedParts = match.slice(1).map(Number);
    for (let index = 0; index < targetParts.length; index += 1) {
      if (publishedParts[index] !== targetParts[index]) {
        return publishedParts[index] > targetParts[index];
      }
    }
    return false;
  });
  return newer
    ? { message: `refused (newer stable version ${newer} is already published)`, failed: true }
    : null;
}

export function planRecovery(input, root, run = command, log = console.log) {
  const releases = selectReleases(input, root, run).filter((release) => !release.private);
  const remembrancer = releases.find((r) => r.packagePath === 'packages/pi-remembrancer');
  let remembrancer_ref = '';
  if (remembrancer) {
    let eligible = false;
    try {
      eligible = !recoveryStatus(remembrancer, root, run);
    } catch (error) {
      log(`${remembrancer.tag}: FAILED (${error.message})`);
    }
    if (
      eligible &&
      run(
        'git',
        [
          'ls-tree',
          '--name-only',
          remembrancer.commit,
          `${remembrancer.packagePath}/scripts/verify-native.mjs`,
        ],
        root,
      )
    )
      remembrancer_ref = remembrancer.commit;
  }
  const refs = { native_ref: '', junction_ref: '' };
  for (const [component, output, script] of [
    ['pi-structured-return', 'native_ref', 'native-artifacts.mjs'],
    ['pi-cmux-junction', 'junction_ref', 'verify-native.mjs'],
  ]) {
    const native = releases.find((release) => release.packagePath === `packages/${component}`);
    if (!native) continue;
    let status;
    try {
      status = recoveryStatus(native, root, run);
    } catch (error) {
      // Recovery rechecks the registry and reports failures before publishing.
      log(`${native.tag}: FAILED (${error.message})`);
      continue;
    }
    if (status) log(`${native.tag}: ${status.message}`);
    else if (
      run(
        'git',
        ['ls-tree', '--name-only', native.commit, `${native.packagePath}/scripts/${script}`],
        root,
      )
    ) {
      refs[output] = native.commit;
    }
  }
  return { releases, ...refs, ...(remembrancer ? { remembrancer_ref } : {}) };
}

export function recover(input, root, run = command, log = console.log) {
  // Validate the entire selection before any install, build, or publication.
  const releases =
    typeof input === 'string'
      ? selectReleases(input, root, run)
      : validatePinnedReleases(input, root, run);
  const results = [];
  let failed = false;
  for (const release of releases) {
    const { tag, commit, packagePath, name, version } = release;
    if (release.private) {
      results.push(`${tag}: skipped (private package)`);
      continue;
    }
    let temporary;
    let checkout;
    try {
      const status = recoveryStatus(release, root, run);
      if (status) {
        failed ||= status.failed;
        results.push(`${tag}: ${status.message}`);
        continue;
      }
      temporary = mkdtempSync(path.join(tmpdir(), 'release-recovery-'));
      checkout = path.join(temporary, 'source');
      run('git', ['worktree', 'add', '--detach', checkout, commit], root);
      log(`${tag}: publishing ${name}@${version} from ${commit}`);
      run('pnpm', ['install', '--frozen-lockfile'], checkout);
      run(
        'pnpm',
        [
          '-r',
          '--filter',
          './packages/*',
          '--filter',
          '!./packages/pi-structured-return',
          '--filter',
          '!./packages/pi-cmux-junction',
          '--filter',
          '!./packages/pi-remembrancer',
          '--if-present',
          'build',
        ],
        checkout,
      );
      if (packagePath === 'packages/pi-structured-return') {
        assembleNativeArtifacts(
          path.join(checkout, packagePath),
          process.env.STRUCTURED_RETURN_RELEASE_ARTIFACTS,
          run,
        );
      }
      if (packagePath === 'packages/pi-cmux-junction') {
        assembleNativeArtifacts(
          path.join(checkout, packagePath),
          process.env.JUNCTION_RELEASE_ARTIFACTS,
          run,
        );
      }
      if (packagePath === 'packages/pi-remembrancer') {
        assembleRemembrancerArtifacts(
          path.join(checkout, packagePath),
          process.env.REMEMBRANCER_RELEASE_ARTIFACTS,
          run,
        );
      }
      run(
        'npm',
        ['publish', '--access', 'public', '--registry', registry],
        path.join(checkout, packagePath),
      );
      results.push(`${tag}: published (${commit})`);
    } catch (error) {
      failed = true;
      results.push(`${tag}: FAILED (${error.message})`);
    } finally {
      if (checkout) {
        try {
          run('git', ['worktree', 'remove', '--force', checkout], root);
        } catch (error) {
          failed = true;
          results.push(`${tag}: FAILED (checkout cleanup: ${error.message})`);
        }
      }
      if (temporary) rmSync(temporary, { recursive: true, force: true });
    }
  }
  log(`Recovery summary:\n${results.join('\n')}`);
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const input =
      process.env.RECOVERY_RELEASES !== undefined
        ? JSON.parse(process.env.RECOVERY_RELEASES)
        : (process.env.RECOVERY_TAGS ?? '');
    if (process.env.RECOVERY_RELEASES !== undefined && !Array.isArray(input)) {
      throw new Error('Expected pinned release records.');
    }
    process.exitCode = recover(input, process.cwd());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
