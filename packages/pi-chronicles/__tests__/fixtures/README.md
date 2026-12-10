# Synthetic Pi session fixtures

All records were authored for this package. They contain no real user sessions,
provider output, credentials, or working-project data. Paths under `/synthetic`
are illustrative and need not exist. The image payload is synthetic base64;
tests should preserve it as an opaque value rather than decode it as an image.

Regenerate deterministically with `python3 __tests__/fixtures/generate.py`.
`expected.json` records exact byte sizes, SHA-256 digests, source counts,
graph references, and unique marker occurrences. Each `searchMarkers` item
declares whether its token belongs in searchable text or only in preserved raw
JSON. These are coverage expectations, not claims that any particular test ran.

| File | Coverage |
| --- | --- |
| `full-v3.jsonl` | Every current entry type; all normal message roles; system patches; calls and results; usage; context edits; compaction; multiple branches and roots; images and signatures; Unicode; future fields, roles, and entries |
| `legacy-v1.jsonl` | Missing version, IDs, and parents; `firstKeptEntryIndex` |
| `legacy-v2.jsonl` | Tree IDs and legacy `hookMessage` role |
| `fork-v3.jsonl` | Parent-session reference and copied entry IDs scoped to a different source |

The v3 corpus intentionally includes unknown future entry/message fields, runtime
summary roles serialized as messages, every current assistant stop reason, and
one semantically invalid context-edit target. They exercise tolerant archival
preservation; they are not all examples of records Pi itself normally emits.

Lifecycle tests should copy these files to a temporary directory before
appending, truncating, replacing, removing, or partially writing them. Do not
mutate the checked-in fixtures.

`lifecycle.json` supplies deterministic byte strings and transition recipes for
first-write/append/replay, a partial final record completed after restart,
same-size edits preserving timestamps, truncation/inode replacement, and a
malformed complete line. Counts include the header and exclude malformed lines.
Each caller must assert the implementation's documented reconciliation policy;
the recipes do not make mutations by themselves.
