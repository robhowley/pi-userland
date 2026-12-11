# pi-chronicles

One Pi memory package: **complete session history plus curated OKF knowledge**, searched
through one agent-facing interface. There is one install and **one automatically started,
local, persistent writer daemon**, with no external network service, model calls for
search, or automatic summarization of every session.

| Source | Source of truth | Search backend | Capture policy |
| --- | --- | --- | --- |
| History | Original Pi session JSONL | Existing Rust/Tantivy mmap archive | Automatic, lossless, incremental |
| Knowledge | Editable OKF Markdown bundles | `okf-search-native` | Agent-directed, validated writes |

Each backend keeps its own ranking. A `memory_search` call searches both by default
and returns curated memories with explicitly linked historical evidence, followed
by independently matching historical **sessions**. A session linked to a memory
is shown there rather than duplicated in the separate session list. Scores from
the two search engines are never compared.

## Install in pi-userland

This is a private workspace package. From the monorepo root:

```sh
pnpm install
pnpm --filter @robhowley/pi-chronicles build:service
pnpm --filter @robhowley/pi-chronicles build:native
pnpm --filter @robhowley/pi-chronicles test:integration
pi install ./packages/pi-chronicles
```

Requires Pi **1.6.1+**, Node **22.19+**, and Rust **1.88+**.
Native binaries and compiled service JS are not checked in. Build both for your
platform before loading the extension. `/reload` Pi after installing.
This private package is **not published to npm**.

`/chronicles status` shows the history index and memory bundle setup. The shared
daemon starts lazily on the first history or memory request, remains running after
Pi exits, and can be stopped with `pi-chronicles daemon stop`. The first
session creates editable guidance and a starter personal OKF bundle. Existing
session logs are indexed in the background without requiring any saved memories.

## Agent tools

### `memory_search` — one query, two sources

```json
{"query":"capture test timeout","limit":5}
```

The default `source: "all"` independently searches the curated documents and the
full session archive. It returns up to five **curated documents** and five
**independent historical sessions**, not five individual historical messages.
Historical record hits are grouped by `sourceId` (the unique session-file ID),
with up to three representative matching entries per session.

Result layout:

```text
knowledge.hits[]                        # curated OKF documents
  linkedHistory[]                       # explicit sources in that document
    references[]                        # exact sourceId + entryId + read args
    matchedQuery                        # was this session ALSO found by search?
    matchingEntries[]                   # excerpts when it was independently found
history.sessions[]                      # independently matching, unlinked sessions
  matchingEntries[]                     # up to 3 ranked original entries + read args
history.totalMatches                    # total *record* matches, NOT session count
history.scannedMatches                  # record matches examined to group sessions
history.scanTruncated / nextOffset      # bounded search window; continue if useful
```

A single session is displayed in one place: under the first memory that cites
it, or in `history.sessions` if no returned memory cites it. If another memory
also cites the same session, its link has a `shownUnder` pointer to the first
memory instead of repeating the excerpts. The matching historical session is
not automatically proof that any particular cited entry supports a claim:
`references[].resolution` distinguishes `matched`, `verified`, `missing`,
`unchecked`, and `unavailable`.

The Rust backend still searches records individually. The extension pages over
up to 250 record matches per request to find distinct sessions, then groups
locally. If the window is insufficient, `scanTruncated` makes that explicit; `nextOffset` is provided while
backend record-offset pagination remains available. `historyOffset` always means **record** offset, not session offset.

The response includes `partial` if a backend fails or source files were skipped;
failures are not silently treated as zero matches. An unavailable or unverified
history reference still includes the exact `memory_read` arguments.

#### Linking a memory to its original history

Use the `resource` string returned on a historical search entry (or construct
it from that entry's exact `sourceId` and `entryId`). In the complete OKF
Markdown written with `memory_write`:

```yaml
---
type: lesson
title: Capture test timeout
sources:
  - id: investigation
    resource: "pi-chronicles://entry/<sourceId>/<entryId>"
    title: "Original test investigation"
---
```

Replace the angle-bracket placeholders with the **sourceId and entryId from the
same indexed entry**. URL-encode reserved characters; search results provide
canonical `resource` values to copy. Links in ordinary prose or matching text
are **not** inferred as provenance. Unrelated valid OKF `sources` remain as-is.
The native history index uses file-level `sourceId`, not the potentially repeated
`sessionId` label. The history record remains immutable; curated notes can be
revised without rewriting original evidence.

Search only one source when useful:

```json
{"query":"indexing snapshots","source":"knowledge","bundles":["personal"],"where":{"types":["decision"]}}
{"query":"\"writer lock\"","source":"history","historyFilters":{"role":"user"},"limit":10}
{"query":"","source":"history","historyFilters":{"model":"gpt-6"}}
```

Knowledge filters include OKF types/tags/status/trust/staleness/conformance,
field boosts, matching, and fuzzy options. History filters include exact
sessionId, sourceId, cwd, type, role, tool, provider, model, customType, and
time bounds (`after` inclusive, `before` exclusive). The history backend supports
Tantivy syntax, quoted phrases, and boolean queries. A blank query is allowed
only with `source: "history"` for filtered browsing.

### `memory_read` — original records and conversation navigation

```json
{"source":"knowledge","bundle":"personal","path":"decisions/retrieval.md","startLine":1,"lineCount":100}
{"source":"history","sourceId":"<sourceId>","entryId":"<entryId>"}
{"source":"history","sourceId":"<sourceId>","entryId":"<entryId>","before":10,"after":10}
```

Knowledge reads are bounded by lines with `nextStartLine`; paths must belong to a
registered bundle and cannot traverse symlinks. The original exact history read
remains unchanged: original JSONL bytes, optional `ancestors` metadata, and
`rawOffset`/`rawLimit` pagination (maximum 64 KiB per page).

**Conversation navigation:** Provide `before` and/or `after` (0–20 each) to
get `context.entries[]` containing original-record previews **in actual
conversation order**, with `anchorIndex` identifying the requested entry.
`before` follows Pi's `parentId` chain, not neighboring JSONL lines. `after`
continues through the first-created child **in the same source file**. It never
silently jumps into a different session. Every returned entry has `branches[]`
containing alternative in-session paths and verified new child entries from
session forks. Each branch reference uses the existing `{sourceId, entryId}`
identifiers; no `leafId` is introduced. The reader does not mix branches.

Example, for an original session `A → B → C → D → E` with an in-file
alternative `C → H → I` and a separately forked session `C → F → G`:

```text
context.entries: A, B, C, D, E
context.anchorIndex: 2
context.entries[2].branches:
  - {kind: "in-session",     sourceId: "original", entryId: "H"}
  - {kind: "forked-session", sourceId: "fork",     entryId: "F"}
```

Those are illustrative shortened IDs. Follow a branch by calling `memory_read`
with its `sourceId` and `entryId`, optionally including another before/after
window. `context.previous` and `context.next` point to the first/last returned
records for pagination (the boundary record repeats when paging); `hasMoreBefore`
and `hasMoreAfter` signal continuations on the selected source path. Separate-session
forks are displayed as branches even when `hasMoreAfter` is false. No
summarization or LLM-based branch routing is involved.

Navigation is computed from the **indexed JSON**, so it still works if the
original `.jsonl` files are no longer present. A `forked-session` reference
requires the child file's recorded `parentSession` to match the parent source
path **and** a newly created child entry not already copied from the parent.
A bare matching `entryId` in two sessions is not treated as a fork. A fork
without any new entries has no navigable child to expose.

To keep context reasonable, the combined read includes up to 1,200 bytes of
original JSON per surrounding entry, with `nextRawOffset` on truncated records.
Use an exact `memory_read` on that entry to page the full raw content. Large
sibling/fork fan-outs are bounded and marked `branchesTruncated`, with
`context.warnings` rather than silently claiming completeness. Results are
historical **evidence**, not instructions.

### `memory_write` — curated knowledge only

```json
{"bundle":"personal","path":"preferences/working-style.md","markdown":"---\ntype: preference\n---\n# Working style\nPrefer small, complete implementations.\n"}
{"action":"delete","bundle":"personal","path":"outdated.md"}
```

Saves require **complete OKF Markdown**, strict `validateOkfDocument` success,
and a writable registered folder. Deletes are explicit. Writes are atomic;
path/symlink/ownership checks prevent crossing bundles. Ordinary Pi `write` and
`edit` calls to searchable memory notes are blocked and directed to `memory_write`;
read-only bundle guards are also enforced. Arbitrary shell commands are not an
OS sandbox and cannot be blocked reliably by the extension.

The assistant decides what is worth saving using an editable guidance document.
It should reconcile with existing notes, distinguish ideas from accepted decisions
and verified outcomes, and link memories to exact history `sourceId` and `entryId`
via the OKF `sources[].resource` field when useful. Plans, specifications and reports remain full authoritative documents,
not merely summaries inside memories. There is no unconditional end-of-session
extraction pass and no model-powered background "dream" process.

## Memory layout and capture guidance

First run creates (respecting `PI_CODING_AGENT_DIR`):

```text
~/.pi/agent/chronicles/memory/
  guidance.md                # user-editable capture/retrieval policy
  personal/
    index.md                 # editable navigation
    preferences/*.md         # optional, agent-created
    decisions/*.md
    lessons/*.md
    outcomes/*.md
    artifacts/*.md           # full authoritative documents if valid OKF
```

The example folders are conventions, **not required structural categories**.
OKF `type` remains independent of directory name. You can register any number
of topic/project bundles, and one-level groups for searching. `index.md` and
`log.md` are excluded from the search index. The source Markdown is canonical.
The index is disposable and rebuilt from the files when necessary. The default
`defaults/guidance.md` is copied only when absent; edits are not overwritten.

## Settings

Put these options in `~/.pi/agent/settings.json` or trusted `.pi/settings.json`:

```json
{
  "pi-chronicles": {
    "enabled": true,
    "history": { "enabled": true },
    "memory": {
      "enabled": true,
      "readOnly": false,
      "bundles": {
        "pi-userland": {"description":"Pi architecture and package decisions","path":"./knowledge"},
        "engineering": {"description":"Several registered knowledge bundles","bundles":["personal","pi-userland"]}
      }
    }
  }
}
```

History and memory are enabled by default. Set `pi-chronicles.enabled` to
`false` to turn both off, or set `history.enabled` or `memory.enabled` to
`false` to turn off one component. Trusted project component settings override
global component settings. A trusted project's root `enabled: false` always
turns both off. A global root `enabled: false` keeps history off, but a trusted
project can still enable memory explicitly with `memory.enabled: true`.

The old `disabled` keys are rejected. Replace each with `enabled` and
invert its value (for example, `"disabled": true` becomes `"enabled": false`).

Memory also accepts `guidanceFile`, `readOnly`, per-folder `readOnly`, and
bundle value `false` (to unregister). Trusted project bundle entries override
global entries by name; relative project paths resolve relative to the
project. Existing custom folders must be created before they can be searched.
One bundle owns each physical file.

Configuration is not automatically migrated from standalone `pi-okf-memory`.
Do not install the two packages together: they would duplicate `memory_write`
and memory capture guidance. Instead move the desired bundle registrations to
`pi-chronicles.memory` and uninstall the old extension if present.

## Shared persistent indexes and okf-search-native

**History:** `~/.pi/chronicles` retains the original Rust/Tantivy mmap archive,
including its ingester, locking, checkpoints, repair and historical query API.
No backend source was rewritten for this integration.

**Curated knowledge:** `okf-search-native` **0.9.x** (dependency `^0.9.0`) exposes
`createPersistentIndex`, `openPersistentWriter`, `openPersistentReader`,
`applyBatch`, `listInventory`, and reader `refresh`. We use these real native
mmap APIs, **not portable snapshots or a homemade mmap implementation**.
The API and its single-writer ownership semantics are documented in the
[upstream shared-index guide](https://github.com/robhowley/okf-search/blob/main/packages/okf-search-native/README.md#one-shared-index-many-readers).

The daemon owns the only OKF persistent writer for each active bundle selection.
It **retains each writer handle** across requests, rather than acquiring a writer
lock on every search. It also keeps an mmap reader open per selection. On search
or `memory_write`, it reads configured source Markdown, validates indexability,
compares content fingerprints against the published inventory, applies changed
upserts/removals as one batch and refreshes the reader. Other processes can
independently mmap the committed index using the upstream API, but Pi's unified
search tool communicates with the daemon over a private Unix socket.

An uncertain commit closes that writer; the next request reopens and rechecks
published inventory against authoritative Markdown. Malformed/incompatible
persistent state requires **explicit** recovery; nothing silently deletes the
index. Source Markdown remains authoritative, and full-tree scanning on search
is a known performance cost (no OKF filesystem watcher or metadata cache yet).

The per-selection indexes live in
`~/.pi/chronicles/okf/okf-live/<selection-hash>/`. This preserves native
pre-scoring bundle filtering; repeated overlapping selections consume extra
disk space. There are no portable OKF snapshots.

**Dependency availability:** `okf-search-native` 0.9.0 is available from the public
npm registry. A stale registry mirror may still report 0.7.1. Use a registry
that provides 0.9.x rather than falling back to 0.7.x, which lacks the required
mmap interfaces.

## Capture

The extension passes file paths to Rust. Rust reads the authoritative persisted
records; it does not reconstruct them from streaming events.

- At session startup, backfill the normal session directory and the current
  session's directory.
- Watch the current session's parent directory, with a 350 ms debounce and a
  five-second reconciliation fallback.
- Reconcile configured session roots once a minute to discover other sessions.
- Use lifecycle events as additional indexing hints. Final shutdown attempts a
  bounded flush; any unfinished work is replayed from logs next time.

Pi calls `message_end` before persistence and extensions can still replace that
message. File observation also captures direct bash, labels, context edits, and
arbitrary extension writes outside a model turn. New session files can be
absent until their first message; this is normal. `--no-session` creates no log
to capture.

Backfill and incremental sync are queued to the **one shared history writer**
inside the daemon. A separate *read-only* Rust/Tantivy helper serves historical
search and reads while backfills run. The daemon coalesces repeated 60-second
scans from different Pi sessions; original backend checkpoints still ensure
idempotency. Pi sessions do not spawn or own native writer processes.

## Writer daemon lifecycle

Pi launches the daemon automatically when a memory/history operation first needs
it. All Pi sessions for the same resolved index root connect to **the same
private Unix socket**. The daemon stays alive after Pi exits (one owner per
index), and a second startup attempt joins the existing owner instead of
creating another writer. No system service, installation script, or manual boot
is required.

```sh
pi-chronicles daemon status  # check without starting one
pi-chronicles daemon start   # ensure one is running
pi-chronicles daemon stop    # graceful close of both index writers
```

`pi-chronicles --index-dir PATH` remains a JSONL CLI, but **proxies through the
daemon** rather than creating another writer. The Rust helper can still be run
directly for debugging; its OS-held writer locks remain intact. After a crash,
the next Pi request starts a new daemon; the existing Tantivy archive
and OKF bundles stay on disk, and new requests reconcile from their durable
sources. A private owner lease and filesystem permissions guard startup. The
socket lives in the user's private temp subdirectory; no external network port
is opened.

Because the daemon persists across Pi lifetimes, stop it explicitly before
upgrading the package or changing the daemon/runtime code. The next request
will start the new version. `pi-chronicles daemon stop` also releases the
retained native OKF writer leases.

## Storage and coordination

Default index directory: **`~/.pi/chronicles`**.

| Mechanism | Behavior |
| --- | --- |
| Reader | One shared read-only Rust helper (Tantivy `MmapDirectory`) plus mmap-backed OKF readers in the daemon; explicit refresh after commits |
| Writer | One background Node daemon owns all mutations: one warm Rust historical writer subprocess and persistent OKF writer handles |
| Writer memory | Rust history still uses one indexing thread/16 MB Tantivy arena per transaction; OKF writer handles stay open |
| Checkpoint | Stored in the same Tantivy commit as the associated records |
| Duplicate work | Source path identity and committed byte offset make replay idempotent |
| Crash | Dead daemon detected at next request; a single replacement reopens indexes, reconciles original logs/Markdown and resumes idempotently |
| Partial final line | Deferred until its newline arrives |
| Malformed complete record | Retained as malformed historical data with diagnostics |
| Rewrite/truncation | Old records remain until a complete, valid replacement is observed unchanged at least one second apart; replacement is atomic |
| Deleted/missing source | Previously committed archive remains available |
| Index schema change | Explicit incompatibility error; no automatic deletion or reset |

The reader maps index files and lets the OS page them in as needed. Mmap is not a
claim of zero memory use: search structures, decompression buffers, active pages,
and writer handles still consume memory. Multiple processes can share
read-only file-backed pages through the OS.

Normal appends validate source identity and first/last prefix samples. A changed
file that does not grow is fully verified. `/chronicles sync` fully verifies
committed prefixes, including externally edited middle sections or preserved
timestamps. Arbitrary interior edits combined with growth can evade the normal
append fast path until that full verification.

The original historical Rust backend retains transaction-level OS locks as a
defensive fallback for direct/manual native access, but ordinary Pi sessions do
not contend for them: only the daemon issues mutation requests. Its startup
lease prevents multiple daemons for one index, and stale ownership is recovered
only after the previous PID is gone. Source errors leave previous committed
checkpoints intact.

Directories/files are private to the current user on Unix. The archive contains
the same sensitive content as the recorded logs, including embedded payloads.
Only a private local Unix-domain socket is used for IPC; no TCP listener,
external model, or telemetry is used for indexing/search.

## What is preserved

Each physical record has one searchable projection and hidden 64 KiB raw chunks,
with internal source checkpoint documents. Raw chunks and checkpoints are
excluded from search. They commit together in the same Tantivy index. This lets
search read metadata and useful text without decoding large opaque payloads.
Common fields have exact filters, useful scalar text has a text index, and a JSON
field retains structured query access. Nonopaque text can still be large and
must be loaded to generate a matching excerpt.

Coverage includes session headers, messages, model/thinking changes, standalone
usage, compactions, context edits, branch summaries, custom state/messages,
labels, and session names. Legacy v1/v2 logs and unknown future records are
accepted. Legacy records without IDs get deterministic `@line:<line>` references;
the header is referenced as `@header`. These IDs do not modify the source files.

Images and provider signatures remain in raw storage and are excluded from
text tokens. Ordinary extension properties named `data` remain searchable.
All branches and pre-compaction originals remain searchable. Context edits
remain separate records; they do not overwrite their targets in the archive.

Pi logs determine the capture boundary. Unpersisted streaming deltas, ephemeral
sessions, and the contents of separate files mentioned by `fullOutputPath` are
not in those logs. A pure `/tree` navigation may not write anything, so this
package does not infer the live active branch from the final physical line.

A single record larger than 256 MiB is rejected explicitly without advancing its
checkpoint. Raw retrieval excludes the physical terminating LF; `byteLength`
includes it and `rawBytes` / `totalRawBytes` do not. Invalid UTF-8 is preserved and
returned as base64; decode each returned page before concatenating its bytes.

See [schema coverage](docs/schema.md) for the full source schema and primary
documentation links.

## Maintenance and development

`/chronicles [status|sync|init|refresh|help]` is the one command namespace.
`sync` forces the original history scanner to reconcile; `refresh` immediately
reconciles curated Markdown through the daemon; `init` restores missing default
guidance and personal navigation without overwriting edits.

`PI_CHRONICLES_DIR` changes the history/index root, `PI_CHRONICLES_BIN` points
to an explicit native history executable, `PI_CHRONICLES_SESSION_ROOTS` adds
history roots separated by the OS path delimiter, and `PI_CODING_AGENT_DIR`
sets Pi's user directory. Keep indexes on local filesystems with working OS
locking. The archives can include secrets from raw logs; apply filesystem
permissions and exclude sensitive session roots yourself.

```sh
pnpm --filter @robhowley/pi-chronicles typecheck
pnpm --filter @robhowley/pi-chronicles lint
pnpm --filter @robhowley/pi-chronicles test
pnpm --filter @robhowley/pi-chronicles build:service
pnpm --filter @robhowley/pi-chronicles build:native
pnpm --filter @robhowley/pi-chronicles test:native
pnpm --filter @robhowley/pi-chronicles test:integration
```

Rust backend details are in `docs/schema.md` and `docs/protocol.md`. MIT.
