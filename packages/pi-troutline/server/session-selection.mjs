import fs from 'node:fs';
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// No scan: an absent record selects the original file. An absent selected leaf
// is valid because Pi need not write a fresh session until the first message.
function physicalDirectory(dir) {
  if (fs.realpathSync(dir) !== dir || !fs.statSync(dir).isDirectory())
    throw new Error('Invalid session directory');
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function createSessionDirectory(dir) {
  fs.mkdirSync(dir, { mode: 0o700 });
  syncDirectory(path.dirname(dir));
}

function statIfPresent(file) {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

function regularFile(file) {
  const stat = statIfPresent(file);
  if (stat && !stat.isFile()) throw new Error('Invalid session file');
  return stat;
}

function selectedFile(dir, file) {
  physicalDirectory(dir);
  if (
    typeof file !== 'string' ||
    file !== path.join(dir, path.basename(file)) ||
    path.extname(file) !== '.jsonl'
  )
    throw new Error('Invalid session path');
  regularFile(file);
  return file;
}

export function readSelection(channelsDir, ch, createDir = false) {
  physicalDirectory(channelsDir);
  if (path.basename(ch) !== ch) throw new Error('Invalid channel name');
  const dir = path.join(channelsDir, `${ch}.sessions`);
  if (createDir && !statIfPresent(dir)) createSessionDirectory(dir);
  if (statIfPresent(dir)) {
    physicalDirectory(dir);
    const record = path.join(dir, 'active.json');
    if (regularFile(record)) {
      const active = JSON.parse(fs.readFileSync(record, 'utf8'));
      const { basename, cwd, generation } = active;
      if (
        Object.keys(active).length !== 3 ||
        typeof basename !== 'string' ||
        path.basename(basename) !== basename ||
        typeof cwd !== 'string' ||
        !path.isAbsolute(cwd) ||
        cwd.includes('\0') ||
        typeof generation !== 'string' ||
        !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(generation)
      )
        throw new Error('Invalid active session');
      return { dir, file: selectedFile(dir, path.join(dir, basename)), cwd, generation };
    }
  }
  return {
    dir,
    file: selectedFile(channelsDir, path.join(channelsDir, `${ch}.pi.jsonl`)),
    generation: null,
  };
}

// An opened legacy file can override the process cwd. Don't promise a blank
// reopen in the launch directory unless it matches the current Pi session.
export function checkSessionHeader(file, cwd, sessionId) {
  const stat = regularFile(file);
  if (!stat || (!stat.size && sessionId === undefined)) return;
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const start = buffer.toString('utf8', 0, length);
    if (length < stat.size && !start.includes('\n')) throw new Error('Session header too long');
    const [line] = start.split('\n', 1);
    const header = JSON.parse(line);
    if (
      header.type !== 'session' ||
      (sessionId !== undefined && header.id !== sessionId) ||
      !path.isAbsolute(header.cwd) ||
      fs.realpathSync(header.cwd) !== fs.realpathSync(cwd)
    )
      throw new Error('Session header does not match the worker');
  } finally {
    fs.closeSync(fd);
  }
}

export function commitSelection(dir, file, sessionId, cwd, generation, fence) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('Missing session ID');
  selectedFile(dir, file);
  const record = path.join(dir, 'active.json');
  regularFile(record);
  durableJson(record, { basename: path.basename(file), cwd, generation }, fence, () =>
    checkSessionHeader(file, cwd, sessionId),
  );
}

export function durableJson(record, value, fence, beforeRename) {
  const dir = path.dirname(record);
  regularFile(record);
  const tmp = path.join(dir, `.troutline-${randomUUID()}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(value, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    beforeRename?.();
    fs.renameSync(tmp, record);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  try {
    syncDirectory(dir);
  } catch (err) {
    fence();
    throw err;
  }
}
