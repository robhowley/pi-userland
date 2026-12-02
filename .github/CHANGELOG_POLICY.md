# Package changelog policy

Release Please owns `packages/*/CHANGELOG.md`, including future packages.
Normal PRs must not add, edit, delete, or rename these files.
Remove those changes from your PR; describe user-facing changes in its
conventional-commit title so Release Please can generate release notes.

## Release PR exception

Changelog changes pass only when all of this PR metadata matches:

- Author login: `github-actions[bot]`, numeric ID `41898282`, type `Bot`.
- Base repository ID and head repository ID: both `1224703157`.
- Base branch: `main`.
- Head branch: `release-please--branches--main`.

Labels, titles, commit authors, and branch names alone do not grant an exception.
Human reruns are allowed; the rerunning user's identity is not the PR author.
Human edits on the bot's existing release branch still pass this exception.
This permits the release PR, not proof that its content was generated.

Deliberate package retirement and changelog corrections have no automatic
exception, including deletions. If needed, agree a narrowly scoped, reviewed
path before requiring enforcement. Do not invent bypass labels or allow all
changelog deletions.

## Check behavior

The stable check name is `changelog-policy`. Run it on every PR without
workflow-level path filters, including fork PRs and PRs without changelog edits.
Use read-only pull-request API access (`pull-requests: read`), no checkout,
and no execution of PR code.

Inspect both current and previous filenames so renames into or out of protected
paths count. Paginate changed files; fail closed on API errors, incomplete file
lists, malformed rename metadata, or a changing PR head. A PR with no protected
file changes passes without needing the release exception.

## Maintainer rollout

1. Deploy the check before making it required.
2. Test normal and fork PRs, additions, edits, deletions, renames, spoofed release
   metadata, human reruns, and the matching release PR. Verify pagination and
   failure handling, plus the known human-edit limitation on the release branch.
3. Confirm approval and retargeting behavior for token-created release PRs.
4. Then require the exact `changelog-policy` check in default-branch ruleset
   `15744952`, sourced from GitHub Actions, alongside `package-checks`,
   `package-tests`, and `check-title`. Preserve all existing protections.

This document does not mean the new check is already required.

## Release workflow authentication

[GitHub's current token documentation](https://docs.github.com/en/actions/concepts/security/github_token)
says `GITHUB_TOKEN`-created PR `opened`, `synchronize`, and `reopened` events
require approval before workflows run. Token-created `edited` events remain
suppressed, so that trigger does not guarantee revalidation after retargeting.

Changing authentication is out of scope. A future repository-scoped App token
would require coordinated changes to the guard's allowed author identity and
the release auto-merge identity checks, plus verification of workflow triggers.
