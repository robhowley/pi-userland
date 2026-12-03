import { SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent';

export interface JunctionConfig {
  disableStatus: boolean;
}

export const DEFAULT_JUNCTION_CONFIG: JunctionConfig = {
  disableStatus: false,
};

export function loadJunctionConfig(cwd: string, projectTrusted: boolean): JunctionConfig {
  const settings = SettingsManager.create(cwd, getAgentDir(), { projectTrusted });
  const project = projectTrusted ? junctionSettings(settings.getProjectSettings()) : {};
  const global = junctionSettings(settings.getGlobalSettings());
  return {
    disableStatus:
      typeof project['disableStatus'] === 'boolean'
        ? project['disableStatus']
        : typeof global['disableStatus'] === 'boolean'
          ? global['disableStatus']
          : DEFAULT_JUNCTION_CONFIG.disableStatus,
  };
}

function junctionSettings(settings: unknown): Record<string, unknown> {
  if (!isRecord(settings)) return {};
  const junction = settings['pi-cmux-junction'];
  return isRecord(junction) ? junction : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
