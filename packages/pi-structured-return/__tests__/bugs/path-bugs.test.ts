import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import eslint from '../legacy-parsers/eslint-json';
import nodeTest from '../legacy-parsers/node-test-text';
import { nativeParse } from '../native-parity-helper';

for (const fixture of [
  { id: 'eslint-json', legacy: eslint, output: JSON.stringify([{ filePath: 'src/test.js', messages: [{ line: 2, message: 'bad' }] }]) },
  { id: 'node-test-text', legacy: nodeTest, output: 'ℹ fail 1\n✖ failing tests:\ntest at src/test.js:2:1\n✖ broken (1ms)\n  Error: bad\n' },
]) {
  it(`SR-001 ${fixture.id} resolves report paths within the command directory`, async () => {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-path-bug-'));
    try {
      const ctx = { command: 'fixture', argv: [], cwd: path.join(process.cwd(), 'fixture-project'), artifactPaths: [],
        stdoutPath: path.join(temporary, 'stdout'), stderrPath: path.join(temporary, 'stderr'), logPath: path.join(temporary, 'combined') };
      fs.writeFileSync(ctx.stdoutPath, fixture.output);
      fs.writeFileSync(ctx.stderrPath, '');
      expect((await fixture.legacy.parse(ctx)).failures?.[0].file).toBe('../src/test.js');
      expect((await nativeParse(fixture.id, ctx)).failures?.[0].file).toBe('src/test.js');
    } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  });
}
