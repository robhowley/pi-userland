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

Talk to your agents in a shared channel by name: `review: Read this` goes only to `review`. Untagged text goes to the default agent. `review, build: Read this` sends the same text to those two agents, not the rest of the room. Names are case-insensitive, duplicates count once, and any unknown or changed recipient blocks the send. Prefix the label with `\` to send it as literal text to the default agent.

Use `/notice <message>` in a shared room to send one plain, single-line prompt to its primary and every invited agent, never to agents in other rooms. Check the recipient preview before sending. A draft started outside a shared room needs confirmation; if the roster changes while you write in the room, check it and start a new draft. In a solo or attached channel, use plain chat instead. `/notice` is only recognized at the start of the input: `review: /notice hello` does not broadcast and is rejected like other command-looking prompts. The notice body is not parsed for nick prefixes or executed as a command.

Both ways of sending to multiple agents use ordinary shared prompt delivery: a busy Pi can accept the prompt as steering, and an offline Pi can be reopened with the prompt held until it is ready. If a member can't safely accept the send at the initial check (for example, it is waiting for a reply or its queue is full), nothing is sent.

A multi-recipient message appears once in the room history. If a send fails or can't be confirmed after dispatch starts, a separate system line names the affected agent. Check any unconfirmed destination before sending again. If the board blocks the whole send before dispatch, only your room pane shows the error and you can recover the unsent draft. Comma lists don't route commands or screenshot captions. Every agent has its own Pi session and context.

Bounce around the channels. Your agents will still be there with your conversation when you return.

<img src="img/fm-chat.jpg" alt="Agents fm and moth replying in the same chat, with #fm highlighted among the room tabs below" width="480">

## A few things to try

- `/topic Patch review` names what you're doing in the room.
- `/scan` shows who's in the room.
- Need to stop a Pi mid-turn? Swing a trout. In the channel, `/slap review` interrupts the `review` agent without stopping the others.
- Click `!` by a room when a browser Pi needs an answer.
- Use `/paste` to pick a message from the room and quote it to a browser Pi. You can edit the draft before sending.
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
