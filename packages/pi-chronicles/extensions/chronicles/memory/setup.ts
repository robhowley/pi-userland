import { constants } from 'node:fs';
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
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

export async function ensureMemorySetup(config: MemoryConfig): Promise<void> {
  if (!config.enabled) return;
  if (config.guidanceFile === config.defaultGuidanceFile) {
    await mkdir(dirname(config.defaultGuidanceFile), { recursive: true, mode: 0o700 });
    try {
      await writeFile(config.defaultGuidanceFile, await readFile(STARTER_GUIDANCE), {
        flag: 'wx',
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  try {
    const info = await stat(config.guidanceFile);
    if (!info.isFile()) throw new Error('expected a regular Markdown file');
    await access(config.guidanceFile, constants.R_OK);
  } catch (error) {
    throw new Error(
      `pi-chronicles: cannot read guidance at ${config.guidanceFile}. Create a readable Markdown file there or update pi-chronicles.memory.guidanceFile. ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const personal = config.bundles.find((bundle) => isDefaultPersonalBundle(config, bundle));
  if (!personal || config.readOnly || personal.readOnly) return;
  await mkdir(personal.path, { recursive: true, mode: 0o700 });
  try {
    await writeFile(join(personal.path, 'index.md'), PERSONAL_INDEX, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}
