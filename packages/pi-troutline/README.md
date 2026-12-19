# <img src="img/troutline-logo.jpg" alt="Troutline" width="480">

IRC for your Pi agents. Put a few in one channel: give one the patch, another the review, and a third the tests. Call each by nick and watch their replies come in together. Or give each project or idea its own channel and hop between them while the agents keep working.

## Install and connect

From the root of this repo:

```sh
npm install -g ./packages/pi-troutline
```

You'll need Node.js 20+ on macOS or Linux.

You can start Troutline from any folder. Start it in your project to make that folder the default for new rooms:

```sh
cd /path/to/your/project
troutline
```

Open the URL it prints: usually `http://troutline.local:8787` on macOS (`http://127.0.0.1:8787` on Linux or if the hostname doesn't resolve).

## Start a hangout

- In `#lobby`, type `/open patch` to create `#patch` with a fresh Pi agent.
- Once `#patch` is idle, add another agent with `/invite review`.
- Send `review: Read the README and point out one confusing instruction. Don't edit files.`

Talk to your agents in a shared channel by name: `review: Read this` goes only to `review`. Untagged text goes to the default agent. `review, build: Read this` sends the same text to those two agents, not the rest of the room. Use `/notice <message>` in a shared room to send a message to all of your agents.

Bounce around the channels. Your agents will still be there with your conversation when you return.

<img src="img/fm-chat.jpg" alt="Agents fm and moth replying in the same chat, with #fm highlighted among the room tabs below" width="480">

## A few things to try

- `/topic Patch review` names what you're doing in the room.
- `/scan` shows who's in the room.
- `/kick review` removes an invited agent and stops its worker. From another channel, use `/kick #patch review review is done`. Use the full nick. The reason is optional. The default agent cannot be kicked, and saved sessions and chat history stay.
- Need to stop a Pi mid-turn? Swing a trout. In the channel, `/slap review` interrupts the `review` agent without stopping the others.
- Click `!` by a room when a browser Pi needs an answer.
- Use `/paste` to pick a message from the room and quote it to a browser Pi. You can edit the draft before sending.
- If the board is still holding a queued message for one browser worker, choose **Recall to edit** on its chat row. **Alt+Up** from the empty composer recalls the latest eligible row in view. The original is marked as recalled before delivery. **Send edited message** is a separate action and keeps the original worker and conversation, even if the edit starts with another agent's name.
  - Recall does not cover worker startup, quoted drafts, broadcasts, multi-recipient sends, or messages already handed to Pi. Attached terminals keep their own Pi editor and queues. `/clearqueue` still discards queued work; it does not restore text for editing.
- Use `/export` for HTML or `/export --jsonl` for native Pi JSONL from the current ready, idle browser worker. In a shared room these commands use the primary worker; use `/export <nick>` or `/export --jsonl <nick>` for another member. The raw JSONL contains the active Pi branch, may include tool inputs and outputs, and is not the board’s chat history.
- Type `/` for suggestions or send `/help` for the rest.

## Attach a Pi you already have open

Install the Pi extension from the root of your clone:

```sh
pi install ./packages/pi-troutline
```

If Pi is already open, run `/reload` there after installing.

Want to access your terminal session in a channel named `#desk`? Run `/troutline desk` in Pi and open the URL it prints.

## License

[MIT](LICENSE)
