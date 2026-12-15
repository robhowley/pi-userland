import {
  DefaultPackageManager,
  DefaultResourceLoader,
  formatSkillsForPrompt,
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
      skills: 'skills/chronicles-memory/SKILL.md',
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
    const packageDir = join(root, chronicles);
    const skillPath = join(packageDir, resources.skills);
    copyFileSync(new URL('../../../package.json', import.meta.url), join(root, 'package.json'));
    copyFileSync(new URL('../package.json', import.meta.url), join(packageDir, 'package.json'));
    copyFileSync(new URL(`../${resources.skills}`, import.meta.url), skillPath);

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

    const filtered = await resolve([
      {
        source: root,
        extensions: [`+${chronicles}/${resources.extensions}`],
        skills: [`+${chronicles}/${resources.skills}`],
      },
    ]);
    const explicit = await resolve([root, packageDir]);
    for (const kind of ['extensions', 'skills'] as const) {
      const path = join(packageDir, resources[kind]);
      expect(filtered[kind].map((entry) => entry.path)).not.toContain(path);
      expect(explicit[kind]).toContainEqual(expect.objectContaining({ path, enabled: true }));
    }

    const loader = new DefaultResourceLoader({
      cwd: directory,
      agentDir,
      settingsManager: SettingsManager.inMemory({ packages: [packageDir] }),
      noExtensions: true,
    });
    await loader.reload();
    const { skills, diagnostics } = loader.getSkills();
    expect(diagnostics).toEqual([]);
    expect(skills).toEqual([
      expect.objectContaining({ name: 'chronicles-memory', filePath: skillPath }),
    ]);
    const prompt = formatSkillsForPrompt(skills);
    expect(prompt).toContain('<name>chronicles-memory</name>');
    expect(prompt).toContain(`<location>${skillPath}</location>`);
    expect(prompt).not.toMatch(/# Chronicles memory|## Recall|## Save|## Cite|## Correct/);
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});
