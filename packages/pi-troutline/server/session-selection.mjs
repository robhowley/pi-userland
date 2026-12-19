import fs from 'node:fs';
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Startup never scans for a session. An absent record selects the original file.
// Pi may not write a fresh session until the first message.
function physicalDirectory(dir) {
  if (fs.realpathSync(dir) !== dir || !fs.statSync(dir).isDirectory())
    throw new Error('Invalid session directory');
}

export function syncDirectory(dir) {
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
  const original = selectedFile(channelsDir, path.join(channelsDir, `${ch}.pi.jsonl`));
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
      return {
        dir,
        original,
        file:
          basename === path.basename(original)
            ? original
            : selectedFile(dir, path.join(dir, basename)),
        cwd,
        generation,
      };
    }
  }
  return { dir, original, file: original, generation: null };
}

// An opened legacy file can override the process cwd. Don't promise a blank
// reopen in the launch directory unless it matches the current Pi session.
export function checkSessionHeader(file, cwd, sessionId) {
  if (!regularFile(file)) return;
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Invalid session file');
    if (!stat.size && sessionId === undefined) return;
    const buffer = Buffer.alloc(64 * 1024);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const start = buffer.toString('utf8', 0, length);
    if (length < stat.size && !start.includes('\n')) throw new Error('Session header too long');
    const [line] = start.split('\n', 1);
    const header = JSON.parse(line);
    if (
      header.type !== 'session' ||
      typeof header.id !== 'string' ||
      !header.id.trim() ||
      (sessionId !== undefined && header.id !== sessionId) ||
      !path.isAbsolute(header.cwd) ||
      fs.realpathSync(header.cwd) !== fs.realpathSync(cwd)
    )
      throw new Error('Session header does not match the worker');
    return {
      sessionId: header.id,
      cwd: path.resolve(header.cwd),
      updated: Number(stat.mtimeMs),
      identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function inspectSavedSession(selection, file, cwd) {
  if (file === selection.original) selectedFile(path.dirname(file), file);
  else {
    selectedFile(selection.dir, file);
    if (path.basename(file) === path.basename(selection.original))
      throw new Error('Reserved session file');
  }
  return checkSessionHeader(file, cwd);
}

export function listSavedSessions(selection, cwd) {
  physicalDirectory(selection.dir);
  const files = [
    selection.original,
    ...fs
      .readdirSync(selection.dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => path.join(selection.dir, entry.name)),
  ];
  return files
    .flatMap((file) => {
      if (file === selection.file) return [];
      try {
        const saved = inspectSavedSession(selection, file, cwd);
        return saved ? [{ file, ...saved }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.updated - a.updated)
    .slice(0, 64);
}

export function commitSelection(
  { dir, original },
  file,
  sessionId,
  cwd,
  generation,
  fence,
  resumed,
) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('Missing session ID');
  if (file === original && !resumed) throw new Error('Unexpected original session');
  if (file === original) selectedFile(path.dirname(original), original);
  else {
    selectedFile(dir, file);
    if (path.basename(file) === path.basename(original)) throw new Error('Reserved session file');
  }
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
