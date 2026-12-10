export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;

/** Match the registered bundle's searchable source files. Paths use POSIX separators. */
export function isSearchableMemoryPath(path: string): boolean {
  const parts = path.split('/');
  const name = parts.at(-1) ?? '';
  return (
    name.endsWith('.md') &&
    name !== 'index.md' &&
    name !== 'log.md' &&
    parts.slice(0, -1).every((part) => !part.startsWith('.') && part !== 'node_modules')
  );
}
