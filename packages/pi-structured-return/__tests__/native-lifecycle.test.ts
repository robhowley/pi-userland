import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { runNative } from '../extensions/structured-return/native';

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
    expect(result.exitCode).toBe(130);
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
