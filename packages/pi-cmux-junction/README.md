# pi-cmux-junction

Turn cmux into your Pi command center: launch parallel sessions, fork conversations into Git worktrees, and plug any Pi extension into cmux's native status and notification systems.

## Contents

- [Install](#install)
- [Launch sessions](#launch-sessions)
- [Live agent status](#live-agent-status)
- [Connect your extensions to cmux](#connect-your-extensions-to-cmux)
- [Native development and releases](#native-development-and-releases)

## Install

```shell
pi install npm:@robhowley/pi-cmux-junction
```

Requires cmux **0.65.2 (113) or newer**.

## Launch sessions

Run these commands from Pi inside cmux in a Git repository.

### Command reference

- `/junction --branch <name> [--tab]`: create a new worktree from the default base or reuse a matching worktree; start a fresh Pi session.
- `/junction --branch <name> --from <commit-ish> [--tab]`: create a new worktree from the specified commit-ish (never reuse); start a fresh Pi session.
- `/junction fork --branch <name> [--tab]`: wait for the current persisted session to idle, then create a new worktree from the default base or reuse a matching worktree; fork the conversation.
- `/junction fork --branch <name> --from <commit-ish> [--tab]`: wait for the current persisted session to idle, then create a new worktree from the specified commit-ish (never reuse); fork the conversation.
- `/junction checkout --branch <local-branch> [--tab]`: open an existing local branch in its worktree; start a fresh Pi session.

Run `/junction` without arguments or `/junction help` for help. Add `--tab` to open a Pi session in a new tab in the same workspace.

New sessions reuse your Pi config and open in the matching worktree directory, or its root if unavailable. Uncommitted changes are not copied.

### Worktree location and reuse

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

## Live agent status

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

When one waiting pane supplies a dialog title, the pill shows `Needs input: <title>` using only its first line.

Status pills are enabled by default, but can be disabled in either the global or project `settings.json`:

```json
{ "pi-cmux-junction": { "disableStatus": true } }
```

A project setting overrides the global setting. After editing a settings file directly, run `/reload`; settings from untrusted projects do not apply. `disableStatus` only disables the lifecycle pill and its UI wrappers, not producer output or `/junction` commands. Junction does not manage cmux session restore.

## Connect your extensions to cmux

Create custom cmux status pills and send notifications from any Pi extension.

### Custom status pills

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

### Notifications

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

## Native development and releases

From this package directory, with Rust 1.88+ and repository dependencies installed:

```sh
pnpm build:native
pnpm test:native
pnpm test
pnpm verify:native
pnpm pack:smoke
```
