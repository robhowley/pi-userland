# Synthetic Pi session fixtures

From `packages/pi-chronicles`, run `python3 __tests__/fixtures/generate.py` to
regenerate the fixtures deterministically. This overwrites the four checked-in
JSONL files, `expected.json`, and `lifecycle.json`.

All records are synthetic. They contain no real user sessions, provider output,
credentials, or project data. `/synthetic` paths need not exist. Preserve the
synthetic base64 image payload as opaque data; it is not a real image.

| File | What's in it |
| --- | --- |
| `full-v3.jsonl` | System patches, messages, tool calls and results, usage, context edits, compaction, branches and roots, images and signatures, Unicode, and future fields, roles, and entries |
| `legacy-v1.jsonl` | Missing version, IDs, and parents; `firstKeptEntryIndex` |
| `legacy-v2.jsonl` | Tree IDs and the legacy `hookMessage` role |
| `fork-v3.jsonl` | Parent-session reference and copied entry IDs scoped to a different source |

The v3 inputs include several assistant stop reasons, summary roles serialized
as messages, and an invalid context-edit target. Use the unusual records to
check tolerant preservation, not as examples of normal Pi output.

`expected.json` lists byte sizes, SHA-256 digests, per-file line and entry counts,
graph references, and marker occurrences. Each `searchMarkers` item says whether
its token is searchable or raw-only. These are expectations, not test results.

Test on copies in a temporary directory. Never append to, truncate, replace,
remove, or partially write the checked-in fixtures during tests.

`lifecycle.json` gives byte strings and recipes for first write and append/replay,
completion of a partial record after restart, same-size edits preserving
modification times, truncation and inode replacement, and a malformed complete
line. Complete-record counts include the header but exclude malformed lines.
The caller applies the steps and asserts the documented reconciliation behavior.
