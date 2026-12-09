---
name: proc-race
description: Race independent Pi approaches, accept the first valid outcome, and stop unfinished alternatives. Use when speed justifies extra work.
---

1. Define an objective acceptance test; isolate competing code edits in separate worktrees.
2. Launch 2–3 different approaches with `pi_process` (`action: run`, `mode: async`).
3. Use bounded `wait` calls to inspect finishes; pick the **first passing** result, not merely the first finished.
4. `stop` remaining runs. If none pass, report failures.
