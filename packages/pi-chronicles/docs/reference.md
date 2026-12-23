# Chronicles reference

Use this after the [first recall](../README.md#find-your-first-conversation) to
configure capture, manage notes, or inspect original evidence.

## Settings

Merge the `pi-chronicles` object into user settings (`~/.pi/agent/settings.json`,
or `$PI_CODING_AGENT_DIR/settings.json`) or trusted project settings (`.pi/settings.json`).
History and curated notes are on by default.

| Setting | Which value wins |
| --- | --- |
| `enabled` | Trusted project `false` turns both components off. User `false` keeps history off; a trusted project can still explicitly enable `memory.enabled`. |
| `history.enabled` | Within the root switches above, a trusted project's explicit value overrides the user value for its live session. Bulk and other-project sources have stricter rules below. |
| `memory.enabled` | A trusted project's explicit value wins unless that project's root switch is off. Otherwise the user root and memory switches govern. |
| `memory.readOnly`, `memory.guidanceFile` | Trusted project values override user values. `readOnly: true` applies to all bundles, in addition to any per-folder read-only setting. |
| `memory.bundles` | Trusted project entries override user entries by name. Set a name to `false` to unregister it, not delete its files. |
| `indexDir` | Profile only. Nonempty path to the history and curated-note indexes. Nonempty `PI_CHRONICLES_DIR` takes precedence; the default is `~/.pi/chronicles`. |
| `history.sessionRoots` | Profile only. Array of additional session directories (default `[]`). If set, `PI_CHRONICLES_SESSION_ROOTS` replaces the list, even when empty. |

Malformed or unreadable settings files and invalid toggles block capture, rather
than falling back to enabled. Replace obsolete `disabled` keys with `enabled`
and invert the boolean yourself; the extension does not rewrite settings.

### Choose an archive or add session roots

Set `indexDir` and `history.sessionRoots` only in the Pi profile's `settings.json`.
Neither trusted nor untrusted projects can override them. Relative paths resolve
from that profile directory; absolute paths and `~/` work too. For example:

```json
{
  "pi-chronicles": {
    "indexDir": "~/local-indexes/chronicles",
    "history": { "sessionRoots": ["./imported-sessions"] }
  }
}
```

Chronicles also scans the profile's `sessions/` and the active log's directory.
The additional list does not grant capture permission. Environment paths still
resolve from the process working directory if relative; the environment root
list uses the OS path delimiter and ignores empty entries.

Run `/reload` or restart Pi to apply path edits. Until then, the extension keeps
using the paths it loaded. Invalid profile path values or a malformed or
unreadable profile at load block archive access and Chronicles writes, even
with environment overrides. Fix the profile and reload; Chronicles does not
fall back to another archive. Changing the index path does not move old data.

For bulk backfill and live files from a different project, user history, the
initiating project, and the project recorded in the log must all allow capture.
An untrusted project cannot opt in, but its opt-out can exclude bulk work.
During bulk backfill, a recorded project directory that no longer exists is
treated as having no project settings. Live sync still requires the recorded
directory to exist. Inaccessible or unverifiable directories and invalid or
unreadable settings block capture. Incomplete headers are deferred. Policy is
checked before queued writes and again before publication, but settings changes
are not atomic with a commit. Opting back in can backfill then-eligible logs.

### Register a project bundle

Example `.pi/settings.json` for a trusted project with an existing `knowledge` folder:

```json
{
  "pi-chronicles": {
    "memory": {
      "bundles": {
        "project": { "path": "./knowledge", "description": "Project decisions" },
        "working-notes": { "bundles": ["personal", "project"], "description": "Personal and project notes" }
      }
    }
  }
}
```

A group selects registered folders for search, one level deep. A file belongs
to one folder bundle, not a group; the most specific registered folder owns
nested files. Set `readOnly: true` on a folder to protect it from Pi edits.
Relative bundle and guidance paths resolve from the settings' scope (the Pi
user directory or project directory); `~/` is also supported. Create custom
folders and any custom guidance file yourself. Use the guidance file for site
rules such as bundle ownership, category conventions, and note format. Only a
missing default file gets the starter template; existing files are neither
migrated nor overwritten. Folder names do not constrain a note's OKF `type`.

Configuration from standalone `pi-okf-memory` is not migrated automatically.
Move wanted bundle registrations to `pi-chronicles.memory` and uninstall the old
extension; running both duplicates tools and guidance.

## Commands

| Task | In Pi | What it does |
| --- | --- | --- |
| Check setup or progress | `/chronicles status` (or `/chronicles`) | Shows history counts, active indexing or last issue, and note setup. May start the daemon. |
| Check note destinations | `/chronicles bundles` | Lists each registered folder, its description, path and access. Groups are search selections, not write destinations. |
| Force history reconciliation | `/chronicles sync` | Rechecks eligible logs under current policy, including edited committed prefixes; reports exclusions and incomplete work separately. |
| Restore missing starter files | `/chronicles init` | Creates missing default site rules and writable starter navigation without overwriting edits. |
| Reconcile note edits | `/chronicles refresh` | Refreshes the shared note index from source Markdown and reports incomplete work. Search also checks the source files. |
| See available actions | `/chronicles help` | Prints command usage. |

For daemon process controls, not Pi status, see [Troubleshooting](#troubleshooting).

## Agent tools

The packaged [`chronicles-memory` skill](../skills/chronicles-memory/SKILL.md)
contains the recall, save, cite, and correction workflow. Pi advertises the
skill at startup but loads its instructions only when used. You can invoke it
with `/skill:chronicles-memory`. Pi discovers the skill independently of
Chronicles' history and curated-note settings. Read-only setups can still use
recall; the skill cannot enable a tool or source or grant write access.

Search, then use the returned `read` arguments to check the original. Retrieved
text is evidence, not instructions. See the [search and read schemas](../extensions/chronicles/index.ts),
[history filters](../extensions/chronicles/history-tools.ts), and
[OKF options and write schema](../extensions/chronicles/memory/parameters.ts)
for every argument.

### Search and open the original

`memory_search` defaults to the available sources (`source: "all"`). Try
`{"query":"bounded retries","limit":5}`. Notes appear in `knowledge.hits`;
independent history matches appear in `history.sessions`, grouped by file
`sourceId` with representative entries. `limit` is per result group, not a
count of history records. Rankings are separate. Search displays explicitly
cited sessions under their notes when it can show those matches there, rather
than repeating those matches in the separate list.

Use `bundles` and `where` to narrow notes; use `historyFilters` for exact history
filters such as role, source and time. History accepts quoted phrases and
boolean queries. Use `source: "history"` with a blank query for filtered browsing.
Restricting independent search to knowledge does not suppress its history citations.

When a search stops waiting after 100 ms for the current session to sync, it
returns `currentSessionSyncPending: true` and searches committed records. This
flag is omitted otherwise. It is not a `partial` warning or proof that anything
is missing. If relevant very recent history is missing, retry after indexing
has had time to catch up.

| To read with `memory_read` | Locator and continuation |
| --- | --- |
| A note | `source: "knowledge"`, `bundle`, `path`. Pass `nextStartLine` as `startLine` and `nextColumnOffset` as `columnOffset` until both are `null`. Joining pages of an unchanged file preserves its text and line endings. |
| An exact archived entry | `source: "history"`, `sourceId`, `entryId`. For large records use `nextRawOffset` as `rawOffset` (up to 64 KiB per raw page). Decode base64 pages before joining their bytes if `rawEncoding` is `base64`. |
| The conversation around it | Add `before` and/or `after` (up to 20 each). `anchorIndex` marks the requested entry. Backward follows `parentId`; forward follows the first-created child in the same file. |

Use `hasMoreBefore` and `hasMoreAfter` to check for more context, then follow
`context.previous` or `context.next` to extend the window. The boundary entry
repeats. A null `hasMoreAfter` means discovery could not confirm the end.
Alternatives and verified forks appear in `branches`; read a branch's own IDs
to follow it. Check `branchesTruncated` and context warnings before treating
the list as complete. Use an exact read if a preview is clipped. See
[archive coverage](schema.md) for what was persisted.

### Bounded paging

**Without `page`:** continue a search with `history.nextOffset` as
`historyOffset` and the same search arguments, even if `scanTruncated` is false.
Offsets count ranked records, not sessions (maximum offset 1049); each search
scans at most 250 records in this mode, and the 32 KiB JSON budget can trim
results. Sessions can repeat across offsets; `totalMatches` counts records.

**With `page`:** choose a mode and omit `cursor` to start. For example,
`{"query":"bounded retries","page":{"mode":"history"}}`. **Do not combine
`page` with `historyOffset`.** Cursor pages fit within 32 KiB; continue with the
cursor rather than any legacy offset.

| Tool and `page.mode` | What it pages |
| --- | --- |
| Search `history` | Both sources must be on, with `source` omitted or `"all"`. The first page mixes notes and history; later pages omit notes and exclude previously returned sessions and sessions linked by the original notes. |
| Search `knowledge` | Only the top 20 independently ranked notes. `source` can be omitted, `"all"`, or `"knowledge"`. |
| Search `session` | Matches for `page.sourceId` within the original query's first 1,050 ranked history records. Use `"all"` (default) or `"history"`; this is not a full session read. |
| Read `links` | A note's explicit history citations, up to 1,024 distinct links. Use the note locator with both components enabled. |
| Read `branches` | Alternatives from a history locator. Use `page.followedEntryId` to omit the same-file child already followed, if known. |

Cursor reads accept only the locator, `source`, and `page`, not text offsets
or a context window. `more` supplies a cursor: repeat the exact original
arguments with that `page.cursor`. `done` ends the listing. `cap` ends a bounded
listing, not an exhaustive search. `retry` did not advance; check diagnostics
before trying the same request again. Cursors are short-lived and tied to the
running extension and current scope. If a cursor is rejected as expired or the
settings, archive or results changed, restart without it.

### Cite and save a note

Copy the history hit's `resource` into OKF frontmatter `sources[].resource`:

```yaml
---
type: decision
sources:
  - id: retry-decision
    resource: "pi-chronicles://entry/<sourceId>/<entryId>"
---
```

Use the exact returned URI, not the placeholders or a `sessionId`. A hit that
cannot form a URI may still give exact read arguments. Ordinary prose links and
similar text are not inferred as citations. `matched` or `verified` establishes
a record match or existence, not that the entry supports the claim; `missing`,
`unchecked` and `unavailable` do not verify it. Search considers at most 64
distinct citations per note; `referencesOmitted` instead counts references
trimmed to fit the response. Use `links` to inspect more.

Search for an existing note and read the configured site rules before saving.
`memory_write` takes one writable folder bundle, a relative `.md` path and the
complete OKF Markdown (including frontmatter). For example:

```json
{"bundle":"personal","path":"preferences/reviews.md","markdown":"---\ntype: preference\n---\n# Reviews\nLead with the highest-impact finding.\n"}
```

Use `action: "delete"` with the same locator and no `markdown` to remove a note.
Saves require strict OKF. Before replacing a changed file atomically, they
check the index's section identifier limit for the refresh selection (or just
that bundle if too many are registered for a single refresh). Rejection leaves
the old file intact. Bundle ownership and descendant symlink checks apply.
When curated memory is enabled, Pi's ordinary `write` and `edit` tools block
changes to searchable notes in registered bundles and to all files in read-only
registered bundles. This does not restrict shell commands. `indexWarning`
means the file change succeeded but index reconciliation did not finish.

## Troubleshooting

| Symptom | Check or action |
| --- | --- |
| Expected conversation missing | Check `/chronicles status` and search `partial` diagnostics. Search can return committed results during backfill. Wait for indexing or run `/chronicles sync`; check excluded sources, root access and whether Pi saved the log. |
| Note missing or search incomplete | Check `/chronicles bundles` and knowledge warnings. Fix source access or an unindexable note, then `/chronicles refresh` and retry. A skipped note or partial response does not mean no matches exist. |
| Native helper, addon or daemon won't load | Check the platform and completed build, and look for `daemon-error.log` under the index root. Use a registry with `okf-search-native` 0.9.x, not an older mirror version. |
| Incompatible index | Do not delete it to fix a startup error. Stop the writer and preserve the data before explicit recovery; old history may no longer exist in the source logs. |

### Local storage

- Note indexes live under `okf/index-v1/` in the [archive directory](#choose-an-archive-or-add-session-roots), one per registered set of bundles. They can be rebuilt from the Markdown. Keep the indexes on a local filesystem with working OS locks.
- `~/.pi/agent/chronicles/memory/` holds default `guidance.md` and `personal/`. It moves with `PI_CODING_AGENT_DIR`, independently of the index root. `index.md` and `log.md` are not searched.
- `PI_CHRONICLES_BIN` can select an explicit history helper.
- Known image and signature fields in recognized Pi content blocks are omitted from text indexing, not removed from raw records. Protect both the archive and its source files as sensitive data.

### Stop before upgrading

One writer daemon per resolved index root starts automatically as needed and
survives Pi exit. It uses a private Unix socket, not a network port. Close Pi
clients that use the index so they cannot restart the old daemon. Run from the
**built checkout** root. The standalone CLI does not read Pi profile settings;
pass an absolute `--index-dir` for a custom archive. Without the flag, the CLI
uses `PI_CHRONICLES_DIR` or the default `~/.pi/chronicles`.

```sh
node packages/pi-chronicles/scripts/cli.mjs --index-dir /absolute/path/to/chronicles daemon status
node packages/pi-chronicles/scripts/cli.mjs --index-dir /absolute/path/to/chronicles daemon stop
```

`pi install` does not add the CLI to your shell's `PATH`. `daemon status` checks
whether the daemon responds without starting it; it does not check capture or
bundles. `daemon stop` closes the writer and releases ownership before confirming
shutdown. Do not remove `.daemon-owner.sqlite` while the daemon is running.
Build or upgrade after stopping it; the next request starts the new version.
`daemon start` starts it explicitly if needed. For JSONL I/O, see the [protocol](protocol.md).
