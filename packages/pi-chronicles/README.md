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

The locked `okf-search-native` 0.9.0 ships bindings only for macOS arm64/x64
and glibc Linux x64. The native history helper has an existing build target
for glibc Linux arm64, but curated knowledge cannot run there with this
dependency.

If you use that history target, set `pi-chronicles.memory.enabled` to `false`
(see [Settings](#settings)). Run both build commands below, but run
`pnpm --filter @robhowley/pi-chronicles test:native` instead of `test:integration`,
which exercises curated knowledge.

Installing the monorepo root in Pi does not load Chronicles. Build and explicitly
install this private workspace package from the monorepo root:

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

`pi install` registers the extension with Pi but does not put `pi-chronicles`
on your shell's `PATH`. Use the CLI in the built workspace checkout to
[check or stop the writer daemon](#writer-daemon-lifecycle).

`/chronicles status` shows the history index and memory bundle setup. The shared
daemon starts lazily on the first history or memory request and remains running
after Pi exits. The first session creates editable guidance and a starter
personal OKF bundle. Eligible session logs are indexed in the background without
requiring any saved memories.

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
    referencesOmitted                   # references trimmed to fit this response
    matchedQuery                        # was this session ALSO found by search?
    matchingEntries[]                   # excerpts when it was independently found
history.sessions[]                      # independently matching, unlinked sessions
  matchingEntries[]                     # up to 3 ranked original entries + read args
history.totalMatches                    # total *record* matches, NOT session count
history.scannedMatches                  # record matches examined to group sessions
history.scanTruncated                   # not all ranked records were scanned
history.nextOffset                      # first rank to revisit, if reachable
```

Within one response, matching history appears under the first memory that
shows its matching entries, or in `history.sessions` if that expansion is not
shown. A second memory citing the same session can use `shownUnder` instead
of repeating the excerpts. The matching historical session is
not automatically proof that any particular cited entry supports a claim:
`references[].resolution` distinguishes `matched`, `verified`, `missing`,
`unchecked`, and `unavailable`.

The Rust backend still searches records individually. The extension pages over
up to 250 record matches per request to find distinct sessions, then groups
locally. Pass `history.nextOffset` as `historyOffset` with the same query,
source and filters, even when `scanTruncated` is false: the 32 KiB JSON limit
can omit groups after a complete scan. Offsets count **records**, not sessions,
and can reach rank 1049. Pages may repeat a session if its matches interleave
with omitted groups or the index changes between requests.

`partial` lists backend or source problems; cancellation rejects the search
rather than returning partial success. Each note contributes at most 64 distinct
valid history citations. Further valid citations produce a knowledge warning;
`referencesOmitted` instead counts link references trimmed to fit the response.
An unavailable or unverified history reference still includes its exact
`memory_read` arguments when the IDs can be represented safely.

#### Linking a memory to its original history

Use the `resource` returned on a historical search entry in the complete OKF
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
same indexed entry**. Copy the `resource` from search when present. A historical
ID that cannot be represented as a citation URI may still have structured
`memory_read` arguments. Links in ordinary prose or matching text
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

For the next knowledge page, use `nextStartLine` as `startLine` and
`nextColumnOffset` as `columnOffset` with the same bundle and path. Stop when
both cursors are `null`. Concatenating the page contents reproduces the unchanged
file, including line endings. Paths must belong to a registered bundle and cannot
traverse symlinks. The original exact history read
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
and `hasMoreAfter` signal continuations on the selected source path. A null
`hasMoreAfter` means bounded discovery could not confirm an end. Separate-session
forks are displayed as branches even when `hasMoreAfter` is false. No
summarization or LLM-based branch routing is involved.

Navigation uses archived records, not the original JSONL files. A
`forked-session` reference requires a verified parent identity and a newly
created child entry, not a matching ID copied from the parent. Archived
`parentSourceId` takes precedence over paths and survives directory removal.
Older headers without that ID need an exact or unambiguous equivalent archived
`parentSession` path. A symlink's current target does not prove its old target.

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
OS sandbox and cannot be blocked reliably by the extension. An `indexWarning`
means the file change succeeded but daemon reconciliation is incomplete or pending.

Before publishing a changed save, Chronicles checks the native section ID limit
with the identity used by the all-bundle refresh (or the single-bundle identity
if the registry is too large for that selection). It uses the stored spelling
of existing path components. Rejection leaves the old file untouched. This does
not promise indexing in every selection or on filesystems that rewrite new
names, or rule out a later refresh failure. If a direct edit exceeds the limit
in a searched selection, search names that note, omits it and any stale version,
and keeps healthy hits. These exclusions and citation caps do not prevent paging;
a corrected note can appear again.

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
On Unix, new default personal directories use `0700` and new guidance,
navigation, and note files use `0600`, subject to umask. Existing modes are not
changed; replacing a note preserves its mode.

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

Malformed or unreadable settings pause capture instead of enabling history by
default. The old `disabled` keys are rejected. Replace each with `enabled` and
invert its value (for example, `"disabled": true` becomes `"enabled": false`).
Settings are not rewritten automatically.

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
It retains a writer and mmap reader per selection, up to eight live selections.
It closes the least recently used handles before opening another, without
removing the persisted index. Search and reconciliation queue before reading
source Markdown so an older scan cannot publish after a newer one. On search
or a changed `memory_write`, it reads source Markdown, validates indexability,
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

- When a session first has a persisted file, backfill the normal session
  directory and the current session's directory.
- Watch the current session's parent directory, with a 350 ms debounce and a
  five-second reconciliation fallback.
- Reconcile configured session roots once a minute to discover other sessions.
- Use lifecycle events as additional indexing hints. Final shutdown attempts a
  bounded flush only while history is allowed. Unfinished eligible work can be
  replayed from logs next time.

Pi calls `message_end` before persistence and extensions can still replace that
message. File observation also captures direct bash, labels, context edits, and
arbitrary extension writes outside a model turn. New session files can be
absent until their first message; this is normal. `--no-session` creates no log
to capture.

A live file from the current project uses Pi's current trust decision. Bulk
backfill and live files recorded under a different project cannot establish
historical trust. For those sources, global history, the initiating project and
the recorded source project's settings must all allow capture. An untrusted
project cannot opt other sessions in; its opt-out can prevent bulk work.
Missing, relative or inaccessible recorded project directories and unreadable
or incomplete headers do not authorize writes. Headers beyond the 1 MiB policy
probe are deferred.

Capture checks current policy before queued work and before writing. Guarded
scans and syncs check policy even for unchanged logs. Turning history off
suspends local observation; a later valid hint, start or tool call
can resume it. Opt-out does not remove previously archived records, and opting
in again can backfill then-eligible logs. Settings edits are not atomic with
an index commit.

Backfill and live sync use **one shared history writer**. Guarded scans from
different Pi clients are separate requests so each rechecks live settings.
A separate read-only helper can search committed history during backfill.
Search reports a partial warning if current reconciliation is pending or a
backfill failed; it does not wait indefinitely behind the writer.

## Writer daemon lifecycle

Pi launches the daemon automatically when a memory/history operation first needs
it. All Pi sessions for the same resolved index root connect to **the same
private Unix socket**. The daemon stays alive after Pi exits (one owner per
index), and a second startup attempt joins the existing owner instead of
creating another writer. No system service, installation script, or manual boot
is required.

Set `CHRONICLES_CLI` to the absolute path to `scripts/cli.mjs` in your built
workspace checkout. You can run these commands from any working directory:

```sh
CHRONICLES_CLI=/absolute/path/to/pi-userland/packages/pi-chronicles/scripts/cli.mjs
node "$CHRONICLES_CLI" daemon status  # check without starting one
node "$CHRONICLES_CLI" daemon start   # ensure one is running
node "$CHRONICLES_CLI" daemon stop    # graceful close of both index writers
```

For JSONL requests on stdin, the CLI **proxies through the daemon** rather than
creating another writer:

```sh
node "$CHRONICLES_CLI" --index-dir /absolute/index/path
```

If `pi-chronicles` is already linked on your `PATH`, it still works as shorthand
for `node "$CHRONICLES_CLI"`.

The Rust helper can still be run directly for debugging; its OS-held writer
locks remain intact. After a crash, the next Pi request starts a new daemon;
the existing Tantivy archive and OKF bundles stay on disk, and new requests
reconcile from their durable sources. Startup holds an OS-backed SQLite writer
lock on `.daemon-owner.sqlite`. Process exit releases the lock; stored PIDs do not
establish ownership. Do not remove or replace that file while the daemon is
running. Index paths are resolved before choosing the private socket. No
external network port is opened. Closing a Pi client cancels its local requests
without stopping the daemon or retracting work it already accepted.

The history helper opens the archive only when needed. A broken history archive
does not prevent curated knowledge operations.

Because the daemon persists across Pi lifetimes, stop it explicitly before
upgrading the package or changing the daemon/runtime code. The next request
will start the new version. Older builds do not participate in the new owner
lock. `node "$CHRONICLES_CLI" daemon stop` acknowledges only after releasing the
native helpers, OKF writer leases, listener and owner lock.

## Storage and coordination

Default index directory: **`~/.pi/chronicles`**.

| Mechanism | Behavior |
| --- | --- |
| Reader | One shared read-only Rust helper (Tantivy `MmapDirectory`) plus mmap-backed OKF readers in the daemon; explicit refresh after commits |
| Writer | One background Node daemon owns mutations: an on-demand Rust history writer and persistent OKF writer handles |
| Writer memory | Rust uses one indexing thread/16 MB Tantivy arena per transaction; the daemon keeps up to eight OKF reader/writer pairs open |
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
lock prevents multiple daemons for one index and is released by the OS when
the owner dies. Source errors leave previous committed checkpoints intact.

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
`sync` forces history reconciliation under current policy. It reports exclusions
separately and warns when sources remain pending or roots are missing. `refresh`
reconciles curated Markdown through the daemon and warns if incomplete. `init`
restores missing default guidance and personal navigation without overwriting edits.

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
