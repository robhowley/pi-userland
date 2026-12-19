import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { getAgentDir, SettingsManager } from '@earendil-works/pi-coding-agent';
import { loadOptions, SETTINGS_KEY } from '../options.js';

export interface MemoryBundle {
  name: string;
  description: string;
  path: string;
  readOnly: boolean;
}

export interface MemoryGroup {
  name: string;
  description: string;
  bundles: string[];
}

export interface MemoryConfig {
  enabled: boolean;
  readOnly: boolean;
  guidanceFile: string;
  defaultGuidanceFile: string;
  bundles: MemoryBundle[];
  groups: MemoryGroup[];
}

type Entry = Omit<MemoryBundle, 'name'> | Omit<MemoryGroup, 'name'>;
type Layer = {
  readOnly: boolean | undefined;
  guidanceFile: string | undefined;
  bundles: Map<string, Entry | false>;
};

const defaultGuidancePath = (agentDir: string) =>
  join(agentDir, 'chronicles', 'memory', 'guidance.md');
const personalPath = (guidanceFile: string) => join(dirname(guidanceFile), 'personal');

export function isDefaultPersonalBundle(config: MemoryConfig, bundle: MemoryBundle): boolean {
  return bundle.name === 'personal' && bundle.path === personalPath(config.defaultGuidanceFile);
}

export function loadMemoryConfig(cwd: string, projectTrusted: boolean): MemoryConfig {
  return memoryConfigFromOptions(loadOptions(cwd, projectTrusted));
}

export function memoryConfigFromOptions({
  agentDir,
  cwd,
  globalSettings,
  projectSettings,
  errors,
  memory,
}: ReturnType<typeof loadOptions>): MemoryConfig {
  const defaultGuidanceFile = defaultGuidancePath(agentDir);
  if (!memory) {
    return {
      enabled: false,
      readOnly: false,
      guidanceFile: defaultGuidanceFile,
      defaultGuidanceFile,
      bundles: [],
      groups: [],
    };
  }
  if (errors.length > 0) {
    const error = errors[0]!;
    throw new Error(
      `${SETTINGS_KEY}: could not read ${error.path ?? `${error.scope} settings`}: ${error.error.message}. Fix the settings file before using memory.`,
    );
  }
  const global = readLayer(globalSettings, agentDir, 'global settings');
  const project = readLayer(projectSettings, cwd, 'trusted project settings');
  const readOnly = project.readOnly ?? global.readOnly ?? false;
  const entries = new Map<string, Entry>([
    [
      'personal',
      {
        path: personalPath(defaultGuidanceFile),
        description:
          'Personal goals, preferences, constraints, and lessons about working together.',
        readOnly: false,
      },
    ],
  ]);
  for (const layer of [global, project]) {
    for (const [name, entry] of layer.bundles) {
      if (entry === false) entries.delete(name);
      else entries.set(name, entry);
    }
  }

  const bundles: MemoryBundle[] = [];
  const groups: MemoryGroup[] = [];
  const roots = new Map<string, string>();
  for (const [name, entry] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
    if ('path' in entry) {
      const root = canonicalPath(entry.path);
      const existing = roots.get(root);
      if (existing !== undefined) {
        throw new Error(
          `${SETTINGS_KEY}: bundles "${existing}" and "${name}" use the same folder (${entry.path}). Register each folder once.`,
        );
      }
      roots.set(root, name);
      bundles.push({ name, ...entry, readOnly: readOnly || entry.readOnly });
      continue;
    }
    for (const child of entry.bundles) {
      const target = entries.get(child);
      if (!target) {
        throw new Error(
          `${SETTINGS_KEY}: group "${name}" refers to unknown bundle "${child}". Register it or remove it from the group.`,
        );
      }
      if (!('path' in target)) {
        throw new Error(
          `${SETTINGS_KEY}: group "${name}" includes group "${child}". Groups may include only registered folders, one level deep.`,
        );
      }
    }
    groups.push({ name, ...entry });
  }
  return {
    enabled: true,
    readOnly,
    guidanceFile: project.guidanceFile ?? global.guidanceFile ?? defaultGuidanceFile,
    defaultGuidanceFile,
    bundles,
    groups,
  };
}

/** Discover write-guard roots when strict settings validation fails. Never use for memory tools. */
export function bundlesForFailedConfig(cwd: string, projectTrusted: boolean): MemoryBundle[] {
  const agentDir = resolve(getAgentDir());
  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted });
  const bundles = new Map<string, MemoryBundle>([
    [
      'personal',
      {
        name: 'personal',
        path: personalPath(defaultGuidancePath(agentDir)),
        description: '',
        readOnly: false,
      },
    ],
  ]);
  let readOnly = false;
  for (const [settingsLayer, base] of [
    [settings.getGlobalSettings(), agentDir],
    [projectTrusted ? settings.getProjectSettings() : {}, cwd],
  ] as const) {
    if (!isRecord(settingsLayer)) continue;
    const root = settingsLayer[SETTINGS_KEY];
    if (!isRecord(root)) continue;
    const memory = root['memory'];
    if (!isRecord(memory)) continue;
    if (typeof memory['readOnly'] === 'boolean') readOnly = memory['readOnly'];
    const entries = memory['bundles'];
    if (!isRecord(entries)) continue;
    for (const [name, entry] of Object.entries(entries)) {
      if (
        entry === false ||
        (isRecord(entry) && !Object.hasOwn(entry, 'path') && Array.isArray(entry['bundles']))
      ) {
        bundles.delete(name);
      } else if (isRecord(entry) && Object.hasOwn(entry, 'path')) {
        try {
          const path = resolveConfiguredPath(
            entry['path'],
            base,
            `${SETTINGS_KEY}.memory.bundles.${name}.path`,
          );
          bundles.set(name, { name, path, description: '', readOnly: entry['readOnly'] === true });
        } catch {
          // A malformed registration cannot identify a new root or exempt a known one.
        }
      }
    }
  }
  return [...bundles.values()].map((bundle) => ({
    ...bundle,
    readOnly: readOnly || bundle.readOnly,
  }));
}

export function resolveBundleSelection(
  config: MemoryConfig,
  names?: readonly string[],
): MemoryBundle[] {
  if (names === undefined) return [...config.bundles];
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error(`${SETTINGS_KEY}: select at least one bundle, or omit bundles to search all.`);
  }
  const bundles = new Map(config.bundles.map((bundle) => [bundle.name, bundle]));
  const groups = new Map(config.groups.map((group) => [group.name, group]));
  const selected = new Map<string, MemoryBundle>();
  for (const name of names) {
    const bundle = bundles.get(name);
    if (bundle) {
      selected.set(name, bundle);
      continue;
    }
    const group = groups.get(name);
    if (!group) {
      throw new Error(
        `${SETTINGS_KEY}: unknown bundle or group "${String(name)}". Use a registered name from the memory bundle list.`,
      );
    }
    for (const child of group.bundles) {
      const target = bundles.get(child);
      if (!target) throw new Error(`${SETTINGS_KEY}: group "${name}" has no bundle "${child}".`);
      selected.set(child, target);
    }
  }
  return [...selected.values()];
}

function readLayer(settings: unknown, base: string, source: string): Layer {
  const empty: Layer = {
    readOnly: undefined,
    guidanceFile: undefined,
    bundles: new Map(),
  };
  if (!isRecord(settings) || !Object.hasOwn(settings, SETTINGS_KEY)) return empty;
  const root = settings[SETTINGS_KEY];
  if (!isRecord(root) || !Object.hasOwn(root, 'memory')) return empty;
  const value = root['memory'];
  const location = `${source}.${SETTINGS_KEY}.memory`;
  if (!isRecord(value)) invalid(location, 'must be an object');
  allowedFields(value, ['enabled', 'readOnly', 'guidanceFile', 'bundles'], location);
  const layer: Layer = {
    readOnly: optionalBoolean(value, 'readOnly', location),
    guidanceFile: Object.hasOwn(value, 'guidanceFile')
      ? resolveConfiguredPath(value['guidanceFile'], base, `${location}.guidanceFile`)
      : undefined,
    bundles: new Map(),
  };
  if (!Object.hasOwn(value, 'bundles')) return layer;
  const rawBundles = value['bundles'];
  if (!isRecord(rawBundles))
    invalid(`${location}.bundles`, 'must be an object keyed by bundle name');
  for (const [name, entry] of Object.entries(rawBundles)) {
    const entryLocation = `${location}.bundles[${JSON.stringify(name)}]`;
    requiredString(name, `${entryLocation}.name`);
    if (entry === false) {
      layer.bundles.set(name, false);
      continue;
    }
    if (!isRecord(entry))
      invalid(entryLocation, 'must be a bundle object, a group object, or false');
    const description = requiredString(entry['description'], `${entryLocation}.description`);
    if (Object.hasOwn(entry, 'path')) {
      allowedFields(entry, ['path', 'description', 'readOnly'], entryLocation);
      layer.bundles.set(name, {
        path: resolveConfiguredPath(entry['path'], base, `${entryLocation}.path`),
        description,
        readOnly: optionalBoolean(entry, 'readOnly', entryLocation) ?? false,
      });
    } else {
      allowedFields(entry, ['description', 'bundles'], entryLocation);
      const children = entry['bundles'];
      if (!Array.isArray(children) || children.length === 0) {
        invalid(entryLocation, 'must have a path or a nonempty bundles list');
      }
      layer.bundles.set(name, {
        description,
        bundles: children.map((child, index) =>
          requiredString(child, `${entryLocation}.bundles[${index}]`),
        ),
      });
    }
  }
  return layer;
}

function resolveConfiguredPath(value: unknown, base: string, location: string): string {
  const path = requiredString(value, location);
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return resolve(homedir(), path.slice(2));
  if (path.startsWith('~')) invalid(location, 'must use ~/ for a home-relative path');
  return resolve(base, path);
}

function requiredString(value: unknown, location: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalid(location, 'must be a nonempty string');
  }
  if (/[\p{Cc}\u2028\u2029]/u.test(value)) {
    invalid(location, 'must not contain control characters or line breaks');
  }
  return value;
}

function optionalBoolean(
  value: Record<string, unknown>,
  name: string,
  location: string,
): boolean | undefined {
  if (!Object.hasOwn(value, name)) return undefined;
  const field = value[name];
  if (typeof field !== 'boolean') invalid(`${location}.${name}`, 'must be true or false');
  return field;
}

function allowedFields(value: Record<string, unknown>, names: string[], location: string): void {
  for (const key of Object.keys(value)) {
    if (!names.includes(key)) invalid(`${location}.${key}`, `is unknown; use ${names.join(', ')}`);
  }
}

function canonicalPath(path: string): string {
  try {
    for (let ancestor = path; ; ancestor = dirname(ancestor)) {
      try {
        return join(realpathSync(ancestor), relative(ancestor, path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      // Keep the configured spelling for dangling symlinks.
      if (
        ancestor === dirname(ancestor) ||
        lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink()
      )
        return path;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return path;
    throw new Error(`${SETTINGS_KEY}: cannot inspect bundle folder ${path}: ${String(error)}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(location: string, reason: string): never {
  throw new Error(`${SETTINGS_KEY}: ${location} ${reason}. Fix this setting before using memory.`);
}
