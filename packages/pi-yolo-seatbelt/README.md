# pi-yolo-seatbelt

Safety guard for bash commands in Pi agents. Blocks or prompts for dangerous commands like `rm -rf /`, `git reset --hard`, etc.
Permissions for each of the supported commands are fully configurable. Keep your session as loose or strict as desired.

## Installation

```bash
pi install npm:@robhowley/pi-yolo-seatbelt
```

## How It Works

yolo-seatbelt intercepts bash tool calls and evaluates commands against a set of safety rules:

1. **BLOCK** - Immediate rejection (catastrophic patterns like `rm -rf /`)
2. **ASK** - User confirmation (destructive patterns like `git push --force`)
3. **ALLOW** - Command proceeds normally

### Rule Categories

| Category                 | Example command      | Description            |
|--------------------------|----------------------|------------------------|
| `rm-rf-root`             | `rm -rf /`           | wipe `/` or a top-level path |
| `rm-rf-git`              | `rm -rf .git`        | delete repository      |
| `rm-rf-home`             | `rm -rf ~`           | current home directory or contents |
| `rm-rf`                  | `rm -rf`             | dangerous without path |
| `find-delete`            | `find ... -delete`   | delete via find        |
| `chmod-recursive`        | `chmod -R`           | recursive permissions  |
| `chown-recursive`        | `chown -R`           | recursive ownership    |
| `path.git`               | `.git`               | directory access       |
| `path.ssh`               | `.ssh`               | directory access       |
| `path.npmrc`             | `.npmrc`             | file access            |
| `path.pypirc`            | `.pypirc`            | file access            |
| `path.netrc`             | `.netrc`             | file access            |
| `path.ssh-key`           |  `.ssh`              | SSH private keys       |
| `path.pem`               | `.pem`               | certificate files |
| `sudo`                   | | Privilege escalation |
| `git.reset-hard`         | `git reset --hard`  | |
| `git.clean-force`        | `git clean -f/d/x`   | |
| `git.push-force`         | `git push --force`   | |
| `git.push-force-with-lease` | `git push --force-with-lease` | |
| `git.rebase-interactive` | `git rebase -i`      | |
| `git.filter-branch`      | `git filter-branch`  | |
| `git.update-ref`         | `git update-ref`     | |
| `git.reflog-expire`      | `git reflog expire`  | |

### Git search exclusions

`path.git` ignores common Git exclusion patterns by default, including searches
in pipelines and command lists:

```sh
grep -RIn --exclude-dir=.git smoke . | head -100
rg -n smoke -g '!**/.git/**' .
find . -type f -not -path './.git/*' | sort
find . -path './.git' -prune -o -type f -print
```

This is pattern-based friction reduction, not validated shell exclusion semantics.
Exclusion-looking text inside quoted search patterns can be mistaken for options;
option ordering, find expression meaning, and arbitrary shell syntax are not
validated. An ignored pattern does not prove that a tool avoids traversing `.git`.
Grouped find prunes and executable search options such as `find -exec` and
`rg --pre` are not exempted.

Direct `.git` operands, redirects, and later references still match `path.git`.
Severity overrides still apply. All other rules inspect the original command.

## Configuration

Create `~/.pi/agent/yolo-seatbelt.json`:

```json
{
  "logLevel": "warn",
  "blockedTools": ["slack_post"],
  "rules": {
    "git.push-force": "allow",
    "rm-rf-root": "block"
  }
}
```

Protect yourself from bots sending embarrassing messages on your behalf:

![A Slack message blocked by yolo-seatbelt](img/blocked-slack-message.png)

### Config Schema

- `logLevel`: `"none" | "warn" | "debug"` - Log level for debugging
- `blockedTools`: `string[]` (default `[]`) - Exact, case-sensitive tool names blocked at Pi's `tool_call` boundary. Tool inputs are not inspected.
- `rules`: `Record<string, "block" | "ask" | "allow">` - Override rule behavior by rule ID

Missing or invalid `blockedTools` values are ignored as an empty list.

### Utility

View the active blocked tools, rule set, and permissions:

```shell
/yolo-seatbelt-rules
```
