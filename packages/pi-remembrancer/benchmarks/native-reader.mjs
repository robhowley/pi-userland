// Reproducible local comparison against the frozen pre-rewrite TS reader.
// Run from the source package after pnpm install and npm run build:native.
// Results are synthetic warm-filesystem-cache observations, not CI thresholds.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const script = fileURLToPath(import.meta.url);
const packageRoot = path.resolve(path.dirname(script), '..');

if (process.argv[2] === '--child') {
  const [engine, root, caseName] = process.argv.slice(3);
  const cases = JSON.parse(readFileSync(path.join(root, 'cases.json'), 'utf8'));
  const file =
    engine === 'typescript'
      ? path.join(root, 'legacy.js')
      : path.join(root, 'package', 'extensions', 'remembrancer', 'evidence.js');
  const { readSession } = await import(pathToFileURL(file).href);
  const before = performance.now();
  const cpu = process.cpuUsage();
  const trees = cases[caseName].files.map((source) => readSession(source));
  const elapsedMs = performance.now() - before;
  const used = process.cpuUsage(cpu);
  // Compare complete compact output, not merely visible text or entry counts.
  const digest = createHash('sha256')
    .update(
      JSON.stringify(
        trees.map((tree) => ({
          ...tree,
          entries: [...tree.entries],
        })),
      ),
    )
    .digest('hex');
  console.log(
    JSON.stringify({
      engine,
      caseName,
      elapsedMs,
      cpuMs: (used.user + used.system) / 1000,
      peakRssMiB: process.resourceUsage().maxRSS / 1024,
      digest,
      entries: trees.reduce((total, tree) => total + tree.entries.size, 0),
      textBytes: trees.reduce((total, tree) => total + tree.textBytes, 0),
    }),
  );
} else {
  const samples = Number(process.argv[2] || 5);
  if (!Number.isSafeInteger(samples) || samples < 1 || samples > 30)
    throw new Error('Usage: node benchmarks/native-reader.mjs [sample-count: 1..30]');
  const root = mkdtempSync(path.join(tmpdir(), 'remembrancer-reader-benchmark-'));
  try {
    const require = createRequire(path.join(packageRoot, 'package.json'));
    const ts = require('typescript');
    writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
    const compiled = path.join(root, 'package', 'extensions', 'remembrancer');
    mkdirSync(compiled, { recursive: true });
    function transpile(from, to) {
      writeFileSync(
        to,
        ts.transpileModule(readFileSync(from, 'utf8'), {
          compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText,
      );
    }
    for (const name of ['evidence', 'native-reader', 'warnings'])
      transpile(
        path.join(packageRoot, 'extensions', 'remembrancer', `${name}.ts`),
        path.join(compiled, `${name}.js`),
      );
    transpile(
      path.join(packageRoot, '__tests__', 'fixtures', 'legacy-session-reader.ts'),
      path.join(root, 'legacy.js'),
    );
    symlinkSync(path.join(packageRoot, 'native'), path.join(root, 'package', 'native'), 'junction');
    const cases = {};
    const message = (id, parentId, role, content) => ({
      type: 'message',
      id,
      parentId,
      timestamp: '2026-01-30T00:00:00.000Z',
      message: { role, content: [{ type: 'text', text: content }] },
    });
    function session(name, records) {
      const file = path.join(root, `${name}.jsonl`);
      const fd = openSync(file, 'w');
      try {
        writeSync(fd, `${JSON.stringify({ type: 'session', id: name, cwd: '/benchmark' })}\n`);
        for (const record of records) writeSync(fd, `${JSON.stringify(record)}\n`);
      } finally {
        closeSync(fd);
      }
      return file;
    }
    const ordinary = session(
      'ordinary',
      (function* () {
        let parentId = null;
        for (let i = 0; i < 128; i += 1) {
          yield message(`u${i}`, parentId, 'user', `Please implement change ${i}. `.repeat(4));
          yield message(`t${i}`, `u${i}`, 'toolResult', 'x'.repeat(16 * 1024));
          yield message(
            `a${i}`,
            `t${i}`,
            'assistant',
            `Implemented change ${i}; follow up with tests. `.repeat(5),
          );
          parentId = `a${i}`;
        }
      })(),
    );
    const heavy = [];
    for (let i = 0; i < 7; i += 1) {
      const size = (i === 6 ? 31 : 28) * 1024 * 1024;
      heavy.push(
        session(`heavy-${i}`, [
          message('u', null, 'user', 'I will follow up.'),
          {
            ...message('t', 'u', 'toolResult', ''),
            message: {
              role: 'toolResult',
              content: [
                { type: 'image', data: 'i'.repeat(size / 2) },
                { type: 'text', text: 't'.repeat(size / 2) },
              ],
            },
          },
          message('a', 't', 'assistant', 'Remember the follow-up.'),
        ]),
      );
    }
    const text = session(
      'visible-text',
      (function* () {
        for (let i = 0; i < 8000; i += 1)
          yield message(
            `m${i}`,
            i === 0 ? null : `m${i - 1}`,
            i % 2 ? 'assistant' : 'user',
            'a'.repeat(400),
          );
      })(),
    );
    for (const [name, files] of [
      ['ordinary', [ordinary]],
      ['ordinary-100-reads', Array(100).fill(ordinary)],
      ['tool-image-archive', heavy],
      ['visible-text', [text]],
    ])
      cases[name] = { files, rawBytes: files.reduce((sum, file) => sum + statSync(file).size, 0) };
    writeFileSync(path.join(root, 'cases.json'), JSON.stringify(cases));
    const observations = [];
    for (const caseName of Object.keys(cases)) {
      for (let sample = 0; sample < samples; sample += 1) {
        // Alternate the order so one engine is not always the immediate second reader.
        for (const engine of sample % 2 ? ['rust', 'typescript'] : ['typescript', 'rust']) {
          const result = spawnSync(process.execPath, [script, '--child', engine, root, caseName], {
            encoding: 'utf8',
            timeout: 120000,
            maxBuffer: 1024 * 1024,
          });
          assert.equal(result.status, 0, `${result.error || ''}${result.stderr}`);
          observations.push({ sample, ...JSON.parse(result.stdout) });
        }
      }
      const digests = new Set(
        observations.filter((item) => item.caseName === caseName).map((item) => item.digest),
      );
      assert.equal(digests.size, 1, `${caseName} output parity failed`);
    }
    const median = (values) => {
      values.sort((a, b) => a - b);
      const middle = Math.floor(values.length / 2);
      return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
    };
    const summary = [];
    for (const caseName of Object.keys(cases))
      for (const engine of ['typescript', 'rust']) {
        const rows = observations.filter(
          (item) => item.caseName === caseName && item.engine === engine,
        );
        summary.push({
          caseName,
          engine,
          rawMiB: cases[caseName].rawBytes / 1024 / 1024,
          files: cases[caseName].files.length,
          elapsedMs: median(rows.map((item) => item.elapsedMs)),
          cpuMs: median(rows.map((item) => item.cpuMs)),
          peakRssMiB: median(rows.map((item) => item.peakRssMiB)),
        });
      }
    console.log(
      JSON.stringify(
        {
          node: process.version,
          platform: `${process.platform}-${process.arch}`,
          samples,
          note: 'Fresh process per sample; warm filesystem cache; includes lazy addon load, compact JSON transfer and Map construction. Peak RSS is the whole child process. ordinary-100-reads repeatedly reads one ordinary file.',
          summary,
          observations,
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
