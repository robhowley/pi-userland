import { getAgentDir, SettingsManager } from '@earendil-works/pi-coding-agent';
import { resolve } from 'node:path';

export const SETTINGS_KEY = 'pi-chronicles';

type Json = Record<string, unknown>;

function object(x: unknown): Json {
  return typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Json) : {};
}

function enabled(value: Json, path: string, scope: string): boolean | undefined {
  if (Object.hasOwn(value, 'disabled')) {
    throw new Error(
      `${scope}: ${path}.disabled is obsolete. Use ${path}.enabled with the opposite boolean value.`,
    );
  }
  if (!Object.hasOwn(value, 'enabled')) return undefined;
  const field = value['enabled'];
  if (typeof field !== 'boolean')
    throw new Error(`${scope}: ${path}.enabled must be true or false.`);
  return field;
}

function readToggles(settings: unknown, scope: string) {
  const root = object(object(settings)[SETTINGS_KEY]);
  return {
    root: enabled(root, SETTINGS_KEY, scope),
    history: enabled(object(root['history']), `${SETTINGS_KEY}.history`, scope),
    memory: enabled(object(root['memory']), `${SETTINGS_KEY}.memory`, scope),
  };
}

export function loadOptions(
  cwd: string,
  projectTrusted: boolean,
): {
  agentDir: string;
  globalSettings: unknown;
  projectSettings: unknown;
  errors: ReturnType<SettingsManager['drainErrors']>;
  history: boolean;
  memory: boolean;
} {
  const agentDir = resolve(getAgentDir());
  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted });
  const globalSettings = settings.getGlobalSettings();
  const projectSettings = projectTrusted ? settings.getProjectSettings() : {};
  const global = readToggles(globalSettings, 'global settings');
  const project = readToggles(projectSettings, 'trusted project settings');
  const globalEnabled = global.root ?? true;
  const projectEnabled = project.root ?? true;
  return {
    agentDir,
    globalSettings,
    projectSettings,
    errors: settings.drainErrors(),
    history: globalEnabled && projectEnabled && (project.history ?? global.history ?? true),
    // A trusted project's explicit memory toggle takes precedence over the global root toggle.
    memory: projectEnabled && (project.memory ?? (globalEnabled && (global.memory ?? true))),
  };
}

export function historyEnabled(cwd: string, projectTrusted: boolean): boolean {
  return loadOptions(cwd, projectTrusted).history;
}
