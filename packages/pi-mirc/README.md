# mPiRC

IRC-style webui for pi rpc and attached tui sessions. UX skins for several of the IRC classics.

**Trusted LAN only.** There is no login or TLS. Anyone who can reach the board can read logs, prompt Pi with your tool permissions, run exposed extension commands, or stop sessions. Don't expose it to the internet or an untrusted network.

## Install and connect

From a local clone of `pi-userland`:

```sh
pi install ./packages/pi-mirc
```

- In Pi, run `/mirc` to start or reuse the board and attach to a channel named after your current folder. Use `/mirc my-session` to pick a name. Each channel accepts one attached terminal.
- Open the URL Pi shows, or `http://127.0.0.1:8787` on the host. `/mirc detach` disconnects your session but leaves the board running.
- In Pi on the board's host, run `/mirc stop` to stop the whole board, even if you aren't attached. This stops its RPC workers and disconnects browsers and terminal attachments without quitting those terminals or deleting history. Run `/mirc` to start it again.
- On the board, type `/open work [prompt]` in the composer to start a separate Pi RPC worker in the board's working directory. The worker needs a configured model and credentials to answer.
- In a ready browser worker on Pi 1.9.x, type `/new` to start a fresh Pi conversation without changing the worker, channel, topic, or directory. Earlier chat stays under **Previous conversation**; Pi does not receive it as context. `/new` takes no channel name and does not switch an attached terminal.
- `/stop` (or `/abort`) aborts a turn, `/kill` closes a channel without deleting logs, `/topic <text>` sets its topic, and `/theme <name>` switches skins. Use `/theme list` for the choices.
- `/slap @pi-work` (or `/slap #work`) requests an abort for that busy Pi from any channel. The trout joke stays in your browser. Bare `/slap` is only a joke.

Seeing a prompt in chat is not proof it reached Pi. If Pi can't verify the attachment, it skips the action and warns in the terminal. The browser gets a notice if reachable. Nothing retries automatically.

### Start a worker in another directory

In the composer, type `/open work --cwd "/absolute/path with spaces" [prompt]`. Put `--cwd` immediately after the new channel name, and use an absolute path to an existing directory on the board's host, not on the device viewing the board. Use double quotes around paths with spaces; a path without spaces can be unquoted. The path is literal, with no shell expansion or escapes. The optional prompt is sent once the worker is ready.

`--cwd` only works for new names. To retry an existing worker or reopen one after `/kill`, type `/open <channel>` without `--cwd` or a prompt. An explicitly chosen directory stays with that RPC session, including after a board restart or `/kill`. If the directory is moved, removed, or no longer accessible, restore access to the original path and retry, or create a new channel with a different name and directory.

If Pi hasn't answered the startup check after 10 seconds, the board shows **still starting**. After 30 seconds without an answer, startup fails. Prompts dropped on failed startup are not replayed. Retry first, then resend any prompt you still want to run.

### Start fresh or resume

`/new` only works when the selected worker is ready, idle, and has no queued prompts or pending actions. It never aborts a turn or clears a queue. If the worker is offline or starting, run `/open <channel>` without a prompt and wait for readiness. If Pi declines the switch, the existing conversation stays selected. Your draft stays in the composer if another tab switches conversations or you select a different channel. Before sending a retained draft into a fresh conversation it wasn’t written for, edit it or confirm its destination.

After a successful `/new`, `/open` resumes the new conversation even after `/kill` or a board restart, including before its first message. `/kill` closes the channel without deleting chat, Pi files, or the saved selection. If the board loses confirmation during a switch, it stops that worker rather than guessing or replaying anything. Wait for it to close, then use `/open <channel>` without a prompt to recover the last saved selection. This cannot undo side effects from Pi extensions.

### Board state and locking

Projects share one default store for board logs and RPC sessions: `$XDG_STATE_HOME/mpirc` when `XDG_STATE_HOME` is absolute, otherwise `~/.local/state/mpirc`. The port only selects the address. The launching project still supplies the working directory for new RPC channels unless you pass `--cwd`. Terminal attachments use their current project's directory.

To keep using an existing history directory, stop the known old board and set `PI_MIRC_DIR` to that directory's absolute path for both the board and Pi. For example, `PI_MIRC_DIR=/path/to/project/.pi-irc-board`. No existing history is moved or imported. `/mirc` and `/mirc stop` refuse a board on the selected port if it cannot confirm the selected store.

Only one board can write a store, even through a symlink or from another port. The board requires `/usr/bin/lockf` with descriptor support on macOS or util-linux `/usr/bin/flock` on Linux. Other platforms and missing helpers cannot start the board. Do not remove `board.lock` or move an active store. If the board is killed, surviving RPC workers keep the store locked until they exit.

### Optional Bonjour hostname on macOS

Add this to Pi's `settings.json` (or a trusted project's `.pi/settings.json`):

```json
{ "mirc": { "enableLocalHostname": true } }
```

Reload Pi's settings (`/reload`), run `/mirc stop`, then run `/mirc` to start the board again. Reusing a board does not change its advertisement. `/mirc detach` or quitting Pi leaves the board and its advertisement running.

Try `http://mirc.local:8787` from a device on the same trusted LAN. With `PI_MIRC_PORT=9000`, use `http://mirc.local:9000` instead. The hostname needs macOS Bonjour (`dns-sd`), a LAN interface the device can reach, and a network and client that support `.local` resolution. If the name does not reach this board, for example because another device owns it, use the IP URL that Pi shows.

This is off by default and ignored by Pi versions without `pi.getSettings()`. A directly launched board does not read Pi settings or advertise by default.

## Browser slash commands

Type `/` at the start of the composer. Search ignores case and ranks exact matches, prefixes, then matches with letters in order. Use the arrow keys and Tab or Enter to insert a suggestion without sending. Clicking or tapping also inserts it. Esc dismisses the list, so the next Enter submits the text as typed. Exact `/help` posts the board command list to the current channel on the first Enter, without starting Pi. Exact `/compact` also submits on the first Enter unless you use the arrow keys to select a different suggestion.

- Board commands appear first for `/` and ignore case. Ready browser workers on verified Pi 1.2 or newer in the 1.x series can also offer registered extension commands, prompt templates, and `/skill:<name>` commands. These use the exact registered spelling. They are not forwarded to an attached terminal.
- The board asks for the registry as soon as the worker is ready, but only offers or runs its commands after verifying the Pi version. A version check that times out or fails temporarily gets one retry without restarting the worker, provided the board can still verify that the launch files match. The board rechecks the exact name and kind before sending a listed command. New names appear on recheck or worker restart. The board does not forward Pi's terminal built-ins or reserved commands (including `/mirc`), leading `!` or `!!` shell commands, or inline `!{…}` in worker slash input.
- An extension command can run while Pi is busy, but not during a board model change or compaction. A prompt template or skill requires an idle worker and may start a model turn. The board never asks Pi to queue slash text or shows or answers extension dialogs.
- Pi's registry check and prompt submission are separate calls. A resource can change after the check, including a skill file after its readability check. Pi can then treat stale slash text as ordinary input. Pi input hooks can also handle or rewrite template and skill invocations before expansion. The board does not retry or fall back to chat. If acknowledgement times out, check Pi before retrying.
- Exact lowercase session aliases act on the selected online worker or attached terminal with session controls. They never start a worker or send a prompt.
  - `/compact` takes no arguments and uses the current model. The session must be idle with no queued work. Submitting it runs without confirmation; the **Compact** button in `/session` still asks first.
  - `/name <name>` renames the session, not its channel. A name is required. The board does not display the old name or repeat the new one outside your typed draft.
  - `/model <provider/model-id>` and `/thinking <level>` require explicit values and verified version support. Use `/session` to see the controls. `/settings`, `/tree`, and `/scoped-models` stay in the terminal.

## Browser session controls

- Above the composer, `(provider) [model] • [thinking]` shows the selected session's active model and effective thinking level. It stays blank when that state is unavailable.
- **Send** starts a turn when the session is idle. When the session is busy, **Send** queues the message to steer the active run.
- **Ctrl+C** clears the composer without sending or stopping a turn. If text is selected, it still copies the selection.
- `/session` opens or closes the current worker or attached terminal's controls. The panel shows current status and thinking level. Workers also show message, tool call, token, and queue counts. **Clear queues** removes queued messages from the worker without stopping its current turn; it never returns the removed text. `/stop` works as before.
- Rename the current session without changing its channel. **Compact** uses the current model to summarize the session and requires an idle session. The browser shows completion or failure, not the summary.
- Enter a known `provider/model-id` to change models. Model and thinking changes apply only to the current session, not Pi defaults. The board withholds those changes if it cannot verify Pi 1.2 or newer in the 1.x series. No model catalogue or attached session name is shown.
- Attached controls need the current `/mirc` extension and board. Reconnect after updating. If an action times out or disconnects, check Pi before retrying: Pi may already have received it.

## Run the board directly

With Node.js 20+, run `node /path/to/pi-mirc/server/board.mjs` from the project you want workers to use. `/mirc stop` works for both a directly launched board and a background board, using the same `PI_MIRC_PORT`. If an older board doesn't support the command, use `Ctrl+C` in its launch terminal or stop the known board process on the host, then run `/mirc` to restart.

| Setting          | Default or purpose                                                     |
| ---------------- | ---------------------------------------------------------------------- |
| `PI_MIRC_PORT`   | `8787`. Selects the board address, not the state directory.            |
| `PI_MIRC_DIR`    | Absolute override for the shared state directory. See above.           |
| `PI_MIRC_PI`     | Override the worker executable if the default Pi is missing or a shim. |
| `PI_MIRC_SCRIPT` | Override the extension's bundled server script.                        |

Replace the `PI_BOARD_` prefix with `PI_MIRC_` in your launch environment. The old keys are ignored.

The board listens on localhost and the first non-internal IPv4 address it finds. On hosts with multiple interfaces, the printed LAN URL may point at a VPN or an unreachable interface.
