# pi-merge-ready

**Keep your PR moving without the babysitting.**

See what’s standing between your PR and merge, right inside Pi. Turn on auto-repair and let Pi tackle failed checks, merge conflicts, and other problems it can fix.

GitHub works out of the box. Custom providers bring the same workflow to other source-control hosts.

## Install

```bash
pi install npm:@robhowley/pi-merge-ready
```

The built-in GitHub provider requires `git` and an authenticated GitHub CLI (`gh`) on Pi's `PATH`.

## Quick start

| Goal                              | Command                                                           |
| --------------------------------- | ----------------------------------------------------------------- |
| Check the current branch PR       | `/merge-ready`                                                    |
| Inspect the stack through this PR | `/merge-ready stack`                                              |
| Toggle auto-repair                | `/merge-ready auto`                                               |
| Check another PR                  | `/merge-ready --url https://github.com/OWNER/REPO/pull/64`        |
| Return machine-readable status    | `/merge-ready --url https://github.com/OWNER/REPO/pull/64 --json` |

The command lists everything that needs action, waiting, or verification.

## See PR status

### Status bar

The Pi status bar shows the current branch PR number and its top readiness state:

```text
✅ #64 Ready
👀 #64 Review pending
❌ #64 Checks failing
📭 #64 Checks not reported
🔄 #64 Out of date
❌ #64 💬 2 unresolved
❔ No PR
```

`✅ #64 Ready` means an open PR has no merge-readiness blockers. Optional unresolved conversations can still appear as context without blocking readiness:

```text
✅ #64 Mergeable · 💬 2 comments
```

### cmux

Status pills and notifications require [cmux](https://cmux.com/) **0.65.2 (113) or newer** and **Junction 1.0.0 or newer** active in Pi.

#### status pills

The same current-branch status appears in the workspace sidebar:

<img src="https://raw.githubusercontent.com/robhowley/pi-userland/main/packages/pi-merge-ready/img/cmux-pr-status.png" alt="cmux workspace sidebar showing Pi thinking and PR #173 mergeable with one comment" width="422">

Click the PR number to open the pull request. cmux integration is enabled by default. To disable it, set `pi-merge-ready.cmux.enabled` to `false` and reload Pi.

#### notifications

For GitHub PRs, cmux sends a notification when the current-branch PR has an actionable merge-readiness change:

| From    | To              |
| ------- | --------------- |
| Ready   | Action required |
| Waiting | Ready           |
| Waiting | Action required |
| Blocked | Ready           |

Missing check reports alone do not trigger notifications.

Action required means merge conflicts, an out-of-date branch, a generic merge block, failing checks, or changes requested. Each notification identifies the repository and PR.

### `/merge-ready`

Inspect the current branch PR:

```bash
/merge-ready
```

Or target one full pull request URL:

```bash
/merge-ready --url https://github.com/OWNER/REPO/pull/64
/merge-ready --url https://github.com/OWNER/REPO/pull/64 --json
```

Example:

```text
⏳ Checks are still running
Target: current branch feat/my-branch (owner/repo)
PR: #64 — Add PR merge-readiness extension
State: pending
Open items:
- Checks are still running
```

Full pull request URLs are accepted. GitHub URLs remain supported by default. Detail URLs support a returned blocker; they are not separate action items.

### `/merge-ready stack`

In interactive Pi, open a read-only snapshot of the checkout's published GitHub native stack:

```text
/merge-ready stack
```

Pi determines membership from the current checkout at runtime. The popup lists unmerged PRs from the verified bottom through the current PR, bottom first. Merged members and descendants above the current PR are omitted. Each status uses the same badge, summary, state, and open-item details as `/merge-ready`, including `ready`, `unknown`, and `Open items: none`. Returned PR lifecycle is shown separately. There is no combined stack verdict.

The popup opens immediately while loading. Use ↑/↓ or PgUp/PgDn to scroll, and Esc or your configured selection-cancel key to dismiss it. Opening the command again closes the prior popup and starts a fresh snapshot. Session replacement, reload, and shutdown close it too.

Only GitHub native published stacks are supported, not Graphite, Gitstream, local branch tracking, or inferred ancestry. When membership cannot be verified, the popup shows only the ambient current-PR result, if available, with the reason:

- `Not in a published native stack`: the authoritative lookup succeeded without membership.
- `Stack source unsupported`: the checkout's source is unsupported.
- `Stack membership unavailable: …`: membership could not be read or fully verified.

An unavailable member read stays at that member's position. It is distinct from a returned `unknown` or no-PR status. Reads are non-atomic and show their read time. Rerun the command for another snapshot; there is no refresh, retry, polling, repair, or status-bar publication from this view.

Reads are bounded to 20 retained members, 10 discovery pages, three concurrent PR reads, and a 20-second deadline. Incomplete or oversized membership falls back to the current PR rather than displaying a truncated stack. Dismissal stops new reads and ignores late results; already-started provider calls may continue until their timeout.

This view preserves existing provider policy and status semantics. It does not add trunk-policy checks for higher stack layers. Outside interactive Pi, it explains how to use the existing single-PR command and performs no stack reads. `stack` takes no flags or operands; `/merge-ready`, `--url`, `--json`, and `auto` retain their existing behavior.

## Keep a PR moving

Toggle auto-repair for the current branch PR:

```bash
/merge-ready auto
```

Auto-repair starts off each session and is available only in interactive Pi sessions.

- **Repair once:** try to fix failing CI, merge conflicts or an out-of-date branch without repeatedly retrying the same problem.
- **Keep monitoring:** wait for running checks or pending reviews rather than intervening.
- **Defer while busy:** wait until Pi finishes your current work.
- **Disable automatically:** turn off with a reason if you change targets, the PR closes or merges, the worktree isn't clean, or a repair fails again.

Status updates when auto repair is on keep you up to date:

```text
⏳ #64 Checks running · Auto
🟠 #64 Repairing · CI
✅ #64 Ready · Auto
```

Turning auto off does not interrupt a repair already in progress.

## Agent integration

Agents receive a `merge_ready_status` tool:

```ts
merge_ready_status({});
merge_ready_status({ url: 'https://github.com/OWNER/REPO/pull/64' });
```

The contract is small:

- `state` and `pr.lifecycle` describe the overall result
- `openItems` is the only authoritative blocker list
- `openItems[].details[]` and their URLs are supporting context
- targets are either the current branch or one full pull request URL
- branch names, PR numbers, repo names, and inferred targets are not accepted

Example response:

```json
{
  "state": "blocked",
  "target": {
    "mode": "current_branch",
    "owner": "owner",
    "repo": "repo",
    "branch": "feat/my-branch"
  },
  "pr": {
    "lifecycle": "open",
    "number": 64,
    "title": "...",
    "url": "...",
    "headRefName": "feat/my-branch",
    "baseRefName": "main"
  },
  "summary": "Required checks are failing",
  "openItems": [
    {
      "id": "ci_failing",
      "summary": "Required checks are failing",
      "details": [
        {
          "label": "lint",
          "status": "failing",
          "url": "https://github.com/OWNER/REPO/actions/runs/123/jobs/456"
        }
      ]
    }
  ],
  "generatedAt": "2026-05-27T00:00:00.000Z"
}
```

The included `merge-ready-loop` skill handles requests such as "make this PR ready to merge." It works one returned blocker at a time, verifies local changes, and distinguishes local fixes from blockers source control has confirmed as cleared.

## Configuration

Configure the package in Pi's `settings.json`:

- global: `~/.pi/agent/settings.json`
- project: `.pi/settings.json` in a trusted project

```json
{
  "pi-merge-ready": {
    "autoCompactRepair": true,
    "cacheTTLSeconds": 60,
    "enableStatusBarDiagnostics": false,
    "cmux": {
      "enabled": true
    },
    "repairGuidance": {
      "ci_failing": "Start with the focused package test.",
      "merge_conflicts": "Rebase onto main before changing unrelated files."
    }
  }
}
```

| Option                       | Default | Description                                                        |
| ---------------------------- | ------- | ------------------------------------------------------------------ |
| `autoCompactRepair`          | `true`  | Compact after confirmed repair recovery; status polling continues. |
| `cacheTTLSeconds`            | `60`    | Cache the current-branch status bar result for this many seconds.  |
| `enableStatusBarDiagnostics` | `false` | Write status refresh diagnostics as JSONL.                         |
| `cmux.enabled`               | `true`  | Send cmux status and notifications through active Junction.        |
| `repairGuidance`             | `{}`    | Add blocker-specific instructions to repair handoffs.              |

`repairGuidance` accepts only `branch_out_of_date`, `merge_conflicts`, and `ci_failing`. Automatic current-branch repairs combine global and trusted-project guidance.

When diagnostics are enabled, Pi writes `~/.pi/merge-ready/status-bar-debug.jsonl`. `PI_MERGE_READY_DEBUG_DIR` overrides the directory for the current process.

## Advanced

### Add a source-control provider

Use the provider API only to add a source-control host that the built-in GitHub provider does not handle. A provider identifies a target and reads pull request facts and signals. It does not decide whether the pull request is ready.

#### Implement and register

Import the public API from `@robhowley/pi-merge-ready/provider-api`. Use `defineMergeReadyProvider` to apply the public TypeScript contract to the provider object. Then call `registerMergeReadyProvider` to make it available to `pi-merge-ready`.

This skeleton shows each required key. Replace the placeholder returns with your host's matching and pull request lookup logic.

```ts
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  defineMergeReadyProvider,
  registerMergeReadyProvider,
} from '@robhowley/pi-merge-ready/provider-api';

const provider = defineMergeReadyProvider({
  id: 'example-scm', // Use a unique provider ID.

  matchUrl(url: URL) {
    // Return { url, owner, repo, prNumber } for a supported PR URL, or null.
    return null;
  },

  matchRemote(remote) {
    // Return { owner, repo } for a supported Git remote, or null.
    return null;
  },

  async read(input) {
    // Return a normalized `found`, `absent`, or `unavailable` result.
    return {
      kind: 'unavailable',
      presence: 'unknown',
      message: `Not implemented for ${input.mode}`,
    };
  },
});

export default function (pi: ExtensionAPI) {
  registerMergeReadyProvider(pi, provider);
}
```

See the [provider API types](extensions/merge-ready/provider-api.ts) for the full input and result shapes.

#### Load and test

Add `@robhowley/pi-merge-ready` to a `package.json` beside the extension or in a parent directory, then run `npm install` there.

Try the extension for one Pi run:

```bash
pi -e ./path/to/example-scm.ts
```

For automatic loading, put the extension in `~/.pi/agent/extensions/` or a trusted project's `.pi/extensions/`. Run `/reload` after changes.

If you publish the provider as a Pi package, include `@robhowley/pi-merge-ready` in both `dependencies` and `bundledDependencies`.

## Reference

### Status states

| State     | Meaning                                                         |
| --------- | --------------------------------------------------------------- |
| `ready`   | An open PR exists and no merge-readiness open items were found. |
| `blocked` | A blocker requires action before merge.                         |
| `pending` | Checks or required review are still pending.                    |
| `unknown` | No PR was found, readiness is ambiguous, or the PR is terminal. |

### Open item IDs

| ID                         | Meaning                                             |
| -------------------------- | --------------------------------------------------- |
| `no_pull_request`          | No pull request was found for the requested target. |
| `status_ambiguous`         | Readiness could not be determined safely.           |
| `merge_conflicts`          | Source control reports merge conflicts.             |
| `branch_out_of_date`       | The branch is behind the base branch.               |
| `merge_blocked`            | Source control reports a mergeability blocker.      |
| `draft`                    | The pull request is still a draft.                  |
| `ci_failing`               | Required checks are failing.                        |
| `changes_requested`        | A reviewer requested changes.                       |
| `unresolved_conversations` | Required review conversations remain open.          |
| `ci_running`               | Checks are still running.                           |
| `ci_missing`               | Named required checks have not reported.            |
| `review_pending`           | Required review is still pending.                   |

## License

MIT
