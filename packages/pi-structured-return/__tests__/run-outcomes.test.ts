import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { ExtensionAPI, ExtensionContext } from '@mariozechner/pi-coding-agent';
import structuredReturn from '../extensions/structured-return/index';
import { nativeParse } from './native-parity-helper';
import type { ObservedRunArgs, RunContext } from '../extensions/structured-return/types';

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function temporary() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sr-outcomes-')));
  directories.push(dir);
  return dir;
}
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
const node = (script: string) => `${quote(process.execPath)} -e ${quote(script)}`;
const zero = '<testsuite tests="0"/>';
const failed =
  '<testsuite tests="1" failures="1"><testcase name="broken" file="test [x], y.py"><failure message="report-only failure"/></testcase></testsuite>';
function tool(cwd: string) {
  let execute!: (
    id: string,
    args: ObservedRunArgs,
    signal: AbortSignal | undefined,
    update: undefined,
    ctx: ExtensionContext,
  ) => Promise<{
    content: { text: string }[];
    details: Record<string, unknown>;
  }>;
  structuredReturn({
    registerTool(value: { execute: typeof execute }) {
      execute = value.execute;
    },
  } as unknown as ExtensionAPI);
  return (args: ObservedRunArgs, signal?: AbortSignal) =>
    execute('outcomes', args, signal, undefined, { cwd } as ExtensionContext);
}
it('shows an unparsed Cargo failure cause even when a warning was parsed', async () => {
  const cwd = temporary();
  const warning = JSON.stringify({
    reason: 'compiler-message',
    message: { level: 'warning', message: 'unused variable', spans: [], code: null },
  });
  const finished = JSON.stringify({ reason: 'build-finished', success: false });
  const cause = 'error: failed to write build artifact: No space left on device';
  const result = await tool(cwd)({
    command: node(`console.log(${JSON.stringify(warning)}); console.error(${JSON.stringify(cause)}); console.log(${JSON.stringify(finished)}); process.exitCode = 101;`),
    parseAs: 'cargo-build',
  });
  const text = result.content[0].text;
  expect(result.details.exitCode).toBe(101);
  expect(text).toContain('build failed, 1 warning');
  expect(text).toContain('unused variable  [warning]');
  expect(text).toContain(cause);
  expect(text).toContain(`log: ${result.details.logPath}`);
});

function parserContext(cwd: string, files: string[]): RunContext {
  const stdoutPath = path.join(cwd, 'stdout');
  fs.writeFileSync(stdoutPath, '');
  return {
    command: 'fixture',
    argv: [],
    cwd,
    artifactPaths: files,
    stdoutPath,
    stderrPath: stdoutPath,
    logPath: stdoutPath,
  };
}

it.each(['junit-xml', 'checkstyle-xml'])(
  '%s distinguishes absent, empty, wrong-format, malformed and unreadable reports from zero',
  async (parser) => {
    const cwd = temporary();
    const valid = parser === 'junit-xml' ? zero : '<checkstyle/>';
    for (const [name, content, label] of [
      ['missing', null, 'missing report'],
      ['empty', ' \n', 'empty report'],
      ['wrong', '<other/>', 'wrong-format'],
      ['malformed', '<testsuite>', 'malformed XML report'],
      ['unreadable', null, 'unreadable report'],
      ['zero', valid, null],
    ] as const) {
      const file = path.join(cwd, name);
      if (content !== null) fs.writeFileSync(file, content);
      if (name === 'unreadable') fs.mkdirSync(file);
      const parsed = await nativeParse(parser, parserContext(cwd, [file]));
      expect(parsed.status, name).toBe(label ? 'error' : 'pass');
      if (label) expect(parsed.summary, name).toContain(label);
      else expect(parsed.summary).toBe(parser === 'junit-xml' ? '0 passed' : 'no lint errors');
    }
  },
);

it.each(['junit-xml', 'checkstyle-xml'])(
  '%s keeps valid siblings and complete records from a truncated report',
  async (parser) => {
    const cwd = temporary();
    const junit = parser === 'junit-xml';
    const record = junit
      ? '<testcase name="complete" file="partial test.py"><failure message="kept record"/></testcase>'
      : '<error message="kept record" line="8"/>';
    const complete = path.join(cwd, 'complete.xml');
    const partial = path.join(cwd, 'partial.xml');
    const wrong = path.join(cwd, 'wrong.xml');
    const missing = path.join(cwd, 'missing.xml');
    fs.writeFileSync(
      complete,
      junit
        ? failed
        : '<checkstyle><file name="kept.java"><error message="sibling" line="3"/></file></checkstyle>',
    );
    fs.writeFileSync(
      partial,
      junit
        ? `<testsuite>${record}<testcase name="unfinished"><failure>`
        : `<checkstyle><file name="partial.java">${record}<error message="unfinished"`,
    );
    fs.writeFileSync(wrong, '<other/>');
    for (const files of [
      [complete, partial, wrong, missing],
      [missing, wrong, partial, complete],
    ]) {
      const parsed = await nativeParse(parser, parserContext(cwd, files));
      expect(parsed.status).toBe('error');
      expect(parsed.summary).toContain('partial');
      expect(parsed.summary).toContain('malformed XML report');
      expect(parsed.summary).toContain('wrong-format');
      expect(parsed.summary).toContain('missing report');
      expect(
        parsed.failures
          ?.map(({ file, message }) => ({ file, message }))
          .sort((a, b) => a.message!.localeCompare(b.message!)),
      ).toEqual([
        { file: junit ? 'partial test.py' : 'partial.java', message: 'kept record' },
        {
          file: junit ? 'test [x], y.py' : 'kept.java',
          message: junit ? 'report-only failure' : 'sibling',
        },
      ]);
    }
  },
);

it('compares testcase counts, keeps partial findings, and accepts aggregate-only totals and multiple problems per test', async () => {
  const cwd = temporary();
  const file = path.join(cwd, 'counts.xml');
  const parse = async (xml: string) => {
    fs.writeFileSync(file, xml);
    return nativeParse('junit-xml', parserContext(cwd, [file]));
  };
  for (const xml of [
    '<testsuite tests="3"><testcase name="a"><failure message="kept"/></testcase></testsuite>',
    '<testsuites tests="3"><testsuite><testcase name="a"><failure message="kept"/></testcase></testsuite></testsuites>',
  ]) {
    const parsed = await parse(xml);
    expect(parsed.status).toBe('error');
    expect(parsed.summary).toContain('partial report');
    expect(parsed.summary).not.toContain('passed');
    expect(parsed.failures?.[0].message).toBe('kept');
  }
  for (const xml of [
    '<testsuites tests="3"><testsuite tests="2"/></testsuites>',
    '<testsuite tests="0" skipped="1"/>',
    '<testsuite tests="1" failures="0"><testcase name="a"><failure message="kept"/></testcase></testsuite>',
    '<testsuite tests="invalid"/>',
  ]) {
    const parsed = await parse(xml);
    expect(parsed.status).toBe('error');
    expect(parsed.summary).not.toContain('passed');
  }
  const aggregate = await parse('<testsuites tests="3" failures="1"><testsuite/></testsuites>');
  expect(aggregate.status).toBe('fail');
  expect(aggregate.summary).toBe('1 failed, 2 passed');
  const overlapping = await parse(
    '<testsuite tests="1" failures="1" errors="1"><testcase name="a"><failure message="call"/><error message="teardown"/></testcase></testsuite>',
  );
  expect(overlapping.status).toBe('fail');
  expect(overlapping.summary).toBe('reported: 1 tests, 1 failures, 1 errors, 0 skipped');
  expect(overlapping.summary).not.toContain('partial');
  expect(overlapping.failures?.map(({ message }) => message)).toEqual(['call', 'teardown']);
  // Some producers emit separate records for call failure and teardown error.
  // Identifiable call/teardown pairs and overlapping problems need not be partial.
  for (const records of [
    '<testcase name="a"><failure message="call"/><error message="teardown"/></testcase>',
    '<testcase name="a"><failure message="call"/></testcase><testcase name="a"><error message="teardown"/></testcase>',
  ]) {
    const parsed = await parse(
      `<testsuite tests="3" failures="1" errors="1" skipped="1">${records}<testcase name="b"/><testcase name="c"><skipped/></testcase></testsuite>`,
    );
    expect(parsed.status).toBe('fail');
    expect(parsed.summary).toBe('reported: 3 tests, 1 failures, 1 errors, 1 skipped');
    expect(parsed.summary).not.toContain('partial');
    expect(parsed.failures?.map(({ message }) => message)).toEqual(['call', 'teardown']);
  }
});

it.each(['failures', 'errors', 'skipped'])(
  'rejects individual %s counts above the declared test total at every suite level',
  async (outcome) => {
    const cwd = temporary();
    const file = path.join(cwd, 'counts.xml');
    for (const xml of [
      `<testsuite tests="1" ${outcome}="2"/>`,
      `<testsuites tests="1" ${outcome}="2"/>`,
      `<testsuites><testsuite tests="1" ${outcome}="2"/><testsuite tests="2" failures="1"><testcase name="a"><failure message="kept"/></testcase><testcase name="b"/></testsuite></testsuites>`,
    ]) {
      fs.writeFileSync(file, xml);
      const parsed = await nativeParse('junit-xml', parserContext(cwd, [file]));
      expect(parsed.status, xml).toBe('error');
      expect(parsed.summary).toContain(`${outcome} exceed total tests`);
      expect(parsed.summary).not.toContain('passed');
      expect(parsed.failures?.map(({ message }) => message)).toEqual(
        xml.includes('message="kept"') ? ['kept'] : [],
      );
    }
  },
);

it.each([
  ['zero tests', 0, '<testcase name="a"/>', []],
  ['distinct passing tests', 1, '<testcase name="a"/><testcase name="b"/>', []],
  [
    'distinct failing tests',
    1,
    '<testcase name="a"><failure message="call"/></testcase><testcase name="b"><error message="teardown"/></testcase>',
    ['call', 'teardown'],
  ],
  [
    'distinct classes',
    1,
    '<testcase name="a" classname="A"><failure message="call"/></testcase><testcase name="a" classname="B"><error message="teardown"/></testcase>',
    ['call', 'teardown'],
  ],
  [
    'distinct files',
    1,
    '<testcase name="a" file="a.py"><failure message="call"/></testcase><testcase name="a" file="b.py"><error message="teardown"/></testcase>',
    ['call', 'teardown'],
  ],
  [
    'unnamed records',
    1,
    '<testcase><failure message="call"/></testcase><testcase><error message="teardown"/></testcase>',
    ['call', 'teardown'],
  ],
] as const)('rejects excess testcase records for %s', async (_label, tests, records, messages) => {
  const cwd = temporary();
  const file = path.join(cwd, 'counts.xml');
  for (const xml of [
    `<testsuite tests="${tests}">${records}</testsuite>`,
    `<testsuites tests="${tests}"><testsuite>${records}</testsuite></testsuites>`,
  ]) {
    fs.writeFileSync(file, xml);
    const parsed = await nativeParse('junit-xml', parserContext(cwd, [file]));
    expect(parsed.status, xml).toBe('error');
    expect(parsed.summary).toContain('partial report');
    expect(parsed.summary).not.toContain('passed');
    expect(parsed.failures?.map(({ message }) => message)).toEqual(messages);
  }
});

it.each([0, 2])(
  'keeps a fresh pytest interrupt report incomplete through command exit %s and rendering',
  async (exitCode) => {
    const cwd = temporary();
    const fixture = path.join(import.meta.dirname, 'fixtures/junit/pytest/interrupt.xml');
    const file = path.join(cwd, 'report.xml');
    const marker = 'fixture command stopped before recording a test outcome';
    const command = node(
      `require('node:fs').copyFileSync(${JSON.stringify(fixture)},'report.xml');process.stdout.write(${JSON.stringify(marker)});process.exitCode=${exitCode};`,
    );
    const result = await tool(cwd)({ command, parseAs: 'junit-xml', artifactPaths: [file] });
    expect(result.details).toMatchObject({
      exitCode,
      parser: 'junit-xml',
      cancelled: false,
      terminationSignal: null,
      reportPaths: [file],
    });
    expect(result.content[0].text).toBe(
      [
        `${command} → cwd: ${cwd}`,
        `partial report results; reported: 0 tests, 0 failures, 0 errors, 0 skipped; partial report ${JSON.stringify(file)}: declared 0 tests, represented at least 1 distinct testcases/aggregate tests`,
        `exit: ${exitCode}`,
        `report: ${JSON.stringify(file)}`,
        `log: ${result.details.logPath}`,
        marker,
      ].join('\n'),
    );
  },
);

it('accepts same-test call and teardown records through an undeclared nested suite', async () => {
  const cwd = temporary();
  const file = path.join(cwd, 'counts.xml');
  for (const call of ['', '<failure message="call"/>']) {
    fs.writeFileSync(
      file,
      `<testsuites tests="1"><testsuite><testcase name="a" classname="A" file="a.py">${call}</testcase><testcase name="a" classname="A" file="a.py"><error message="teardown"/></testcase></testsuite></testsuites>`,
    );
    const parsed = await nativeParse('junit-xml', parserContext(cwd, [file]));
    expect(parsed.status).toBe('fail');
    expect(parsed.summary).not.toContain('partial');
    expect(parsed.failures?.map(({ message }) => message)).toEqual(
      call ? ['call', 'teardown'] : ['teardown'],
    );
  }
});

it('rejects contradictory skipped totals while accepting matching and aggregate-only reports', async () => {
  const cwd = temporary();
  const file = path.join(cwd, 'skipped.xml');
  const parse = async (xml: string) => {
    fs.writeFileSync(file, xml);
    return nativeParse('junit-xml', parserContext(cwd, [file]));
  };
  const parsed = await parse(
    '<testsuite tests="1" skipped="0"><testcase name="x"><skipped/></testcase></testsuite>',
  );
  expect(parsed.status).toBe('error');
  expect(parsed.summary).toContain('partial report');
  expect(parsed.summary).toContain('declared 0 skipped, represented 1 skipped');
  expect(parsed.summary).not.toContain('passed');
  for (const xml of [
    '<testsuite tests="1" skipped="1"><testcase name="x"><skipped/></testcase></testsuite>',
    '<testsuite tests="1" skipped="1"/>',
  ]) {
    const valid = await parse(xml);
    expect(valid.status).toBe('pass');
    expect(valid.summary).toBe('0 passed, 1 skipped');
  }
});

it.each(['failures', 'errors'])(
  'marks contradictory %s totals incomplete without discarding diagnostics',
  async (outcome) => {
    const cwd = temporary();
    const file = path.join(cwd, 'counts.xml');
    const problem = outcome === 'failures' ? 'failure' : 'error';
    for (const [xml, messages, declared] of [
      [
        `<testsuites tests="1" ${outcome}="1"><testsuite tests="1" ${outcome}="0"><testcase name="a"/></testsuite></testsuites>`,
        [],
        1,
      ],
      [
        `<testsuite tests="2" ${outcome}="1"><testcase name="a"><${problem} message="one"/></testcase><testcase name="b"><${problem} message="two"/></testcase></testsuite>`,
        ['one', 'two'],
        1,
      ],
      [
        `<testsuite tests="1" failures="${outcome === 'failures' ? 0 : 1}" errors="${outcome === 'errors' ? 0 : 1}"><testcase name="a"><failure message="call"/><error message="teardown"/></testcase></testsuite>`,
        ['call', 'teardown'],
        0,
      ],
      [
        `<testsuite tests="1" ${outcome}="0"><testcase name="a"><${problem} message="known"/></testcase><testsuite/></testsuite>`,
        ['known'],
        0,
      ],
    ] as const) {
      fs.writeFileSync(file, xml);
      const parsed = await nativeParse('junit-xml', parserContext(cwd, [file]));
      expect(parsed.status).toBe('error');
      expect(parsed.summary).toContain('partial report');
      expect(parsed.summary).toContain(`declared ${declared} ${outcome}`);
      expect(parsed.summary).not.toContain('passed');
      expect(parsed.failures?.map(({ message }) => message)).toEqual(messages);
    }
    for (const xml of [
      `<testsuite tests="3" ${outcome}="1"/>`,
      `<testsuites tests="3" ${outcome}="1"><testsuite tests="3" ${outcome}="1"/></testsuites>`,
      `<testsuites tests="3" ${outcome}="1"><testsuite tests="3"/></testsuites>`,
    ]) {
      fs.writeFileSync(file, xml);
      const parsed = await nativeParse('junit-xml', parserContext(cwd, [file]));
      expect(parsed.status).toBe('fail');
      expect(parsed.summary).not.toContain('partial');
    }
  },
);

it.each([false, true])(
  'keeps stdout findings with an auxiliary report (fresh=%s)',
  async (fresh) => {
    const cwd = temporary();
    const file = path.join(cwd, 'auxiliary.xml');
    fs.writeFileSync(file, zero);
    fs.utimesSync(file, 100, 100);
    const output = JSON.stringify([
      { filePath: 'a.js', messages: [{ message: 'current stdout finding' }] },
    ]);
    const command = node(
      `${fresh ? "require('node:fs').writeFileSync('auxiliary.xml','<other/>');" : ''}process.stdout.write(${JSON.stringify(output)});`,
    );
    const result = await tool(cwd)({ command, parseAs: 'eslint-json', artifactPaths: [file] });
    expect(result.details.exitCode).toBe(0);
    expect(result.content[0].text).toContain('\n  a.js  current stdout finding');
    expect(result.content[0].text).not.toContain('no fresh reports');
    expect(result.content[0].text).not.toContain('freshness unverified');
  },
);

it.each(['junit-xml', 'checkstyle-xml'])(
  '%s requires fresh report evidence without claiming an exit-zero command failed',
  async (parser) => {
    const cwd = temporary();
    const file = path.join(cwd, 'report.xml');
    const xml =
      parser === 'junit-xml'
        ? failed
        : '<checkstyle><file name="a.java"><error message="report-only failure"/></file></checkstyle>';
    fs.writeFileSync(file, xml);
    fs.utimesSync(file, 100, 100);
    for (const fresh of [false, true]) {
      const command = fresh
        ? node(
            `require('node:fs').writeFileSync('report.xml',${JSON.stringify(xml)});require('node:fs').utimesSync('report.xml',200,200);`,
          )
        : 'true';
      const result = await tool(cwd)({ command, parseAs: parser, artifactPaths: [file] });
      const text = result.content[0].text.split(' → ')[1];
      expect(result.details.exitCode).toBe(0);
      expect(text).toContain('exit: 0');
      expect(text).not.toContain('command failed');
      expect(text).not.toContain('command exited');
      if (fresh) {
        expect(text).toContain('report-only failure');
        expect(text).not.toContain('freshness unverified');
      } else {
        expect(text).toContain('report freshness unverified');
        expect(text).toContain('no fresh reports');
        expect(text).not.toContain('report-only failure');
      }
    }
  },
);

it('rejects unchanged reports, accepts new glob matches, and exposes report-only evidence and exit/log with findings', async () => {
  const cwd = temporary();
  fs.writeFileSync(path.join(cwd, 'old.xml'), zero);
  const command = node(
    `require('node:fs').writeFileSync('new.xml',${JSON.stringify(failed)});process.exitCode=7;`,
  );
  const result = await tool(cwd)({ command, parseAs: 'junit-xml', artifactPaths: ['*.xml'] });
  const text = result.content[0].text;
  expect(result.details.exitCode).toBe(7);
  expect(text).toContain('stale reports (unchanged since before command)');
  expect(text).toContain('report-only failure');
  expect(text).toContain('exit: 7');
  expect(text).toContain(`log: ${result.details.logPath}`);
  expect(text).toContain(`report: ${JSON.stringify(path.join(cwd, 'new.xml'))}`);
  expect(fs.readFileSync(String(result.details.logPath), 'utf8')).toBe('');
  const staleOnly = await tool(cwd)({
    command: 'true',
    parseAs: 'junit-xml',
    artifactPaths: ['old.xml'],
  });
  expect(staleOnly.content[0].text).toContain('no fresh reports');
  expect(staleOnly.content[0].text).toContain('report freshness unverified');
  expect(staleOnly.content[0].text).not.toContain('0 passed');
  expect(staleOnly.content[0].text).toContain('exit: 0');
  expect(staleOnly.content[0].text).toContain(`log: ${staleOnly.details.logPath}`);
});

it('accepts byte-identical rewrites with changed metadata, punctuation paths, and explicit cwd', async () => {
  const parent = temporary();
  const cwd = path.join(parent, "project [x], 'quote'");
  fs.mkdirSync(cwd);
  const file = 'result [x], (zero).xml';
  const absolute = path.join(cwd, file);
  fs.writeFileSync(absolute, zero);
  fs.utimesSync(absolute, 100, 100);
  const before = fs.statSync(absolute, { bigint: true });
  const command = node(
    `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(file)},${JSON.stringify(zero)});fs.utimesSync(${JSON.stringify(file)},100,100);`,
  );
  const result = await tool(parent)({ cwd, command, parseAs: 'junit-xml', artifactPaths: [file] });
  expect(result.content[0].text).toContain('0 passed');
  expect(result.content[0].text).not.toContain('stale');
  expect(result.content[0].text).toContain(`cwd: ${cwd}`);
  expect(result.content[0].text).toContain(`report: ${JSON.stringify(absolute)}`);
  const after = fs.statSync(absolute, { bigint: true });
  expect(after.mtimeNs).toBe(before.mtimeNs);
  expect(after.ctimeNs).not.toBe(before.ctimeNs);
  const glob = await tool(parent)({
    cwd,
    command: node(`require('node:fs').writeFileSync('new.xml',${JSON.stringify(zero)})`),
    parseAs: 'junit-xml',
    artifactPaths: [path.join(cwd, 'n*.xml')],
  });
  expect(glob.content[0].text).toContain('0 passed');
});

it('keeps report paths portable and resolves locations against explicit cwd, not shell cd', async () => {
  const cwd = temporary();
  fs.mkdirSync(path.join(cwd, 'sub'));
  const report = path.join(temporary(), 'relocated report.xml');
  const command = `cd sub && ${node(`require('node:fs').writeFileSync(${JSON.stringify(report)},${JSON.stringify(failed)})`)}`;
  const result = await tool(temporary())({
    cwd,
    command,
    parseAs: 'junit-xml',
    artifactPaths: [report],
  });
  expect(result.content[0].text).toContain('test [x], y.py');
  expect(result.content[0].text).toContain(`report: ${JSON.stringify(report)}`);
  expect(result.content[0].text).toContain(`cwd: ${cwd}`);
});

it.each([
  ['missing', '', 'missing report'],
  ['empty', "require('node:fs').writeFileSync('report.xml','')", 'empty report'],
  ['wrong', "require('node:fs').writeFileSync('report.xml','<other/>')", 'wrong-format'],
  [
    'malformed',
    "require('node:fs').writeFileSync('report.xml','<testsuite>')",
    'malformed XML report',
  ],
  ['unreadable', "require('node:fs').mkdirSync('report.xml')", 'unreadable report'],
])(
  'exit-zero %s report still exposes exit and accessible log evidence',
  async (_name, script, label) => {
    const cwd = temporary();
    const result = await tool(cwd)({
      command: node(script),
      parseAs: 'junit-xml',
      artifactPaths: ['report.xml'],
    });
    expect(result.details.exitCode).toBe(0);
    expect(result.content[0].text).toContain(label);
    expect(result.content[0].text).toContain('exit: 0');
    expect(result.content[0].text).toContain(`log: ${result.details.logPath}`);
    expect(fs.existsSync(String(result.details.logPath))).toBe(true);
    expect(result.content[0].text).not.toContain('0 passed');
  },
);

it('shows the observed termination signal and log, even after emitting parseable findings', async () => {
  const cwd = temporary();
  const command = `printf '%s' ${quote('[{"filePath":"a.js","messages":[{"message":"before signal"}]}]')}; kill -TERM $$`;
  const result = await tool(cwd)({ command, parseAs: 'eslint-json' });
  expect(result.details).toMatchObject({ exitCode: 143, terminationSignal: 15, cancelled: false });
  expect(result.content[0].text).toContain('before signal');
  expect(result.content[0].text).toContain('command terminated by signal 15');
  expect(result.content[0].text).toContain('exit: 143');
  expect(result.content[0].text).toContain(`log: ${result.details.logPath}`);
});

it('cancellation preserves an observed successful exit rather than inventing 130', async () => {
  const cwd = temporary();
  const marker = path.join(cwd, 'started');
  const controller = new AbortController();
  const command = `exec ${node(`const fs=require('node:fs');process.on('SIGTERM',()=>process.exit(0));fs.writeFileSync(${JSON.stringify(marker)},'yes');process.stdout.write('started');setInterval(()=>{},1000);`)}`;
  const pending = tool(cwd)({ command, parseAs: 'eslint-json' }, controller.signal);
  try {
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(marker) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fs.existsSync(marker)).toBe(true);
    controller.abort();
    const result = await pending;
    expect(result.details).toMatchObject({ cancelled: true, exitCode: 0, terminationSignal: null });
    expect(result.content[0].text).toContain('command cancelled');
    expect(result.content[0].text).toContain('exit: 0');
    expect(result.content[0].text).toContain(`log: ${result.details.logPath}`);
  } finally {
    controller.abort();
    await pending.catch(() => {});
  }
}, 6000);
