# pi-proc

**Burn down the orchestration runtime.**

LLMs don't need orchestration frameworks. Give them a process primitive, let them organize their own work, and get out of the way.

Run Pi. Resume Pi. Wait for Pi. Stop Pi. Fan-out? Review loops? Write a skill. Pi is built on primitives, not bloat. **The workflow belongs to the model, not the runtime.**

**One tool. Three actions. No framework.**

## Install

```sh
pi install npm:@robhowley/pi-proc
```

_Requirements_: `pi` must be configured and on PATH. Use Node.js 22.22.3 or newer on the 22.x line, or 24.15.0 or newer. Official Node.js binaries at those minimum versions include SQLite 3.51.3. Other builds must also include SQLite 3.51.3 or later.

## Async in action

Give Pi this prompt:

> Use `pi_process` to launch two async workers. Have one summarize pi-proc’s README in one sentence and the other find the command to run its tests. Don't wait for either.

<details>
<summary>See what happens next</summary>

<img src="https://raw.githubusercontent.com/robhowley/pi-userland/main/packages/pi-proc/img/async-workers.png" alt="Pi launches two async workers, answers a question before either finishes, and receives each completion separately" width="800">

</details>

Run `/proc ls` to see launches from this conversation and their tracked descendants, including finished runs and detached workers. Run `/proc ps` to see only verified running runs and their ancestors. Expand any async launch card with Ctrl+O to see the `/proc ls` hint.

The read-only panel refreshes while open. Scroll with ↑/↓ or PgUp/PgDn and press Esc to close. After restarting Pi, reopen the same conversation with the same pi-proc storage to see its runs again. New or forked conversations do not inherit the list.

`Partial results` means discovery or tracking is incomplete. `Unknown` means the status of a listed run could not be confirmed. If the ledger cannot be read, the panel shows the error instead.

## Examples

Here are five common orchestration patterns you can pull off with `pi_process` and a few lines of Markdown.

| Workflow                                                                                                                              | Flow                                                      | Payoff                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------ |
| [Fan-out / fan-in](https://github.com/robhowley/pi-userland/blob/main/packages/pi-proc/examples/proc-fanout/SKILL.md)                 | `Goal → [A ∥ B ∥ C] → Wait → Integrate`                   | Split independent work, then verify the combined result.           |
| [Parallel review](https://github.com/robhowley/pi-userland/blob/main/packages/pi-proc/examples/proc-parallel-review/SKILL.md)         | `Implement → [Verify ∥ Review] → Assess`                  | Run checks and an independent review at the same time.             |
| [Review loop](https://github.com/robhowley/pi-userland/blob/main/packages/pi-proc/examples/proc-review-loop/SKILL.md)                 | `Implement → Review → Fix ↺ → Approved`                   | Keep worker and reviewer context through bounded fix rounds.       |
| [Background director](https://github.com/robhowley/pi-userland/blob/main/packages/pi-proc/examples/proc-background-director/SKILL.md) | `Parent → Director(async) → Workers → Reviewers → Result` | Hand off implementation and review while the parent keeps working. |
| [Speculative race](https://github.com/robhowley/pi-userland/blob/main/packages/pi-proc/examples/proc-race/SKILL.md)                   | `[Approach A ∥ B ∥ C] → First passing → Stop others`      | Take the first passing approach and stop unfinished alternatives.  |

The orchestration belongs to the agent. `pi-proc` just runs processes.

<details>
<summary>Try them out</summary>

These examples live in the repo and aren't installed with `pi-proc`. To try one, run this from your project, replacing `/path/to/pi-userland` with your repo checkout:

```sh
mkdir -p .agents/skills
cp -R /path/to/pi-userland/packages/pi-proc/examples/proc-fanout .agents/skills/
```

Then run `/reload` in Pi, followed by `/skill:proc-fanout <goal>`.

</details>

## API

One tool, `pi_process`:

```ts
type PiProcessInput =
  | {
      action: 'run';
      prompt: string;
      mode?: 'sync' | 'async' | 'detached'; // default: sync
      sessionId?: string; // resume by ID or file path
      cwd?: string; // relative to the caller
      model?: string; // provider/model:thinking
      agent?: string; // named configuration
      args?: string[]; // native Pi CLI flags
    }
  | {
      action: 'wait';
      runIds: string[];
      timeoutMs?: number; // 0 = poll; omit = wait indefinitely
    }
  | {
      action: 'stop';
      runIds: string[]; // nonempty; duplicates are attempted once
    };
```

| Mode       | Behavior                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------- |
| `sync`     | Blocking. Wait for the result.                                                               |
| `async`    | Nonblocking. Return immediately; notify on completion; stop the child on normal parent exit. |
| `detached` | Fire and forget. Return immediately; survive parent exit.                                    |

Press Ctrl+O during a `wait` to see which workers are still running and open their logs.

<img src="https://raw.githubusercontent.com/robhowley/pi-userland/main/packages/pi-proc/img/live-wait-card.png" alt="Expanded wait card with one running worker and one completed worker, elapsed times, and links to each prompt and log" width="800">

- **Wait or keep going.** Ask Pi to wait for the results or to keep going and tell you when they’re ready.
- **Stop or resume a worker.** Ask Pi to stop it or resume it with more work once it finishes. Canceling a wait does not stop the worker.
- **Close Pi.** If a worker needs to outlive the session, ask Pi to run it detached. It won’t send a completion notice back.

## Agent files are just configuration

Want a different model, a named agent, or a specific working directory for a worker? Just ask Pi.

- “Run a worker with `provider/model` to summarize this diff.”
- “Use the `reviewer` agent to check this diff, but run it with `provider/other-model` and high thinking.”

You don’t need an agent file to pick a model. If you name an agent, `pi-proc` loads `<cwd>/.pi/agents/reviewer.md` for `reviewer`, falling back to `<agentDir>/agents/reviewer.md` only if the project file is absent.

```md
---
model: provider/model
tools: [read, grep, find]
thinking: high
---

Review the implementation. Report concrete defects.
```

Frontmatter sets defaults; the body appends system instructions. Explicit parameters and CLI arguments override frontmatter defaults.

## Storage and upgrades

No storage changes are needed when upgrading. Keep the same `PI_PROC_HOME` (or leave it unset). The first run creates the SQLite store in a new `ledger/` directory under that root. The old top-level `runs/`, `locks/`, and `admission.sqlite` are ignored and left untouched. Old run IDs and history are not imported. The tool's input and output schemas are unchanged.

Old and new clients can launch fresh Pi sessions side by side, but they cannot coordinate resuming the same live Pi session. Wait for that session's old worker to finish before resuming it with the new version.

## Under the hood

- The SQLite store is `<agentDir>/pi-proc/ledger/` by default, or `$PI_PROC_HOME/ledger/` if set. `<agentDir>` is Pi's config directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`). Children inherit the profile; `PI_PROC_HOME` does not affect agent lookup.
- Inside `ledger/`, `ledger.sqlite` stores run state, ancestry, and session ownership. Panels do not update rows or run artifacts, but SQLite can create or update `ledger.sqlite-wal` and `ledger.sqlite-shm` during a read. Prompts and logs stay in `runs/<runId>/`, along with the `start`, `exit`, and `tracking-ready` acknowledgment files. pi-proc does not prune runs.
- Choose another executable with `PI_PROC_BIN`. A custom launcher must `exec` Pi in the same profile and run store to preserve ancestry. A launcher that forks and waits still runs Pi, but its descendants are not linked to the launch and `/proc ls` shows `Partial results`.
- Results include the last 24 KiB of stdout, 4 KiB of stderr, and failure diagnostics. `logPath` points to full stdout; stderr is alongside it.
- At most 64 active runs per state root.
- You cannot resume a session while its previous process group is still running.
- Parent-exit cleanup is best-effort SIGTERM. SIGKILL, ignored SIGTERM, or separately detached descendants can leave children running.

## License

MIT.
