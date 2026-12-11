import { Type } from '@sinclair/typebox';
const StringEnum = <T extends readonly string[]>(items: T, options: object = {}) =>
  Type.Union(
    items.map((item) => Type.Literal(item)),
    options,
  );
import type { OkfSearchOptions } from 'okf-search-native';

export const writeParameters = Type.Object(
  {
    action: Type.Optional(
      Type.Union([Type.Literal('save'), Type.Literal('delete')], {
        description: 'Defaults to save.',
      }),
    ),
    bundle: Type.String({
      minLength: 1,
      description: 'One registered folder bundle. Groups cannot own files.',
    }),
    path: Type.String({
      minLength: 1,
      description: 'Relative POSIX path to a searchable .md file inside that bundle.',
    }),
    markdown: Type.Optional(
      Type.String({
        description:
          'Complete proposed Markdown, including OKF frontmatter. Required for save; omit for delete.',
      }),
    ),
  },
  { additionalProperties: false },
);

const FIELDS = [
  'resource',
  'title',
  'heading',
  'description',
  'tags',
  'type',
  'sources',
  'body',
] as const;
const strings = () => Type.Array(Type.String({ minLength: 1 }));
const weight = () => Type.Optional(Type.Number({ minimum: 0.1, maximum: 10 }));

export const searchParameters = Type.Object(
  {
    query: Type.String({
      minLength: 1,
      pattern: '\\S',
      description: 'Text to find in saved knowledge.',
    }),
    bundles: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        uniqueItems: true,
        description: 'Registered bundle or group names. Omit to search all available bundles.',
      }),
    ),
    where: Type.Optional(
      Type.Object(
        {
          types: Type.Optional(strings()),
          tagsAny: Type.Optional(strings()),
          statuses: Type.Optional(
            Type.Array(StringEnum(['draft', 'stable', 'deprecated'] as const)),
          ),
          trustTiers: Type.Optional(
            Type.Array(StringEnum(['unverified', 'machine-confirmed', 'human-reviewed'] as const)),
          ),
          stale: Type.Optional(Type.Boolean()),
          conformance: Type.Optional(Type.Array(StringEnum(['strict', 'degraded'] as const))),
        },
        {
          additionalProperties: false,
          description:
            'Caller-chosen OKF filters. OR within each list, AND across fields. Values are case-sensitive. Empty lists are unrestricted. No filters are added automatically.',
        },
      ),
    ),
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 20, description: 'Maximum hits; default 5.' }),
    ),
    snippetLength: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 1000,
        description: 'Maximum excerpt length; default 240 characters.',
      }),
    ),
    match: Type.Optional(StringEnum(['any', 'all'] as const)),
    fields: Type.Optional(Type.Array(StringEnum(FIELDS), { minItems: 1 })),
    boost: Type.Optional(
      Type.Object(
        {
          resource: weight(),
          title: weight(),
          heading: weight(),
          description: weight(),
          tags: weight(),
          type: weight(),
          sources: weight(),
          body: weight(),
        },
        { additionalProperties: false },
      ),
    ),
    fuzzy: Type.Optional(Type.Union([Type.Boolean(), Type.Number({ minimum: 0, maximum: 1 })])),
    asOf: Type.Optional(
      Type.String({ description: 'ISO timestamp for evaluating staleness. Defaults to now.' }),
    ),
  },
  { additionalProperties: false },
);

export type MemorySearchArgs = Omit<OkfSearchOptions, 'asOf'> & {
  query: string;
  bundles?: string[];
  asOf?: string;
};

export function nativeOptions({
  query,
  bundles: _bundles,
  asOf,
  ...options
}: MemorySearchArgs): OkfSearchOptions {
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new Error('Memory search requires a nonblank query.');
  }
  const limit = options.limit ?? 5;
  const snippetLength = options.snippetLength ?? 240;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new Error('Memory search limit must be between 1 and 20.');
  }
  if (!Number.isInteger(snippetLength) || snippetLength < 1 || snippetLength > 1000) {
    throw new Error('Memory search snippetLength must be between 1 and 1000.');
  }
  const date = asOf === undefined ? undefined : new Date(asOf);
  if (
    date &&
    (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(asOf!) || Number.isNaN(date.getTime()))
  ) {
    throw new Error('Memory search asOf must be an ISO timestamp with a timezone.');
  }
  return { ...options, limit, snippetLength, ...(date ? { asOf: date } : {}) };
}
