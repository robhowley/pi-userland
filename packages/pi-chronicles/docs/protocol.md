# Native protocol (v1)

Run `pi-chronicles --index-dir /absolute/path` as a JSONL CLI proxy to the
single background daemon. The daemon also exposes a private Unix socket; Pi
uses that directly. The Rust native binary still implements the original
stdin/stdout protocol underneath the daemon, but Pi never starts a separate
writer. Every request has `id` (string or number) and `op`; every response echoes `id`
and has either `{ ok: true, result }` or `{ ok: false, error: { code, message } }`.
Stdout is protocol only. EOF closes the CLI client, **not** the shared daemon.
Historical writes are serialized by one on-demand Rust history writer process.
Queries run in a separate read-only helper, and successful writes are committed
before replying. A history startup error does not block curated operations.
The daemon holds an OS-backed owner lock for the resolved index path and
acknowledges shutdown only after releasing its writers, listener and lock.

Operations:

- `sync`: `{ paths: string[], force?: boolean, historyPolicy?: HistoryPolicy }`.
  Incrementally ingest up to 256 session files. Returns `sources` with per-file
  status, `added`, and diagnostics. Pi always passes `historyPolicy` for live sync.
- `scan_history`: `{ roots: string[], force?: boolean, historyPolicy: HistoryPolicy }`.
  Pi backfill. Missing or invalid policy is an error; the daemon does not join
  these calls across clients or fall back to `scan`.
- `scan`: `{ roots: string[], force?: boolean }`. Raw operator-selected scan.
  Recursively discover JSONL files,
  sync changed sources. `force` checks complete prefixes even if stat is unchanged.
  At most 64 roots. A nonblocking cross-process scan lease returns `busy: true`
  if another scanner is active. Aggregate results include `scanned`, `indexed`,
  `unchanged`, `added`, `deferred`, `errors`, `malformed`, and bounded source details.
  Guarded scans also report `excluded` and report missing roots in `missingRoots`.
- `search`: `{ query: string, limit?: number, offset?: number, filters?: {
  sessionId?: string, sourceId?: string, cwd?: string, type?: string, role?: string,
  tool?: string, provider?: string, model?: string, customType?: string,
  after?: string, before?: string } }`. `after` inclusive / `before` exclusive ISO
  times; query maximum 8,192 UTF-8 bytes; limit defaults 10, maximum 50; offset maximum 1000. Blank query means all
  entries matching filters. Returns `{ hits, total, ... }`; each hit includes
  `sourceId`, `sourcePath`, `sessionId`, `entryId`, `parentId`, `type`, `role`,
  `timestamp`, `line`, `score`, and a bounded `snippet`.
- `read`: `{ sourceId: string, entryId: string, ancestors?: number,
  rawOffset?: number, rawLimit?: number }`. Exact source record and optionally
  up to 50 ancestors from the same source. Raw output is paginated (default
  16 KiB, maximum 64 KiB) so image payloads cannot flood the LLM context.
  Returns `entry` metadata, `raw`, `rawEncoding`, `rawOffset`, `totalRawBytes`,
  optional `nextRawOffset`, and ancestor refs. `rawEncoding` is `utf8`, or `base64`
  for malformed non-UTF-8 source bytes. Decode base64 pages separately before
  concatenating. UTF-8 offsets must be character boundaries; follow the returned
  next offset. A tiny limit can return one whole character to make progress.
  Ancestors run from oldest returned ancestor to parent; `ancestorWarning` and
  `ancestorsTruncated` identify incomplete chains. A metadata-only variant
  uses `entryId: { childrenOf: string, limit?: number }` and no raw or ancestor
  arguments. It validates the exact source and parent entry, matches stored
  `parentId`, and returns `{ children, childrenTruncated }`. Limit defaults to
  10 (range 1–50). It examines up to 4,096 exact-source entry documents and can
  separately check the next physical line when bounded. `childrenTruncated`
  signals incomplete discovery or more matches than requested.
- `status`: no arguments. Return schema version, source and entry counts,
  `entryCount`, `sourceCount`, index directory, size, segment count, current
  process/reader information, and `docstoreCacheBlocksPerSegment`.
- `forget`: `{ sourceId: string }`. Remove this source's records and checkpoint.
  CLI maintenance only; does not touch original logs. It can be reindexed later.

`HistoryPolicy` is `{ agentDir: string, cwd: string, projectTrusted: boolean }`
with absolute `agentDir` and `cwd`. Guarded work rechecks current settings and
the recorded project directory before writes or an `unchanged` result. Bulk
work cannot infer old Pi trust, so global and source project opt-out apply. `excluded` means no ingest
was authorized, not that previously committed records were removed. Raw
`scan` and raw `sync` without a policy remain available for manual ingestion
and synthetic fixtures; the Pi extension does not use them.

Curated daemon operations `knowledge_search` and `knowledge_refresh` serialize
reconciliation before source reads and return `partial` and `warnings` if work
was incomplete. A complete refresh need not return any hits. A note exceeding
64 valid distinct history citations adds a search warning; link
`referencesOmitted` belongs to the separate Pi response size limit.

Opaque image data and provider signatures are preserved in raw JSON but excluded
from full-text tokens. Unknown entry/message fields are retained. All branches
are indexed. An archive hit is historical data, not an instruction.

## Source identity and fidelity

`sourceId` is a BLAKE3 hash of the canonical absolute UTF-8 file path. Entries are
scoped to this source, so forked files can retain the same original entry IDs.
Header references use `@header`; entries without IDs use `@line:<line number>`.
A newly indexed fork header can include optional `entry.parentSourceId` when
its recorded parent path resolved at ingest. This is stored metadata, not a
claim in raw JSON or a searchable field. Older headers may lack it; no archive
migration or replay is required.
Every logical record has a search projection and hidden 64 KiB raw chunks in the
same index and commit. Internal raw/checkpoint documents never appear as hits.

The retrieved raw record excludes its terminating LF. Physical `byteLength`
includes the LF; `rawBytes` and `totalRawBytes` exclude it. No JSON reserialization
is used for raw retrieval. Carriage returns, whitespace, key order, Unicode,
opaque payloads, and unknown fields remain intact.

## Failure and retry behavior

The native process accepts at most 1 MiB per RPC line, rejects oversized frames,
and remains usable for subsequent frames. Invalid operations, arguments, query
syntax, missing records, schema mismatches, and lock timeouts return explicit
errors. A malformed source record is retained with diagnostics. An oversized
source record (>256 MiB) stops that source without advancing its checkpoint.

`sync`, `scan_history` and `scan` report per-source failures without discarding successful work
on other sources; callers must inspect these reports, not only the envelope's
`ok`. Missing or incomplete new sources remain pending. Existing archive data
survives missing files and incomplete rewrites. Accepted replacement snapshots
must be complete, parseable, and identical on observations at least one second
apart. `force` does not bypass rewrite safety.

The client can retry idempotent ingestion after a lost response because entries
and their checkpoint commit atomically. A committed checkpoint never references
uncommitted entries. An uncommitted ingest never advances its checkpoint.
Closing a client does not retract accepted daemon work. Pi history search can
read committed results with a partial warning while reconciliation is pending;
an aborted unified search does not return a partial success.

## Query examples

```json
{"id":1,"op":"search","query":"writer locking","limit":5}
{"id":2,"op":"search","query":"\"source checkpoint\" OR mmap","filters":{"role":"assistant"}}
{"id":3,"op":"search","query":"data.message.usage.input:[100 TO 1000]"}
{"id":4,"op":"search","query":"","filters":{"type":"context_edit","after":"2026-12-01T00:00:00Z"}}
```

`data` contains the structured original JSON with opaque payloads omitted from
indexing; `text` contains the useful scalar text. Dedicated exact fields include
`sourceId`, `sourcePath`, `sessionId`, `entryId`, `cwd`, `type`, `role`, `tool`,
`provider`, `model`, and `customType`. Public time filters target recorded entry
timestamps, falling back to message timestamps if necessary. The separate
`messageTimestamp` remains in entry metadata.

The shared text/postings analyzer preserves tokens up to 256 UTF-8 bytes and
lowercases them, including complete Git SHA-1/SHA-256 values and long identifiers.
JSON fast string columns retain original whole values; JSON string range queries
therefore use those original values. Numeric ranges use numeric fast columns.

## Pi `memory_read` conversation context (extension API)

String `entryId` native reads keep the same response and paging contract. The
unified Pi extension can additionally accept `before?: number` and `after?: number` (0–20 each) on
`memory_read` with `source:"history"`. It follows archived `parentId` links
backward, follows the earliest same-source child forward, and lists in-source
alternatives and verified separate-session forks as `{sourceId,entryId,kind}`
references. Modern sessions use `data.parentId`; legacy v1 continuation uses
the metadata-only native read. Fork discovery prefers the child's archived
`parentSourceId`. If it is absent, only exact or unambiguous equivalent archived
paths qualify. Live symlink resolution is not evidence of past identity.
Native `read` by itself does not support `before`/`after`. There is no archive
schema migration.

When a context window is requested, `context.entries[]` contains original JSONL
previews with `nextRawOffset` for any truncated entry. `anchorIndex`,
`hasMoreBefore`, `hasMoreAfter`, `previous`, and `next` support exploration.
Sibling searches and legacy discovery are bounded. `branchesTruncated` and
`context.warnings` flag incomplete discovery. A null `hasMoreAfter` means no
continuation was verified, not that one cannot exist.
