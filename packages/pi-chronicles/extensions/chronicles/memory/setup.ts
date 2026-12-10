import { constants } from 'node:fs';
import { access, copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { MemoryConfig } from './config.js';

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
  if (config.disabled) return;
  if (config.guidanceFile === config.defaultGuidanceFile) {
    await mkdir(dirname(config.defaultGuidanceFile), { recursive: true });
    try {
      await copyFile(STARTER_GUIDANCE, config.defaultGuidanceFile, constants.COPYFILE_EXCL);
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

  const personalPath = join(dirname(config.defaultGuidanceFile), 'personal');
  const personal = config.bundles.find(
    (bundle) => bundle.name === 'personal' && bundle.path === personalPath,
  );
  if (!personal || config.readOnly || personal.readOnly) return;
  await mkdir(personal.path, { recursive: true });
  try {
    await writeFile(join(personal.path, 'index.md'), PERSONAL_INDEX, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}
