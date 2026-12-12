import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDefaultPersonalBundle, type MemoryConfig } from './config.js';

const STARTER_GUIDANCE = new URL('../../../defaults/guidance.md', import.meta.url);
const PERSONAL_INDEX = [
  '# Personal memory',
  '',
  'Goals, preferences, constraints, and lessons about working together.',
  '',
  'Keep related knowledge in ordinary Markdown files and link to useful full documents.',
  '',
].join('\n');

async function entryExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

async function writeNewFile(path: string, content: string | Buffer): Promise<void> {
  try {
    await writeFile(path, content, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

export async function ensureMemorySetup(config: MemoryConfig): Promise<void> {
  if (!config.enabled) return;
  const { guidanceFile, defaultGuidanceFile } = config;
  try {
    const info = await stat(guidanceFile).catch(async (error: NodeJS.ErrnoException) => {
      if (guidanceFile !== defaultGuidanceFile || error.code !== 'ENOENT') throw error;
      // A dangling symlink still occupies this path.
      if (!(await entryExists(guidanceFile))) {
        await mkdir(dirname(guidanceFile), { recursive: true, mode: 0o700 });
        await writeNewFile(guidanceFile, await readFile(STARTER_GUIDANCE));
      }
      return stat(guidanceFile);
    });
    if (!info.isFile()) throw new Error('expected a regular Markdown file');
    await access(guidanceFile, constants.R_OK);
  } catch (error) {
    throw new Error(
      `pi-chronicles: cannot read guidance at ${guidanceFile}. Create a readable Markdown file there or update pi-chronicles.memory.guidanceFile. ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const personal = config.bundles.find((bundle) => isDefaultPersonalBundle(config, bundle));
  if (!personal || config.readOnly || personal.readOnly) return;
  const index = join(personal.path, 'index.md');
  if (await entryExists(index)) return;
  await mkdir(personal.path, { recursive: true, mode: 0o700 });
  await writeNewFile(index, PERSONAL_INDEX);
}
