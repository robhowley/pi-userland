import process from 'node:process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { URL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

// The process-lock probe now imports the store's runtime TypeScript dependencies.
// Resolve emitted .js specifiers to their source without changing production imports.
export function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL) {
    const source = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
    if (existsSync(source)) return { url: source.href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export function load(url, context, nextLoad) {
  if (!url.endsWith('.ts')) return nextLoad(url, context);
  const input = readFileSync(new URL(url), 'utf8');
  // Opt-in, file-owned cache of source transforms only, never test data or module state.
  const directory = process.env.PI_REMEMBRANCER_TEST_TS_CACHE;
  const cached = directory
    ? join(
        directory,
        createHash('sha256')
          .update(JSON.stringify([process.version, url, input]))
          .digest('hex') + '.mjs',
      )
    : undefined;
  if (cached && existsSync(cached))
    return { format: 'module', source: readFileSync(cached, 'utf8'), shortCircuit: true };
  const source = stripTypeScriptTypes(input, { mode: 'transform' });
  if (cached) {
    // Competing children can compile the same source. Readers must never see a partial file.
    const temporary = `${cached}.${process.pid}.tmp`;
    writeFileSync(temporary, source);
    renameSync(temporary, cached);
  }
  return { format: 'module', source, shortCircuit: true };
}
