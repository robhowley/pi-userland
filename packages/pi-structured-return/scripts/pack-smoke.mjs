import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { host, root, targets, verifyArtifacts, version } from './native-artifacts.mjs';

const keys = process.argv.includes('--host') ? [host] : Object.keys(targets);
verifyArtifacts(keys);
const temp = mkdtempSync(path.join(tmpdir(), 'sr-pack-'));
try {
  const [pack] = JSON.parse(
    execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', temp], {
      cwd: root,
      encoding: 'utf8',
    }),
  );
  const binaries = pack.files
    .filter((f) => f.path.endsWith('/structured-return-native'))
    .map((f) => f.path.split('/')[2])
    .sort();
  assert.deepEqual(binaries, keys.toSorted());
  for (const name of [
    'native/Cargo.toml',
    'native/Cargo.lock',
    'native/THIRD-PARTY-LICENSES.txt',
    'scripts/build-native.mjs',
    'scripts/native-artifacts.mjs',
    'LICENSE',
  ]) {
    assert.ok(
      pack.files.some((f) => f.path === name),
      `Missing packed ${name}`,
    );
  }
  assert.ok(!pack.files.some((f) => /native\/target|legacy-parsers|__tests__/.test(f.path)));
  writeFileSync(path.join(temp, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--legacy-peer-deps',
      '--no-audit',
      '--no-fund',
      path.join(temp, pack.filename),
    ],
    { cwd: temp, stdio: 'pipe' },
  );
  const consumer = path.join(temp, 'node_modules/@robhowley/pi-structured-return');
  const metadata = JSON.parse(readFileSync(path.join(consumer, 'package.json')));
  assert.ok(
    !metadata.scripts.postinstall && !metadata.scripts.install && !metadata.scripts.preinstall,
  );
  // Pi supplies these peers and its TS loader. Reuse the installed host, not source package modules.
  const hostRequire = createRequire(
    realpathSync(path.join(root, 'node_modules/@mariozechner/pi-coding-agent/package.json')),
  );
  for (const name of [
    '@mariozechner/pi-coding-agent',
    '@mariozechner/pi-tui',
    '@sinclair/typebox',
  ]) {
    const destination = path.join(temp, 'node_modules', name);
    mkdirSync(path.dirname(destination), { recursive: true });
    symlinkSync(realpathSync(path.join(root, 'node_modules', name)), destination, 'dir');
  }
  const script = path.join(temp, 'smoke.mjs');
  writeFileSync(
    script,
    `import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createJiti } = require(${JSON.stringify(hostRequire.resolve('@mariozechner/jiti'))});
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { default: extension } = await jiti.import(${JSON.stringify(path.join(consumer, 'extensions/structured-return/index.ts'))});
let tool; const commands = new Map();
extension({ registerTool(t) { tool = t; }, registerCommand(id, command) { commands.set(id, command); } });
assert.deepEqual([...commands.keys()], ['sr-parsers', 'sr-stats']);
assert.equal(tool.name, 'structured_return');
const ctx = {cwd: ${JSON.stringify(temp)}, sessionManager: {}, ui: {}};
const result = await tool.execute('pack', {command: 'printf "[]"', parseAs: 'eslint-json'}, undefined, undefined, ctx);
assert.match(result.content[0].text, /no lint errors/);
assert.equal(result.details.exitCode, 0);
assert.equal(result.details.rawBytes, 2);
fs.mkdirSync('.pi', {recursive:true});
fs.writeFileSync('.pi/custom.mjs', "import fs from 'node:fs'; fs.writeFileSync('injected', 'yes'); throw new Error('must not import');");
fs.writeFileSync('.pi/structured-return.json', JSON.stringify({parsers:[
  {id:'eslint-json',match:{regex:'.'},module:'custom.mjs'},
  {id:'remap',match:{regex:'.'},parseAs:'ruff-json'}
]}));
let listing;
await commands.get('sr-parsers').handler('', {...ctx,ui:{notify(text){listing=text;}}});
assert.equal(listing.split('\\n').filter(line=>line.startsWith('  ')).length, 37);
assert.ok(!listing.includes('custom.mjs'));
const unmatched = await tool.execute('unmatched', {command:'printf custom-output'}, undefined, undefined, ctx);
assert.equal(unmatched.details.parser, 'tail-fallback');
assert.equal(unmatched.details.exitCode, 0);
assert.match(unmatched.content[0].text, /command completed; no parser matched/);
assert.equal(fs.readFileSync(unmatched.details.logPath, 'utf8'), 'custom-output');
const explicit = await tool.execute('explicit', {command:'printf "[]"',parseAs:'eslint-json'}, undefined, undefined, ctx);
assert.equal(explicit.details.parser, 'eslint-json');
assert.match(explicit.content[0].text, /no lint errors/);
assert.ok(!fs.existsSync('injected'));
console.log('Packed native runner, built-in parsers, inert config and commands passed without Cargo.');
`,
  );
  const home = path.join(temp, 'home');
  mkdirSync(home);
  execFileSync(process.execPath, [script], {
    cwd: temp,
    stdio: 'inherit',
    env: {
      ...process.env,
      PATH: '/no-cargo-or-other-tools',
      STRUCTURED_RETURN_NATIVE: '',
      HOME: home,
    },
  });
  const stats = readFileSync(path.join(home, '.pi/structured-return-stats.000.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    stats.map((entry) => entry.parser),
    ['eslint-json', 'tail-fallback', 'eslint-json'],
  );
  const probe = JSON.parse(
    execFileSync(
      path.join(consumer, 'native/bin', host, 'structured-return-native'),
      ['--version'],
      { encoding: 'utf8' },
    ),
  );
  assert.equal(probe.version, version);
  assert.equal(probe.protocol, 1);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
