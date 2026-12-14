# pi-proc

**Burn down the orchestration runtime.**

LLMs don't need orchestration frameworks. Give them async control over Pi sessions, let them organize their own work, and get out of the way.

Run Pi. Resume Pi. Wait for Pi. Stop Pi. Fan-out? Review loops? Write a skill. Pi is built on primitives, not bloat. **The workflow belongs to the model, not the runtime.**

**One tool. Three actions. No framework.**

## Install

```sh
pi install npm:@robhowley/pi-proc
```

_Requirements_: `pi` must be configured and on PATH. Node.js >= 22.22.3 for 22.x or >= 24.15.0. SQLite >= 3.51.3.

## Async in action

Give Pi this prompt:

> Use `pi_process` to launch two async workers. Have one summarize pi-proc’s README in one sentence and the other find the command to run its tests. Don't wait for either.

<details>
<summary>See what happens next</summary>

<img src="https://raw.githubusercontent.com/robhowley/pi-userland/main/packages/pi-proc/img/async-workers.png" alt="Pi launches two async workers, answers a question before either finishes, and receives each completion separately" width="800">

</details>

Run `/proc ls` to see launches from this conversation and their tracked descendants, including finished runs and detached workers. Run `/proc ps` to see only verified running runs and their ancestors. To stop a running worker in either view, select it and press `k`.

<details>
<summary>See the process ledger</summary>

![Process ledger showing agent names, nested runs, durations, and links to prompts and logs](https://raw.githubusercontent.com/robhowley/pi-userland/a8e88f0f46ed9593c3fa03729ffd1756b4a72552/packages/pi-proc/img/proc-ls.png)

</details>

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
type RunInput = {
  action: 'run';
  prompt: string;
  sessionId?: string; // resume by ID or file path
  forkFrom?: string; // fork by path or full/partial ID, instead of sessionId
  cwd?: string; // relative to the caller
  model?: string; // provider/model:thinking
  agent?: string; // named configuration
  args?: string[]; // native Pi CLI flags
};

type PiProcessInput =
  | (RunInput & { mode?: 'sync' | 'async'; timeoutMs?: number }) // default: sync
  | (RunInput & { mode: 'detached'; timeoutMs?: never })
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

- **Set a run deadline.** For sync and async runs, `timeoutMs` is an integer from 1 to 2,147,483,647 ms, measured from wrapper release. If the run is still active at expiry, Pi records the timeout before attempting the same verified group cleanup as `stop`: TERM, then KILL if needed after one second. A recorded timeout means the deadline was reached, not that a signal was sent. After confirmed group exit the run reports failure even if its observed exit code is zero. Until then, `run` (sync) and `wait` can report a pending run with a diagnostic.
- **Deadline limits.** If the ledger is unavailable at expiry and Pi cannot record the timeout, it does not send a deadline signal. The worker may keep running, and a later `wait` may report normal completion. There is no durable retry or timeout schedule. Async observation after wrapper exit lasts only while the launching session and process are active.
- **Wait or keep going.** A `wait` timeout only limits how long that call waits; `0` polls. Canceling a wait or an already launched sync call does not stop the worker or remove its run deadline.
- **Stop or resume a worker.** Ask Pi to stop it or resume it with more work once it finishes.
- **Close Pi.** If a worker needs to outlive the session, ask Pi to run it detached. It won’t send a completion notice back.

### Fork a session

```js
const fork = await pi_process({
  action: 'run',
  forkFrom: sourceSessionId,
  prompt: 'Explore an alternative implementation',
  mode: 'async',
});
```

Use `forkFrom` instead of `sessionId`. Pi looks up full or partial IDs in the worker's session storage and resolves relative session file paths from the worker's `cwd`. The fork gets a new `sessionId`. After successful completion, pass that ID as `sessionId` on a later run with the same `cwd` and session storage.

A launch result does not confirm the fork succeeded. Check completion or `wait` on `fork.runId` for Pi's error if the source is missing or invalid. The source is not locked, so there is no snapshot guarantee if another process writes to it during the fork.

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

## Under the hood

- The SQLite store is `<agentDir>/pi-proc/ledger/` by default, or `$PI_PROC_HOME/ledger/` if set. `<agentDir>` is Pi's config directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`). Children inherit the profile; `PI_PROC_HOME` does not affect agent lookup.
- `ledger.sqlite` tracks run status, parent runs, and which sessions are in use. Pi upgrades an existing ledger at session startup and creates a missing store only on the first launch. Prompts and logs stay in `runs/<runId>/`. pi-proc doesn't delete old runs.
- Choose another executable with `PI_PROC_BIN`. A custom launcher must `exec` Pi in the same profile and run store to preserve ancestry. A launcher that forks and waits still runs Pi, but its descendants are not linked to the launch and `/proc ls` marks that launch with `!`.
- Results include the last 24 KiB of stdout, 4 KiB of stderr, and failure diagnostics. `logPath` points to full stdout; stderr is alongside it.
- At most 64 active runs per state root.
- You cannot resume a session while its previous process group is still running.
- Parent-exit cleanup is best-effort SIGTERM. SIGKILL, ignored SIGTERM, or separately detached descendants can leave children running.

## License

MIT.
