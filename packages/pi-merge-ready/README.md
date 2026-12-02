# pi-merge-ready

Know if your GitHub pull request is ready to merge, what’s blocking it, and let Pi fix what it can.

`pi-merge-ready` keeps current-branch status visible and inspects full pull request URLs. It can wait on checks and review, then queue one bounded agent repair attempt for failing CI, merge conflicts, or an out-of-date branch.

GitHub works out of the box, and custom providers let you add support for any other source-control host through another Pi extension.

## Install

```bash
pi install npm:@robhowley/pi-merge-ready
```

The built-in GitHub provider requires `git` and an authenticated GitHub CLI (`gh`) on Pi's `PATH`.

## Quick start

| Goal                           | Command                                                           |
| ------------------------------ | ----------------------------------------------------------------- |
| Check the current branch PR    | `/merge-ready`                                                    |
| Check another PR               | `/merge-ready --url https://github.com/OWNER/REPO/pull/64`        |
| Return machine-readable status | `/merge-ready --url https://github.com/OWNER/REPO/pull/64 --json` |
| Wait and repair when possible  | `/merge-ready watch`                                              |
| Watch another PR               | `/merge-ready watch --url https://github.com/OWNER/REPO/pull/64`  |

The command lists everything that needs action, waiting, or verification. If the package cannot tell whether a PR is blocked, it reports an ambiguous status instead of reporting the PR as ready.

## See PR status

### Status bar and cmux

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

When Pi runs in a cmux TUI workspace outside CI, the same current-branch status appears in the workspace sidebar:

<img src="https://raw.githubusercontent.com/robhowley/pi-userland/main/packages/pi-merge-ready/img/cmux-pr-status.png" alt="cmux workspace sidebar showing Pi thinking and PR #173 mergeable with one comment" width="422">

`PR #N` links to the pull request URL returned by its provider. cmux publishing is enabled by default when available. Set `pi-merge-ready.cmux.enabled` to `false`, then reload Pi to hide it.

### pi-cmux-junction producer

When Pi's event bus is available, Merge Ready publishes current-branch status to `pi-cmux-junction:update`:

```json
{
  "producer": { "key": "pi-merge-ready", "label": "Merge Ready" },
  "items": [
    {
      "key": "current-branch",
      "title": "feat/my-branch PR #64",
      "status": "✅ #64 Ready",
      "summary": "0 open items",
      "href": "https://github.com/OWNER/REPO/pull/64"
    }
  ]
}
```

The item status reuses the status-bar rendering. URL-targeted command/watch results and direct tool calls do not publish a view. Ambient failures replace the view with generic Unknown; command/watch failures retain the latest view. Session reset and shutdown withdraw it with `items: []`. Junction is optional, and emitter failures do not change Merge Ready behavior.

### cmux notifications

For GitHub PRs, cmux sends a notification when the current-branch PR has an actionable merge-readiness change:

| From    | To              |
| ------- | --------------- |
| Ready   | Action required |
| Waiting | Ready           |
| Waiting | Action required |
| Blocked | Ready           |

Missing reports alone are quietly blocked in cmux; missing reports alongside running checks remain waiting. They do not trigger an action-required notification.

Action required means merge conflicts, an out-of-date branch, a generic merge block, failing checks, or changes requested. Each notification body starts with `owner/repo PR #N` so the PR remains identifiable in cmux's Notifications panel.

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

## Keep a PR moving

Start a foreground watcher for the current branch or one full PR URL:

```bash
/merge-ready watch
/merge-ready watch --url https://github.com/OWNER/REPO/pull/64
/merge-ready watch --url https://github.com/OWNER/REPO/pull/64 --interval 30
```

In the TUI, press `Ctrl-Shift-S` to stop it. In a headless SDK session, abort or dispose the backing session.

- **Repair once:** queue one bounded agent repair attempt for `branch_out_of_date`, `merge_conflicts`, or `ci_failing`.
- **Keep polling:** wait on `ci_running`, `review_pending`, or an open PR with no blockers.
- **Stop and report:** stop for `ci_missing` alone, `changes_requested`, `unresolved_conversations`, `merge_blocked`, `draft`, `status_ambiguous`, `no_pull_request`, or a closed or merged PR.

Missing required reports are named in `ci_missing.details`. They do not prove work is scheduled and never authorize repairs, reruns, or workflow/rule/token changes. Missing names remain visible when failing or running checks take display priority:

| Check evidence    | State     | Badge                  | Watch behavior                                |
| ----------------- | --------- | ---------------------- | --------------------------------------------- |
| Missing only      | `blocked` | 📭 Checks not reported | Stop and report                               |
| Running + missing | `pending` | ⏳ Checks running      | Continue polling; no missing-triggered repair |
| Failing + missing | `blocked` | ❌ Checks failing      | Existing failing-check repair only            |

Other blockers keep their existing behavior and priority.

Current-branch repairs use the current checkout. They refuse to start with a dirty worktree.

The handoff instructs the repair agent to use an isolated worktree for the PR head repository and branch and not mutate the current checkout.

After attempting a blocker, the watcher does not retry it until the status changes or the watcher is restarted. Matching `repairGuidance` from settings is included in the repair handoff.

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

| Option                       | Default | Description                                                                       |
| ---------------------------- | ------- | --------------------------------------------------------------------------------- |
| `autoCompactRepair`          | `true`  | Compact the conversation after a successful repair turn before polling resumes.   |
| `cacheTTLSeconds`            | `60`    | Cache the current-branch status bar result for this many seconds.                 |
| `enableStatusBarDiagnostics` | `false` | Write status refresh diagnostics as JSONL.                                        |
| `cmux.enabled`               | `true`  | Publish status and notifications when Pi runs in a cmux TUI workspace outside CI. |
| `repairGuidance`             | `{}`    | Add blocker-specific instructions to repair handoffs.                             |

`repairGuidance` accepts only `branch_out_of_date`, `merge_conflicts`, and `ci_failing`. Current-branch repairs combine global and trusted-project guidance. URL-targeted repairs use global guidance only.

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

Importing the API exports the types and helpers; it does not register the provider object. The extension must call `registerMergeReadyProvider` as shown.

#### Load and test

Add `@robhowley/pi-merge-ready` to a `package.json` beside the extension or in a parent directory, then run `npm install` there.

Try the extension for one Pi run:

```bash
pi -e ./path/to/example-scm.ts
```

To load it automatically:

- put the extension in `~/.pi/agent/extensions/` for all projects
- put it in `.pi/extensions/` for a trusted project
- or add its file or directory path to the `extensions` array in the appropriate `settings.json`

After changing a persistently loaded provider, run `/reload`.

If you publish the provider as a Pi package, include `@robhowley/pi-merge-ready` in both `dependencies` and `bundledDependencies`.

#### Provider methods

| Method        | Purpose                                                          | Return                               |
| ------------- | ---------------------------------------------------------------- | ------------------------------------ |
| `matchUrl`    | Recognize a full PR URL and normalize its repository and number. | URL target fields, or `null`.        |
| `matchRemote` | Recognize a Git remote for current-branch lookup.                | Repository fields, or `null`.        |
| `read`        | Read the matched PR from the documented ambient or URL input.    | `found`, `absent`, or `unavailable`. |

Check behavior differs by provider:

- **Generic contract:** report checks as `passing`, `failing`, `running`, `missing`, or `unknown`, with precedence `failing > running > missing > unknown > passing`. Each host decides how to obtain that answer.
- **Check details:** when supplied, `checkDetails` must contain all four arrays: `failing`, `running`, `missing`, and `unknown`. Each row needs a nonempty `label` and its bucket's `status`. The `missing` signal requires nonempty named missing details. `passing` with missing details is rejected. Keep missing evidence beside aggregate failing/running signals, not as synthetic observed runs. This contract replaces the previous shape without a compatibility mode.
- **Built-in GitHub provider:** query required reports and, when needed, applicable requirements and raw report names on the head and test-merge commits. Complete evidence that a required name is absent from both yields `missing`; a present name alone does not prove passing. Inaccessible or incomplete evidence remains uncertain. Empty required CLI reports become no unmet check requirement only with complete evidence of no requirements. Optional failed/unknown checks do not block readiness; running rollup checks remain pending.

#### Result kinds

| Result                | What to return                                                                                                   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Open `found`          | PR identity and lifecycle, required `signals`, and optional supporting `evidence` and ordered `issues` messages. |
| Closed/merged `found` | PR identity and lifecycle, with optional source `signals`. Do not return `evidence` or `issues`.                 |
| `absent`              | No PR exists for the target.                                                                                     |
| `unavailable`         | A non-empty message and whether PR presence is `known` or `unknown`.                                             |

Issue messages add supporting details to `status_ambiguous`; they do not hide a concrete blocker reported by the signals.

#### Operational constraints

- Provider objects and results cannot supply `state`, `summary`, or `openItems`; `pi-merge-ready` owns those fields.
- Provider IDs must be unique, and `github` is reserved for the built-in provider.
- Every provider's URL or remote matcher runs once for a lookup. More than one matching provider is an error; there is no first-match fallback.
- Ambient reads receive `{ mode: 'ambient', remote, repository, cwd?, timeoutMs }`; URL reads receive `{ mode: 'url', target, cwd?, timeoutMs }`. Reads are capped at 20 seconds.
- Open results require signals. Closed and merged results may omit them.
- Fields that `pi-merge-ready` consumes are strictly validated: matches, PR identity and lifecycle, signals, evidence, and issues. Unrelated extra fields are ignored.
- Matcher exceptions, malformed matches or results, read failures, and timeouts fail explicitly.

### Experimental watch UI

The local watch UI can run several exact GitHub pull request URL watches:

```bash
/merge-ready watch-ui
/merge-ready watch-ui stop
```

After a successful launch, it opens a browser when possible and reports a token-gated localhost URL. It supports stop, restart, remove, and read-only transcript inspection. If its supervisor restarts, previously active watches appear as stale rather than ready.

### Target and lifecycle details

- Closed and merged PRs remain valid exact-URL targets and report their lifecycle.
- The built-in GitHub provider includes `pr.headRepository` in URL-targeted results. Custom providers should return it for URL repairs; the repair prompt instructs the agent to stop if editable head identity is missing.
- URL-targeted command results do not replace the current-branch status bar cache.
- Required unresolved conversations block readiness; optional conversations remain context only.
- An unresolved conversation with an unknown requirement produces `status_ambiguous`.
- A generic `merge_blocked` item is omitted when a more specific blocker already explains the state.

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
