---
name: proc-review-loop
description: Iterate between a coding worker and an independent reviewer until approved or blocked. Use for implementation with feedback rounds.
---

1. Run a worker to implement the goal; retain its `sessionId`.
2. Run an independent, read-only reviewer against the goal and diff; retain its `sessionId`.
3. For concrete defects, resume the **same worker** with findings, then the **same reviewer** to check the fix.
4. Stop on approval plus passing checks, or after three review rounds; report remaining issues.
