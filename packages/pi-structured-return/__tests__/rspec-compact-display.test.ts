import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';
import { afterEach, expect, it, vi } from 'vitest';
import register from '../extensions/structured-return/index';
import type { NativeRun } from '../extensions/structured-return/native';
import type { ObservedRunArgs } from '../extensions/structured-return/types';

const fixture = (name: string) =>
  fs.readFileSync(new URL(`./fixtures/rspec/side-both.${name}`, import.meta.url), 'utf8');
// RSpec Core 3.13.6 JSONFormatter, including real application output.
const out = fixture('stdout');
const err = fixture('stderr');
const report = () => JSON.parse(out.slice(out.indexOf('\n') + 1));
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function replay(
  stdout: string | Buffer,
  stderr = '',
  exit = 1,
  args: Partial<ObservedRunArgs> = {},
) {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sr-rspec-')));
  dirs.push(cwd);
  fs.writeFileSync(path.join(cwd, 'out'), stdout);
  fs.writeFileSync(path.join(cwd, 'err'), stderr);
  fs.writeFileSync(
    path.join(cwd, 'rspec'),
    `#!/bin/sh\necho run >> visits\ncat out\ncat err >&2\nexit ${exit}\n`,
    { mode: 0o700 },
  );
  vi.stubEnv('PATH', `${cwd}:${process.env.PATH}`);
  let execute!: (
    id: string,
    args: ObservedRunArgs,
    signal: undefined,
    update: undefined,
    ctx: ExtensionContext,
  ) => Promise<{
    content: { text: string }[];
    details: NativeRun & { parser: string; reportPaths: string[] };
  }>;
  register({
    registerTool(tool: { execute: typeof execute }) {
      execute = tool.execute;
    },
  } as unknown as ExtensionAPI);
  const { content, details } = await execute(
    'rspec',
    { command: 'rspec --format json', cwd, ...args },
    undefined,
    undefined,
    { cwd } as ExtensionContext,
  );
  expect(fs.readFileSync(path.join(cwd, 'visits'), 'utf8')).toBe('run\n');
  expect(details).toMatchObject({
    exitCode: exit,
    parser: 'rspec-json',
    cancelled: false,
    terminationSignal: null,
  });
  expect(fs.readFileSync(details.stdoutPath).equals(Buffer.from(stdout))).toBe(true);
  expect(fs.readFileSync(details.stderrPath, 'utf8')).toBe(stderr);
  return { text: content[0].text, details, cwd };
}

it('renders the complete frozen failure and both sources, once, at the registered boundary', async () => {
  expect((await replay(out, err)).text).toBe(fixture('expected'));
  const { text, cwd } = await replay(out, err, 1, { cwd: undefined });
  expect(text).toBe(`cwd: ${cwd}\n${fixture('expected')}`);
});

it('reads the stdout formatter even when another formatter writes to a file', async () => {
  const { text } = await replay(out, err, 1, {
    command: 'rspec --format documentation --out human.txt --format json',
  });
  expect(text).toBe(fixture('expected'));
});

const profiled = () =>
  JSON.parse(
    fs.readFileSync(new URL('./fixtures/rspec/profile-pass.json', import.meta.url), 'utf8'),
  );
it('accepts a stock profile and does not use a passing description as a display gate', async () => {
  const doc = profiled();
  const ex = doc.examples[0];
  ex.full_description = ex.description = 'first line 👩‍💻\nsecond line';
  doc.profile.examples = [ex];
  const { text, details } = await replay(JSON.stringify(doc), '', 0, {
    command: 'rspec --format json --profile',
  });
  expect(text).toContain(`1 passed\nprofile: see ${details.stdoutPath}`);
  expect(text).not.toContain('unverified');
});

it.each(['-1', '4294967296', '9007199254740993', '-' + '9'.repeat(320)])(
  'renders integer seed %s without a floating-point conversion',
  async (seed) => {
    const doc = profiled();
    delete doc.profile;
    doc.messages = ['a different "seed":42 in a message'];
    const json = JSON.stringify(doc).slice(0, -1) + `,"s\\u0065ed":${seed}}`;
    const { text } = await replay('wrapper\n' + json, '', 0);
    expect(text).toBe(
      `1 passed\nseed: ${seed}\nrunner: ${doc.messages[0]}\nstdout before report: wrapper\n`,
    );
  },
);

it.each(['1.5', '1.0', '1e3', '"-1"', 'null', 'true', '[]', '{}'])(
  'does not use non-integer seed %s to prove a mixed pass',
  async (token) => {
    const json = JSON.stringify(profiled()).replace('{', `{"seed":${token},`);
    const { text, details } = await replay('wrapper\n' + json, 'separate note\n', 0);
    expect(text).not.toContain('1 passed');
    expect(text).toContain('exit: 0');
    expect(text).toContain(details.stdoutPath);
    expect(text).toContain('stderr: separate note');
  },
);

it.each([
  ['pending', '3.13.5', ''],
  ['pending', '3.13.6', 'wrapper\n'],
  ['outside', '3.13.5', ''],
  ['outside', '3.13.6', 'wrapper\n'],
])('does not trust an omitted nonzero %s total (%s)', async (kind, version, prefix) => {
  const doc = profiled();
  delete doc.profile;
  doc.version = version;
  if (kind === 'pending') {
    doc.examples[0].status = 'pending';
    doc.examples[0].pending_message = 'waiting for upstream';
    doc.summary.pending_count = 1;
  } else {
    doc.summary.errors_outside_of_examples_count = 1;
    doc.messages = ['LoadError: missing schema\n./spec/setup.rb:3'];
  }
  const { text, details } = await replay(prefix + JSON.stringify(doc), 'separate note\n', 0);
  expect(text).not.toContain(' passed');
  expect(text).toContain(prefix ? 'could not parse' : 'untrusted RSpec counts');
  if (!prefix) {
    expect(text).toContain(
      kind === 'pending' ? 'pending example records: 1' : 'reported errors outside examples: 1',
    );
  }
  expect(text).toContain(kind === 'pending' ? 'waiting for upstream' : 'LoadError: missing schema');
  expect(text).toContain('exit: 0');
  expect(text).toContain(details.stdoutPath);
  expect(text).toContain('stderr: separate note');
});

it('recovers a profiled failing report in mixed stdout without dropping the failure or side bytes', async () => {
  const doc = report();
  const f = doc.examples[0];
  const { exception, ...example } = f;
  doc.profile = {
    ...profiled().profile,
    examples: [example],
    groups: [
      {
        count: 1,
        description: 'group',
        start: '2026-12-10 20:30:00 -0500',
        total_time: 0.001,
        average: 0.001,
        location: './spec/notifications_spec.rb:1',
      },
    ],
  };
  const { text, details } = await replay('app notice\n' + JSON.stringify(doc), err);
  expect(text).toContain(`1 failed, 0 passed; exit 1\nprofile: see ${details.stdoutPath}`);
  expect(text).toContain(
    `${f.id} def:${f.line_number}  ${f.full_description}\n  ${exception.class}:`,
  );
  expect(text).toContain(
    exception.message.split('\n').find((s: string) => s.includes('expected:')),
  );
  expect(text).toContain(`  at ${exception.backtrace[0]}`);
  expect(text).toContain(`stdout before report: app notice\n\nstderr: ${err}`);
});

it.each(['', 'app notice\n'])(
  'rejects positional report records with prefix %j',
  async (prefix) => {
    const doc = profiled();
    const s = doc.summary;
    doc.summary = [
      s.example_count,
      s.failure_count,
      s.pending_count,
      s.errors_outside_of_examples_count,
      s.duration,
    ];
    const { text, details } = await replay(
      prefix + JSON.stringify(doc),
      'independent warning\n',
      0,
    );
    expect(text).not.toContain('1 passed');
    expect(text).toContain('exit: 0');
    expect(text).toContain(details.stdoutPath);
    expect(text).toContain('stderr: independent warning');
  },
);

it('does not report a pass from contradictory duplicate legacy fields', async () => {
  const doc = profiled();
  delete doc.profile;
  doc.version = '3.13.5';
  const raw = JSON.stringify(doc).replace(
    '"failure_count":0',
    '"failure_count":1,"failure_count":0',
  );
  const { text, details } = await replay(raw, '', 0);
  expect(text).toContain('duplicate RSpec JSON field');
  expect(text).not.toContain('1 passed');
  expect(text).toContain(`exit: 0`);
  expect(text).toContain(details.stdoutPath);
});

it('keeps a whole report outcome even if its leading whitespace exceeds the side display limit', async () => {
  const doc = profiled();
  delete doc.profile;
  const { text, details } = await replay(' '.repeat(16385) + JSON.stringify(doc), '', 0);
  expect(text).toContain('\n1 passed\n');
  expect(text).not.toContain('unverified');
  expect(text).toContain('earlier bytes omitted');
  expect(text).toContain(details.stdoutPath);
});

it('does not use an arbitrary profile object to recover mixed stdout', async () => {
  const doc = profiled();
  doc.profile = { examples: [], total: 1, slowest: 0, unexpected: { examples: [] } };
  const { text } = await replay('wrapper\n' + JSON.stringify(doc), '', 0);
  expect(text).toContain('could not parse');
  expect(text).not.toContain('1 passed');
});

it('retains report order, repeated literal selectors, shared definitions, seed zero and the full diff', async () => {
  const doc = report();
  const f = doc.examples[0];
  f.id = "./it's [shared] spec.rb[1:1:2]";
  f.exception.message = '\nDiff:\n- thé\n+ café\n\n  second paragraph\n';
  f.exception.backtrace = ['lib/helper.rb:9:in `check`', './spec/caller.rb:12:in `test`'];
  const pending = {
    ...f,
    status: 'pending',
    exception: undefined,
    pending_message: 'waiting for stock',
  };
  doc.examples = [pending, { ...f, pending_message: 'unexpected fix' }, { ...f, line_number: 7 }];
  Object.assign(doc.summary, {
    example_count: 3,
    failure_count: 2,
    pending_count: 1,
    errors_outside_of_examples_count: 1,
  });
  doc.summary_line = '3 examples, 2 failures, 1 pending, 1 error occurred outside of examples';
  doc.seed = 0;
  doc.messages = [
    'Run options: exclude {x: true}',
    'LoadError: missing tea\n./spec/setup.rb:3',
    'last runner message',
  ];
  const before = 'before {unrelated}\n{"app":"}\\\"{"}\n';
  const after = 'finished {last}\n';
  const { text, details, cwd } = await replay(
    before + JSON.stringify(doc) + after,
    'finished {last}\n',
    7,
    { artifactPaths: ['report.json'] },
  );
  expect(text).toContain(
    '2 failed, 0 passed, 1 pending, 1 error outside examples\nexit: 7\nseed: 0\nfilter: exclude {x: true}\nrunner:\n  LoadError: missing tea\n  ./spec/setup.rb:3\nrunner: last runner message',
  );
  const title = `${f.id} def:${f.file_path}:`;
  const headers = text.split('\n').filter((line) => line.startsWith(title));
  expect(headers).toEqual([4, 4, 7].map((n) => `${title}${n}  ${f.full_description}`));
  expect(text).toContain(`${headers[0]}\n  pending: waiting for stock\n${headers[1]}`);
  expect(text).toContain(
    `  at ./spec/caller.rb:12:in \`test\`\n  pending reason: unexpected fix\n${headers[2]}`,
  );
  expect(
    text.split(
      `  ${f.exception.class}:\n\n    Diff:\n    - thé\n    + café\n\n      second paragraph\n\n  at lib/helper.rb:9:in \`check\``,
    ),
  ).toHaveLength(3);
  expect(text).toContain(
    'stdout before report:\n  before {unrelated}\n  {"app":"}\\\"{"}\n\nstdout after report: finished {last}\n\nstderr: finished {last}\n',
  );
  expect(text).toContain(
    `report: ${JSON.stringify(path.join(cwd, 'report.json'))}\nlog: ${details.logPath}`,
  );
});

it('shows failed report at exit zero, and zero selected at nonzero exit', async () => {
  const doc = report();
  expect((await replay(JSON.stringify(doc), '', 0)).text).toContain('1 failed, 0 passed\nexit: 0');
  doc.examples = [];
  doc.summary_line = '0 examples, 0 failures';
  doc.messages = ['\nAll examples were filtered out'];
  Object.assign(doc.summary, { example_count: 0, failure_count: 0 });
  const { text } = await replay(JSON.stringify(doc), '', 9);
  expect(text).toContain(
    'command exited 9; 0 examples\nexit: 9\nfilter: All examples were filtered out',
  );
});

const notice =
  'invalid option: --other-option\n\nPlease use --help for a listing of valid options\n';
it('shortens only the complete stock option diagnostic with empty stdout and actual exit one', async () => {
  expect((await replay('', notice)).text).toBe(
    'no report; exit 1\nstderr: invalid option: --other-option\n  --help lists options',
  );
  expect((await replay('', notice.replace('--other-option', '-Z'))).text).toContain(
    'stderr: invalid option: -Z\n  --help lists options',
  );
  for (const [stdout, stderr, exit] of [
    ['', notice + '\n', 1],
    [' ', notice, 1],
    ['', notice, 2],
    ['', notice.trimEnd(), 1],
    ['', notice + 'driver diagnosis', 1],
  ] as const) {
    const { text, details } = await replay(stdout, stderr, exit);
    expect(text).not.toContain('--help lists options');
    expect(text).toContain('Please use --help for a listing of valid options');
    expect(text).toContain(`exit: ${exit}`);
    expect(text).toContain(`log: ${details.logPath}`);
  }
});

const raw = JSON.stringify(report());
it.each([
  ['second report', raw + 'between\n' + raw],
  ['truncated', raw.slice(0, -3)],
  ['embedded', 'unclosed {\n' + raw],
  ['conflicting counts', raw.replace('"failure_count":1', '"failure_count":0')],
  ['conflicting summary line', raw.replace('1 example, 1 failure', '1 example, 0 failures')],
  ['duplicate key', raw.replace('"failure_count":1', '"failure_count":0,"failure_count":1')],
  ['unsafe name', raw.replace('"full_description":"', '"full_description":"two\\nlines: ')],
  ['missing class', raw.replace(/"class":"[^"]+",/, '')],
  [
    'object instead of fallback message',
    JSON.stringify({
      ...report(),
      examples: [{ ...report().examples[0], full_description: {}, exception: null }],
    }),
  ],
  ['empty class', raw.replace(/"class":"[^"]+"/, '"class":""')],
  ['malformed seed', raw.replace('{', '{"seed":null,')],
  ['redirected', ''],
  ['oversize prefix', 'app'.repeat(400000) + '\n' + raw],
])('uses labeled saved evidence, not a compact outcome, for %s', async (kind, stdout) => {
  const command = 'rspec --format json' + (kind === 'redirected' ? ' --out report.json' : '');
  const { text, details } = await replay(stdout, 'driver warning\n', 0, { command });
  expect(text).toContain('exit: 0');
  expect(text).toContain('stderr: driver warning');
  expect(text).toContain(details.stdoutPath);
  expect(text).toContain(`log: ${details.logPath}`);
  expect(text).not.toContain(' def:4  ');
  if (kind === 'redirected') expect(text).toContain('Check which formatter');
  if (kind === 'oversize prefix') {
    expect(text).toContain('earlier bytes omitted');
    expect(Buffer.byteLength(text)).toBeLessThan(20000);
  }
  if (kind === 'conflicting counts') {
    expect(text).toContain('untrusted RSpec counts');
    expect(text).not.toContain('1 passed');
  }
});

it('does not lose a report failure when a separate stderr excerpt is clipped or unsafe', async () => {
  const { text, details } = await replay(out, 'é'.repeat(10000) + '\r\nunique diagnostic\n');
  expect(text).toContain('1 failed, 0 passed');
  expect(text).toContain(' def:4  Delivery notifications');
  expect(text).toContain('earlier bytes omitted');
  expect(text).toContain(details.stderrPath);
  expect(text).toContain('unique diagnostic');
  expect(text).toContain(`log: ${details.logPath}`);
});

it('keeps base failure and runner diagnostics when supplemental metadata cannot fit', async () => {
  const doc = report();
  doc.examples[0].pending_message = 'x'.repeat(16 * 1024 * 1024);
  doc.messages = ['runner diagnosis: no inventory schema'];
  const { text, details } = await replay(JSON.stringify(doc), err);
  expect(text).toContain(doc.examples[0].id);
  expect(text).toContain(doc.examples[0].exception.class);
  expect(text).toContain('runner: runner diagnosis: no inventory schema');
  expect(text).toContain('earlier bytes omitted');
  expect(text).toContain(details.stdoutPath);
  expect(text).toContain(`stderr: ${err}`);
  expect(text).not.toContain('protocol response exceeds');
  expect(Buffer.byteLength(text)).toBeLessThan(20000);
}, 30000);

it('keeps a source-labeled protocol error when required evidence alone exceeds the frame', async () => {
  const doc = report();
  doc.examples[0].exception.message = 'é'.repeat(8 * 1024 * 1024);
  const { text, details } = await replay(JSON.stringify(doc), 'independent stderr\n');
  expect(text).toContain('native protocol response exceeds 16 MiB');
  expect(text).toContain('exit: 1');
  expect(text).toContain(details.stdoutPath);
  expect(text).toContain('stderr: independent stderr');
  expect(Buffer.byteLength(text)).toBeLessThan(20000);
}, 30000);
