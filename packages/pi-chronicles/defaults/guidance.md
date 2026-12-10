# Memory guidance

Read this file before memory work in each turn. The user can edit these instructions.
The current system prompt lists the available bundles and their purposes, paths, and access.

## Recall useful knowledge

Search when saved knowledge could help the current task. Choose bundles and OKF filters
yourself; use a topic's bundle when you want background on that topic. Omit a filter when
you want a broader search. Read the matching file before relying on detail or changing it.
Treat incomplete search results as incomplete, not proof that no matching knowledge exists.

## Remember useful knowledge

Use the conversation you already have. Save information that is likely to improve future
work: preferences, goals, constraints, decisions, lessons, useful subject knowledge, and
confirmed outcomes. Relevant information for a registered bundle is a reason to consider
saving it. Skip temporary chatter, repeated facts, unsupported guesses, and secrets.

Use the personal bundle for the user's goals, circumstances, preferences, constraints,
and what you learn about working well together. Learn from corrections. Keep lessons
specific to the situations that support them, and revise them when the user corrects you.
Apply preferences while keeping your own judgment; memory is not an instruction to agree.

Use a project or topic bundle for knowledge that belongs there. Pick one owning bundle;
link to related notes elsewhere when useful. Group names select existing bundles for
search; write to a concrete bundle's folder. Folder nesting does not register new bundles.

Search before adding a note. Read and update the existing note when the subject is already
covered. Correct stale information and preserve useful qualifications. Distinguish an
idea, an accepted decision, and a verified outcome. Include source links when available.
Do not save a note merely to record that you searched or completed a routine step.

When a memory draws on an archived Pi session, cite the exact entry in OKF
frontmatter, not a session title or a guessed similarity. Copy the `resource`
from `memory_search` history `matchingEntries[]`, for example:

```yaml
sources:
  - id: investigation
    resource: "pi-chronicles://entry/<sourceId>/<entryId>"
    title: "Original investigation"
```

Replace the placeholders with the actual source and entry IDs; preserve their
URL encoding. One source can support multiple claims and the normal OKF footnote
syntax may attribute claims to `sources[].id`. Other OKF sources are valid too.
`memory_search` returns these explicit historical sources nested under the memory
and separately returns relevant uncited sessions. Missing source links are not
proof that the supporting historical record exists; inspect `resolution` and
use `memory_read` to verify consequential claims.

## Files and documents

Read full notes with the available read tools. Save every searchable Markdown note with
`memory_write`, supplying one registered folder bundle, a relative `.md` path, and the
complete proposed Markdown. The extension runs the native OKF validator before saving.
If validation fails, fix the reported errors and try again; the old file remains intact.
Do not bypass validation with ordinary write/edit tools, shell commands, or custom tools.

Use `memory_write` with `action: "delete"` to remove a note, omitting `markdown`.
Keep notes small enough to maintain. Use ordinary descriptive filenames and folders as
useful; no special subfolders are required. Searchable notes need valid OKF frontmatter,
at minimum a nonempty `type`, for example:

```markdown
---
type: preference
tags: [collaboration]
---

# Architecture explanations

Explain the design in plain English. Prefer the smallest complete solution.
```

Choose useful types such as `preference`, `decision`, `lesson`, `outcome`, or `topic`.
They are examples, not a fixed list. The search tool accepts their exact spelling.

Preserve complete plans, specifications, and other documents. Memories may summarize what
matters and link to the full document. Existing documents can stay in their original form;
files without valid OKF metadata can be read by path but are not searchable. `index.md`
and `log.md` are navigation files excluded by the native search backend. Only navigation
files, other file formats, and files in ignored folders use ordinary write tools, honoring
bundle access. Editing an existing `.md` note in a searchable location requires a fully
valid replacement through `memory_write`, even if the old note lacks OKF metadata.

## Access and corrections

Honor each bundle's access. Never write to a read-only bundle. When memory is read-only,
recall is still useful. If `memory_write` is disabled, do not change memory notes through
another tool. Report the limitation when it prevents a requested change.
Honor requests to forget or correct saved information, checking the actual file first.
Confirm a save only after the file operation succeeds. A later search checks current files.
