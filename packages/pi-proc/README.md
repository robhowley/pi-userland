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

`stop` returns `{ action: 'stop', runs }`. Each entry is a run snapshot with `outcome: 'stopped' | 'already_exited' | 'refused' | 'failed'`. Refused or failed entries include an error; other valid runs are still attempted. All IDs and records are validated before any signals. Missing or invalid IDs fail the invocation. Run statuses remain `starting`, `running`, `completed`, or `failed`, not a new stopped status.

Stop targets the original POSIX process group, including ordinary descendants. It sends SIGTERM, allows 1000 ms to exit, then uses SIGKILL if needed, with another bounded confirmation window of 1000 ms. There are no signal or grace-period options. A pre-aborted stop signals nothing; once signaling begins, cancellation does not abandon cleanup. `stopped` means no live work remains in the original group; a fully gone group returns `already_exited`, including repeated stops. Separately detached descendants are outside that group.

Safety first: stop requires a live private group leader, the run's marker in its shell arguments, and a matching OS process start identity. Identity is checked immediately before each signal, including escalation. Missing identity (including old running records), a mismatched PID, an exited leader with surviving group work, or unavailable OS evidence means `refused` before signaling, not a guess. Losing identity evidence after SIGTERM means `failed` if live group work remains, with no unsafe escalation. Identity verification supports macOS and Linux; unsupported or unreadable evidence fails closed. The verify-then-signal check cannot be fully atomic.

Only async runs notify the originating session. `wait` and `stop` suppress duplicate notifications for terminal outcomes they return. A wait timeout or cancellation still stops waiting, **not the child**. Use `stop` explicitly to terminate work.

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
- Run state records an optional `processIdentity` string after the shell installs its TERM trap and reports ready. Old records remain readable without migration.
- At most 64 active runs per state root. Session locks continue protecting live process groups, even if the leader has exited or a completion marker exists.
- Parent-exit cleanup is best-effort SIGTERM. SIGKILL, ignored SIGTERM, or separately detached descendants can leave children running.

## License

MIT.
