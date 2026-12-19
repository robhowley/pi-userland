import { CONFIG_DIR_NAME, getAgentDir } from '@earendil-works/pi-coding-agent';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveConfiguredPath } from './configured-path.js';

export const SETTINGS_KEY = 'pi-chronicles';

type Json = Record<string, unknown>;

function object(x: unknown, location: string): Json {
  if (typeof x !== 'object' || x === null || Array.isArray(x))
    throw new Error(`${location} must be an object.`);
  return x as Json;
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

function section(parent: Json, key: string, location: string): Json {
  return Object.hasOwn(parent, key) ? object(parent[key], location) : {};
}

function readToggles(settings: Json, scope: string) {
  const root = section(settings, SETTINGS_KEY, `${scope}: ${SETTINGS_KEY}`);
  return {
    root: enabled(root, SETTINGS_KEY, scope),
    history: enabled(
      section(root, 'history', `${scope}: ${SETTINGS_KEY}.history`),
      `${SETTINGS_KEY}.history`,
      scope,
    ),
    memory: enabled(
      section(root, 'memory', `${scope}: ${SETTINGS_KEY}.memory`),
      `${SETTINGS_KEY}.memory`,
      scope,
    ),
  };
}

// Pi's settings loader treats some read failures (including an inaccessible parent
// or an empty file) as absent settings. Only genuinely absent settings mean defaults.
function settingsAt(base: string, project: boolean): Json {
  const folder = project ? join(base, CONFIG_DIR_NAME) : base;
  const path = join(folder, 'settings.json');
  if (!statSync(base).isDirectory()) throw new Error(`${base} is not a directory`);
  if (project && !lstatSync(folder, { throwIfNoEntry: false })) return {};
  if (project && !statSync(folder).isDirectory()) throw new Error(`${folder} is not a directory`);
  if (!lstatSync(path, { throwIfNoEntry: false })) return {};
  if (!statSync(path).isFile()) throw new Error('not a regular settings file');
  return object(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))),
    path,
  );
}

/** Read only profile-owned paths, once per extension runtime. */
export function loadArchivePaths(agentDir: string) {
  const settingsFile = join(agentDir, 'settings.json');
  try {
    const root = section(settingsAt(agentDir, false), SETTINGS_KEY, SETTINGS_KEY);
    const history = section(root, 'history', `${SETTINGS_KEY}.history`);
    function invalid(location: string, reason: string): never {
      throw new Error(`${location} ${reason}.`);
    }
    const indexDir = Object.hasOwn(root, 'indexDir')
      ? resolveConfiguredPath(root['indexDir'], agentDir, `${SETTINGS_KEY}.indexDir`, invalid)
      : undefined;
    const location = `${SETTINGS_KEY}.history.sessionRoots`;
    const roots = Object.hasOwn(history, 'sessionRoots') ? history['sessionRoots'] : [];
    if (!Array.isArray(roots)) invalid(location, 'must be an array of paths');
    return {
      indexDir,
      sessionRoots: roots.map((path, i) =>
        resolveConfiguredPath(path, agentDir, `${location}[${i}]`, invalid),
      ),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not load archive paths from ${settingsFile}: ${message} Fix the settings file, then /reload or restart Pi.`,
    );
  }
}

export function loadOptions(cwd: string, projectTrusted: boolean) {
  const agentDir = resolve(getAgentDir());
  const errors: { path: string; scope: string; error: Error }[] = [];
  const read = (base: string, project: boolean) => {
    try {
      return settingsAt(base, project);
    } catch (cause) {
      errors.push({
        path: join(base, ...(project ? [CONFIG_DIR_NAME] : []), 'settings.json'),
        scope: project ? 'project' : 'global',
        error: cause instanceof Error ? cause : new Error(String(cause)),
      });
      return {};
    }
  };
  const globalSettings = read(agentDir, false);
  const projectSettings = projectTrusted ? read(cwd, true) : {};
  const global = readToggles(globalSettings, 'global settings');
  const project = readToggles(projectSettings, 'trusted project settings');
  const globalEnabled = global.root ?? true;
  const projectEnabled = project.root ?? true;
  return {
    agentDir,
    cwd,
    projectTrusted,
    globalSettings,
    projectSettings,
    errors,
    history:
      errors.length === 0 &&
      globalEnabled &&
      projectEnabled &&
      (project.history ?? global.history ?? true),
    // A trusted project's explicit memory toggle takes precedence over the global root toggle.
    memory: projectEnabled && (project.memory ?? (globalEnabled && (global.memory ?? true))),
  };
}

export function historyPolicy({
  agentDir,
  cwd,
  projectTrusted,
  history,
  errors,
}: ReturnType<typeof loadOptions>) {
  const failure = errors[0];
  if (failure)
    throw new Error(
      `${SETTINGS_KEY}: could not read ${failure.path}: ${failure.error.message}. Fix the settings file before using Chronicles.`,
    );
  return history ? { agentDir, cwd, projectTrusted } : undefined;
}

export function historyEnabled(cwd: string, projectTrusted: boolean): boolean {
  return historyPolicy(loadOptions(cwd, projectTrusted)) !== undefined;
}
