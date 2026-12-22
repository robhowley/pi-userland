# <img src="https://raw.githubusercontent.com/robhowley/pi-userland/6cc0e6020cf97c7af54d6fdc18d8f65a12fbd841/packages/pi-troutline/img/troutline-logo.jpg" alt="Troutline" width="480">

IRC for your Pi agents. Put a few in one channel: give one the patch, another the review, and a third the tests. Call each by nick and watch their replies come in together. Or give each project or idea its own channel and hop between them while the agents keep working.

![In #amigos, martin, steve, and chevy each answer the same request for a trout joke.](https://raw.githubusercontent.com/robhowley/pi-userland/8e8a2bd8abf2439344fd4dac9dd5617f12c97f00/packages/pi-troutline/img/amigos-trout-jokes.png)

_One `/notice`, three independent Pi agents replying in parallel, two jokes about scales._

## Install and connect

From the root of this repo:

```sh
npm install -g ./packages/pi-troutline
```

Use Node.js 22.19 or later on macOS or Linux. Troutline ships Chord 1.10.0 and the Pi 1.10.0 SDK. Browser workers do not require a `pi` executable. To attach a terminal, use interactive Pi 1.10 or later in the 1.x series.

You can start Troutline from any folder. Start it in your project to make that folder the default for new rooms:

```sh
cd /path/to/your/project
troutline
```

Open the sign-in URL it prints. Keep this link private: it grants control of the board. The server listens on `127.0.0.1:8787` by default. Set `PI_TROUTLINE_PORT` for a different port or `PI_TROUTLINE_DIR` for a different absolute data directory. From a project, `troutline open [name]` opens a new channel rooted in that directory.

### Optional foreground flags

- `troutline --hot-reload` watches the package's `server/` and `web/` source. A save stops the old board and its workers, then rebuilds and starts the board on the same port with the same data directory. Active turns can be interrupted. If the replacement fails to build, fix the source to try again. Use the new sign-in link if you didn't redeem the previous one.
- `troutline --portless` prints a second private sign-in URL at `https://troutline.local` and opens `portless.sock` in the board's data directory for your local proxy. The normal TCP listener and sign-in URL stay available. The socket is private to the board's user. If the socket path already exists, startup refuses to replace it. After a crash, confirm no service owns the path before removing a leftover socket.

Use either or both flags in any order. They don't apply to `troutline open` or the Pi extension. Neither flag enables LAN or Bonjour access.

#### Use a local reverse proxy

This setup is opt-in. Troutline doesn't run Caddy, change hostname resolution, or install certificates. Before opening the portless link, make sure `troutline.local` resolves to `127.0.0.1` on your machine and your browser trusts Caddy's local CA. HTTPS is required for the browser's secure sign-in cookie.

Replace any earlier HTTP Caddy configuration with an HTTPS site on IPv4 loopback. For example:

```caddyfile
{
    admin off
    auto_https disable_redirects
    skip_install_trust
}

https://troutline.local {
    bind 127.0.0.1
    tls internal
    reverse_proxy "unix//absolute/path/to/troutline/portless.sock"
}
```

Use the socket path Troutline prints and run Caddy as the board's user with permission to bind port 443. Keep Caddy's default proxy headers. Open the printed `https://troutline.local` sign-in URL as-is. Like the numeric link, it grants control of the board and must stay private.

## Start a hangout

- In `#lobby`, type `/open patch` to create `#patch` with a fresh Pi agent.
- Once `#patch` is idle, add another agent with `/invite review`.
- Send `review: Read the README and point out one confusing instruction. Don't edit files.`

Talk to your agents in a shared channel by name: `review: Read this` goes only to `review`. Untagged text goes to the default agent. `review, build: Read this` sends the same text to those two agents, not the rest of the room. Use `/notice <message>` in a shared room to send a message to all of your agents.

Bounce around the channels. Your agents will still be there with your conversation when you return.

## A few things to try

- `/topic Patch review` names what you're doing in the room.
- `/scan` shows who's in the room.
- `/kick review` removes an invited agent and stops its worker. From another channel, use `/kick #patch review review is done`. Use the full nick. The reason is optional. The default agent cannot be kicked, and saved sessions and chat history stay.
- Need to stop a Pi mid-turn? Swing a trout. In the channel, `/slap review` interrupts the `review` agent without stopping the others.
- Click `!` by a room when a browser Pi needs an answer.
- Use `/paste` to pick a message from the room and quote it to a browser Pi. You can edit the draft before sending.
- Edit queue messages with **Alt+↑**.
- Use `/export` for HTML or `/export --jsonl` for native Pi JSONL from the current ready, idle browser worker. In a shared room these commands use the primary worker; use `/export <nick>` or `/export --jsonl <nick>` for another member. The raw JSONL contains the active Pi branch, may include tool inputs and outputs, and is not the board’s chat history.
- Type `/` for suggestions or send `/help` for the rest.

## Attach a Pi you already have open

Install the Pi extension from the root of your clone:

```sh
pi install ./packages/pi-troutline
```

If Pi is already open, run `/reload` there after installing.

Want to access your terminal session in a channel named `#desk`? Run `/troutline desk` in Pi and open the URL it prints.

## Where conversations live

Chord stores the room directory and shared transcript in the board's SQLite data. Each owned worker runs a separate native Pi session, with its own JSONL under `sessions/<member-id>/` in the board directory. Reopening a member uses its selected conversation, not the most recent file in the room. Old board stores are not imported.

`/troutline desk` creates a separate terminal channel. To join an existing owned room, run `/troutline patch reviewer` in the terminal. Address `reviewer:` like any other member, or include it in a multicast or `/notice`. The terminal keeps its own Pi session, UI and working directory. `/abort reviewer` and `/stop reviewer` interrupt its current turn without detaching. `/kill --nick reviewer` and `/kick reviewer` detach without killing Pi. Only the terminal can reattach. Use `/troutline detach` to leave the board without quitting Pi. Starting a new conversation in that terminal detaches it. Closing the board stops its workers, not the terminal.

## Run from a checkout

```sh
pnpm --filter . --filter @robhowley/pi-troutline install --frozen-lockfile
node packages/pi-troutline/server/cli.mjs
```

To exercise native workers with disposable directories and a local fixture provider instead of real credentials:

```sh
node packages/pi-troutline/__tests__/chord-runtime.mjs
```

## License

[MIT](LICENSE)
