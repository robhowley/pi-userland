---
name: proc-race
description: Race independent Pi approaches, accept the first valid outcome, and stop unfinished alternatives. Use when speed justifies extra work.
---

1. Define a pass check. Isolate competing edits in separate worktrees.
2. Launch 2–3 async approaches with `pi_process` and record each `runId`.
3. In codemode, use `Promise.any` over one blocking `wait` and pass check per run. Reject unless the worker completed successfully and passed. Without codemode or a scriptable check, use bounded waits.
4. Await `stop` for the other runs, or all known runs if none pass or you’re interrupted. Report why none passed and any stop failures.
