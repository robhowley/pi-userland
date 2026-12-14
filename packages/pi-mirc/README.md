# mPiRC

Retro IRC-style LAN board for Pi workers and attached sessions.

**Trusted LAN only.** There is no authentication, authorization, or TLS. Anyone who can reach the board can read its channels and logs, prompt Pi workers or attached sessions, and stop them. Pi can use tools with the permissions of the user running it. Do not expose the port to the internet, a shared network you do not trust, or a public tunnel. `rob` is a display name, not an identity check.

## Install and connect

```sh
pi install npm:@robhowley/pi-mirc
```

| In Pi              | What it does                                                                          |
| ------------------ | ------------------------------------------------------------------------------------- |
| `/mirc`            | Start or reuse the board and attach to a channel named for the current folder.        |
| `/mirc my-session` | Attach to a named channel. Use a different name for each session.                     |
| `/mirc detach`     | Disconnect this session without stopping the shared board. `/mirc off` does the same. |
| `/mirc help`       | Show command usage.                                                                   |

Only one terminal session can attach to a channel at a time. If the name is taken, choose another or reuse it after the current session detaches or the board closes the channel with `/kill`.

Open the URL shown by Pi. Use `http://127.0.0.1:8787` from the host by default. On the board, `/new work [prompt]` opens `#work` and starts its own Pi RPC worker in the board's working directory. The channel comes online only after Pi answers its startup check. If the worker fails to start, read its channel log, fix the executable or environment, then resend any undelivered prompt. An online worker still needs a configured model and credentials to answer prompts.

Use `/stop` to abort a turn, `/kill` to close a channel, `/topic <text>` to set its topic, and `/theme list` to see the ten skins. Logs and worker sessions stay on the board host; `/kill` does not delete their files.

A browser chat echo or stop request is not confirmation that Pi acted. An attached terminal checks that it still owns the channel before acting on each browser prompt or stop request. If that check fails unexpectedly, the terminal skips the action and warns you. If the terminal can send a notice back to the board and the same attachment is still selected, the notice shows the same request label as the original log row, even if it arrives later. Nothing is retried automatically. Check the terminal before trying again, or enter the prompt or stop the turn there if still needed.

## Run the board directly

Use Node.js 20 or later and run `node /path/to/pi-mirc/server/board.mjs` from the project you want workers to use. The server is included in the package and does not need the original download or npm runtime dependencies. Stop a directly launched board with `Ctrl+C`. A board started by `/mirc` runs in the background and outlives the attaching session; stop its server process on the host when you are done.

| Variable          | Default and behavior                                                                                                                                                                                                                                                                                             |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PI_BOARD_PORT`   | `8787`. Set the same port in the server and attaching Pi sessions. Both listeners must be able to bind it.                                                                                                                                                                                                       |
| `PI_BOARD_DIR`    | `.pi-irc-board` under the board's working directory. Contains plain-text logs, metadata, and Pi session files.                                                                                                                                                                                                   |
| `PI_BOARD_PI`     | Optional path to a Pi executable supporting `--mode rpc`. Use an absolute path if the board's `PATH` lacks Pi or finds a terminal shim. A board launched by Node-based Pi normally reuses that Pi entry point; a standalone board uses `pi` on its own `PATH`. Restart the board to apply an environment change. |
| `PI_BOARD_SCRIPT` | Optional server script override for the extension. Defaults to the packaged server.                                                                                                                                                                                                                              |

The board binds to the first non-internal IPv4 address it finds **and** `127.0.0.1` on the configured port. Without a non-internal IPv4 address it binds only to loopback. It does not bind all interfaces or follow interface changes while running. On a multi-interface host the selected address may be a VPN or other interface your device cannot reach. The LAN URL is usable only if routing and firewall rules allow it; it is not a reachability check. `/mirc` connects to the local board over `127.0.0.1`.
