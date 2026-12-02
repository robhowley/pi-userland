import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

let driver: string | undefined;

/** Cargo's incremental build makes direct Vitest runs work from a clean checkout. */
export function nativeParityDriver(): string {
  if (driver) return driver;
  const override = process.env['PI_JUNCTION_PARITY_DRIVER'];
  if (override) {
    accessSync(override, constants.X_OK);
    driver = override;
    return driver;
  }
  const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
  const manifest = join(packageRoot, 'native', 'Cargo.toml');
  const build = spawnSync(
    'cargo',
    [
      'build',
      '--manifest-path',
      manifest,
      '--locked',
      '--example',
      'parity',
      '--message-format=json-render-diagnostics',
    ],
    {
      cwd: packageRoot,
      encoding: 'utf8',
      timeout: 180_000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  if (build.error || build.status !== 0) {
    throw new Error(
      `Could not build the native parity driver. Install Rust and rerun the tests.\n${build.error?.message ?? build.stderr}`,
    );
  }
  for (const line of build.stdout.trim().split('\n')) {
    const artifact = JSON.parse(line) as {
      reason?: string;
      target?: { name?: string };
      executable?: string;
    };
    if (
      artifact.reason === 'compiler-artifact' &&
      artifact.target?.name === 'parity' &&
      artifact.executable
    ) {
      driver = artifact.executable;
    }
  }
  if (!driver) throw new Error('Cargo did not report a native parity executable.');
  accessSync(driver, constants.X_OK);
  return driver;
}
