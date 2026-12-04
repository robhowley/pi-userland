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

Emit events from your Pi extension to show status pills and notifications in cmux.

### Publish status on session start and change

```ts
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { StatusSnapshot } from '@robhowley/pi-cmux-junction/events';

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
  pi.registerCommand('checks-done', {
    handler: async () => publish('✅ Tests passed'),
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
    value: '**Tests passed**',
    icon: 'sf:checkmark.circle',
    color: '#22AA66',
    priority: 10,
    format: 'markdown',
    url: 'https://example.com/build',
  }],
}
```

Only `producer`, `statuses`, and each entry's `key` and `value` are required.
Use a unique `key` for each status; `value` is the text shown in the pill.

Each event replaces that producer's statuses. Include every status you want to
keep, or send `{ producer: 'checks', statuses: [] }` to clear them.

Optional styling:

| Field      | What it does                                        |
| ---------- | --------------------------------------------------- |
| `format`   | `plain` (default) or `markdown`                     |
| `priority` | Higher numbers appear first; defaults to `0`        |
| `icon`     | SF Symbol name, `sf:name`, `emoji:✅`, or `text:CI` |
| `color`    | Hex color, such as `#22AA66`                        |
| `url`      | Link to an HTTP or HTTPS URL                        |

### Send a notification

Status changes do not send notifications. Emit `pi-cmux-junction:notify` when you
want one:

```ts
pi.events.emit('pi-cmux-junction:notify', {
  producer: 'checks',
  title: 'Tests passed',
  body: 'Unit and integration checks passed.',
  effects: { sound: false },
});
```

Only `producer` and `title` are required. `subtitle` and `body` add detail.
Use optional `effects` booleans to request specific behavior:

| Effect             | What it controls                               |
| ------------------ | ---------------------------------------------- |
| `desktop`          | Desktop notification                           |
| `sound`            | Notification sound                             |
| `record`           | Save to cmux notification history              |
| `markUnread`       | Mark the target unread                         |
| `reorderWorkspace` | Reorder the workspace                          |
| `paneFlash`        | Flash the originating pane                     |
| `command`          | Run the user's configured notification command |

- Omit an effect to use cmux's settings; set it to `true` or `false` to request a change.
- cmux settings, permissions, and hooks can change the result. `desktop: false` alone does not mute sound.
- Notifications are best effort and are not retried. Do not rely on them for critical alerts.
- If cmux requires a password, set `CMUX_SOCKET_PASSWORD` or use `~/.local/state/cmux/socket-control-password`. Keychain-only authentication is not supported.

### When output appears

- Run Pi in TUI mode inside cmux to see status pills and notifications.
- Publish initial status in `session_start`, then publish whenever it changes.
- Junction restores the latest status after reconnecting.
- On session changes or shutdown, Junction tries to clear old statuses and drops unsent notifications. Crashes can leave stale pills behind.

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
