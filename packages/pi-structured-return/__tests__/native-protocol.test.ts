import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { callNative, nativeExecutable, runNative } from '../extensions/structured-return/native';

const version = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;
const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});
function temporary() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-protocol-'));
  directories.push(directory);
  return directory;
}
function fakeHelper(script: string) {
  const directory = temporary();
  const executable = path.join(directory, 'helper');
  fs.writeFileSync(
    executable,
    `#!${process.execPath}\nprocess.chdir(${JSON.stringify(directory)});\n${script}`,
  );
  fs.chmodSync(executable, 0o755);
  vi.stubEnv('STRUCTURED_RETURN_NATIVE', executable);
  return directory;
}

it('reports a missing helper without attempting source compilation', async () => {
  vi.stubEnv('STRUCTURED_RETURN_NATIVE', path.join(temporary(), 'not-installed'));
  await expect(callNative({})).rejects.toThrow('could not start native helper');
});
it('reports an invalid executable rather than falling back to TypeScript', async () => {
  const directory = fakeHelper('');
  fs.writeFileSync(path.join(directory, 'helper'), 'not executable');
  fs.chmodSync(path.join(directory, 'helper'), 0o644);
  await expect(callNative({})).rejects.toThrow('could not start native helper');
});
it.each([
  { protocol: 2, version },
  { protocol: 1, version: '0.0.0' },
])('rejects incompatible helpers before sending work: %j', async (metadata) => {
  const directory = fakeHelper(
    `console.log(JSON.stringify({...${JSON.stringify(metadata)},event:'ready'})); process.stdin.on('data',()=>require('node:fs').writeFileSync(${JSON.stringify('received')},'yes'));setInterval(()=>{},1000);`,
  );
  await expect(runNative('touch ran', directory, directory, 'wrong')).rejects.toThrow(
    'protocol/version mismatch',
  );
  expect(fs.existsSync(path.join(directory, 'ran'))).toBe(false);
  expect(fs.existsSync(path.join(directory, 'received'))).toBe(false);
});
it.each([
  'not JSON\n',
  JSON.stringify({ protocol: 1, version, event: 'ready' }) +
    '\n' +
    JSON.stringify({ protocol: 1, version, result: { status: 'pass' } }) +
    '\n',
])('rejects malformed helper output', async (output) => {
  fakeHelper(`process.stdout.write(${JSON.stringify(output)});setInterval(()=>{},1000);`);
  await expect(callNative({})).rejects.toThrow('native protocol error');
});
it.each([-1, 0, 1])(
  'R015 bounds each protocol frame by UTF-8 bytes at limit %+i',
  async (offset) => {
    fakeHelper(`const metadata={protocol:1,version:${JSON.stringify(version)}};
    console.log(JSON.stringify({...metadata,event:'ready'}));
    process.stdin.once('data',()=>{
      const message={...metadata,result:{tool:'fixture',status:'pass',summary:''}};
      const overhead=Buffer.byteLength(JSON.stringify(message)+'\\n');
      message.result.summary='x'.repeat(16*1024*1024+${offset}-overhead);
      process.stdout.write(JSON.stringify(message)+'\\n',()=>process.exit(0));
    });`);
    if (offset > 0) await expect(callNative({})).rejects.toThrow('exceeds 16 MiB');
    else
      expect((await callNative<{ summary: string }>({})).summary.length).toBeGreaterThan(
        16 * 1024 * 1024 - 1024,
      );
  },
  10000,
);

it('R015 accepts split multibyte UTF-8 below the byte limit', async () => {
  fakeHelper(`const metadata={protocol:1,version:${JSON.stringify(version)}};
    console.log(JSON.stringify({...metadata,event:'ready'}));
    process.stdin.once('data',()=>{
      const bytes=Buffer.from(JSON.stringify({...metadata,result:{tool:'fixture',status:'pass',summary:'漢😀'}})+'\\n');
      let offset=0;
      const send=()=>{if(offset===bytes.length)return process.exit(0);process.stdout.write(bytes.subarray(offset,++offset),()=>setImmediate(send));};send();
    });`);
  expect(await callNative({})).toMatchObject({ summary: '漢😀' });
});

it('rejects truncated protocol output', async () => {
  fakeHelper(`process.stdout.write('{');`);
  await expect(callNative({})).rejects.toThrow('missing or incomplete protocol response');
});
it('times out a helper that never sends its handshake', async () => {
  fakeHelper('setInterval(()=>{},1000);');
  await expect(callNative({})).rejects.toThrow('handshake timed out');
}, 7000);
it('forces helper exit when cancellation is ignored', async () => {
  const directory = fakeHelper(
    `console.log(JSON.stringify({protocol:1,version:${JSON.stringify(version)},event:'ready'}));process.stdin.on('data',()=>require('node:fs').writeFileSync('ready','yes'));setInterval(()=>{},1000);`,
  );
  const controller = new AbortController();
  const running = runNative('unused', directory, directory, 'stuck', controller.signal);
  const rejected = expect(running).rejects.toThrow('did not complete cancellation');
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(path.join(directory, 'ready')) && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(fs.existsSync(path.join(directory, 'ready'))).toBe(true);
  controller.abort();
  await rejected;
}, 7000);
it('native ingress refuses wrong protocol without running the command', async () => {
  const directory = temporary();
  const helper = spawn(nativeExecutable(), [], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  helper.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    helper.on('error', reject);
    helper.on('close', resolve);
  });
  helper.stdin.end(
    JSON.stringify({
      protocol: 2,
      version,
      op: 'run',
      command: 'touch ran',
      cwd: directory,
      runDir: directory,
      runId: 'bad-protocol',
    }) + '\n',
  );
  expect(await closed).toBe(1);
  expect(stderr).toContain('native protocol/version mismatch');
  expect(fs.existsSync(path.join(directory, 'ran'))).toBe(false);
});
it('cleans up background descendants that close their capture pipes', async () => {
  const directory = temporary();
  const heartbeat = path.join(directory, 'heartbeat');
  const signal = new AbortController();
  const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
  const script = `const fs=require('node:fs');process.on('SIGTERM',()=>{});setInterval(()=>fs.writeFileSync(${JSON.stringify(heartbeat)},String(Date.now())),10);`;
  const command = `${quote(process.execPath)} -e ${quote(script)} >/dev/null 2>&1 & while [ ! -f ${quote(heartbeat)} ]; do sleep 0.01; done`;
  const result = await runNative(command, directory, directory, 'background', signal.signal);
  expect(result.exitCode).toBe(0);
  const stopped = fs.readFileSync(heartbeat, 'utf8');
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(fs.readFileSync(heartbeat, 'utf8')).toBe(stopped);
});
