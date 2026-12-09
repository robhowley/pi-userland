---
name: proc-parallel-review
description: Implement a change, then verify and review it independently in parallel. Use for code changes needing two checks.
---

1. Implement the requested change (directly or with a `pi_process` worker).
2. Start two async Pi processes: a **verifier** to run checks and a **read-only reviewer** to inspect the diff for defects.
3. `wait` for both; combine findings. Report unresolved failures rather than claiming success.
