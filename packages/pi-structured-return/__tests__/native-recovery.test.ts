import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';
import structuredReturn, { finalizeResult } from '../extensions/structured-return/index';
import { nativeExecutable, runNative } from '../extensions/structured-return/native';

vi.mock('../extensions/structured-return/storage/session-stats', () => ({
  appendRun: vi.fn(),
  readLifetimeStats: vi.fn(),
  formatStatsBlock: vi.fn(),
}));

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function temporary() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-recovery-'));
  directories.push(dir);
  return dir;
}
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
const nodeCommand = (script: string) => `${quote(process.execPath)} -e ${quote(script)}`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForFile(file: string) {
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(file) && Date.now() < deadline) await pause(10);
  expect(fs.existsSync(file), `missing ${file}`).toBe(true);
}
function tool(cwd: string) {
  let execute!: (
    id: string,
    args: object,
    signal: AbortSignal | undefined,
    update: undefined,
    ctx: ExtensionContext,
  ) => Promise<{ content: { text: string }[]; details: Record<string, unknown> }>;
  structuredReturn({
    registerCommand() {},
    registerTool(value: { execute: typeof execute }) {
      execute = value.execute;
    },
  } as unknown as ExtensionAPI);
  return (args: object, signal?: AbortSignal) =>
    execute('recovery', args, signal, undefined, { cwd, sessionManager: {} } as ExtensionContext);
}
function configure(cwd: string, module?: string) {
  fs.mkdirSync(path.join(cwd, '.pi'), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, '.pi/structured-return.json'),
    JSON.stringify({ parsers: [{ id: 'custom', match: { regex: '.' }, module: 'custom.mjs' }] }),
  );
  if (module) fs.writeFileSync(path.join(cwd, '.pi/custom.mjs'), module);
}
function expectLogs(
  result: { content: { text: string }[]; details: Record<string, unknown> },
  text?: string,
) {
  for (const key of ['stdoutPath', 'stderrPath', 'logPath'])
    expect(fs.existsSync(String(result.details[key]))).toBe(true);
  expect(result.content[0].text).toContain(`log: ${result.details.logPath}`);
  if (text) expect(fs.readFileSync(String(result.details.logPath), 'utf8')).toContain(text);
}

it.each(['bad-json', 'missing-module', 'throwing-module'])(
  'R006 skips %s configuration when capture is cancelled',
  async (kind) => {
    const cwd = temporary();
    configure(
      cwd,
      kind === 'throwing-module'
        ? `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(path.join(cwd, 'imported'))},'yes');throw new Error('must not import');`
        : undefined,
    );
    if (kind === 'bad-json') fs.writeFileSync(path.join(cwd, '.pi/structured-return.json'), '{');
    const controller = new AbortController();
    const marker = path.join(cwd, 'ready');
    const running = tool(cwd)(
      {
        command: nodeCommand(
          `process.stdout.write('partial\\n',()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'ready'));setTimeout(()=>{},2500);`,
        ),
      },
      controller.signal,
    );
    void running.catch(() => {});
    try {
      await waitForFile(marker);
      controller.abort();
      const result = await running;
      expect(result.details).toMatchObject({ exitCode: 130, cancelled: true, parser: 'unknown' });
      expect(result.content[0].text).toContain('command cancelled');
      expectLogs(result, 'partial');
      expect(fs.existsSync(path.join(cwd, 'imported'))).toBe(false);
    } finally {
      controller.abort();
      await running.catch(() => {});
    }
  },
  6000,
);

it.each(['ignore', 'native', 'reject'])(
  'R007 retains a completed capture when cancellation meets a %s parser',
  async (kind) => {
    const cwd = temporary();
    const marker = path.join(cwd, 'parsing');
    configure(
      cwd,
      `import fs from 'node:fs'; export default {id:'delayed', async parse(ctx) {
    fs.writeFileSync(${JSON.stringify(marker)},'ready');
    await new Promise(resolve=>setTimeout(resolve,150));
    ${kind === 'native' ? `const {nativeParser}=await import(${JSON.stringify(new URL('../extensions/structured-return/native.ts', import.meta.url).href)});try{return await nativeParser('eslint-json').parse(ctx);}catch(error){fs.writeFileSync(${JSON.stringify(path.join(cwd, 'native-error'))},error.message);throw error;}` : kind === 'reject' ? "throw new Error('parser cancelled');" : "return {tool:'custom',status:'pass',summary:'custom complete'};"}
  }};`,
    );
    const controller = new AbortController();
    const running = tool(cwd)({ command: 'printf "[]"' }, controller.signal);
    void running.catch(() => {});
    try {
      await waitForFile(marker);
      controller.abort();
      const result = await running;
      expect(result.details).toMatchObject({ exitCode: 0, cancelled: true, parser: 'delayed' });
      expect(result.content[0].text).toContain('command cancelled');
      expect(result.content[0].text).not.toContain('custom complete');
      expectLogs(result, '[]');
      if (kind === 'native')
        expect(fs.readFileSync(path.join(cwd, 'native-error'), 'utf8')).toContain(
          'cancelled before starting',
        );
    } finally {
      controller.abort();
      await running.catch(() => {});
    }
  },
  6000,
);

it.each(['bad-json', 'missing-module', 'parse-error'])(
  'retains capture after %s errors without cancellation',
  async (kind) => {
    const cwd = temporary();
    configure(
      cwd,
      kind === 'parse-error'
        ? "export default {id:'broken',async parse(){throw new Error('broken parser')}};"
        : undefined,
    );
    if (kind === 'bad-json') fs.writeFileSync(path.join(cwd, '.pi/structured-return.json'), '{');
    const result = await tool(cwd)({ command: 'printf captured; exit 7' });
    expect(result.details).toMatchObject({ exitCode: 7, cancelled: false });
    expect(result.content[0].text).toContain('could not parse command output');
    expectLogs(result, 'captured');
  },
);

it('does not skip a custom parser merely because its ID matches the built-in fallback', async () => {
  const cwd = temporary();
  configure(
    cwd,
    "export default {id:'tail-fallback',async parse(){return {tool:'custom',status:'pass',summary:'custom ran'}}};",
  );
  expect((await tool(cwd)({ command: 'true' })).content[0].text).toContain('custom ran');
});

it('R008 includes artifacts created before setup/spawn errors, without launching commands', async () => {
  const cwd = temporary();
  fs.mkdirSync(path.join(cwd, 'setup.stderr.log'));
  await expect(runNative('touch ran', cwd, cwd, 'setup')).rejects.toThrow(
    `stdout log (may be incomplete): ${path.join(cwd, 'setup.stdout.log')}`,
  );
  await expect(runNative('touch ran', path.join(cwd, 'missing'), cwd, 'spawn')).rejects.toThrow(
    `combined log (may be incomplete): ${path.join(cwd, 'spawn.combined.log')}`,
  );
  expect(fs.existsSync(path.join(cwd, 'ran'))).toBe(false);
});

it.skipIf(process.platform === 'win32')(
  'R008 includes partial logs after an actual OS file-size write failure',
  async () => {
    const cwd = temporary();
    const executable = nativeExecutable();
    const wrapper = path.join(cwd, 'limited-helper');
    fs.writeFileSync(wrapper, `#!/bin/sh\nulimit -f 1\ntrap '' XFSZ\nexec ${quote(executable)}\n`, {
      mode: 0o755,
    });
    vi.stubEnv('STRUCTURED_RETURN_NATIVE', wrapper);
    await expect(
      runNative(nodeCommand("process.stdout.write('x'.repeat(65536));"), cwd, cwd, 'limited'),
    ).rejects.toThrow(`stdout log (may be incomplete): ${path.join(cwd, 'limited.stdout.log')}`);
    const size = fs.statSync(path.join(cwd, 'limited.stdout.log')).size;
    expect(size).toBeGreaterThan(0);
    expect(size).toBeLessThan(65536);
  },
  6000,
);

it.skipIf(process.platform === 'win32')(
  'R009 resolves symlink followed by parent traversal using the target parent',
  async () => {
    const cwd = temporary();
    fs.mkdirSync(path.join(cwd, 'work'));
    fs.mkdirSync(path.join(cwd, 'other/project'), { recursive: true });
    fs.symlinkSync(path.join(cwd, 'other/project'), path.join(cwd, 'work/link'));
    const result = await tool(cwd)({ command: 'pwd -P', cwd: `${cwd}/work/link/..` });
    const actual = fs.realpathSync.native(path.join(cwd, 'other'));
    expect(fs.readFileSync(String(result.details.logPath), 'utf8').trim()).toBe(actual);
    expect(result.content[0].text).toContain(`cwd: ${actual}`);
  },
);

it.each(['plain', 'eslint-json', 'dbt-json', 'unicode-eslint'])(
  'R013/R014/R015 retain logs for large valid %s output',
  async (kind) => {
    const cwd = temporary();
    const large = 'x'.repeat(17 * 1024 * 1024);
    const output =
      kind === 'plain'
        ? large
        : kind === 'dbt-json'
          ? JSON.stringify({
              info: { name: 'CompiledNode' },
              data: { compiled: large, node_info: { node_name: 'large' } },
            }) + '\n'
          : JSON.stringify([
              {
                filePath: 'a.js',
                messages: [
                  {
                    line: 1,
                    severity: 2,
                    message: kind === 'unicode-eslint' ? '漢'.repeat(9_000_000) : large,
                  },
                ],
              },
            ]);
    const report = path.join(cwd, 'report');
    fs.writeFileSync(report, output);
    const result = await tool(cwd)({
      command: `cat ${quote(report)}`,
      parseAs: kind === 'plain' ? undefined : kind === 'unicode-eslint' ? 'eslint-json' : kind,
    });
    expect(result.details).toMatchObject({
      exitCode: 0,
      cancelled: false,
      rawBytes: Buffer.byteLength(output),
    });
    expect(Buffer.byteLength(result.content[0].text)).toBeLessThan(16 * 1024 * 1024);
    expect(fs.statSync(String(result.details.logPath)).size).toBe(Buffer.byteLength(output));
    if (kind === 'plain')
      expect(result.content[0].text).toContain('command completed; no parser matched');
    else {
      expect(result.content[0].text).toContain('exceeds 16 MiB');
      expectLogs(result);
    }
  },
  15000,
);

it.each([
  [
    'tidy-text',
    'line 1 column 1 - Warning: missing title\n0 errors, 3 warnings were found!\n',
    '3 warnings',
  ],
  [
    'pyright-json',
    JSON.stringify({
      generalDiagnostics: [],
      summary: { errorCount: 0, warningCount: 3, informationCount: 0 },
    }),
    '3 warnings',
  ],
])('R020 keeps useful %s summaries on a warning exit', async (parseAs, output, summary) => {
  const cwd = temporary();
  const result = await tool(cwd)({
    command: nodeCommand(`process.stdout.write(${JSON.stringify(output)});process.exitCode=1;`),
    parseAs,
  });
  expect(result.details.exitCode).toBe(1);
  expect(result.content[0].text).toContain(`command exited 1;`);
  expect(result.content[0].text).toContain(summary);
  expect(
    finalizeResult(
      { tool: parseAs, status: 'pass', summary },
      1,
      String(result.details.logPath),
      cwd,
    ).status,
  ).toBe('error');
});
