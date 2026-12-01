import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundledPlatforms } from './verify-native.mjs';

const hostOnly = process.argv.includes('--host');
const glibc228 = process.argv.includes('--glibc-228');
if (glibc228) assert.equal(process.platform, 'linux', 'glibc smoke needs a native Linux host');
if (hostOnly) process.env.REMEMBRANCER_PACK_HOST_ONLY = '1';
const platforms = hostOnly ? [`${process.platform}-${process.arch}`] : bundledPlatforms;
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temporary = mkdtempSync(path.join(tmpdir(), 'remembrancer-pack-smoke-'));
const forbiddenDirectories = new Set([
  'node_modules',
  'target',
  '.git',
  '.github',
  '.cargo',
  '__tests__',
  'benchmarks',
]);

function filesIn(directory, relative = '') {
  return readdirSync(path.join(directory, relative)).flatMap((name) => {
    const file = relative ? `${relative}/${name}` : name;
    const stat = lstatSync(path.join(directory, file));
    assert.ok(!stat.isSymbolicLink(), `Packed files must not be symlinks: ${file}`);
    if (stat.isDirectory()) return filesIn(directory, file);
    assert.ok(stat.isFile(), `Unexpected non-regular file: ${file}`);
    return [file];
  });
}

function pack() {
  const args = ['pack', '--json', '--pack-destination', temporary];
  const options = { cwd: packageRoot, encoding: 'utf8' };
  const inheritedNpm = process.env.npm_execpath;
  if (inheritedNpm && path.basename(inheritedNpm) === 'npm-cli.js')
    return execFileSync(process.execPath, [inheritedNpm, ...args], options);
  if (process.platform !== 'win32') return execFileSync('npm', args, options);

  // npm.cmd cannot be passed to execFile on Windows. Invoke its JavaScript
  // entry point directly, without a shell or platform-dependent quoting.
  const candidates = [path.dirname(process.execPath), ...(process.env.PATH ?? '').split(';')];
  const npm = candidates
    .map((directory) =>
      path.join(directory.replace(/^"|"$/g, ''), 'node_modules/npm/bin/npm-cli.js'),
    )
    .find(existsSync);
  assert.ok(npm, 'Cannot locate npm-cli.js; install npm to run the package smoke');
  return execFileSync(process.execPath, [npm, ...args], options);
}

try {
  // prepack verifies every bundled binary against the current Rust sources.
  // It deliberately does not run this smoke, so npm pack cannot recurse.
  const output = pack();
  // Some npm versions prefix --json output with successful lifecycle logs.
  const metadata = JSON.parse(output.slice(output.lastIndexOf('\n[') + 1))[0];
  assert.equal(typeof metadata?.filename, 'string', 'npm pack did not report a filename');
  assert.equal(path.basename(metadata.filename), metadata.filename, 'Unsafe tarball filename');
  assert.ok(Array.isArray(metadata.files), 'npm pack did not report its file inventory');
  const packedFiles = new Set(metadata.files.map((entry) => entry.path));
  for (const file of packedFiles) {
    assert.equal(typeof file, 'string');
    assert.ok(
      !path.posix.isAbsolute(file) &&
        !file.includes('\\') &&
        file.split('/').every((part) => part && part !== '.' && part !== '..'),
      `Unsafe archive path: ${file}`,
    );
    assert.ok(
      file.split('/').every((part) => !forbiddenDirectories.has(part)),
      `Development files must not be packed: ${file}`,
    );
  }
  const required = [
    'package.json',
    'extensions/remembrancer/evidence.ts',
    'extensions/remembrancer/native-reader.ts',
    'extensions/remembrancer/warnings.ts',
    'scripts/build-native.mjs',
    'scripts/verify-native.mjs',
    ...platforms.map((platform) => `native/${platform}/build.json`),
    'native/THIRD_PARTY_LICENSES.txt',
    'native/RUST_LIBRARY_LICENSES.html',
    'native/session-reader/Cargo.toml',
    'native/session-reader/Cargo.lock',
    'native/session-reader/build.rs',
    'NATIVE_READER.md',
    'README.md',
    'LICENSE',
    ...platforms.map((platform) => `native/${platform}/session-reader.node`),
    ...filesIn(path.join(packageRoot, 'native/session-reader/src')).map(
      (file) => `native/session-reader/src/${file}`,
    ),
  ];
  for (const file of required) assert.ok(packedFiles.has(file), `Missing packed file: ${file}`);

  const tarball = path.join(temporary, metadata.filename);
  const archiveFiles = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
    .trimEnd()
    .split(/\r?\n/);
  assert.deepEqual(
    new Set(archiveFiles),
    new Set([...packedFiles].map((file) => `package/${file}`)),
    'Archive contents differ from npm pack inventory',
  );
  execFileSync('tar', ['-xzf', tarball, '-C', temporary]);
  const installed = path.join(temporary, 'package');
  assert.deepEqual(new Set(filesIn(installed)), packedFiles);
  for (const file of ['native/THIRD_PARTY_LICENSES.txt', 'native/RUST_LIBRARY_LICENSES.html']) {
    assert.deepEqual(
      readFileSync(path.join(installed, file)),
      readFileSync(path.join(packageRoot, file)),
      `Packed notices differ from checked-in source: ${file}`,
    );
  }
  const developmentPaths = [packageRoot, path.resolve(packageRoot, '../..')].flatMap((file) => [
    file,
    file.replaceAll('\\', '/'),
    file.replaceAll('\\', '\\\\'),
  ]);
  for (const file of packedFiles) {
    if (!/\.(?:[cm]?[jt]s|json|toml)$/.test(file)) continue;
    const contents = readFileSync(path.join(installed, file), 'utf8');
    for (const developmentPath of developmentPaths)
      assert.ok(!contents.includes(developmentPath), `Checkout path leaked into ${file}`);
  }

  const unrelated = path.join(temporary, 'unrelated-working-directory');
  mkdirSync(unrelated);
  const execution = {
    cwd: unrelated,
    env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
    stdio: 'inherit',
  };
  function runInstalled(args) {
    if (!glibc228) return execFileSync(process.execPath, args, execution);
    // Only the relocated tarball and official setup-node binary enter the old
    // runtime. No checkout, compiler, dependency directory or host libraries.
    return execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '--network=none',
        '-v',
        `${temporary}:${temporary}`,
        '-v',
        `${process.execPath}:/usr/local/bin/node:ro`,
        '-w',
        unrelated,
        'almalinux:8',
        '/bin/bash',
        '-ec',
        'test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.28"; exec /usr/local/bin/node "$@"',
        '--',
        ...args,
      ],
      execution,
    );
  }
  // Pull explicitly because the actual runtime runs without networking.
  if (glibc228) execFileSync('docker', ['pull', 'almalinux:8'], { stdio: 'inherit' });
  runInstalled([path.join(installed, 'scripts/verify-native.mjs'), ...(hostOnly ? [] : ['--all'])]);

  // Transpile the shipped TS with the workspace compiler; the installed
  // package receives no dependency directory or symlinks into the checkout.
  const require = createRequire(import.meta.url);
  const ts = require('typescript');
  const extension = path.join(installed, 'extensions/remembrancer');
  for (const name of ['evidence', 'native-reader', 'warnings']) {
    const result = ts.transpileModule(readFileSync(path.join(extension, `${name}.ts`), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    });
    writeFileSync(path.join(extension, `${name}.js`), result.outputText);
  }
  const smoke = path.join(unrelated, 'installed-evidence-smoke.mjs');
  writeFileSync(
    smoke,
    `import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const { readSession, branchEvidence } = await import(pathToFileURL(process.argv[2]).href);
const records = [
  { type: 'session', id: 'packed-session', cwd: process.cwd() },
  { type: 'message', id: 'user', parentId: null,
    message: { role: 'user', content: [{ type: 'text', text: 'original' }, { type: 'image', data: 'discarded' }] } },
  { type: 'message', id: 'tool', parentId: 'user', message: { role: 'toolResult', content: 'discarded tool output' } },
  { type: 'message', id: 'assistant', parentId: 'tool', message: { role: 'assistant', content: 'ready' } },
  { type: 'context_edit', id: 'edit', parentId: 'assistant', targetId: 'user', replacement: { content: 'retained change' } },
];
writeFileSync('session.jsonl', records.map((record) => JSON.stringify(record)).join('\\n') + '\\n');
const tree = readSession('session.jsonl');
assert.equal(tree.sessionId, 'packed-session');
assert.ok(tree.entries instanceof Map);
assert.equal(tree.entries.size, 4);
assert.deepEqual(tree.tips, [{ file: path.resolve('session.jsonl'), sessionId: 'packed-session', entryId: 'edit' }]);
assert.deepEqual(branchEvidence(tree, tree.tips[0]).map(({ entryId, text, editId }) => ({ entryId, text, editId })), [
  { entryId: 'user', text: 'retained change', editId: 'edit' },
  { entryId: 'assistant', text: 'ready', editId: null },
]);
console.log('Packed evidence and native adapter smoke passed from unrelated cwd');
`,
  );
  runInstalled([smoke, path.join(extension, 'evidence.js')]);
  assert.ok(!existsSync(path.join(installed, 'node_modules')));
  console.log(
    `Package smoke passed: ${packedFiles.size} files, ${metadata.size} bytes packed, ` +
      `${metadata.unpackedSize} bytes unpacked (${metadata.filename})`,
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
