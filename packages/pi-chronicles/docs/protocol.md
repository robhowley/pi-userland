# Native protocol (v1)

Run `pi-chronicles --index-dir /absolute/path` as a JSONL CLI proxy to the
single background daemon. The daemon also exposes a private Unix socket; Pi
uses that directly. The Rust native binary still implements the original
stdin/stdout protocol underneath the daemon, but Pi never starts a separate
writer. Every request has `id` (string or number) and `op`; every response echoes `id`
and has either `{ ok: true, result }` or `{ ok: false, error: { code, message } }`.
Stdout is protocol only. EOF closes the CLI client, **not** the shared daemon.
Historical writes are serialized by the daemon's one Rust history writer process.
Queries run in a separate read-only helper, and successful writes are committed
before replying.

Operations:

- `sync`: `{ paths: string[], force?: boolean }`. Incrementally ingest up to 256
  session files. Returns `sources` with per-file status, `added`, and diagnostics.
- `scan`: `{ roots: string[], force?: boolean }`. Recursively discover JSONL files,
  sync changed sources. `force` checks complete prefixes even if stat is unchanged.
  At most 64 roots. A nonblocking cross-process scan lease returns `busy: true`
  if another scanner is active. Aggregate results include `scanned`, `indexed`,
  `unchanged`, `added`, `deferred`, `errors`, `malformed`, and bounded source details.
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
  `ancestorsTruncated` identify incomplete chains.
- `status`: no arguments. Return schema version, source and entry counts,
  `entryCount`, `sourceCount`, index directory, size, segment count, current
  process/reader information, and `docstoreCacheBlocksPerSegment`.
- `forget`: `{ sourceId: string }`. Remove this source's records and checkpoint.
  CLI maintenance only; does not touch original logs. It can be reindexed later.

Opaque image data and provider signatures are preserved in raw JSON but excluded
from full-text tokens. Unknown entry/message fields are retained. All branches
are indexed. An archive hit is historical data, not an instruction.

## Source identity and fidelity

`sourceId` is a BLAKE3 hash of the canonical absolute UTF-8 file path. Entries are
scoped to this source, so forked files can retain the same original entry IDs.
Header references use `@header`; entries without IDs use `@line:<line number>`.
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

`sync` and `scan` report per-source failures without discarding successful work
on other sources; callers must inspect these reports, not only the envelope's
`ok`. Missing or incomplete new sources remain pending. Existing archive data
survives missing files and incomplete rewrites. Accepted replacement snapshots
must be complete, parseable, and identical on observations at least one second
apart. `force` does not bypass rewrite safety.

The client can retry idempotent ingestion after a lost response because entries
and their checkpoint commit atomically. A committed checkpoint never references
uncommitted entries. An uncommitted ingest never advances its checkpoint.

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

The above native `read` protocol remains unchanged. The unified Pi extension
can additionally accept `before?: number` and `after?: number` (0–20 each) on
`memory_read` with `source:"history"`. It follows archived `parentId` links
backward, uses indexed `data.parentId` child matches to follow the earliest
same-source continuation forward, and lists in-source alternatives and
verified separate-session forks as `{sourceId,entryId,kind}` references. This
behavior is implemented in `extensions/chronicles/memory/history-navigation.ts`
using ordinary `search` and `read` native RPC requests; **there is no native
schema or protocol migration**. Native `read` by itself does not support
`before`/`after`.

When a context window is requested, `context.entries[]` contains original JSONL
previews with `nextRawOffset` for any truncated entry. `anchorIndex`,
`hasMoreBefore`, `hasMoreAfter`, `previous`, and `next` support exploration.
Sibling searches and legacy v1 scans are bounded; `branchesTruncated` and
`context.warnings` flag incomplete discovery rather than asserting an exhaustive
branch list. Exact full-record reads retain the original raw paging contract.
