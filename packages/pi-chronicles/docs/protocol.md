# Chronicles JSONL protocol (v1)

From the repository root, with Node 22.19+ and a [built checkout](../README.md),
search a new scratch index without ingesting any sessions:

```sh
scratch=$(mktemp -d "${TMPDIR:-/tmp}/pi-chronicles.XXXXXX") &&
printf '%s\n' '{"id":1,"op":"search","query":"retry","limit":5}' |
  node packages/pi-chronicles/scripts/cli.mjs --index-dir "$scratch"
```

Expect `ok: true`, `result.hits: []`, and `result.total: 0`. The read-only request
still starts the daemon and initializes the scratch index. EOF closes the CLI,
not the daemon. Stop it before discarding the scratch directory:

```sh
node packages/pi-chronicles/scripts/cli.mjs --index-dir "${scratch:?}" daemon stop
```

## CLI and daemon

- CLI stdin/stdout: one JSON object per line, with `id` (string or number), `op`,
  and operation arguments at the top level. Blank lines are ignored. Stdout is
  protocol only. Both transports echo `id` with `{ ok: true, result }` or
  `{ ok: false, error: { code, message } }` (an unreadable ID can be `null`).
- Private Unix socket: one LF-terminated JSON request and one LF-terminated JSON
  reply per connection. Requests use `{ id: string, op, args?: object }`. The
  daemon limits the encoded request to 1 MiB and the reply to 2 MiB, including
  line endings. The CLI converts relative `paths` and `roots` from its own cwd.
- The CLI defaults to `PI_CHRONICLES_DIR` or `~/.pi/chronicles`. One daemon owns
  each resolved index path. It serializes history writes and serves queries with
  a separate reader. `daemon stop` releases the writers, listener, and lock before
  confirming shutdown; the index persists. `daemon status` does not start it.
- Daemon-only `knowledge_search` and `knowledge_refresh` reconcile note indexes
  and return `{ hits, bundles, partial, warnings, ... }`, even if history cannot
  start. Refresh can succeed with no hits. Searches warn when a note exceeds 64
  valid distinct history citations. See [Agent tools](reference.md#agent-tools)
  for Pi tool inputs and navigation.

## Direct native process

For standalone history work, run the compiled Rust `pi-chronicles` binary with
`--index-dir PATH` (or set `PI_CHRONICLES_DIR`). It has no daemon or knowledge API.
It takes the same flat JSONL requests and returns the same envelopes as the CLI.
An oversized request line (>1 MiB, including LF) is rejected without ending the
stream. Index-open failures can exit to stderr before a request is read.

## History operations (both entry points)

### Search and read

- `search` takes `{ query, limit?, offset?, filters? }`. `query` is a Tantivy
  expression (at most 8,192 UTF-8 bytes); blank matches all eligible entries.
  `limit` is 1–50 (default 10); `offset` is 0–1,000 (default 0). Exact filters:
  `sessionId`, `sourceId`, `cwd`, `type`, `role`, `tool`, `provider`, `model`,
  `customType`. Time filters `after` (inclusive) and `before` (exclusive) take
  ISO 8601 timestamps with timezones and use entry time, falling back to message time.
- Search returns `{ hits, total, limit, offset, tookMs }`. Hits include entry metadata
  (including `sourceId`, `entryId`, and `line`), `score`, and a `snippet` of up to
  360 characters. The default field is `text`; structured queries can use `data`
  paths, e.g. `data.message.usage.input:[100 TO 1000]`. For text and JSON strings,
  tokens over 256 UTF-8 bytes are dropped; the rest are lowercased.
- `read` takes `{ sourceId, entryId, ancestors?, rawOffset?, rawLimit? }`.
  With a string `entryId`, it returns `entry`, `raw`, `rawEncoding`, `rawOffset`,
  `totalRawBytes`, and `nextRawOffset` if more bytes remain. `rawLimit` defaults to
  16 KiB and accepts 1 byte to 64 KiB. Follow `nextRawOffset` to stay on UTF-8
  character boundaries. A very small page may return one whole character. Decode
  `base64` pages separately before concatenating; valid UTF-8 uses `utf8`.
- `ancestors` returns 0–50 same-source metadata records (default 0), in
  `ancestorOrder: "root-to-parent"`. Check `ancestorsTruncated` and `ancestorWarning`.
- For metadata only, use `entryId: { roots: true, limit? }` or
  `entryId: { childrenOf: string, limit? }` with no raw or ancestor options.
  Both return `{ children, childrenTruncated }` in file order. Roots have no parent
  or point to `@header` (which is excluded); `childrenOf` requires an existing
  parent in that source. Limit: 1–50 (default 10). Candidate scans are capped at
  1,050 for roots or 4,096 for children; `childrenTruncated` flags incomplete results.
- `status` takes no arguments and reports `schemaVersion`, `tantivyVersion`,
  `indexDir`, `entryCount`, `sourceCount`, `sizeBytes`, `segments`, `opstamp`,
  and process/reader diagnostics such as `docstoreCacheBlocksPerSegment`.

### Ingest and remove

- `sync` takes `{ paths: string[], force?, historyPolicy? }` (up to 256 paths).
  It returns `{ sources, added }`. Inspect each source's `status` and any
  `pendingBytes`, `diagnostics`, `warning`, or `error`, not just `ok`.
- `scan` takes `{ roots: string[], force? }`; `scan_history` also requires
  `historyPolicy`. Both discover `.jsonl` files from up to 64 roots. If another
  scan holds the lease, expect `{ busy: true, scanned: 0, added: 0, sources: [] }`.
  Otherwise the report includes `scanned`, `indexed`, `unchanged`, `added`,
  `deferred`, `errors`, `malformed`, `excluded`, `missingRoots`, and up to 100
  source details.
- `forget` takes `{ sourceId }` and returns `{ sourceId, forgotten }`. It removes
  indexed records and their checkpoint, not the original log, which can be reindexed.

`HistoryPolicy` is `{ agentDir, cwd, projectTrusted }` (absolute paths, boolean
trust). Guarded ingest checks current settings and source project information
before writes or `unchanged` results; it defers headers without an LF in the first
1 MiB. Bulk ingest cannot infer old Pi trust and honors global and source project
opt-outs. Every guarded ingest commit rechecks applicable settings after preparing
index changes and before publishing, without locking out external settings edits.
`excluded` does not purge data. **Raw `scan` and unguarded `sync` bypass these
checks.** Pi uses guarded ingest and does not fall back to `scan` on error.
`force: true` checks committed prefixes even on unchanged stats, but cannot
bypass policy or replacement checks.

## Failures and retries

Source errors do not roll back successful sources. Entries and checkpoints commit
atomically, so retrying ingestion resumes from committed progress rather than
duplicating records. A guarded scan can publish several new small sources in one
commit after the first source is visible. It rechecks their files and settings
before publishing the group; a refused source does not publish with its siblings.
Closing the client does not cancel accepted writes; a lost
mutation reply can mean `OUTCOME_UNKNOWN`. A request ID is not a deduplication key.
Retry busy or pending ingest, honoring `retryAfterMs` when present. See
[archive coverage](schema.md) for source identity, raw bytes, and damaged inputs.
