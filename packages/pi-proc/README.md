# pi-proc

**Burn down the orchestration runtime.**

LLMs don't need orchestration frameworks. Give them a process primitive, let them organize their own work, and get out of the way.

Run Pi. Resume Pi. Wait for Pi. Stop Pi. Fan-out? Review loops? Write a skill. Pi is built on primitives, not bloat. **The workflow belongs to the model, not the runtime.**

**One tool. Three actions. No framework.**

## Install

```sh
pi install npm:@robhowley/pi-proc
```

_Requirement_: `pi` must be configured and on PATH

## Examples

Here are five common orchestration patterns you can pull off with `pi_process` and a few lines of Markdown.

| Workflow                                                          | Flow                                                      | Payoff                                                             |
| ----------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------ |
| [Fan-out / fan-in](examples/proc-fanout/SKILL.md)                 | `Goal → [A ∥ B ∥ C] → Wait → Integrate`                   | Split independent work, then verify the combined result.           |
| [Parallel review](examples/proc-parallel-review/SKILL.md)         | `Implement → [Verify ∥ Review] → Assess`                  | Run checks and an independent review at the same time.             |
| [Review loop](examples/proc-review-loop/SKILL.md)                 | `Implement → Review → Fix ↺ → Approved`                   | Keep worker and reviewer context through bounded fix rounds.       |
| [Background director](examples/proc-background-director/SKILL.md) | `Parent → Director(async) → Workers → Reviewers → Result` | Hand off implementation and review while the parent keeps working. |
| [Speculative race](examples/proc-race/SKILL.md)                   | `[Approach A ∥ B ∥ C] → First passing → Stop others`      | Take the first passing approach and stop unfinished alternatives.  |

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

`run` returns `runId`, `sessionId`, and `status`. `wait` returns `{ runs, timedOut }`; `timedOut` means some runs remain pending.

`stop` reports each run as stopped, already exited, refused, or failed. Refusals and failures include errors. Repeating it is harmless.

On macOS/Linux, it requests graceful shutdown, then forcibly stops the original process group if needed. Separately detached descendants are unaffected. It refuses to signal when process identity cannot be verified.

A `wait` timeout or cancellation never stops children. Use `stop` for that. Only async runs notify the originating session.

During parent tool work, terminal `wait`/`stop` results suppress pending completion notices before final settlement. Idle completions still wake the parent, including after interrupted turns. This reduces redundant turns, not exactly-once delivery: a notice queued during parent preparation, before its agent loop starts, cannot be retracted.

Resume with `sessionId`, keeping `cwd` and session-storage flags unchanged. Parallel runs do not isolate files.

`args` tokens are forwarded unchanged, in order. Use separate option/value tokens for built-ins, for example `['--model', 'provider/model']`, not `['--model=provider/model']`. Extension assignments such as `--custom=@note` are not rewritten. Pi's native `--` ends option parsing. Print mode and session selection belong to `pi_process`; use `sessionId` to resume.

## Agent files are just configuration

Yes, `agent: "reviewer"` works and loads `<cwd>/.pi/agents/reviewer.md`, falling back to `<agentDir>/agents/reviewer.md` only if absent. An agent is just named Pi process configuration. Nothing more.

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

- Everything is saved, nothing is pruned. Recover any run at `<agentDir>/pi-proc/runs/<runId>/`
- `<agentDir>` is Pi's config directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`). Children inherit the profile. Old runs stay where they are, with no migration or cross-profile lookup.
- Override run storage only with `PI_PROC_HOME`; agent lookup still uses `<agentDir>`. Choose another executable with `PI_PROC_BIN`.
- Results include the last 24 KiB of stdout, 4 KiB of stderr, and failure diagnostics. `logPath` points to full stdout; stderr is alongside it.
- At most 64 active runs per state root.
- You cannot resume a session while its previous process group is still running.
- Parent-exit cleanup is best-effort SIGTERM. SIGKILL, ignored SIGTERM, or separately detached descendants can leave children running.

## License

MIT.
