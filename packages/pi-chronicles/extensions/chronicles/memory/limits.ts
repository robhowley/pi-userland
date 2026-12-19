export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
export const MAX_SELECTED_BUNDLES = 100;

/** OKF parsing ignores one leading UTF-8 BOM. Keep it in the source bytes. */
export function stripLeadingBom(markdown: string): string {
  return markdown.replace(/^\uFEFF/u, '');
}

export function isSearchableMemoryDirectory(name: string): boolean {
  return !name.startsWith('.') && name !== 'node_modules';
}

/** Match the registered bundle's searchable source files. Paths use POSIX separators. */
export function isSearchableMemoryPath(path: string): boolean {
  const parts = path.split('/');
  const name = parts.at(-1) ?? '';
  return (
    name.endsWith('.md') &&
    name !== 'index.md' &&
    name !== 'log.md' &&
    parts.slice(0, -1).every(isSearchableMemoryDirectory)
  );
}

/** Match the locators accepted by knowledge reads and returned by search. */
export function isReadableKnowledgePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    isSearchableMemoryPath(path) &&
    !path.startsWith('/') &&
    !path.includes('\\') &&
    !path.split('/').some((part) => part === '.' || part === '..' || part === '')
  );
}
