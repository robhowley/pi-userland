import { getAgentDir, SettingsManager } from '@earendil-works/pi-coding-agent';
import { resolve } from 'node:path';
type Json = Record<string, unknown>;
function object(x: unknown): Json {
  return typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Json) : {};
}
/** Settings are intentionally small. Missing options enable both capabilities. */
export function historyEnabled(cwd: string, trusted: boolean): boolean {
  const s = SettingsManager.create(cwd, resolve(getAgentDir()), { projectTrusted: trusted });
  const global = object(object(s.getGlobalSettings())['pi-chronicles']);
  const project = trusted ? object(object(s.getProjectSettings())['pi-chronicles']) : {};
  if (project['disabled'] === true || global['disabled'] === true) return false;
  const g = object(global['history']);
  const p = object(project['history']);
  const chosen = p['disabled'] ?? g['disabled'] ?? false;
  if (typeof chosen !== 'boolean')
    throw new Error('pi-chronicles.history.disabled must be boolean');
  return !chosen;
}
