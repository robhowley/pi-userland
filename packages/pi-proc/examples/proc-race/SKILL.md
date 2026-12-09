---
name: proc-race
description: Race independent Pi approaches, accept the first valid outcome, and stop unfinished alternatives. Use when speed justifies extra work.
---

1. Define an objective acceptance test; isolate competing code edits in separate worktrees.
2. Launch 2–3 different approaches with `pi_process` (`action: run`, `mode: async`). Settle all launches with `Promise.allSettled`; parse successful responses (JSON text in codemode), record every returned `runId` outside the racing call, and report partial launch errors. Race the known runs even if some launches failed.
3. In one codemode call, pass one async wait-and-check promise per run to `Promise.any`. Each promise calls `tools.pi_process({ action: "wait", runIds: [runId] })` with no `timeoutMs` (indefinite), parses its JSON text, and fulfills with the run ID and result only after completion and the objective acceptance test pass. A completed exit 0 is not itself evidence that the requested outcome passes. Reject non-passing results and wait/check errors with the run ID and reason attached.
4. `Promise.any` selects the **first passing** result without repeated polling. Raw `Promise.race` selects the first settlement, including rejection or a non-passing completion. If every candidate rejects (or no launch succeeded), report no winner and retain run IDs and reasons, including wait/check errors, in the failure report.
5. Before the codemode call returns, explicitly await `stop` for every other known run, or every known run if there is no winner, including runs whose waits errored. Use `Promise.allSettled` for cleanup so one error cannot skip another stop. Parse each stop response and inspect per-run outcomes: `already_exited` needs no further stop; report `refused`, `failed`, and rejected stop calls with their run IDs. Keep cleanup errors separate so they cannot hide the winner or original failures.

Cancelling codemode or a wait does not kill worker processes. After interruption, use the recorded IDs to stop the workers and inspect the outcomes; do not rely on pending wait promises for cleanup.

Fallback when codemode is unavailable or the criterion cannot be scripted: use short bounded `wait` calls, check each completion against the same acceptance test, then explicitly stop the other known runs (all if none pass) and report failures as above.
