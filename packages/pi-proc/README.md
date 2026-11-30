# pi-proc

**Burn down the orchestration runtime.**

LLMs don't need orchestration frameworks. Give them a process primitive, let them organize their own work, and get out of the way.

Run Pi. Resume Pi. Wait for Pi. Fan-out? Review loops? Write a skill. Pi is built on primitives, not bloat. **The workflow belongs to the model, not the runtime.**

**One tool. Two actions. No framework.**

## Install

```sh
pi install npm:@robhowley/pi-proc
```

_Requirement_: `pi` must be configured and on PATH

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
    };
```

| Mode       | Behavior                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------- |
| `sync`     | Blocking. Wait for the result.                                                               |
| `async`    | Nonblocking. Return immediately; notify on completion; stop the child on normal parent exit. |
| `detached` | Fire and forget. Return immediately; survive parent exit.                                    |

`run` returns `runId`, `sessionId`, and `status`. Completed runs add `exitCode`, `result`, and `logPath`; failures add `error`.

Async completions send the originating session a follow-up with `runId`, status, a short summary, and `logPath`. An idle parent resumes; a busy parent receives it after its current turn. Nearby completions share one message. A terminal result returned by `wait` suppresses its notification; session shutdown discards pending notifications. Sync and detached runs never notify.

`wait` returns `{ runs, timedOut }`; `timedOut` means some runs remain pending. Timeout or cancellation stops waiting, **never the child**. A cancelled sync wait can return a running status; wait again with its `runId`.

Resume with `sessionId`, keeping `cwd` and session-storage flags unchanged. Multiple runs allow parallel work, not file isolation.

Print, mode, and session-selection flags are managed by pi-proc; don't pass them in `args`.

## Tool display

Calls show the action, mode, supplied agent (or explicit model), and a short prompt. Wait calls show the run count and poll or timeout setting.

Results show completion with a short output excerpt, launch snapshots for async/detached runs, or separate completed/failed/running counts for waits. Launch rows do not track later changes; completion follow-ups and the footer remain separate. An interrupted sync wait shows its returned nonterminal status, not completion.

Expand a result to see full run/session IDs, statuses, known exit codes, all returned output/error text, and log paths. Returned text is bounded to the limits below; expansion does not read full disk logs. Rendering does not change the tool's returned data.

Completion follow-ups use a compact card on the transcript background, with a muted left rule and text, and colored success/failure icons. Cards show a status header and summary for one run, or completed/failed counts and up to three rows for a batch, failures first. Expand to see every run, full run IDs, known exit codes, supplied summaries, and log paths. Summaries are capped at 300 characters; use `pi_process wait` for results. Expansion does not read logs or change notification delivery.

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
- Parent-exit cleanup is best-effort SIGTERM. SIGKILL, ignored SIGTERM, or separately detached descendants can leave children running.

## License

MIT.
