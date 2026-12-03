# pi-cmux-junction

Branch into parallel Pi sessions: open Git worktrees in new cmux workspaces, fork conversations, and see what every agent is doing at a glance.

## Install

```shell
pi install npm:@robhowley/pi-cmux-junction
```

Requires macOS 13+ on Apple Silicon or Intel. The npm package includes the native
Rust coordinator; consumers need no Rust toolchain. Missing or unusable binaries
warn and disable background status, not `/junction` commands. There
is no JavaScript coordinator fallback, runtime download or runtime build.

After upgrading, restart Pi sessions in each workspace. A shared coordinator from
the previous version exits after its last source leaves; `/reload` alone does not
replace a coordinator still serving other sessions. Do not run duplicate Junction
installations.

## Use

From Pi running inside cmux in a Git repository:

```text
/junction --branch <name> [--tab]
/junction --branch <name> --from <commit-ish> [--tab]
/junction fork --branch <name> [--tab]
/junction fork --branch <name> --from <commit-ish> [--tab]
/junction checkout --branch <local-branch> [--tab]
```

Run `/junction` without arguments or `/junction help` to show this help. Add `--tab` as the final argument to open the new Pi session in the same cmux pane and workspace as the current session; otherwise, Junction opens a new workspace. Both leave your current focus unchanged.

- `/junction --branch <name> [--tab]` — create a new worktree from the default base or reuse a matching worktree; start a fresh Pi session.
- `/junction --branch <name> --from <commit-ish> [--tab]` — create a new worktree from the specified commit-ish (never reuse); start a fresh Pi session.
- `/junction fork --branch <name> [--tab]` — wait for the current persisted session to idle, then create a new worktree from the default base or reuse a matching worktree; fork the conversation.
- `/junction fork --branch <name> --from <commit-ish> [--tab]` — wait for the current persisted session to idle, then create a new worktree from the specified commit-ish (never reuse); fork the conversation.
- `/junction checkout --branch <local-branch> [--tab]` — open an existing local branch in its worktree; start a fresh Pi session.

New sessions open in the same directory in the new worktree. If that directory is unavailable, Junction opens the worktree root and warns you. It uses the same Pi config directory and does not create missing directories or copy uncommitted files.

No-`--from` forms use the repository's default base when creating a worktree and may reuse a matching worktree. Forms with `--from <commit-ish>` always create a new branch worktree from that committed ref and reject existing branch or path collisions.

`checkout` requires the exact name of an existing local branch, uses its current tip, and does not accept `--from`.

When opening a tab, Junction creates it and then asks cmux to start Pi. A success message confirms that cmux accepted the start command, not that Pi has finished starting. If startup is uncertain, Junction leaves the tab and worktree in place for inspection. It retries only when it can prove that no tab was created; the retry keeps `--tab` and drops `--from` because the worktree already exists.

## Detailed agent status

Junction adds detailed and accurate live status updates to get quick insight into what your Pi agents are doing. It distinguishes input waits that need your attention from active work:

<img src="https://raw.githubusercontent.com/robhowley/pi-userland/main/packages/pi-cmux-junction/img/status-needs-input-comparison.png" alt="Junction reports Needs input while the standard cmux status reports Running" width="670">

It also identifies the active tool instead of reporting only `Running`:

<img src="https://raw.githubusercontent.com/robhowley/pi-userland/main/packages/pi-cmux-junction/img/status-tool-running-comparison.png" alt="Junction reports Tool running: subagent while the standard cmux status reports Running" width="666">

The pill reports:

- `Idle`
- `Thinking`
- `Tool running` or `Tool running: <name>`
- `Needs input`
- `Compacting`
- `Error`
- `Unknown`

Status pills are enabled by default, but can be disabled in either the global or project `settings.json`:

```json
{ "pi-cmux-junction": { "disableStatus": true } }
```

A project setting overrides the global setting. After editing a settings file directly, run `/reload`; settings from untrusted projects do not apply. `disableStatus` only disables the lifecycle pill and its UI wrappers, not producer output or `/junction` commands. Junction does not manage cmux session restore.

## Producer events

Other Pi extensions can publish a producer view through the existing event API:

```ts
pi.events.emit('pi-cmux-junction:update', {
  producer: { key: 'checks', label: 'Checks' },
  items: [
    {
      key: 'tests',
      title: 'Package tests',
      status: 'Running',
      summary: 'Checking the current worktree',
      progress: { label: 'Tests', value: 3, max: 10 },
      rows: [{ label: 'Suite', value: 'Unit tests', detail: 'In progress' }],
    },
  ],
});
```

The payload is `{ producer: { key, label }, items }`. Each item requires `key` and
either `title` or a valid `status`. An absent `title` is normalized to `status`;
an explicitly invalid title (including empty, null or undefined) is rejected even
when status is valid. `summary`, `progress`, `rows` and `href` are optional. Progress
requires `label`, `value` and `max`. Each row requires `value`; `label`, `detail`
and `href` are optional. Links must be absolute HTTPS URLs without credentials.

Each valid event replaces the entire view for that producer key in the current
extension instance, rather than merging items. Send the same producer with
`items: []` to withdraw it. Invalid updates leave the previous view unchanged.
Producer views belong to the extension instance; producers should announce again
when Pi creates a new instance on new/resume/fork/reload. A session identity change
in place clears the previous views; shutdown releases the source.

Events reach the native coordinator through `pi-junction.presentation.v1`, with
source generations, revisions and acknowledgements. On eligible connections,
Junction automatically publishes every item as a separate native cmux status,
including items from different sessions using the same producer and item keys.
There is no opt-in, cross-source winner or aggregation. Each status reads
`producer.label: item.title`, followed by `: item.status` only when status differs
from title. Existing field limits bound this text to 388 UTF-8 bytes; Junction
does not truncate it. It does not render summary, rows, progress or links, infer
icons/colors/severity, or change workspace descriptions.

Producer statuses use `pi-junction-producer-v1-<full SHA256>` keys derived from the
source, producer key and item key. They are separate from the `pi-junction`
lifecycle key and other extensions' keys. Merge Ready's separate
`pi-merge-ready` cmux output is untouched, so Merge Ready may appear twice.

Producer ACKs confirm in-memory acceptance, not visible output. Failed cmux
commands retry with delays of 500ms, 1s, 2s, then at most 5s. Replacement,
withdrawal, goodbye and source expiry reconcile this process's tracked keys.
Ordinary shutdown attempts bounded cleanup, including keys whose set may have
failed or timed out. Ownership and pending output exist only in memory. Abrupt
process loss can leave statuses behind; there is no persisted producer-key file
or startup cleanup/recovery of prior-process keys.

## Native development and releases

From this package directory, with Rust 1.88+ and repository dependencies installed:

```sh
pnpm build:native
pnpm test:native
pnpm test
pnpm verify:native
pnpm pack:smoke
```

Source checkouts must build before starting Junction. macOS arm64/x64 are the
installed runtime targets. Linux GNU x64/arm64 builds are for development/testing
only, not supported cmux deployments; the npm release ships only macOS binaries.
`build:native --target <Rust-target>` selects a cross-build target when its Rust
standard library and linker are available.

The coordinator owns workspace locking, socket transport, lifecycle and producer
state, process checks, durable lifecycle ledgers and cmux lifecycle and producer
status publication. Producer output and key ownership are not persisted.
TypeScript retains Pi registration, the lifecycle and producer clients, and
`/junction` commands. The old coordinator lives only in
`__tests__/oracle`, excluded from npm, for differential proof. The port intentionally
fixes five inherited failures documented in `native/BUGS.md`.

CI builds and tests both macOS architectures and a Linux development host from
locked source, then runs a real packed native coordinator without Cargo on PATH.
Release Please owns npm/Cargo versions. Release and recovery assemble binaries
from each package's immutable release-tag commit. `prepack` verifies both macOS
executables, architecture, permissions, checksums, source/build-script digest,
minimum macOS target and matching npm/Cargo versions; it never compiles. Generated
`native/bin` and `native/target` stay untracked. Host-only pack smokes are developer
checks, not proof of complete release artifacts. No live cmux session is needed
for these tests; the CLI boundary uses a disposable fake cmux executable.

Third-party notices are bundled in `THIRD_PARTY_LICENSES.txt`; review when dependencies/toolchain change.

## Worktrees

Worktrees live under:

```text
~/.pi/cmux-junction-worktrees/
```

Their names include the repository owner, repository, and branch when available:

```text
robhowley-pi-userland-feature-example
```

Set `PI_CMUX_JUNCTION_WORKTREE_ROOT` to another location. It accepts an absolute path, `~`, or a path under `~/`.

Junction leaves worktrees in place. It reuses one only when the expected path and branch match; otherwise, it stops without changing existing Git state.
