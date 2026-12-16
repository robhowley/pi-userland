/* global process */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Buffer } from 'node:buffer';

export function cwdSuggestions(value) {
  const paths = new Set();
  if (!Array.isArray(value)) return [];
  // Keep the optional list small enough to hand to the detached board in one environment value.
  let bytes = 0;
  for (const cwd of value) {
    if (
      typeof cwd !== 'string' ||
      !path.isAbsolute(cwd) ||
      cwd.length > 4096 ||
      /["\r\n\0]/.test(cwd) ||
      paths.has(cwd)
    )
      continue;
    bytes += Buffer.byteLength(JSON.stringify(cwd)) + 1;
    if (bytes > 32 * 1024) break;
    paths.add(cwd);
  }
  return [...paths];
}

export function loadCwdSuggestions() {
  const fromPi = process.env.PI_TROUTLINE_CWD_SUGGESTIONS;
  delete process.env.PI_TROUTLINE_CWD_SUGGESTIONS; // Launch handoff, not worker configuration.
  try {
    if (fromPi !== undefined) return cwdSuggestions(JSON.parse(fromPi));
    const override = process.env.PI_CODING_AGENT_DIR;
    const home = os.homedir();
    const agentDir =
      override === '~'
        ? home
        : override?.startsWith('~/')
          ? path.join(home, override.slice(2))
          : override || path.join(home, '.pi', 'agent');
    const contents = fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8');
    return cwdSuggestions(
      JSON.parse(contents.replace(/^\uFEFF/, ''))?.['pi-troutline']?.cwdSuggestions,
    );
  } catch {
    return [];
  }
}
