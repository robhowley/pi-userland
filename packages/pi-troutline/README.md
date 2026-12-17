# troutline

Connect to Pi terminal sessions and run Pi workers from an IRC-style board with classic client skins.

**Local by default.** The board listens on `127.0.0.1` unless you explicitly enable [LAN access](#run-the-board-from-a-shell). There is no login or TLS. Anyone who can reach it can read logs, prompt Pi with your tool permissions, run exposed extension commands, or stop sessions. Enable LAN access only on a trusted network.

## Install and connect

To start the board without opening Pi, see [Run the board from a shell](#run-the-board-from-a-shell).

To attach a Pi session, register the extension from the root of a local `pi-userland` clone:

```sh
pi install ./packages/pi-troutline
```

- In Pi, run `/troutline` to start or reuse the board and attach to a channel named after your current folder. Use `/troutline my-session` to pick a name. Each channel accepts one attached terminal.
- Open the URL Pi shows, or `http://127.0.0.1:8787` on the host. `/troutline detach` disconnects your session but leaves the board running.
- In Pi on the board's host, run `/troutline stop` to stop the whole board, even if you aren't attached. This stops its RPC workers and disconnects browsers and terminal attachments without quitting those terminals or deleting history. Run `/troutline` to start it again.
- On the board, type `/open work [prompt]` in the composer to start a separate Pi RPC worker in the board's working directory. The worker needs a configured model and credentials to answer.
- In a ready browser worker on stable Pi `>=1.9.0 <2.0.0`, type `/new` to start a fresh Pi conversation without changing the worker, channel, topic, or directory. Earlier chat stays under **Previous conversation**; Pi does not receive it as context. `/new` takes no channel name and does not switch an attached terminal.
- `/stop` (or `/abort`) aborts a turn, `/kill` closes a channel without deleting logs, `/topic <text>` sets its topic, and `/theme <name>` switches skins. Use `/theme list` for the choices.
- `/slap @work` (or `/slap #work`) requests an abort for a busy or waiting Pi from any channel. The old `@pi-work` spelling still works if unambiguous. If both `#work` and `#pi-work` exist, use `#channel` to pick one, even if the other is offline. The trout joke stays in your browser. Bare `/slap` is only a joke.

Pi uses the channel name as its chat nick: `work` in `#work`, `pi-work` in `#pi-work`. The transcript shows the recorded nick without adding `@`, and keeps older saved names as written.

Seeing a prompt in chat is not proof it reached Pi. If Pi can't verify the attachment, it skips the action and warns in the terminal. The browser gets a notice if reachable. Nothing retries automatically.

## Several Pi sessions in one channel

In a ready, idle browser worker, `/invite review` adds a second Pi in the same physical directory. It starts with an empty conversation and no prompt. The original worker keeps its exact nick, files, and selected conversation. Terminal channels cannot invite members. Until the first successful invite, browser and terminal channels behave as before.

- In `#patch`, send `Draft the change` or `patch: Draft the change` to the primary. Send `Review: Check this excerpt` to `review` only. Matching ignores ASCII case. `@patch` is a roster badge, not an address. Tab-complete a unique leading fragment to insert its address without sending, or click a nick in skins that show the roster. A typo is an error, not a prompt to the primary. Escape a literal leading label with `\Note: …`.
- The transcript is shared, not Pi context. Replies do not wake other members, even if they begin with a nick. Use `/paste` to draft a quote from saved chat for another worker. Separate histories do **not** isolate files, tools, or credentials. Designate one writer in a checkout; asking another Pi to read only is not a sandbox.
- BitchX has no roster strip. In any skin, `/scan` shows the room's nicks, statuses, and count only in this browser, even offline (last known). `/session review` shows a private snapshot of the exact local nick `review` (case-insensitive). If that nick needs a reply, it also opens that worker's oldest request without answering it. Bare `/session` inspects the primary. Neither changes the status bar or where chat goes.
- **Enter** and **Send** send plain text to the addressed member, or the primary without an address. In an open room, plain text to an offline member reopens only that member's saved conversation. It queues while that worker starts, including when `/open --nick` already started it. If the worker is still closing or the board has no slot for a new start, the board rejects the send and the browser keeps the text copyable. Inspection, controls, follow-ups, and Pi commands do not wake workers. Pi starts a turn or steers the current turn for live sends. Use `/followup review: <text>` to queue text after `review`'s current turn. Without an address, `/followup <text>` goes to the primary. The member must be busy when submitted, but Pi can start a new turn if the current turn ends before it receives the follow-up. The board does not hold follow-ups for later delivery. Only a follow-up Pi accepts appears in room history. A rejected or unconfirmed follow-up stays in the draft; check Pi before retrying an unconfirmed send. `/clearqueue review` empties that member's queues without stopping its turn; bare `/clearqueue` acts on the primary.
- `/new`, `/resume`, `/fork`, `/clone`, `/reload`, `/export`, and `/copy` accept an optional exact local nick, for example `/fork review`. Without a nick they act on the primary. Only the named Pi changes; all room rows stay in order. `/stop [nick]` or `/abort [nick]` interrupts one running member. `/slap review` uses the exact local nick. Session aliases and registered worker slash commands still act on the primary.
- `/kill --nick review` stops one worker. After it exits, `/open --nick review` resumes only its saved selection. Reopening uses the directory now at the room's saved physical path, even if it is a new checkout. If another room worker started in the old directory and is not yet offline, stop it if needed and wait for it to close before reopening or inviting. If the path is missing, inaccessible, or redirects through a symlink, no worker starts and there is no fallback directory.
- In an open shared room, type exactly `/open --nick *` to reopen all its offline members using their saved selections, without a prompt or replay. It skips online and starting members and waits within the same request for the two-start limit. The browser reports which starts it initiated and which members it could not reopen, for example if a worker is still closing or all eight worker slots are occupied. A named `/kill` cancels a deferred start for that member; changing the roster or closing the room cancels remaining starts. `/kill` does not accept `*`.
- `/part review` removes an offline guest, keeping its files and recorded labels. Inviting that nick again creates a different member. The primary cannot part.
- To close a shared room, stop all members, wait for exit, then confirm `/kill` from that tab. `/open patch` reopens its roster offline. Restarting the board also leaves all members offline. No prompt is replayed. Open a member or send it a new plain-text prompt to start it.
- Limits: four members per room, eight shared worker slots including closing children, two concurrent starts, and four pending Pi queue entries per member. The temporary plain-text queue described below is separate. A failed start leaves the member enrolled. Check the failure notice before retrying. Shared text is limited to 32 KiB; shared JSON requests to 64 KiB. The board buffers at most 8 MiB for legacy or unmarked `/api/send` requests, and still applies the shared limits if the destination is shared. Browser reconnect catches up from at most the last 120 rows. For shared commands, if a receipt arrives after reconnect or is lost, the browser keeps the untouched draft and asks before sending it again. Plain-text sends use the destination preview and recovery described under Browser composer.

### Upgrade an existing Troutline store

This is a hard cutover, not an opt-in store or a mixed-version protocol. Stop the old board, watcher and all writers before backing up. Verify a complete offline backup and a test restore, including saved Pi selections and context, before upgrading. Use only the new board on the upgraded store. The board validates existing metadata and selections without rewriting transcripts or copying primary sessions. Only the first invite enrolls a room. If a metadata or selection rename cannot be confirmed durable, the board stops its writers and workers. Inspect the store before restarting; do not replay the operation blindly.

To roll back, quiesce the new board, retain its complete store offline, and restore the verified **pre-upgrade** backup to a clean directory before starting the old binary. Later writes do not exist in that backup. Do not silently discard them, merge stores, or point an older executable at upgraded data.

### Rename existing Troutline settings

In Pi's `settings.json` and any project `.pi/settings.json` where you configured Troutline, rename the top-level `troutline` key to `pi-troutline`. Keep `hotReload` and `cwdSuggestions` unchanged. Remove `enableLocalHostname`; it is no longer read. Neither `troutline` nor `mirc` is read.

### Switch from pi-mirc

1. Stop the old board with `/mirc stop` while the old extension is still loaded, or use Ctrl+C in its launch terminal. Wait for its workers to exit. `/troutline stop` cannot stop an old board.
2. Remove the old `pi-mirc` package source from Pi and install `./packages/pi-troutline` in its place. Use `pi list` and `pi remove <source>` for an installed package, with `--local` for project settings. Update any direct extension paths to `packages/pi-troutline/extensions/troutline`.
3. Rename the `mirc` settings key to `pi-troutline` and change launch overrides from `PI_MIRC_*` to `PI_TROUTLINE_*`. The old command, settings, and overrides have no aliases. If you use Bonjour, update bookmarks to `troutline.local`. Reopen the board page and choose your theme and channel again; old browser preferences are not carried over.
4. For a fresh start, leave `PI_TROUTLINE_DIR` unset. To keep existing board and worker history, explicitly set it to the old store's absolute path before starting Pi or the standalone board. The old default was `$XDG_STATE_HOME/mpirc` (when absolute) or `~/.local/state/mpirc`. Nothing is copied, moved, or read from the old store by default.
5. Start Pi with the updated settings and environment, then run `/troutline` to start the new board.

### Start a worker in another directory

In the composer, type `/open work --cwd "/absolute/path with spaces" [prompt]`. Put `--cwd` immediately after the new channel name, and use an absolute path to an existing directory on the board's host, not on the device viewing the board. Use double quotes around paths with spaces; a path without spaces can be unquoted. The path is literal, with no shell expansion or escapes. The optional prompt is sent once the worker is ready.

`--cwd` only works for new names. To retry an existing worker or reopen one after `/kill`, type `/open <channel>` without `--cwd` or a prompt. An explicitly chosen directory stays with that RPC session, including after a board restart or `/kill`. If the directory is moved, removed, or no longer accessible, restore access to the original path and retry, or create a new channel with a different name and directory.

To publish optional directory suggestions to **anyone who can view the board**, add this to the board host's Pi settings:

```json
{ "pi-troutline": { "cwdSuggestions": ["/home/you/projects/app", "/home/you/docs/Release Notes"] } }
```

- With `/troutline`, use `~/.pi/agent/settings.json` (or the active Pi agent directory's `settings.json`). The launching Pi session's trusted `.pi/settings.json` can replace the list, including with `[]`. Run `/reload`, then stop and restart the board with `/troutline stop` and `/troutline` to apply edits.
- With standalone `troutline` (including a board started by `troutline open`), the board reads only `cwdSuggestions` under `pi-troutline` from `$PI_CODING_AGENT_DIR/settings.json`, defaulting to `~/.pi/agent/settings.json`. It does not load project `.pi/settings.json`, since it has no Pi trust decision. Restart the board to apply edits. A development watcher reads the file when it starts a replacement board, but a settings edit alone does not trigger replacement. Pi versions without `pi.getSettings()` use the same agent-directory file rule.
- Reload the browser page after restarting the board. After `/open <new-name> --cwd ` (with a space after the flag), type part of a folder name or path to filter. Tab or tap a suggestion to fill the quoted path without sending; Enter runs the draft as typed. Esc dismisses the list. No list appears without configured paths. Entries must be absolute and fit on one line without `"` or NUL; duplicates and invalid entries are ignored, and the list stops at 32 KiB of encoded paths. This is not an allowlist: unlisted paths still work, and all submitted paths are checked at launch.

If Pi hasn't answered the startup check after 10 seconds, the board shows **still starting**. After 30 seconds without an answer, startup fails. The board shows and answers extension dialogs only after Pi is ready. If an extension waits for a reply and prevents startup, the timeout notice mentions the dialog without showing its contents. Prompts dropped on failed startup are not replayed. Retry first, then resend any prompt you still want to run.

### Switch or reload the Pi conversation

These commands require a ready, idle browser worker on verified stable Pi `>=1.9.0 <2.0.0`, with no queued prompts, pending actions, or unanswered dialogs. This includes text the board is holding or delivering after compaction, and applies again when you submit a picker choice. In a solo channel these commands take no arguments. In an attached Pi, use the native commands in its terminal.

| Command   | What it does in the browser                                                                                                                                                                                                                                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/new`    | Start an empty Pi conversation.                                                                                                                                                                                                                                        |
| `/resume` | Choose from up to 64 other saved conversations from this worker's own store and working directory, most recently modified first. There is no path entry or access to another worker's files.                                                                           |
| `/fork`   | Choose from up to 64 user messages on the active branch, newest first. Pi starts a separate conversation just before the selected message. The browser does not restore that message into the composer.                                                                |
| `/clone`  | Copy the current saved active branch into a separate Pi conversation. It does not copy the board transcript or abandoned branches.                                                                                                                                     |
| `/reload` | Reload Pi resources in the same process and conversation without sending a prompt. It needs the bundled worker helper, and does not restart the board or apply board startup settings.                                                                                 |
| `/export` | Download Pi's native HTML for the active session as `pi-session.html`, up to 32 MiB. No output path, JSONL download, board viewer, or sharing. Pi can include alternate branches, working context and tool output in the file. Review it before opening or sharing it. |
| `/copy`   | Copy the last assistant text reported by Pi, up to 512 KiB, not any board chat. No text is posted to the room. If the browser blocks clipboard access (including plain HTTP on the LAN), copy deliberately from the private read-only dialog.                          |

An extension can ask you to confirm a switch. Canceling leaves the existing selection. If a choice expires or the target changes, reopen the picker. None of these commands aborts a turn, clears a queue, or replays a prompt. Your draft stays in the composer if another tab switches conversations or you change channels. Before sending a retained draft into a different conversation, edit it or confirm its destination.

`/new` gives Pi 20 seconds to acknowledge the switch. While waiting for that reply, the board shows **Still waiting** at 5, 10, and 15 seconds without adding notices to chat history. If Pi opens a dialog, the notice clears and the reply window restarts once the dialog closes, within the existing five-minute dialog allowance plus the reply window. The board still verifies the conversation after Pi replies.

After a successful switch, `/open` resumes the saved selection even after `/kill` or a board restart, including before a fresh session's first message. `/kill` does not delete chat, Pi files, or the saved selection. If the board loses confirmation during a switch or reload, it stops that worker rather than guessing or retrying. Wait for it to close, then use `/open <channel>` (or `/open --nick <nick>` in a shared room) without a prompt. This cannot undo side effects from Pi extensions.

### Board state and locking

Projects share one default store for board logs and RPC sessions: `$XDG_STATE_HOME/troutline` when `XDG_STATE_HOME` is absolute, otherwise `~/.local/state/troutline`. The port only selects the address. Browser `/open` uses the board's launch directory by default for new channels. Shell `troutline open` and terminal attachments use the caller's directory.

Set `PI_TROUTLINE_DIR` to the same absolute directory for Pi and any standalone board you want to attach to. `/troutline`, `/troutline stop`, and `troutline open` refuse to act on a board on the selected port if it cannot confirm the selected store.

Only one board can write a store, even through a symlink or from another port. The board requires `/usr/bin/lockf` with descriptor support on macOS or util-linux `/usr/bin/flock` on Linux. Other platforms and missing helpers cannot start the board. Do not remove `board.lock` or move an active store. If the board is killed, surviving RPC workers keep the store locked until they exit.

### Bonjour hostname on macOS

Troutline automatically tries to register `troutline.local` for this Mac only. The launcher prints `http://troutline.local:8787` (or your configured port) if the name resolves to the board's address at startup. If it doesn't, or on other platforms, it prints the loopback IP URL. You can always use `http://127.0.0.1:8787` with the default port. The old `enableLocalHostname` setting is ignored.

Bonjour does not open the board to the network. [LAN access and discovery](#run-the-board-from-a-shell) are separate opt-ins. `/troutline detach` or quitting Pi leaves the board and its advertisement running.

### Optional server hot reload for development

Set the exact boolean in Pi's `settings.json` or a trusted project's `.pi/settings.json`:

```json
{ "pi-troutline": { "hotReload": true } }
```

Run `/reload`, `/troutline stop`, then `/troutline`. The setting only applies when starting a new board, and only to the bundled server, not `PI_TROUTLINE_SCRIPT`. Missing, `false`, and non-boolean values leave hot reload off. For a standalone development board, pass the flag to the [shell command](#run-the-board-from-a-shell):

```sh
troutline --hot-reload
```

The launcher watches the bundled board and its local server modules, including the inline browser UI. It groups nearby saves, checks that the new code loads, then waits for Pi sessions to be idle before replacing the board. Changes to the extension or the launcher itself need a manual restart. The favicon is read from disk and does not trigger a restart.

An idle check that cannot be confirmed delays reload. Finish work first. If an older or unresponsive terminal can't confirm idle, detach it. For an unconfirmed worker action, check the session before closing the worker or stopping the board. Terminal idle is a snapshot: a turn started in the terminal just afterward keeps running, but may stop mirroring to the board until you reattach.

After a reload, refresh the page, run `/troutline` again in each terminal, and use `/open <channel>` to reopen browser workers. Logs and saved conversations stay in the same store. Nothing is replayed. If the new code doesn't load, the old board keeps serving. A startup failure after the old board closes leaves the port offline until a later edit starts a board successfully. Run the standalone launcher in the foreground to see reload errors.

Use `/troutline stop` with the same store and port to cancel hot reload, even between boards or after a failed launch. Ctrl+C also works for a foreground launcher. If the board was unresponsive and shutdown could not be confirmed, check for remaining RPC workers before restarting. A surviving worker still holds the store lock.

## Browser composer

Press **Enter** or **Return** to send. On a physical keyboard, **Shift+Enter** adds a line. You can also paste multiple lines and send them as one prompt. Sending trims only the outer whitespace of ordinary prompts, not interior line breaks, blank lines, or indentation.

In a shared room, solo worker channel, or attached terminal channel, submitting valid plain text to a known recipient clears the box and shows a local `[sending]` row immediately. It does not wait for Pi to start, finish a turn, or finish compaction, or for the browser to load history. The board still checks the target and decides whether to send or queue the prompt. If it cannot accept the prompt, the row shows `[not sent]` or `[delivery unknown]` with **Copy draft**. This preserves the original text without replacing your next draft. Check Pi before resending an unknown attempt. Local rows do not survive a page reload and are never replayed automatically.

In a shared room, **To** previews the recipient. A new draft to a known offline member does not need confirmation if that saved destination hasn't changed. If the board can verify the same member and Pi conversation after a worker reopens, **Send** uses the current connection without asking. If the conversation changed or cannot be verified as the same, **Send** asks before posting to the named recipient. Editing a stale draft does not approve it. If the board rejects the send because the target changed before dispatch, **Restore unsent draft** puts the original text into an empty composer so you can review and send it yourself.

If the first non-whitespace character is `/` or `!`, the browser requires a single line, including no line breaks before or after the command. Open a worker with `/open <channel>` first, then send a multiline prompt. In ordinary prompts that start with plain text, later lines starting with `/` or `!` are part of the same prompt.

### Send a screenshot

**Before sending:** Keep the board local. It has no login and accepts screenshots over plain HTTP. Turn off **Block images** (`images.blockImages`) in the Pi settings that apply to the worker. Check who can read the Pi session and what the selected provider and extensions can see or retain. Pi may save the screenshot in its normal session history even if it never reaches the provider.

1. Open a solo browser worker and wait until it is ready and idle. Its model must advertise image input. The lobby, attached terminals, and all shared room members are excluded.
2. Paste a screenshot, drop it onto the composer, or tap **[+img]** to choose a file. If the clipboard also has nonempty plain text, paste inserts the text without staging an image. Stage one PNG or JPEG, up to 4 MiB, 4,096 pixels per side, and 12 million pixels total. The board accepts non-interlaced PNGs up to 8 bits per sample and 8-bit grayscale or color baseline/progressive JPEGs. Very slow uploads time out after five seconds.
3. Optionally type a plain caption (up to 32 KiB). Press **Enter** once to send both, or to send just the screenshot. **[remove]** clears the staged image without clearing the caption. Slash commands still run as commands without the image. The image stays bound to its original channel, conversation, and worker. If that target changes, remove the image and attach it again deliberately.

The board transcript saves the caption and the literal `[image attached]` marker, not the image, its filename, or a link. After a confirmed send, the underlined **View screenshot** text opens the original upload with its caption. The browser keeps up to 16 confirmed uploads in IndexedDB (at most 64 MiB of image bytes), without filenames, and evicts the oldest first. Previews survive reloads only in the same browser profile and origin (scheme, host, and port). Old rows without a local copy, cleared or unavailable storage, and other profiles or origins show the plain `[image attached]` marker.

A receipt means Pi started a turn and exposed an image in its user message, not that the provider received it. The local preview is not proof of provider receipt either. The board cannot read Pi's image blocking setting over RPC. Pi and its extensions can also change the prompt or image. If the board rejects the send or cannot confirm what happened, it keeps the draft. Check the Pi session before retrying. The board never retries or sends the caption on its own.

## Browser transcript

Completed assistant chat shows bold, italics, backticked inline code, and complete pipe tables. Focus a table and use the arrow keys to scroll wide columns, or swipe inside the table. Eligible labeled HTTPS citations look like `ba01e57c↗ ▸ github.com`. The underlined label and arrow open the link in a new tab. Expand the adjacent destination host (including a non-default port, if present) to inspect and select the full address without navigating. Simple one-line bullet items show the same inline formatting as paragraphs, keeping their original markers and line breaks. Other rows and unsupported formatting stay literal. The saved transcript still contains the original text.

Use `/view plain` to show the original chat text, including Markdown punctuation. Use `/view default` to restore the formatting above. This preference stays in this browser and does not change saved text or Pi context. Browser Find searches the transcript already loaded in this tab.

`/paste` (**Paste from scrollback**) lists eligible saved text in the current channel by recorded nick, time, and a short preview. It does not read Pi session history, fetch older rows, or use your clipboard. Prompts saved while held by the board are excluded. Older unmarked rows can only be excluded while the board still reports them as queued; their saved text is not proof of delivery.

Choose a message and a ready browser worker by room and nick. The separate draft starts with the full saved text and records its origin. Keep an excerpt, add your question, and press **Send** when ready. Other room drafts stay untouched. A changed worker or conversation is not a new destination for the draft. The quote is sent as literal text, not a board command, nick address, or Pi slash command. If delivery is unknown, check that Pi before retrying. Terminal attachments aren’t quote destinations. Native clipboard and screenshot paste are unchanged.

## Browser slash commands

Type `/` at the start of the composer. Search ignores case and ranks exact matches, prefixes, then matches with letters in order. Use the arrow keys and Tab or Enter to insert a suggestion without sending. Clicking or tapping also inserts it. Esc dismisses the list, so the next Enter submits the text as typed. Exact `/help` posts the Troutline Command Reference to the current channel on the first Enter, without starting Pi. It covers board commands, supported session aliases, and channel shortcuts. The current worker’s own commands appear separately in slash suggestions. Exact `/compact` also submits on the first Enter unless you use the arrow keys to select a different suggestion.

- `/whois <nick>` shows one exact, case-insensitive nick in the current channel on the first Enter. Use the room's primary or guest nick, or the channel name for a solo worker or attached terminal. The notice is only in this browser and does not change the status bar or open a dialog. It shows the board's current state and, where available, the session ID, working directory, model, and last reported context percentage and token window. Context can be stale. Offline targets show no session details, and attached terminals never report a session ID. WHOIS needs a connection to the board.
- Board commands appear first for `/` and ignore case. Ready browser workers on verified Pi 1.2 or newer in the 1.x series can also offer registered extension commands, prompt templates, and `/skill:<name>` commands. These use the exact registered spelling. They are not forwarded to an attached terminal.
- The board asks for the registry as soon as the worker is ready, but only offers or runs its commands after verifying the Pi version. A version check that times out or fails temporarily gets one retry without restarting the worker, provided the board can still verify that the launch files match. The board rechecks the exact name and kind before sending a listed command. New names appear on recheck or worker restart. The board does not forward Pi's terminal built-ins or reserved commands (including `/troutline`), leading `!` or `!!` shell commands, or inline `!{…}` in worker slash input.
- An extension command can run while Pi is busy, but not during a board model change or compaction. A prompt template or skill requires an idle worker and may start a model turn. The board never queues Pi slash commands as prompts.
- Pi's registry check and prompt submission are separate calls. A resource can change after the check, including a skill file after its readability check. Pi can then treat stale slash text as ordinary input. Pi input hooks can also handle or rewrite template and skill invocations before expansion. The board does not retry or fall back to chat. If acknowledgement times out, check Pi before retrying.
- Exact lowercase session aliases act on the current online worker or attached terminal. In a shared room they act on the primary. They never start a worker or send a prompt.
  - `/compact` uses the current model and requires an idle session with no queued work. In a shared room, it defaults to the primary. Use `/compact --nick review` to compact the exact local nick `review` instead (nick matching ignores case). The composer previews the recipient; Enter submits without confirmation. The result is private, not a room message. If the outcome is unknown, check that Pi before retrying. Solo and attached browser sessions accept only bare `/compact`; Pi's native terminal command is unchanged. Compacting a guest does not change whose state the bar shows.
  - `/name <name>` renames the session, not its channel. A name is required. The board does not display the old name or repeat the new one outside your typed draft.
  - In a ready browser worker, bare `/model` and `/thinking` open searchable pickers. Use ↑/↓ and Enter, tap a choice, or press Esc to cancel. Shared rooms always target the primary. Model changes require the worker to be idle with no queued work.
  - `/model <provider/model-id>` and `/thinking <level>` still accept explicit values, including in supported attached terminals. Changes apply only to the current session, not Pi defaults. `/settings`, `/tree`, and `/scoped-models` stay in the terminal.

## Answer a worker extension

A `!` by a channel means at least one Pi needs a reply, even if that worker is idle. Activate `!` to open the first waiting member’s oldest request in roster order without replacing your chat draft. To open a different waiting member’s oldest request in the current room, use `/session <nick>` with its exact nick. A jump doesn't answer the request or change the chat recipient. If another tab answered first, the jump won't open a different request. **Back to room status** leaves the request unanswered.

Pick a choice, choose Yes or No, or enter text in the separate reply field. Enter sends from the single-line reply field and inserts a line break in the editor. Cancel or Escape within the reply form dismisses that request.

- Another board tab can answer first. The board sends one reply to Pi and does not retry. Pi does not confirm receipt, and may already have cancelled or timed out.
- The board closes a request at Pi's advertised timeout or, at most, after five minutes. At its own five-minute limit the board sends Cancel. Some extensions cancel silently; a dialog can stay visible until the board sees its operation end or the dialog expires.
- Answer or cancel before sending other work to the worker. `/stop` and `/abort` also cancel pending dialogs; `/kill` closes the worker without answering. Hot reload waits for pending dialogs, even when no browser is connected. Restarting the board discards them.
- Text notices, statuses and widgets are temporary and appear only in the selected channel. The status bar shows built-in fields first, then extension statuses. In a shared room those statuses come from the primary, even when a guest dialog is open. They share one line when they fit, wrap to a second if needed, and are clipped beyond that. The board does not write feedback, reply contents, or dialog edits to chat or history. Extensions can use the replies they receive. Terminal attachments handle their own dialogs; custom components and terminal rendering are not available in the browser.

## Browser session status and queues

- **Alt+Shift+1–9** (**Option+Shift+1–9** on macOS) uses the top row to select the first nine channel buttons in display order, counting the lobby and offline channels. Use the channel buttons for later channels or if the browser or OS intercepts the shortcut.
- Above the composer, the info bar shows the session's state, model, provider, and effective thinking level. When Pi reports context usage, it also shows fullness and limit, for example `[Ctx:25.4%/500k]`. A `?` means Pi knows the limit but not the current fullness. In a shared room, the bar always describes the primary. The room's busy marker and `!` still reflect any member.
- **Enter** and **Send** start a turn when Pi is idle or queue a steering message during an ordinary turn. A solo worker can also queue messages while starting. In a shared room, Pi makes the start or steer choice at admission; the row enters room history when Pi accepts it or the board takes it into its queue. A receipt does not mean the provider received it.
- The board gives ordinary shared text 30 seconds for Pi to acknowledge it once dispatched. Extension dialogs can extend that wait. The browser separately times out waiting for the board's reply. Neither deadline measures how long accepted text waits to run.
- The board can hold up to four plain-text prompts for a starting shared worker, during observed compaction, or while it is changing models or handing off a screenshot. Held text does not expire just for waiting. Startup text belongs to that launch only. It stays `[queued]` after readiness until Pi acknowledges it or the board reports a failure. If the start fails, the text remains copyable in the room history and is not replayed. If Pi might have received it but didn't confirm, check that session before resending. After compaction, the board delivers held text in order: it can steer an active automatic retry, or start a turn when Pi is idle. In an unshared channel, later held prompts can steer the turn that the first one starts. Ordinary shared sends do not overtake held text. `/stop` and `/clearqueue` drop held text. The `[queued]` suffix marks text held by the board until Pi acknowledges it or the board reports what went wrong. It does not mark Pi's native queue. If compaction starts just as Pi receives an ordinary shared send, Pi can reject it without the board queuing or retrying it.
- **Ctrl+C** in the composer clears the draft, including any staged screenshot that is not already sending. It does not stop an upload or turn in progress. If text is selected, it still copies the selection.
- `/session` shows the current worker or attached terminal's thinking level in a notice visible only in this browser. Workers also show message, tool call, token, and queue counts. In shared rooms the snapshot includes the inspected worker's state, such as `compacting`. Inspection does not start a worker or add a transcript entry.
- `/clearqueue` removes queued messages from a browser worker without stopping its current turn. It reports counts, not removed text. Attached terminals manage their own queues.
- Attached session commands need the current `/troutline` extension and board. Reconnect after updating. If an action times out or disconnects, check Pi before retrying: Pi may already have received it.

## Run the board from a shell

With Node.js 20+, install the command from the root of a local `pi-userland` clone:

```sh
npm install -g ./packages/pi-troutline
```

Run `troutline` to serve the board in the foreground, or create a channel from any directory:

```sh
cd '/path/to/my project'
troutline open
troutline open Project-Review
```

`troutline open [name]` creates a fresh RPC channel in the caller's absolute directory, including spaces or quotes in the path. Without a name, it uses the directory name with a numeric suffix if needed. An explicit name accepts an optional `#` (quote it in the shell) followed by 1 to 64 letters, digits, underscores or hyphens, starting with a letter or digit. Troutline normalizes it to its usual channel spelling, such as `Project-Review` to `#project-review`. If the name is taken or reserved, the command refuses it without adding a suffix. It never reuses a saved conversation or sends a prompt. It starts a background board only when needed and prints the board URL and channel name without opening a browser.

Channel creation confirms the directory was saved, not that Pi is ready. If worker startup fails, check the named channel in the browser and retry with `/open <channel>` (no `--cwd` or prompt). That retry uses the saved directory, even after `/kill` or a board restart. Running `troutline open` again without a name creates another channel. If the command cannot confirm creation, check the board before retrying.

npm includes the extension files but does not register them with Pi. To use the same install inside Pi, run:

```sh
pi install "$(npm root -g)/@robhowley/pi-troutline"
```

Open the printed URL on the host. Press Ctrl+C to stop a foreground board. The background board stays up after the command exits. If the Pi extension is installed, `/troutline stop` works for either board using the same store and port. Run `troutline --help` to see usage without starting a server. The board can start without Pi installed, but its workers require a Pi executable.

Without installing the command, run `node /path/to/pi-troutline/server/cli.mjs` (add `open` for a fresh channel). A reused board keeps the settings and environment from its own launch. Use `troutline --hot-reload` for a watched foreground launch, optionally with `--portless`. The old `PI_TROUTLINE_HOT_RELOAD` environment variable no longer enables watching. `troutline open` can reuse a watched board but won't start a watcher or take over while the selected watcher is offline. If an older board does not support the requested form of `troutline open`, update the package, stop that board, then retry. The command never stops it for you or falls back to opening an unnamed channel.

| Setting                 | Default or purpose                                                          |
| ----------------------- | --------------------------------------------------------------------------- |
| `PI_TROUTLINE_PORT`     | `8787`. Selects the board address, not the state directory.                 |
| `PI_TROUTLINE_DIR`      | Absolute override for the shared state directory. See above.                |
| `PI_TROUTLINE_LAN_BIND` | Unset by default. Add a listener on one assigned non-loopback IPv4 address. |
| `PI_TROUTLINE_PI`       | Override the worker executable if the default Pi is missing or a shim.      |
| `PI_TROUTLINE_SCRIPT`   | Override the extension's bundled server script.                             |

To start on a trusted LAN, stop any existing board and run `PI_TROUTLINE_LAN_BIND=<host-ip> troutline`, replacing `<host-ip>` with the host's LAN IPv4 address. The `127.0.0.1` listener remains available for host-only commands. To also advertise the hostname to peers on that network on macOS, add `PI_TROUTLINE_ADVERTISE_LOCAL=1`.

### Optional portless URL (this machine only)

`troutline --portless` adds a Unix socket for this run. The normal `127.0.0.1:8787` listener (or `PI_TROUTLINE_PORT` override), Pi commands, and store location are unchanged. The flag cannot be used with `PI_TROUTLINE_LAN_BIND` or `troutline open`. Hot reload keeps the flag for replacement boards.

One-time setup: use the packaged [`server/Caddyfile`](server/Caddyfile) as a dedicated Caddy configuration. Replace the example upstream with `unix/` followed by the absolute `portless.sock` path printed at startup. That path uses the physical store directory, not its symlink. Keep Caddy bound to `127.0.0.1:80`; do not proxy to the TCP port. On macOS, provision a system service that can bind port 80 and access the private socket. For example, a root-run Caddy service can use this dedicated config with its admin API off. Keep that config admin-owned and the store private. Troutline runs as your normal user and never installs, starts, or restarts Caddy, or runs `sudo`.

With Caddy configured, open `http://troutline.local`. On macOS the flagged run attempts local-only Bonjour at port 80; elsewhere, arrange for the name to resolve locally to `127.0.0.1`. Troutline does not verify the URL. If it is unavailable, check the configured socket path and use the printed numeric URL in the meantime. Health and `/api/host/*` are blocked at Caddy. Ctrl+C or `/troutline stop` closes and removes the socket; Caddy can stay up, but it will return an unavailable response (typically HTTP 502) even if you restart Troutline without the flag.
