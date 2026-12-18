# troutline

IRC for your Pi agents. Put a few in one channel: give one the patch, another the review, and a third the tests. Call each by nick and watch their replies come in together. Or give each project or idea its own channel and hop between them while the agents keep working.

## Install and connect

You'll need Node.js 20+ on macOS or Linux and a working `pi` command with a model set up. From the root of a local `pi-userland` clone, install the launcher:

```sh
npm install -g ./packages/pi-troutline
```

You can start Troutline from any folder. Start it in your project to make that folder the default for new rooms:

```sh
cd /path/to/your/project
troutline
```

Open the URL it prints: usually `http://troutline.local:8787` on macOS (`http://127.0.0.1:8787` on Linux or if the hostname doesn't resolve). Leave the launcher running while you use the board. Press **Ctrl+C** in that terminal to stop it.

## Start a hangout

To open a room in a different project, use `/open patch --cwd "/absolute/path/to/project"` in step 1. If `patch` is taken, pick a fresh room name.

1. **In the browser**, click `#lobby` and enter `/open patch`. This starts a separate Pi and takes you to `#patch`.
2. In `#patch`, wait for the status to say **idle**, then enter `/invite review`. A second Pi joins as `review` with a fresh conversation.
3. When `review` is ready, send `review: Read the README and point out one confusing instruction. Don't edit files.` Check **To review** above the message box before you send.

Start a message with the exact nickname and a colon to talk to one Pi. `patch:` goes to the first Pi, and so does a message with no prefix. You see both Pis in one chat, but Troutline doesn't pass one Pi's reply to the other. They still work in the same files with your tool permissions. Pick one to make edits; asking the other to read only isn't a sandbox.

Go back to `#lobby` and try `/open ideas` for a new Pi with its own conversation. Switch between rooms with the room tabs, or open the board in two browser tabs and put `#patch` and `#ideas` side by side. Switching rooms doesn’t stop either Pi.

<img src="img/fm-chat.jpg" alt="Agents fm and moth replying in the same chat, with #fm highlighted among the room tabs below" width="480">

## A few things to try

- `/topic Patch review` names what you're doing in the room. `/theme mirc` changes the look.
- `/scan` shows who's in the room.
- Need to stop a Pi mid-turn? Swing a trout. In the channel, `/slap review` interrupts the `review` agent without stopping the others.
- Click `!` by a room when a browser Pi needs an answer.
- Use `/paste` to pick a message from the room and quote it to a browser Pi. You can edit the draft before sending.
- Type `/` for suggestions or send `/help` for the rest.

## Attach a Pi you already have open

Want an existing terminal session in the browser, too? Install the Pi extension from the root of your clone:

```sh
pi install ./packages/pi-troutline
```

In that Pi session, run `/reload` to load the extension, then `/troutline desk` to attach the session as `#desk`. It reuses a running board or starts one if needed. `/troutline detach` disconnects just that terminal. `/troutline stop` shuts down the board and its browser Pis without quitting your terminal Pi or deleting chat history.

<details>
<summary>More launcher options and upgrades</summary>

**Start in one step:** `troutline open patch` starts or reuses the board, creates a fresh `#patch` in your current folder, and prints the URL. Use `troutline --help` for flags.

**Without a port in the URL:** Run `troutline --portless` and use the [example Caddyfile](server/Caddyfile) to point local Caddy at the socket path Troutline prints. Keep Caddy bound to `127.0.0.1:80` and open `http://troutline.local` once the name resolves on your machine.

**Upgrading an existing store:** Stop the old board and anything still writing to its store. Make a complete offline backup, including saved Pi conversations and selections, and verify you can restore it. To roll back, stop the new board, keep its store separately, and restore the pre-upgrade backup to a clean directory. Never point an older version at an upgraded store.

</details>
