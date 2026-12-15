/* global process */
import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { type } from 'node:os';
import path from 'node:path';

export function acquireBoardLock(dir, file = 'board.lock') {
  const platform = type();
  const options = { encoding: 'utf8', timeout: 1000, killSignal: 'SIGKILL' };
  let command, args, requirement;
  if (platform === 'Darwin') {
    command = '/usr/bin/lockf';
    args = ['-t', '0', '3'];
    requirement = 'Use macOS with /usr/bin/lockf supporting descriptor mode.';
  } else if (platform === 'Linux') {
    command = '/usr/bin/flock';
    args = ['-n', '-E', '75', '3'];
    requirement = 'Install util-linux with flock at /usr/bin/flock.';
    const version = spawnSync(command, ['--version'], {
      ...options,
      env: { ...process.env, LC_ALL: 'C' },
    });
    if (version.status !== 0 || !version.stdout?.startsWith('flock from util-linux '))
      throw new Error(`Could not verify the troutline lock helper. ${requirement}`);
  } else {
    throw new Error(`troutline store locking is not supported on ${platform}. Use macOS or Linux.`);
  }

  const fd = openSync(path.join(dir, file), 'a+', 0o600);
  try {
    // The helper locks the same open file description the board and its Pi children share.
    const result = spawnSync(command, args, {
      ...options,
      stdio: ['ignore', 'ignore', 'pipe', fd],
    });
    if (result.status === 75)
      throw new Error(
        `troutline store is already in use: ${dir}. Stop its board or wait for its Pi workers to exit.`,
      );
    if (result.status !== 0) {
      const detail =
        result.error?.message || result.stderr?.trim() || result.signal || `exit ${result.status}`;
      throw new Error(`Could not lock the troutline store (${detail}). ${requirement}`);
    }
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}
