import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// npm ships macOS only. Linux paths accept explicit source-built development binaries.
const NATIVE_TARGETS = new Set(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']);
const packageDirectory = fileURLToPath(new URL('../../', import.meta.url));

export type NativeCoordinatorResolution =
  | { ok: true; path: string }
  | { ok: false; message: string };

export interface NativeCoordinatorOptions {
  platform?: string;
  arch?: string;
  packageDirectory?: string;
  access?: typeof accessSync;
}

export function resolveNativeCoordinator(
  options: NativeCoordinatorOptions = {},
): NativeCoordinatorResolution {
  const target = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
  if (!NATIVE_TARGETS.has(target)) {
    return {
      ok: false,
      message: `Junction status is unavailable: the native coordinator does not support ${target}.`,
    };
  }
  const path = join(
    options.packageDirectory ?? packageDirectory,
    'native',
    'bin',
    target,
    'pi-junction-coordinator',
  );
  try {
    (options.access ?? accessSync)(path, constants.X_OK);
    return { ok: true, path };
  } catch {
    return {
      ok: false,
      message:
        `Junction status is unavailable: the native coordinator for ${target} is missing or not executable. ` +
        (target.startsWith('darwin-')
          ? 'Reinstall @robhowley/pi-cmux-junction, or run pnpm build:native in the package directory for a source checkout.'
          : 'Linux is development-only. Run pnpm build:native in the source package directory.'),
    };
  }
}
