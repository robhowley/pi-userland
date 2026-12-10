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

## Async in action

Give Pi this prompt:

> Use `pi_process` to launch two async workers. Have one summarize pi-proc’s README in one sentence and the other find the command to run its tests. Don't wait for either.

<details>
<summary>See what happens next</summary>

<img src="https://raw.githubusercontent.com/robhowley/pi-userland/main/packages/pi-proc/img/async-workers.png" alt="Pi launches two async workers, answers a question before either finishes, and receives each completion separately" width="800">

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

## Code Mode results and migration

`await tools.pi_process(...)` now returns an object in Code Mode. Replace `JSON.parse(await tools.pi_process(...))` with the bare `await` call:

```js
const { runId } = await tools.pi_process({
  action: 'run', mode: 'async', prompt: 'Review this diff',
});
const { runs } = await tools.pi_process({ action: 'wait', runIds: [runId] });
return runs[0].result;
```

To stop the worker instead of waiting, call `tools.pi_process({ action: 'stop', runIds: [runId] })`.

This applies to all supported Pi versions, including the minimum **1.2.0**, whose native Code Mode already uses `outputSchema` and `structuredContent`. It was also verified on Pi 1.8.0. Older supported Pi does not need a string-parsing fallback. Scripts shared with older **pi-proc releases** that returned strings can temporarily normalize at the call boundary:

```js
const response = await tools.pi_process({ action: 'wait', runIds });
const waited = typeof response === 'string' ? JSON.parse(response) : response;
```

`wait` returns `{ runs, timedOut }` (no `action`), and `stop` returns `{ action: 'stop', runs }`. Worker stdout in `result` remains free-form text. A terminal worker's `exitCode` is normally a number or `null`, and its failure `error` is normally a string. The schema allows other JSON values in those fields because legacy records may contain them. Diagnostics for a refused or failed stop are always strings.

Check worker `status` and stop `outcome`; a failed worker or refused stop is still a normal tool payload. Wrapper errors, such as missing `runIds`, remain text-only errors and reject in Code Mode.

Direct tool calls and the TUI keep the same JSON text, details, rendering, and progress updates. The same final payload is additionally available as `structuredContent`. No flag enables this behavior.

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

- Everything is saved, nothing is pruned. Recover any run at `<agentDir>/pi-proc/runs/<runId>/`
- `<agentDir>` is Pi's config directory (`PI_CODING_AGENT_DIR`, default `~/.pi/agent`). Children inherit the profile. Old runs stay where they are, with no migration or cross-profile lookup.
- Override run storage only with `PI_PROC_HOME`; agent lookup still uses `<agentDir>`. Choose another executable with `PI_PROC_BIN`.
- Results include the last 24 KiB of stdout, 4 KiB of stderr, and failure diagnostics. `logPath` points to full stdout; stderr is alongside it.
- At most 64 active runs per state root.
- You cannot resume a session while its previous process group is still running.
- Parent-exit cleanup is best-effort SIGTERM. SIGKILL, ignored SIGTERM, or separately detached descendants can leave children running.

## License

MIT.
