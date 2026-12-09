---
name: proc-fanout
description: Fan out independent tasks to parallel Pi workers, then combine results. Use for decomposable work.
---

1. Split the goal into independent tasks with explicit deliverables.
2. Start each with `pi_process` (`action: run`, `mode: async`); isolate overlapping file writes in separate worktrees.
3. `wait` on all run IDs; inspect failures and integrate the outputs.
4. Verify the combined result before reporting.
