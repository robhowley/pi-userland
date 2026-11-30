import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import { nativeParse } from '../native-parity-helper';
import type { ParserModule } from '../../extensions/structured-return/types';

export async function verifySharedFormatBug(
  parser: string,
  legacy: ParserModule,
  input: string,
  prior: Record<string, unknown>,
  expected: Record<string, unknown>,
): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-shared-report-bug-'));
  try {
    const stdoutPath = path.join(directory, 'report');
    fs.writeFileSync(stdoutPath, input);
    const context = {
      command: 'fixture', argv: [], cwd: '/project', artifactPaths: [], stdoutPath,
      stderrPath: path.join(directory, 'missing-stderr'), logPath: '/same.log',
    };
    expect(JSON.parse(JSON.stringify(await legacy.parse(context)))).toEqual({ ...prior, logPath: context.logPath });
    expect(await nativeParse(parser, context)).toEqual({ ...expected, logPath: context.logPath });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
