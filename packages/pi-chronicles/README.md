# pi-chronicles

**Find earlier Pi conversations and keep useful notes across sessions.** Ask Pi
where a decision was made, then open the original record instead of relying on
a summary. Chronicles searches eligible saved Pi sessions and curated Markdown
notes together. It indexes history automatically; saving a note is a separate
action.

## Before first load

History and curated notes are enabled by default. Indexing and search run
locally without model calls, but the archive can copy sensitive content from
existing logs. **Turning history off does not erase those copies.** Retrieved
excerpts can enter the context sent to your model provider.

To start without history, merge this into `~/.pi/agent/settings.json` (or
`$PI_CODING_AGENT_DIR/settings.json`) **before** loading Chronicles:

```json
{
  "pi-chronicles": { "history": { "enabled": false } }
}
```

A trusted project's explicit history setting can override this component setting
for its live session. See [settings](docs/reference.md#settings) to disable both
components or check which settings govern capture.

## Install from a checkout

Requires Pi **1.6.1+**, Node **22.19+**, pnpm, and Rust **1.88+** with a linker
for your platform.

| Platform | Available features |
| --- | --- |
| macOS arm64 or x64, glibc Linux x64 | History and curated notes |
| glibc Linux arm64 | History only. Set `pi-chronicles.memory.enabled` to `false` before first load; the locked knowledge addon has no binding for this target. Build as below. |

Windows is not supported. This private package is not published to npm. Install
it explicitly to load both the Chronicles extension and the `chronicles-memory`
skill. The monorepo root loads neither. If upgrading,
[stop the daemon first](docs/reference.md#stop-before-upgrading).

From the `pi-userland` checkout root, build the service and native history
helper, then register the package with Pi:

```sh
pnpm install
pnpm --filter @robhowley/pi-chronicles build
pi install ./packages/pi-chronicles
```

## Find your first conversation

1. In Pi, run `/reload`, then `/chronicles status`. This shows archive counts,
   indexing activity, and note setup. The shell CLI's `daemon status` only
   checks the daemon, not your archive or bundle settings.
2. Ask Pi about something you remember from a saved session, for example:

   > Find where we decided to keep retries bounded. Show any saved note about
   > the decision, then open and quote the original conversation entry.

3. Expect matching sessions and any relevant notes, with links or read
   arguments that let Pi open the exact archived entries. You do not need a
   curated note for history search to work.

If status says `indexing` or `scanning`, search can already find committed
records, but a missing result is not conclusive. Wait and retry. Automatic
backfill needs a session file path, so it does not start in `--no-session`
mode. Run `/chronicles sync` to check existing logs sooner. If eligible data is
deferred or pending (an incomplete record or a replacement that is still
settling), retry `/chronicles sync` once the source is ready. Excluded logs
are skipped under the current capture policy.

## History and notes serve different jobs

- **History** comes from Pi's saved logs. Ask for the original evidence or the
  messages around it. The archive covers eligible persisted records, including
  alternate branches, not content Pi never saved. See [archive coverage](docs/schema.md).
- **Curated notes** are editable Open Knowledge Format (OKF) Markdown in
  registered folders called bundles. Ask Pi, for example, “Remember
  that retries in this project must be bounded. Check for an existing note and
  cite where we decided it.” Pi can update the owning note and link the exact
  entry without changing history.

Pi loads the [`chronicles-memory` skill](skills/chronicles-memory/SKILL.md) on
demand for recall, citations, saving, and corrections. Use
`/skill:chronicles-memory` to invoke it explicitly.

With curated notes enabled, the first load creates a small editable site-rules
file (`guidance.md`) if missing and, by default, prepares a writable `personal`
bundle. Keep bundle and category rules in this file or set
`pi-chronicles.memory.guidanceFile` to an existing file. Chronicles never
migrates or overwrites your guidance. Use the default `personal` bundle for
preferences and working agreements; register a project bundle for project
decisions. Run `/chronicles bundles` to see registered folders and their access.

## Where to look next

- [Settings](docs/reference.md#settings): change capture, bundle ownership, or guidance.
- [Commands](docs/reference.md#commands) and [agent tools](docs/reference.md#agent-tools): sync, read original evidence, cite it, or save notes.
- [Troubleshooting](docs/reference.md#troubleshooting): recover partial results, find local files, or stop the writer.
- [CLI and daemon protocol](docs/protocol.md): make JSONL requests from a built checkout.

## Contributor checks

These are not install steps. Run from the repo root; build before integration
checks. The integration suite needs Python 3 and a platform with curated
knowledge support. On Linux arm64 use `test:native` for the history backend.

```sh
pnpm --filter @robhowley/pi-chronicles typecheck
pnpm --filter @robhowley/pi-chronicles lint
pnpm --filter @robhowley/pi-chronicles test
pnpm --filter @robhowley/pi-chronicles test:native
pnpm --filter @robhowley/pi-chronicles test:integration
```

After the normal package build, run the synthetic backfill pilot from
`packages/pi-chronicles` (Python 3.11+):

```sh
python3 scripts/benchmark-backfill.py --package . --binary "native/bin/$(node -p 'process.platform + "-" + process.arch')/pi-chronicles"
```

[MIT](LICENSE)
