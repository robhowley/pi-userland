import { Type, type Static } from '@sinclair/typebox';
export const HistoryFilters = Type.Object(
  {
    sessionId: Type.Optional(Type.String()),
    sourceId: Type.Optional(Type.String()),
    cwd: Type.Optional(Type.String()),
    type: Type.Optional(Type.String()),
    role: Type.Optional(Type.String()),
    tool: Type.Optional(Type.String()),
    provider: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    customType: Type.Optional(Type.String()),
    after: Type.Optional(Type.String()),
    before: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type HistoryFilterInput = Static<typeof HistoryFilters>;
export function historySearchArgs(
  query: string,
  limit: number,
  offset: number,
  filters?: HistoryFilterInput,
) {
  if (Buffer.byteLength(query, 'utf8') > 8192)
    throw new Error('History query exceeds 8192 UTF-8 bytes.');
  return { query, limit, offset, ...(filters ? { filters } : {}) };
}
export function statusText(result: unknown, capture: Record<string, unknown>): string {
  const status = result as { sourceCount?: number; entryCount?: number; sizeBytes?: number };
  return `Chronicles: ${status.sourceCount ?? 0} sessions, ${status.entryCount ?? 0} records, ${((status.sizeBytes ?? 0) / (1024 * 1024)).toFixed(1)} MiB${capture['syncing'] ? ' · indexing' : ''}${capture['scanning'] ? ' · scanning' : ''}${capture['lastError'] ? `\nLast indexing issue: ${String(capture['lastError'])}` : ''}`;
}
