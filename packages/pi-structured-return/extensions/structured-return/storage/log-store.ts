import fs from 'node:fs';
import path from 'node:path';

export function ensureRunDir(cwd: string): string {
  const dir = path.join(cwd, '.pi', 'structured-returns');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
