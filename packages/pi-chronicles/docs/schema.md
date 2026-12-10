# Pi session schema and archive coverage

This reference was checked against the installed
`@earendil-works/pi-coding-agent` **1.6.1** definitions and current upstream
documentation on **2026-12-04**. The on-disk session format is **version 3**.
Pi adds fields and entry types without necessarily bumping that version.

This document describes the authoritative source schema and the archive's
coverage requirements. `protocol.md` and the implementation describe the actual
query API. A field appearing here does not imply that it has its own dedicated
Tantivy filter or numeric aggregation.

## Sources

- [Session format](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md)
- [SessionManager types and persistence](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts)
- [Base message/content/usage types](https://github.com/earendil-works/pi/blob/main/packages/ai/src/types.ts)
- [Coding-agent message types](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/messages.ts)
- [Extension lifecycle documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)
- [Extension API types](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/types.ts)
- [Message dispatch and persistence ordering](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/agent-session.ts)

Upstream `main` links can evolve. The synthetic test fixtures identify the
inspected package version and cover every field listed below; they do not copy
real sessions.

## Preservation and search

Each physical JSONL record is archival evidence. Preserve its complete original
JSON text, including unknown properties and opaque payloads, and associate it
with its source path, physical location, and session identity. Index every
branch, including content no longer present in model context.

| Data | Raw preservation | Searchable text expectation |
| --- | --- | --- |
| User/assistant text and persisted thinking | Complete | Text itself |
| Tool calls, arguments, results, errors, and nested calls | Complete | Names, arguments, output, details, and errors |
| System prompts, named sections, and tool declarations | Complete | Instructions, section content, tool names/descriptions/schema text |
| Compactions, branch summaries, and context edits | Complete as independent records | Summary, replacement content, and textual metadata |
| Session names, labels, models, extension state | Complete including clears | Names, labels, identifiers, and textual data |
| Images and provider signatures | Complete | MIME/type metadata; exclude base64 and opaque signatures |
| Numeric usage, cost, durations, booleans, and nulls | Complete, with original JSON types | Dedicated projections only where the implemented API declares them |
| Unknown future fields, roles, and entry types | Complete | Human-readable strings subject to the same opaque-payload rules |

An ordinary extension property named `data` can contain useful text. Excluding
image `data` must not exclude every JSON property named `data`.

An index of session logs cannot supply bytes Pi did not record. For example,
`fullOutputPath` points to a separate output file; the session records that path,
not necessarily the full output. Raw provider streaming deltas are likewise not
part of the normal session log.

## Session envelope

The first record has `type: "session"`, `version?`, `id`, ISO `timestamp`, `cwd`,
and optional `parentSession`. The header ID is the session ID. It is not an entry
in the parent/child graph and has no `parentId`. Session IDs may be custom strings.

Every current non-header entry has `type`, `id`, `parentId: string | null`, and
an ISO `timestamp`. Entry IDs are usually eight hex characters but can be full
UUIDs. IDs copied into forked session files must remain scoped to the source.
Nested message timestamps are Unix milliseconds and describe a different event
from the enclosing entry timestamp; preserve both.

| Entry `type` | Fields in addition to the common envelope |
| --- | --- |
| `message` | `message: AgentMessage` |
| `model_change` | `provider`, `modelId` |
| `thinking_level_change` | `thinkingLevel` |
| `usage` | `kind`, `provider`, `model`, `usage`, `note?` |
| `compaction` | `summary`, `firstKeptEntryId`, `tokensBefore`, `details?`, `usage?`, `fromHook?`, `systemMessage?` |
| `context_edit` | `targetId`, `replacement: { content } | null` |
| `branch_summary` | `fromId`, `summary`, `details?`, `usage?`, `fromHook?` |
| `custom` | `customType`, `data?` |
| `custom_message` | `customType`, `content`, `details?`, `display` |
| `label` | `targetId`, `label?`; omission clears the label |
| `session_info` | `name?`; empty or omitted name clears the display name |

`kind` on a usage entry is an open string, not a fixed enumeration. `cache_warm`
is one current use. `customType` is likewise open. Pi uses custom entries for
extension state, including virtual-model routing state.

## Message roles

| `role` | Stored fields |
| --- | --- |
| `system` | `content: string | TextContent[]`, `sections?: Record<string,string|null>`, `toolsAdded?`, `toolsRemoved?`, `timestamp` |
| `user` | `content: string | (TextContent | ImageContent)[]`, `timestamp` |
| `assistant` | `content: (TextContent | ThinkingContent | ToolCall)[]`, `api`, `provider`, `model`, `responseModel?`, `responseId?`, `providerThinkingLevel?`, `thinkingLevel?`, `diagnostics?`, `usage`, `stopReason`, `deferred?`, `errorMessage?`, `rawStopReason?`, `endTurn?`, `timestamp`, `durationMs?` |
| `toolResult` | `toolCallId`, `toolName`, `content: (TextContent | ImageContent)[]`, `details?`, `usage?`, `nestedCalls?`, `isError`, `timestamp`, `durationMs?` |
| `bashExecution` | `command`, `output`, `exitCode?`, `cancelled`, `truncated`, `fullOutputPath?`, `fullOutputError?`, `excludeFromContext?`, `timestamp` |
| `custom` | `customType`, `content`, `display`, `details?`, `timestamp` |
| `branchSummary` | `summary`, `fromId`, `timestamp`; ordinarily derived from a `branch_summary` entry |
| `compactionSummary` | `summary`, `tokensBefore`, `timestamp`; ordinarily derived from a `compaction` entry |

The role union is extensible. Unknown roles must remain archivable. Current Pi
normally persists custom messages as `custom_message` entries; older or custom
producers can put a custom role in a `message` entry.

System messages are incremental prompt/tool state. The leading one establishes
the initial state. Later `sections` replace named sections; `null` removes a
section. `toolsAdded` holds full tool definitions and `toolsRemoved` holds name
references. Preserve each event rather than retaining only the latest state.

Both `!` and `!!` shell executions can be logged. `!!` sets
`excludeFromContext`; the historical command/output remains archive content.

### Content blocks

| Block `type` | Fields |
| --- | --- |
| `text` | `text`, `textSignature?` |
| `thinking` | `thinking`, `thinkingSignature?`, `redacted?` |
| `image` | `data` (base64), `mimeType` |
| `toolCall` | `id`, `name`, `arguments`, `thoughtSignature?`, `namespace?`, `argumentsError?` |

Signatures are opaque continuity data. Redacted thinking can have empty visible
text and an opaque signature. A failed tool-argument parse can leave
`arguments: {}` and place diagnostic text in `argumentsError`.

### Assistant metadata

Current stop reasons are `pending`, `stop`, `length`, `toolUse`, `error`,
`aborted`, and `deferred`. Preserve new values if introduced.

Each diagnostic has `type`, numeric `timestamp`, optional `error`, and optional
`details`. Diagnostic errors contain `message` plus optional `name`, `stack`,
and string/number `code`.

`deferred` contains `provider`, `modelId`, `api`, `id`, and optional `expiresAt`,
`pollAfterMs`, and arbitrary JSON `data`.

The selected model recorded by `model_change` can be a virtual model. An
assistant message identifies the model that produced that response. Do not
overwrite historical assistant metadata with the latest selection.

### Nested tool calls

`nestedCalls` contains `calls` and `complete`. A call record contains `id`,
`name`, `status: "ok" | "error" | "unfinished"`, optional `arguments`,
`argumentsBytes`, `durationMs`, and `error`. Omitted arguments can be represented
by their byte count. This is a bounded call record, not a record of nested
results. `complete: false` can mean dropped calls, omitted arguments, or calls
still running when the outer tool finished.

### Usage and cost

`usage` has `input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`, and
optional `cacheWrite1h` and `reasoning`. Its `cost` has `input`, `output`,
`cacheRead`, `cacheWrite`, `total`, and optional `totalFromProvider`.

Reasoning tokens are a subset of output, and one-hour cache writes are a subset
of cache writes. Counting those fields again would double-count. Usage can occur
on assistant messages, tool results, top-level usage records, compactions, and
branch summaries. Tool-execution usage is distinct from main model accounting.

## Graph and context semantics

- Archive every graph branch. A physical file can contain multiple roots.
- A compaction appends a summary; it does not erase the original messages.
- `firstKeptEntryId` marks the retained range. A retain-none compaction can
  reference its own ID.
- `systemMessage` on compaction is a complete prompt/tool checkpoint.
- `context_edit` changes future model context only. Its target's raw content and
  accounting remain unchanged. The latest applicable edit on a branch wins.
- `replacement: null` omits a target from model context; it does not delete it
  from the archive.
- `branch_summary.fromId` points to the previous leaf whose abandoned path was
  summarized; `parentId` identifies where the new branch continues.
- Latest session-name metadata is resolved in file order. Cleared names and
  labels remain historical events.

`getBranch()`, `buildContextEntries()`, and `buildSessionProjection()` return
views for particular purposes; none is a complete raw-file archive.
`getEntries()` excludes the header. Pure `/tree` navigation can change only the
in-memory leaf; the source file does not always identify the currently selected
branch before another entry is appended.

## Lifecycle requirements

Current Pi starts a fresh extension runtime for session replacement. It emits
`session_shutdown` on the old runtime, then `session_start` on the replacement.
Both include reasons for new/resume/fork; start also covers startup/reload.
`/clone` uses the fork lifecycle. Older Pi releases used separate
`session_switch`/`session_fork` events; the inspected current API does not.

Background resources should begin at `session_start` or first use and close
idempotently on `session_shutdown`. Extension factories can run when no session
will ever start.

`message_end` extension handlers run before the message is persisted and can
replace it. A file reader must observe the write afterward. File observation or
reconciliation must also capture non-message operations and writes outside a
model turn: labels, extension entries, metadata, usage, context edits, and bash.
There is no generic `entry_appended` event in `ExtensionAPI.on()`.

`agent_end` can precede retries, queued messages, or compaction recovery;
`agent_settled` is the final idle boundary. Either can serve as an indexing hint,
but neither substitutes for observing the authoritative file.

A newly created persistent session can expose a path before the file exists.
Pi writes accumulated setup records when the first user or assistant message
arrives. An absent file is pending, not corrupt. An ephemeral `--no-session`
session has no recorded log to archive.

## Legacy and damaged inputs

| Version | Compatibility concern |
| --- | --- |
| 1 | Header version can be absent; entries lack IDs/parents; compaction can use `firstKeptEntryIndex` |
| 2 | Tree IDs/parents exist; legacy custom messages can use `hookMessage` |
| 3 | `hookMessage` became `custom`; field additions continue within v3 |

Archive legacy bytes without modifying source files. Stable source positions can
identify records lacking IDs; any synthesized linkage must be distinguished
from original metadata. Pi itself migrates older sessions by rewriting them in
place, so a tailer must detect truncation and changed prefixes. Copied, moved,
rewritten, malformed, or partially written sources should not silently merge
unrelated entries or destroy the last committed usable archive.

Test append/replay idempotence, an incomplete final line, malformed complete
lines, source replacement/truncation, same-size edits, a crash around commit,
simultaneous writers/readers, session replacement, and cleanup on reload/quit.
These are verification requirements; test execution results belong in the
validation report.
