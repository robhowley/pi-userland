# pi-cmux-junction

Branch into parallel Pi sessions: open Git worktrees in new cmux workspaces, fork conversations, and see what every agent is doing at a glance.

## Install

```shell
pi install npm:@robhowley/pi-cmux-junction
```

Requires macOS 13+ on Apple Silicon or Intel and cmux **0.65.2 (113) or newer**.
Older cmux versions are not supported. The npm package includes the native
Rust coordinator; consumers need no Rust toolchain. Missing or unusable binaries
warn and disable background status, not `/junction` commands. There
is no JavaScript coordinator fallback, runtime download or runtime build.

After upgrading, **restart all Pi sessions in every affected workspace**. This is
a hard event/protocol cutover, not a mixed-version upgrade. A shared coordinator
from the previous version exits after its last source leaves; `/reload` alone
does not replace one still serving other sessions. Do not run duplicate Junction
installations. The old `pi-cmux-junction:update` event is inert, with no aliases.
Other publisher packages are not migrated by this upgrade.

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

- `/junction --branch <name> [--tab]`: create a new worktree from the default base or reuse a matching worktree; start a fresh Pi session.
- `/junction --branch <name> --from <commit-ish> [--tab]`: create a new worktree from the specified commit-ish (never reuse); start a fresh Pi session.
- `/junction fork --branch <name> [--tab]`: wait for the current persisted session to idle, then create a new worktree from the default base or reuse a matching worktree; fork the conversation.
- `/junction fork --branch <name> --from <commit-ish> [--tab]`: wait for the current persisted session to idle, then create a new worktree from the specified commit-ish (never reuse); fork the conversation.
- `/junction checkout --branch <local-branch> [--tab]`: open an existing local branch in its worktree; start a fresh Pi session.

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

Extensions in the same Pi process can publish final status text and explicit
notifications. Junction validates, copies and routes them to the current cmux
workspace and originating surface. Producers supply no routing, native keys,
registration, schema version or discriminator. Junction being absent is harmless;
the return from `pi.events.emit` acknowledges neither validation nor delivery.

### Publish status on session start and change

```ts
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { StatusSnapshot, NotificationRequest } from '@robhowley/pi-cmux-junction/events';

export default function (pi: ExtensionAPI) {
  const publish = (value: string) => {
    const snapshot: StatusSnapshot = {
      producer: 'checks',
      statuses: [{ key: 'tests', value }],
    };
    pi.events.emit('pi-cmux-junction:status', snapshot);
  };

  pi.on('session_start', () => publish('Tests not run'));
  pi.on('agent_start', () => publish('Checking'));
  // Your own completion callback can publish the result and, if warranted:
  pi.registerCommand('checks-done', {
    handler: async () => {
      publish('✅ Tests passed');
      const notification: NotificationRequest = {
        producer: 'checks',
        title: 'Tests passed',
        body: 'Unit and integration checks passed.',
      };
      pi.events.emit('pi-cmux-junction:notify', notification);
    },
  });
}
```

The optional `/events` import exports **types only**: `StatusSnapshot`,
`StatusEntry`, `NotificationRequest` and `NotificationEffects`. It has no runtime
helper. Plain JavaScript producers can emit the same objects without importing it.

`pi-cmux-junction:status` accepts:

```ts
{
  producer: 'checks',
  statuses: [{
    key: 'tests',
    value: '✅ [Tests passed](https://example.com/tests)',
    icon: 'sf:checkmark.circle',
    color: '#22AA66',
    priority: 10,
    format: 'markdown',
    url: 'https://example.com/build',
  }],
}
```

Only `producer`, `statuses`, entry `key` and `value` are required. Each snapshot
fully replaces this source's collection for that exact producer. Send
`{ producer: 'checks', statuses: [] }` to clear it. Omitted entries disappear;
omitted styling resets previous styling. Invalid snapshots leave all prior state
unchanged, including capacity accounting. IDs are exact and case-sensitive, not
trimmed or lowercased. Duplicate entry keys are invalid.

- `value` is final display text. Junction adds no producer label, title or severity.
- `format` defaults to `plain`; `markdown` enables native inline Markdown.
- `priority` defaults to zero, with higher values first. It is ordering, not severity;
  array order does not promise visible order.
- `icon` defaults unset. Use a bare SF Symbol name, `sf:name`, `emoji:✅` or
  `text:CI`. Junction does not maintain an icon-name registry; unknown symbols may
  show no image.
- `color` defaults unset and accepts exactly `#RRGGBB` (hex case is immaterial).
  cmux treats `#4C8DFF` as its configured accent.
- `url` defaults unset. Use an absolute HTTP or HTTPS URL without credentials;
  valid strings are preserved, not rewritten. The whole-value URL takes
  precedence over Markdown's inline links. Native URL policy still applies.

Native keys are `pi-junction-producer-v1-<full SHA256>`, derived from the source,
producer and entry key. That key prefix is not an old event compatibility API.
Identical producer/key pairs in different Pi sources stay separate. Junction
does not write workspace descriptions or clear other extensions' keys.

### Request a notification explicitly

`pi-cmux-junction:notify` accepts `{ producer, title, subtitle?, body?, effects? }`.
Title-only requests work without publishing any statuses. Status changes never
infer notifications. Producers own notification timing, text and domain decisions.

Every member of `effects` is an optional boolean:

| Effect             | Native behavior requested                      |
| ------------------ | ---------------------------------------------- |
| `desktop`          | Desktop notification                           |
| `sound`            | Notification sound                             |
| `record`           | Record in native notification history          |
| `markUnread`       | Mark target unread                             |
| `reorderWorkspace` | Reorder the target workspace                   |
| `paneFlash`        | Flash the originating pane                     |
| `command`          | Run the user's configured notification command |

Omitted effects inherit cmux policy; explicit `false` is preserved.
`desktop: false` does **not** mean silent. `command` never contains executable
text. Preferences, hooks and permissions can alter or suppress requested effects;
even all-false effects are not a guarantee of no user-visible activity.
cmux owns notification history and may replace notifications for the same native
target. Junction adds no cross-session deduplication.

Delivery is best effort, with no durable queue, replay or retry, including after
timeouts, lost ACKs, disconnects or coordinator restart. Accepted waiting requests
remain in transient FIFO order while another notification is active; they are
not coalesced like statuses. The workspace coordinator admits **1,024 pending
requests shared across all its sources**, plus one active request. At capacity it
rejects the newest request with a local diagnostic, never evicting an accepted
one. There is no capacity setting. Once bound, dirty status and waiting notices
alternate so neither starves the other. Source shutdown discards that source's
unsent requests; an active delivery can finish once. Coordinator shutdown discards all
pending requests. Native notifications target the originating surface, not the
coordinator owner's pane; cmux may follow a surface moved to another workspace.

Notifications use one bounded local socket attempt rather than the CLI's retrying
`rpc` path. Native authorization remains in force. Bearer capability and password
policy use the coordinator's environment; automation rule ID and chain follow the
emitting Pi process's environment, not the coordinator owner. The two-second
attempt deadline includes off-executor password discovery. A stuck lookup does
not block coordinator shutdown or accumulate further lookup threads. Passwords
use an inherited `CMUX_SOCKET_PASSWORD` or the account-home
`~/.local/state/cmux/socket-control-password` file when password auth is needed.
Legacy keychain-only password fallback is not implemented: an unmigrated setup
can fail closed unless a password is inherited. Authorization denial consumes the
attempt without retry or a less-restricted fallback. Producers cannot supply
credentials. Fake-socket tests do not establish installed security-policy or
permission compatibility.

### Validation and diagnostics

Use plain data records and ordinary dense arrays, with only the documented
fields. Getters, custom prototypes, sparse arrays, extra fields and duplicate
keys are not accepted. Accepted values are copied; mutating a published object
does not change Junction state. Optional `undefined` means omitted, including
inside effects; `null` is invalid everywhere.

| Limit                                          | Maximum                         |
| ---------------------------------------------- | ------------------------------- |
| Statuses in one event                          | 32                              |
| Compact serialized public event                | 8,192 UTF-8 bytes               |
| Producer ID, entry key, icon                   | 128 UTF-8 bytes each            |
| Status value                                   | 1,024 UTF-8 bytes               |
| URL                                            | 2,048 UTF-8 bytes               |
| Notification title or subtitle                 | 256 UTF-8 bytes each            |
| Notification body                              | 4,096 UTF-8 bytes               |
| Active nonempty status producers per Pi source | 64                              |
| Status entries per Pi source                   | 512                             |
| Priority                                       | Integer from -9999 through 9999 |

The event budget counts compact copied JSON **after undefined omission and before
native defaults**, including JSON escaping. Field limits count UTF-8 text bytes,
not characters. A valid long URL embedded in Markdown can still exceed the
status-value limit. Overflow is rejected, never truncated. Replacements subtract
the old collection before capacity checks; empty snapshots can always clear.
Notifications do not use active status-producer slots.

IDs and display text must be nonblank and valid Unicode. Single-line fields
reject controls and Unicode line/paragraph separators (U+2028/U+2029).
Notification body supports tabs, LF and CRLF; NUL and terminal escapes are
rejected. All supplied optional fields must also be valid.

A status `value` starting exactly `--` is rejected with reason
`unsupported-native-value`: cmux 0.65.2 parses it as an option even inside quotes.
This is a nonfatal validation error that preserves the entire previous snapshot;
other sources and later valid events continue normally. A single leading hyphen,
nonleading `--`, ordinary backslashes and notification text are not prohibited by
this limitation. Junction does not trim or prepend characters to repair a value.

A rejected event reports event name, producer (when safely available), field and
reason directly in Pi: a dim, nonblocking info notice in the TUI, an info notice
in other UI modes, or the same unstyled line on stderr without UI. Each identical
event/producer/field/reason is suppressed for the rest of that Pi session,
regardless of rejected value. New sessions and reload reset suppression.
Diagnostics never create cmux notifications, error-log files or dialogs.
Queue-capacity rejection returns to the originating Pi diagnostic path.

### Startup, reconnect and shutdown

Publish initial status from `session_start`, not extension construction, then
publish changes. Reannounce for new/resumed/forked sessions and reloads. Junction
handles startup publication regardless of extension handler load order, including
while target resolution is still pending. Ineligible/unavailable startup discards
notifications rather than retaining them for a later session. No background
resources start merely by constructing the extension.

Background delivery requires an eligible Pi TUI session inside cmux with a
resolved socket/workspace/surface and an available native coordinator.
`disableStatus` disables only the lifecycle pill, not producer statuses or
notifications. Other modes can still receive validation diagnostics without
background cmux delivery.

Junction sends complete source snapshots through internal
`pi-junction.presentation.v2`. An empty initial snapshot establishes notification-only
sources. ACKs confirm source-state acceptance or transient notification admission,
not visible status or notification delivery. Generation/revision fencing rejects
stale sources and bindings. A workspace coordinator admits at most 16 source
leases. Disconnected sources have a 5-second grace; receipts expire after 60
seconds without renewal (the client normally heartbeats every 10 seconds).
Latest status reconciles after reconnect/restart; notifications never replay.
Already admitted notices survive temporary disconnect until lease retirement.
Explicit shutdown or rollover attempts fenced retirement, including on a fresh
socket after binding loss, without first rebinding or publishing dirty status.
Retirement purges queued effects atomically when received; unavailable-coordinator
cleanup remains best effort. Lifecycle transport remains `pi-junction.lifecycle.v1`.

Status output retries failures after 500ms, 1s, 2s, then at most 5s. Replacement,
withdrawal, source goodbye and expiry reconcile only this coordinator's tracked
keys. In-place session identity changes clear old collections and discard unsent
notifications. Shutdown closes intake and attempts bounded, best-effort status
cleanup, including possibly-set keys after timeouts. Ownership exists only in
memory: abrupt process loss can leave statuses behind, with no persisted
producer-key ownership or prior-process startup recovery. Native-unavailable
delivery fails open without disabling `/junction` commands.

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
for these tests; status output uses a disposable fake cmux executable and
notification transport uses an isolated fake socket peer. These checks do not
prove native rendering, authorization, preferences or desktop/sound effects.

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
