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
function expectLogs(
  result: { content: { text: string }[]; details: Record<string, unknown> },
  text?: string,
) {
  for (const key of ['stdoutPath', 'stderrPath', 'logPath'])
    expect(fs.existsSync(String(result.details[key]))).toBe(true);
  expect(result.content[0].text).toContain(`log: ${result.details.logPath}`);
  if (text) expect(fs.readFileSync(String(result.details.logPath), 'utf8')).toContain(text);
}

it('R006 preserves partial capture logs when cancelled before parsing', async () => {
  const cwd = temporary();
  const controller = new AbortController();
  const marker = path.join(cwd, 'ready');
  const running = tool(cwd)(
    {
      command: nodeCommand(
        `process.stdout.write('partial\\n',()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'ready'));setTimeout(()=>{},2500);`,
      ),
      parseAs: 'eslint-json',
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
  } finally {
    controller.abort();
    await running.catch(() => {});
  }
}, 6000);

it.each(['cancel', 'error'])(
  'R007 retains completed capture logs after native parser %s',
  async (kind) => {
    const cwd = temporary();
    const executable = nativeExecutable();
    const wrapper = path.join(cwd, 'helper');
    const captured = path.join(cwd, 'captured');
    const marker = path.join(cwd, 'parsing');
    const version = JSON.parse(
      fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ).version;
    const parserHelper = path.join(cwd, 'parser.cjs');
    fs.writeFileSync(
      parserHelper,
      `console.log(JSON.stringify({protocol:1,version:${JSON.stringify(version)},event:'ready'}));
      process.stdin.once('data',()=>{
        require('node:fs').writeFileSync(${JSON.stringify(marker)},'ready');
        ${kind === 'cancel' ? 'setInterval(()=>{},1000);' : "process.stderr.write('broken native parser');process.exit(7);"}
      });`,
    );
    fs.writeFileSync(
      wrapper,
      `#!/bin/sh
if [ ! -f ${quote(captured)} ]; then
  touch ${quote(captured)}
  exec ${quote(executable)}
fi
exec ${quote(process.execPath)} ${quote(parserHelper)}
`,
      { mode: 0o755 },
    );
    vi.stubEnv('STRUCTURED_RETURN_NATIVE', wrapper);
    const controller = new AbortController();
    const running = tool(cwd)(
      { command: 'printf "[]"; exit 7', parseAs: 'eslint-json' },
      controller.signal,
    );
    void running.catch(() => {});
    try {
      await waitForFile(marker);
      if (kind === 'cancel') controller.abort();
      const result = await running;
      expect(result.details).toMatchObject({
        exitCode: 7,
        cancelled: kind === 'cancel',
        parser: 'eslint-json',
      });
      expect(result.content[0].text).toContain(
        kind === 'cancel' ? 'command cancelled' : 'could not parse command output',
      );
      if (kind === 'error') expect(result.content[0].text).toContain('broken native parser');
      expectLogs(result, '[]');
    } finally {
      controller.abort();
      await running.catch(() => {});
    }
  },
  6000,
);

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
