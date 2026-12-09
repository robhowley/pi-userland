---
name: proc-background-director
description: Delegate a complete implementation-and-review workflow to an async Pi director while the parent continues other work.
---

1. Give a director Pi process the goal, acceptance criteria, and this mandate: delegate workers with `pi_process`, arrange independent reviews, fix defects, verify, and report; cap review rounds at three.
2. Launch it with `pi_process` (`action: run`, `mode: async`). Do **not** wait; continue parent work.
3. Collect the director's completion notification and result. Use `detached` instead only if it must survive parent exit (no automatic completion notification).
