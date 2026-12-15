/* global process */
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export function resolveBoardDir() {
  const { PI_MIRC_DIR, XDG_STATE_HOME } = process.env;
  if (PI_MIRC_DIR !== undefined) {
    if (!path.isAbsolute(PI_MIRC_DIR)) throw new Error('PI_MIRC_DIR must be an absolute path.');
    return PI_MIRC_DIR;
  }
  const stateHome =
    XDG_STATE_HOME && path.isAbsolute(XDG_STATE_HOME)
      ? XDG_STATE_HOME
      : path.join(homedir(), '.local', 'state');
  return path.join(stateHome, 'mpirc');
}

/** @param {string} dir */
export function boardStoreId(dir) {
  const stat = statSync(dir, { bigint: true });
  if (!stat.isDirectory()) throw new Error(`mPiRC store is not a directory: ${dir}`);
  return createHash('sha256').update(`${stat.dev}:${stat.ino}`).digest('hex');
}
