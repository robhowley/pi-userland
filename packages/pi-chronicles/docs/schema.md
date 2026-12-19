# Pi session archive coverage

Chronicles archives eligible Pi JSONL files record by record, not just the
conversation Pi would send to the model now. Use search to find a record and
[read it by source and entry ID](protocol.md#search-and-read) for the original bytes.

## Raw records and search

- A record's raw bytes preserve whitespace, key order, unknown fields, and opaque
  payloads without reserializing JSON. Raw reads omit the terminating LF:
  `byteLength` includes it; `rawBytes` and `totalRawBytes` do not.
- Search uses a text projection and structured JSON, not the raw bytes directly.
  Persisted prompts, messages, tools, summaries, and extension records can be
  searched, including fields without dedicated filters. Unknown types and roles
  do not require a new archive schema.
- The search projection skips opaque data only for known image payload and
  signature fields in recognized Pi content blocks. Arbitrary extension `data`
  and similar fields elsewhere can still be indexed. This is not redaction: raw
  reads retain the original bytes, and search can surface sensitive content.

## Sources, branches, and context

A `sourceId` is the BLAKE3 hash of a canonical absolute UTF-8 file path, not the
session ID. Copied or moved logs at a different resolved path have a separate
identity. Entry IDs are scoped to their source, so forks may reuse an ID. The
header is addressed as `@header`; entries without IDs use `@line:<line number>`.
A fork header can have `parentSourceId` if its recorded absolute parent path
resolved during ingest. This is archive metadata, not part of the original JSON.

The archive includes every branch and root in the file. Merely selecting a
branch can change Pi's in-memory leaf without changing the log. Compaction adds a
summary and may add a prompt/tool checkpoint; it does not remove the original
messages. A `context_edit` replaces or omits a target in future model context on
that branch, not in archive reads or search. Summary records, edits, and original
messages remain separate evidence.

## Only what Pi saved

`--no-session` leaves no log. A persistent session can have a path before the
first user or assistant message triggers the initial write. Provider streaming
deltas and external output files are not recovered from the archive; a stored
`fullOutputPath` is a path, not a copy of the file it names.

Pi can write a message after `message_end` handlers run and can append records
outside model turns. Capture follows the file; lifecycle events are hints, not
proof that a record was persisted.

## Legacy, partial, and replaced files

- Chronicles does not migrate source bytes. For legacy v1 (which may omit the
  version), it can infer missing parent links in metadata from file order. V2
  already has tree links and can contain the old `hookMessage` role.
- A missing file or incomplete first line can be pending. A partial final line
  is not checkpointed. After a valid header, malformed complete records in a
  new or appended log can be retained with diagnostics, even if not UTF-8.
  A record over 256 MiB stops that source without advancing its checkpoint.
- If a source goes missing or its replacement is incomplete or malformed, the
  last committed archive stays readable. Pi can rewrite old logs when migrating
  them. New bytes replace previously indexed data only after a complete, parseable
  snapshot matches across stable observations at least one second apart.

## Upstream format and examples

Pi **1.9.0** writes session format **v3**, which can gain fields without a version
bump. See that release's [session format](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/docs/session-format.md),
[session entry types](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/session-manager.ts),
[agent message types](https://github.com/earendil-works/pi/blob/v1.9.0/packages/coding-agent/src/core/messages.ts),
and [content types](https://github.com/earendil-works/pi/blob/v1.9.0/packages/ai/src/types.ts).
The [synthetic fixtures](../__tests__/fixtures/README.md) cover legacy logs,
branches, raw versus searchable fields, and file changes without using real sessions.
