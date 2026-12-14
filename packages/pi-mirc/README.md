# mPiRC

IRC-style webui for pi rpc and attached tui sessions. UX skins for several of the IRC classics.

**Trusted LAN only.** There is no login or TLS. Anyone who can reach the board can read logs, prompt Pi with your tool permissions, or stop sessions. Don't expose it to the internet or an untrusted network.

## Install and connect

From a local clone of `pi-userland`:

```sh
pi install ./packages/pi-mirc
```

- In Pi, run `/mirc` to start or reuse the board and attach to a channel named after your current folder. Use `/mirc my-session` to pick a name. Each channel accepts one attached terminal.
- Open the URL Pi shows, or `http://127.0.0.1:8787` on the host. `/mirc detach` disconnects your session but leaves the board running.
- On the board, `/new work [prompt]` starts a separate Pi RPC worker in the board's working directory. It needs a configured model and credentials to answer.
- `/stop` aborts a turn, `/kill` closes a channel without deleting logs, and `/theme list` lists the skins.

Seeing a prompt in chat is not proof it reached Pi. If Pi can't verify the attachment, it skips the action and warns in the terminal. The browser gets a notice if reachable. Nothing retries automatically.

## Run the board directly

With Node.js 20+, run `node /path/to/pi-mirc/server/board.mjs` from the project you want workers to use. `Ctrl+C` stops a foreground board. If `/mirc` started it in the background, stop the server process on the host.

| Setting           | Default or purpose                                                     |
| ----------------- | ---------------------------------------------------------------------- |
| `PI_BOARD_PORT`   | `8787`. Use the same port in the server and attaching Pi sessions.     |
| `PI_BOARD_DIR`    | `.pi-irc-board` under the launch directory. Stores logs and sessions.  |
| `PI_BOARD_PI`     | Override the worker executable if the default Pi is missing or a shim. |
| `PI_BOARD_SCRIPT` | Override the extension's bundled server script.                        |

The board listens on localhost and the first non-internal IPv4 address it finds. On hosts with multiple interfaces, the printed LAN URL may point at a VPN or an unreachable interface.
