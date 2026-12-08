import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, expect, it } from 'vitest';
import { nativeExecutable, runNative } from '../extensions/structured-return/native';

const version = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
function temporary(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-native-lifecycle-'));
  directories.push(directory);
  return directory;
}
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
const nodeCommand = (script: string) => `${quote(process.execPath)} -e ${quote(script)}`;
const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(file) && Date.now() < deadline) await pause(10);
  expect(fs.existsSync(file), `command never created ${path.basename(file)}`).toBe(true);
}
function killPid(pid: number | undefined): void {
  if (pid !== undefined) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* Already exited. */ }
  }
}

it.skipIf(process.platform === 'win32')(
  'R002 prevents side effects and orphans if started delivery blocks and the helper crashes',
  async () => {
    const cwd = temporary();
    const fifo = path.join(cwd, 'protocol');
    expect(spawnSync('mkfifo', [fifo], { timeout: 1000 }).status).toBe(0);
    const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const writer = fs.openSync(fifo, fs.constants.O_WRONLY);
    const filler = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    const helper = spawn(nativeExecutable(), [], {
      stdio: ['pipe', writer, 'pipe'],
      detached: true,
    });
    fs.closeSync(writer);
    const closed = new Promise<void>((resolve, reject) => {
      helper.once('close', () => resolve());
      helper.once('error', reject);
    });
    void closed.catch(() => {});
    // Inspect only this helper's direct child. Zombie processes have already stopped.
    const children = () => {
      const result = spawnSync('ps', ['-axo', 'pid=,ppid=,stat='], {
        encoding: 'utf8',
        timeout: 1000,
      });
      if (result.status !== 0) throw new Error('could not inspect helper child');
      return result.stdout
        .trim()
        .split('\n')
        .map((line) => line.trim().split(/\s+/))
        .filter((row) => Number(row[1]) === helper.pid)
        .map((row) => Number(row[0]));
    };
    const alive = (pid: number) => {
      const result = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 1000,
      });
      return (
        result.status === 0 && result.stdout.trim() !== '' && !result.stdout.trim().startsWith('Z')
      );
    };
    let commandPid: number | undefined;
    try {
      let ready = '';
      const byte = Buffer.alloc(1);
      let deadline = Date.now() + 3000;
      while (!ready.endsWith('\n') && Date.now() < deadline) {
        try {
          if (fs.readSync(reader, byte, 0, 1, null)) ready += byte.toString();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
        }
        if (!ready.endsWith('\n')) await pause(5);
      }
      expect(JSON.parse(ready).event).toBe('ready');
      let filled = 0;
      for (;;) {
        try {
          filled += fs.writeSync(filler, Buffer.alloc(4096, 120));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EAGAIN') break;
          throw error;
        }
      }
      for (;;) {
        try {
          filled += fs.writeSync(filler, Buffer.from('x'));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EAGAIN') break;
          throw error;
        }
      }
      expect(filled).toBeGreaterThan(0);
      const marker = path.join(cwd, 'ran');
      helper.stdin.write(
        JSON.stringify({
          protocol: 1,
          version,
          op: 'run',
          command: `touch ${quote(marker)}; sleep 3`,
          cwd,
          runDir: cwd,
          runId: 'handoff',
        }) + '\n',
      );
      deadline = Date.now() + 3000;
      while (!commandPid && Date.now() < deadline) {
        commandPid = children()[0];
        if (!commandPid) await pause(10);
      }
      expect(commandPid).toBeDefined();
      process.kill(-helper.pid!, 'SIGKILL');
      await closed;
      deadline = Date.now() + 2000;
      while (commandPid && alive(commandPid) && Date.now() < deadline) await pause(10);
      expect(fs.existsSync(marker)).toBe(false);
      expect(alive(commandPid!)).toBe(false);
    } finally {
      if (commandPid) {
        try {
          process.kill(-commandPid, 'SIGKILL');
        } catch {
          /* Already stopped. */
        }
      }
      if (helper.pid) {
        try {
          process.kill(-helper.pid, 'SIGKILL');
        } catch {
          /* Already stopped. */
        }
      }
      helper.stdin.destroy();
      fs.closeSync(reader);
      fs.closeSync(filler);
      await closed.catch(() => {});
    }
  },
  10000,
);

it.skipIf(process.platform === 'win32')('cancels a TERM-resistant descendant after its shell has exited', async () => {
  const cwd = temporary();
  const heartbeat = path.join(cwd, 'heartbeat');
  const pidFile = path.join(cwd, 'descendant.pid');
  const signal = new AbortController();
  const script = `const fs=require('node:fs');
    process.on('SIGTERM',()=>{});
    fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
    process.stdout.write('background descendant started\\n');
    setInterval(()=>fs.writeFileSync(${JSON.stringify(heartbeat)},String(Date.now())),10);`;
  // The shell exits immediately while its descendant retains the capture pipes.
  const running = runNative(`${nodeCommand(script)} & exit 0`, cwd, cwd, 'orphaned-shell', signal.signal);
  let pid: number | undefined;
  try {
    await waitForFile(heartbeat);
    pid = Number(fs.readFileSync(pidFile, 'utf8'));
    signal.abort();
    const result = await running;
    expect(result.cancelled).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.terminationSignal).toBeNull();
    expect(fs.readFileSync(result.logPath, 'utf8')).toContain('background descendant started');
    const stopped = fs.readFileSync(heartbeat, 'utf8');
    await pause(80);
    expect(fs.readFileSync(heartbeat, 'utf8')).toBe(stopped);
  } finally {
    signal.abort();
    killPid(pid);
    await running.catch(() => {});
  }
}, 6000);

it.skipIf(process.platform === 'win32')('kills the reported command group when the native helper exits abruptly', async () => {
  const cwd = temporary();
  const heartbeat = path.join(cwd, 'heartbeat');
  const pidFile = path.join(cwd, 'processes.json');
  const signal = new AbortController();
  const script = `const fs=require('node:fs');
    process.on('SIGTERM',()=>{});
    fs.writeFileSync(${JSON.stringify(pidFile)},JSON.stringify({command:process.pid,helper:process.ppid}));
    process.stdout.write('command started\\n');
    setInterval(()=>fs.writeFileSync(${JSON.stringify(heartbeat)},String(Date.now())),10);`;
  // exec preserves the shell's process-group ID and exposes the helper as ppid.
  const running = runNative('exec ' + nodeCommand(script), cwd, cwd, 'helper-crash', signal.signal);
  let commandPid: number | undefined;
  try {
    await waitForFile(heartbeat);
    const pids = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as { command: number; helper: number };
    commandPid = pids.command;
    process.kill(pids.helper, 'SIGKILL');
    await expect(running).rejects.toThrow('native helper exited');
    const stopped = fs.readFileSync(heartbeat, 'utf8');
    await pause(80);
    expect(fs.readFileSync(heartbeat, 'utf8')).toBe(stopped);
  } finally {
    signal.abort();
    killPid(commandPid);
    await running.catch(() => {});
  }
}, 6000);
