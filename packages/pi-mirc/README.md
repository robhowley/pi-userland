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
- On the board, `/new work [prompt]` starts a separate Pi RPC worker in the board's working directory. It needs a configured model and credentials to answer.
- `/stop` (or `/abort`) aborts a turn, `/kill` closes a channel without deleting logs, `/topic <text>` sets its topic, and `/theme list` lists the skins.

Seeing a prompt in chat is not proof it reached Pi. If Pi can't verify the attachment, it skips the action and warns in the terminal. The browser gets a notice if reachable. Nothing retries automatically.

### Optional Bonjour hostname on macOS

Add this to Pi's `settings.json` (or a trusted project's `.pi/settings.json`):

```json
{ "mirc": { "enableLocalHostname": true } }
```

Reload Pi's settings (`/reload`), run `/mirc stop`, then run `/mirc` to start the board again. Reusing a board does not change its advertisement. `/mirc detach` or quitting Pi leaves the board and its advertisement running.

Try `http://mirc.local:8787` from a device on the same trusted LAN. With `PI_MIRC_PORT=9000`, use `http://mirc.local:9000` instead. The hostname needs macOS Bonjour (`dns-sd`), a LAN interface the device can reach, and a network and client that support `.local` resolution. If the name does not reach this board, for example because another device owns it, use the IP URL that Pi shows.

This is off by default and ignored by Pi versions without `pi.getSettings()`. A directly launched board does not read Pi settings or advertise by default.

## Browser slash commands

Type `/` at the start of the composer. Use the arrow keys to select a command, then press Tab or Enter to insert it. Clicking or tapping a suggestion also inserts it without sending. Esc dismisses the list, so the next Enter submits the text as typed.

- Board commands are available on every channel, even if no Pi is connected, and ignore case. Browser workers can offer registered extension commands if the board verifies Pi 1.2 or newer in the 1.x series. These commands require exact case and aren't forwarded to attached terminals.
- The board loads suggestions at worker startup. Sending a listed extension command checks the exact name against Pi's current list and refreshes the suggestions if they changed. If that check fails, only board commands are suggested. Restart the worker to load suggestions again.
- Pi's list doesn't say whether a command needs a terminal or dialog. The board doesn't show extension dialogs or answer them for you. Prompt templates, skills, Pi's built-in and bundled extension commands, `/mirc`, and leading `!`/`!!` shell commands aren't forwarded as browser commands.
- A registered extension command can run while Pi is busy, but not during a board model change or compaction. The board never asks Pi to queue slash text. Checking the name and sending it are separate RPC calls. If the registry changes between them, an idle Pi can still treat a removed command as ordinary input. If a command times out, check Pi before retrying.

## Browser session controls

- **Send** keeps its normal behavior: it starts a turn when idle and steers an active run. While busy, **Steer** sends the composer text after the current turn and **Follow up** waits for the run to finish. If the worker becomes idle first, it starts a turn; an idle attached terminal asks you to use Send. An attached terminal confirms submission, not queue placement.
- **Session** shows current status and thinking level. Workers also show message, tool call, token, and queue counts. **Clear queues** removes queued messages from the worker without stopping its current turn; it never returns the removed text. `/stop` works as before.
- Rename the current session without changing its channel. **Compact** uses the current model to summarize the session and requires an idle session. The browser shows completion or failure, not the summary.
- Enter a known `provider/model-id` to change models. Model and thinking changes apply only to the current session, not Pi defaults. The board withholds those changes if it cannot verify Pi 1.2 or newer in the 1.x series. No model catalogue or attached session name is shown.
- Attached controls need the current `/mirc` extension and board. Reconnect after updating. If an action times out or disconnects, check Pi before retrying: Pi may already have received it.

## Run the board directly

With Node.js 20+, run `node /path/to/pi-mirc/server/board.mjs` from the project you want workers to use. `/mirc stop` works for both a directly launched board and a background board, using the same `PI_MIRC_PORT`. If an older board doesn't support the command, use `Ctrl+C` in its launch terminal or stop the known board process on the host, then run `/mirc` to restart.

| Setting          | Default or purpose                                                     |
| ---------------- | ---------------------------------------------------------------------- |
| `PI_MIRC_PORT`   | `8787`. Use the same port in the server and attaching Pi sessions.     |
| `PI_MIRC_DIR`    | `.pi-irc-board` under the launch directory. Stores logs and sessions.  |
| `PI_MIRC_PI`     | Override the worker executable if the default Pi is missing or a shim. |
| `PI_MIRC_SCRIPT` | Override the extension's bundled server script.                        |

Replace the `PI_BOARD_` prefix with `PI_MIRC_` in your launch environment. The old keys are ignored.

The board listens on localhost and the first non-internal IPv4 address it finds. On hosts with multiple interfaces, the printed LAN URL may point at a VPN or an unreachable interface.
