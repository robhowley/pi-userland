import { parseDocument } from 'yaml';
import { stripLeadingBom } from './limits.js';

/** A followable OKF `sources[].resource` that resolves to one archived Pi entry. */
export interface HistoryCitation {
  id?: string;
  title?: string;
  resource: string;
  sourceId: string;
  entryId: string;
}

// The source ID identifies the indexed session file, not a user-facing session
// label. The entry ID identifies a specific record in that exact file.
const RESOURCE_PREFIX = 'pi-chronicles://entry/';
const MAX_CITATIONS = 64;

export function historyResource(sourceId: string, entryId: string): string {
  const resource = tryHistoryResource(sourceId, entryId);
  if (!resource) {
    throw new Error(
      'History citations require nonempty sourceId and entryId without path separators.',
    );
  }
  return resource;
}

export function tryHistoryResource(sourceId: string, entryId: string): string | undefined {
  if (!validId(sourceId) || !validId(entryId)) return undefined;
  return `${RESOURCE_PREFIX}${encodeURIComponent(sourceId)}/${encodeURIComponent(entryId)}`;
}

function validId(id: string): boolean {
  return id.length > 0 && id.length <= 256 && !/[\\/\p{Cc}\p{Cs}\u2028\u2029]/u.test(id);
}

export function parseHistoryResource(
  value: string,
): { sourceId: string; entryId: string } | undefined {
  if (!value.startsWith(RESOURCE_PREFIX)) return undefined;
  const segments = value.slice(RESOURCE_PREFIX.length).split('/');
  if (segments.length !== 2 || segments.some((part) => part.length === 0)) return undefined;
  try {
    const sourceId = decodeURIComponent(segments[0]!);
    const entryId = decodeURIComponent(segments[1]!);
    if (!validId(sourceId) || !validId(entryId)) return undefined;
    // Accept only canonical percent encoding to avoid ambiguous or spoofed refs.
    if (historyResource(sourceId, entryId) !== value) return undefined;
    return { sourceId, entryId };
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read only explicit OKF provenance. Never infer a relationship from similar
 * words, paths, Markdown links, or search-result proximity.
 *
 * Other valid OKF source URLs/paths are ignored by this history adapter.
 */
export function inspectHistoryCitations(
  markdown: string,
  limit = MAX_CITATIONS,
): {
  citations: HistoryCitation[];
  truncated: boolean;
} {
  const citations: HistoryCitation[] = [];
  const normalized = stripLeadingBom(markdown);
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u.exec(
    normalized,
  );
  if (!frontmatter) return { citations, truncated: false };
  const document = parseDocument(frontmatter[1]!, { uniqueKeys: true });
  if (document.errors.length) {
    throw new Error(`Cannot inspect OKF sources: ${document.errors[0]!.message}`);
  }
  const metadata: unknown = document.toJS({ maxAliasCount: 20 });
  if (!isRecord(metadata) || !Array.isArray(metadata['sources']))
    return { citations, truncated: false };
  const unique = new Set<string>();
  for (const candidate of metadata['sources']) {
    if (!isRecord(candidate) || typeof candidate['resource'] !== 'string') continue;
    const resource = candidate['resource'];
    const locator = parseHistoryResource(resource);
    if (!locator) continue;
    const key = `${locator.sourceId}\0${locator.entryId}`;
    if (unique.has(key)) continue;
    if (citations.length === limit) return { citations, truncated: true };
    unique.add(key);
    const id = candidate['id'];
    const title = candidate['title'];
    citations.push({
      ...locator,
      resource,
      ...(typeof id === 'string' && id.length <= 200 ? { id } : {}),
      ...(typeof title === 'string' && title.length <= 240 ? { title } : {}),
    });
  }
  return { citations, truncated: false };
}

export function historyCitations(markdown: string): HistoryCitation[] {
  return inspectHistoryCitations(markdown).citations;
}
