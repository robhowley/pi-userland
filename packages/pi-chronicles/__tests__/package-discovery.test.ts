import {
  DefaultPackageManager,
  SettingsManager,
  type PackageSource,
} from '@earendil-works/pi-coding-agent';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { expect, it, vi } from 'vitest';

it('discovers Chronicles only through its own package, not the root bundle', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chronicles-discovery-'));
  const root = join(directory, 'checkout');
  const agentDir = join(directory, 'agent');
  vi.stubEnv('HOME', directory);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  try {
    const resources = {
      extensions: 'extensions/chronicles/index.ts',
      skills: 'skills/fixture/SKILL.md',
      prompts: 'prompts/fixture.md',
      themes: 'themes/fixture.json',
    };
    const chronicles = 'packages/pi-chronicles';
    const neighbor = 'packages/pi-chronicles-extra';
    for (const pkg of [chronicles, neighbor]) {
      for (const resource of Object.values(resources)) {
        const file = join(root, pkg, resource);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, 'throw new Error("resolver must not run fixtures");');
      }
    }
    copyFileSync(new URL('../../../package.json', import.meta.url), join(root, 'package.json'));
    copyFileSync(
      new URL('../package.json', import.meta.url),
      join(root, chronicles, 'package.json'),
    );

    const resolve = (packages: PackageSource[]) =>
      new DefaultPackageManager({
        cwd: directory,
        agentDir,
        settingsManager: SettingsManager.inMemory({ packages }),
      }).resolve();

    const bundled = await resolve([root]);
    for (const kind of ['extensions', 'skills', 'prompts', 'themes'] as const) {
      expect(bundled[kind].map((entry) => relative(root, entry.path))).toEqual([
        join(neighbor, resources[kind]),
      ]);
    }

    const entry = join(root, chronicles, resources.extensions);
    const filtered = await resolve([
      { source: root, extensions: [`+${chronicles}/${resources.extensions}`] },
    ]);
    expect(filtered.extensions.map((extension) => extension.path)).not.toContain(entry);

    const explicit = await resolve([root, join(root, chronicles)]);
    expect(
      explicit.extensions.filter((extension) => extension.enabled).map(({ path }) => path),
    ).toContain(entry);
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});
