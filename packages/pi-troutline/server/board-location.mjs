/* global process */
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export function resolveBoardDir() {
  const { PI_TROUTLINE_DIR, XDG_STATE_HOME } = process.env;
  if (PI_TROUTLINE_DIR !== undefined) {
    if (!path.isAbsolute(PI_TROUTLINE_DIR))
      throw new Error('PI_TROUTLINE_DIR must be an absolute path.');
    return PI_TROUTLINE_DIR;
  }
  const stateHome =
    XDG_STATE_HOME && path.isAbsolute(XDG_STATE_HOME)
      ? XDG_STATE_HOME
      : path.join(homedir(), '.local', 'state');
  return path.join(stateHome, 'troutline');
}

/** @param {string} dir */
export function boardStoreId(dir) {
  const stat = statSync(dir, { bigint: true });
  if (!stat.isDirectory()) throw new Error(`troutline store is not a directory: ${dir}`);
  return createHash('sha256').update(`${stat.dev}:${stat.ino}`).digest('hex');
}
