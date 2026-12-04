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

| Category                 | Rules                | Description            |
|--------------------------|----------------------|------------------------|
| `rm-rf-root`             | `rm -rf /`           | delete entire filesystem |
| `rm-rf-git`              | `rm -rf .git`        | delete repository      |
| `rm-rf-home`             | `rm -rf ~`           | delete home directory  |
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

`path.git` ignores supported exclusion arguments by default, including in pipelines
and command lists (`;`, `&&`, `||`, and newlines):

```sh
grep -RIn --exclude-dir=.git smoke . | head -100
rg -n smoke -g '!**/.git/**' .
find . -type f -not -path './.git/*' | sort
find . -path './.git' -prune -o -type f -print
```

Grep accepts `--exclude-dir=.git` or `--exclude-dir .git`. Ripgrep accepts `-g`
or `--glob` with `!.git`, `!.git/**`, or `!**/.git/**`. A positive rg glob after
a recognized Git exclusion retains raw matching, even if another Git exclusion
follows it. Positive globs before the Git exclusion and additional negative globs
remain supported.

Find accepts leading `-path '*/.git' -prune -o` branches and negated
`-path '*/.git/*'` filters across literal roots, including multiple roots.
With exactly one root spelled `.`, it also accepts `./.git` prune patterns and
`./.git/*` negated patterns. Those `./` patterns retain raw matching with other
root spellings (including `./`) or multiple roots. Bare `.git` and `.git/*`
patterns and other root-specific patterns are not exempted: find matches its
emitted paths, not paths normalized relative to each root. Empty roots and find
expression markers are unsupported as roots. Explicit `.git` roots still block.
Find's remaining expression supports conjunctions, `-type`, `-name`, `-path`,
`-maxdepth`, `-mindepth`, and a final `-print` or `-print0`. Prune expressions with
nonzero `-mindepth` retain raw matching because that global option can prevent
pruning at the excluded directory; negated path filters still support it.

Only literal arguments and recognized search options qualify. Unknown options,
redirects, assignments, expansions, quote concatenation, wrappers, executable
search options (such as `rg --pre` and `find -exec`), and unsupported shell syntax
retain raw-text matching. A dependency-free scanner validates the whole supported
command list before masking exclusions; malformed syntax and shell comments also
retain raw matching. It does not execute commands or expand shell words.
Excluding search results does not guarantee that a recursive tool never traverses
the directory.

Direct `.git` references elsewhere still match `path.git`, including reads,
writes, redirects, search roots, and later commands. Existing severity overrides
still apply to those references. All other rules inspect the original command.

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
