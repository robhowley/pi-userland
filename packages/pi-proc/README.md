# pi-proc

Run, resume, and wait for Pi processes through one tool, `pi_process`. Workflow decisions belong in prompts and skills, not an orchestration runtime.

## Install

```sh
pi install npm:@robhowley/pi-proc # once published
```

Requires Node.js 22.19+, Pi 0.84.4+, and a POSIX system (macOS or Linux). The `pi` executable must be on `PATH` and configured with the credentials the child needs. Children inherit the caller's environment and use Pi's normal configuration.

For local development, from the repository root:

```sh
pi -e ./packages/pi-proc/extensions/proc/index.ts
```

## API

```ts
type PiProcessInput =
  | {
      action: 'run';
      prompt: string;
      mode?: 'sync' | 'async' | 'detached'; // default: sync
      sessionId?: string; // resume a Pi conversation by ID or file path
      cwd?: string; // relative to the caller's working directory
      model?: string; // accepts provider/model:thinking
      agent?: string; // optional named configuration
      args?: string[]; // native Pi CLI flags
    }
  | {
      action: 'wait';
      runIds: string[];
      timeoutMs?: number; // 0 = poll; omit = wait indefinitely
    };
```

| Mode       | Behavior                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------- |
| `sync`     | Wait for the result in the current tool call.                                               |
| `async`    | Return immediately; stop the child process group when the parent Pi process exits normally. |
| `detached` | Return immediately; leave the child running after the parent exits.                         |

`run` returns `runId`, `sessionId`, and `status`. Async and detached launches also return `mode`. Completed runs include `exitCode`, `result` (stdout tail), and `logPath`; failed runs also include `error`.

`wait` returns `{ runs, timedOut }`. A timeout or cancellation stops waiting, not the child. `timedOut` is true when any requested run is still pending. A sync call cancelled while waiting can therefore return a running status; use its `runId` to wait again.

```json
{ "action": "run", "prompt": "Review the diff without changing files", "mode": "async" }
```

Pass the returned `runId` to `wait`. Pass the returned `sessionId` to a later `run` to continue the conversation. Reuse the same `cwd` and any session-storage CLI settings when resuming. Call `run` multiple times for parallel work; pi-proc does not create worktrees or isolate file writes.

Pi's print, mode, and session-selection flags are managed by pi-proc and rejected in `args`. Long `--key=value` arguments are normalized to `--key value`. Prompts are sent through stdin, so leading `@` or `--` remains literal text.

## Named agents

`agent: "reviewer"` loads `<cwd>/.pi/agents/reviewer.md`, falling back to `~/.pi/agent/agents/reviewer.md` only when the project file is absent. Missing or invalid files, symlinked files, and unsafe names are errors. Only select agents from projects you trust.

```md
---
model: provider/model
tools: [read, grep, find]
thinking: high
---

Review the implementation. Report concrete defects.
```

Frontmatter sets defaults; the body is appended to the system prompt. Explicit `model` or native arguments override the corresponding defaults. Do not supply both `model` and `--model`. Explicit tool-selection flags replace the file's tool list; explicit system-prompt flags replace its instructions. A thinking suffix on an explicit model overrides the file's thinking default.

## State and limits

- State, prompts, instructions, and full stdout/stderr logs remain under `~/.pi/agent/pi-proc/runs/<runId>/`; they are not automatically pruned.
- `PI_PROC_HOME` overrides the state root. `PI_PROC_BIN` overrides the executable, not its arguments.
- Each completed result includes up to 24 KiB of stdout; failure diagnostics include up to 4 KiB of stderr. `logPath` points to the full stdout log; stderr is beside it.
- Admission is serialized across processes using a short SQLite lock. At most 64 runs can be active per state root; a session cannot be launched twice under the same lock identity.
- Session lock identity uses the working directory plus session ID, or an absolute session-file path. Do not address the same session through different IDs, path aliases, or storage settings concurrently.
- Parent-exit cleanup sends SIGTERM to ordinary child process groups. It cannot run after SIGKILL, and children that ignore SIGTERM or detach their own process groups may survive.
- The footer counts async/detached runs launched in the current session. It is not a persisted job-history view.

## Development

```sh
pnpm --filter @robhowley/pi-proc test
pnpm --filter @robhowley/pi-proc typecheck
pnpm --filter @robhowley/pi-proc lint
pnpm --filter @robhowley/pi-proc format:check
```

Part of [pi-userland](https://github.com/robhowley/pi-userland). MIT.
