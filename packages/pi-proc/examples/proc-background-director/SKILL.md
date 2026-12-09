---
name: proc-background-director
description: Delegate a complete implementation-and-review workflow to an async Pi director while the parent continues other work.
---

1. Give a director Pi process the goal, acceptance criteria, and this mandate: delegate workers with `pi_process`, arrange independent reviews, fix defects, verify, and report; cap review rounds at three.
2. Launch it with `pi_process` (`action: run`, `mode: async`). Keep the returned `runId` and continue parent work without waiting.
3. The completion notification is a summary. If you need the full result, `wait` on that `runId` after notification. Use `detached` instead only if it must survive parent exit (no automatic completion notification).
