# Pi Userland

[![CI](https://github.com/robhowley/pi-userland/actions/workflows/ci.yml/badge.svg)](https://github.com/robhowley/pi-userland/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/robhowley/pi-userland.svg)](https://github.com/robhowley/pi-userland/blob/main/LICENSE)
[![npm packages](https://img.shields.io/badge/npm-pi--userland_packages-black.svg)](https://www.npmjs.com/search?page=0&q=keywords%3Api-userland&sortBy=downloads_monthly)

Small, focused Pi packages that improve your environment without adding unnecessary overhead.

## Packages

| Package                                                           | Description                                                                                                                                                                                            |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`pi-proc`](packages/pi-proc/README.md) | One Pi process primitive for all your agent orchestration. Run, resume, wait. The rest is just a skill. |
| [`pi-merge-ready`](packages/pi-merge-ready/README.md)             | See if your pull request is ready, what’s blocking it, and let Pi fix what it can.                                                                                                                     |
| [`pi-remembrancer`](packages/pi-remembrancer/README.md)           | Track and review commitments across Pi sessions to keep your personal Taskwarrior TODO list current.                                                                                                        |
| [`pi-openrouter`](packages/pi-openrouter/README.md)               | OpenRouter usage/account overlays, model sync, api key management, and session tagging for Pi.                                                                                                         |
| [`pi-cmux-junction`](packages/pi-cmux-junction/README.md)         | Fork and run parallel Pi sessions in isolated Git worktrees and cmux workspaces, with fast session jumping and safe teardown.                                                                          |
| [`pi-troutline`](packages/pi-troutline/README.md)               | Connect to Pi terminal sessions and run Pi workers from an IRC-style board with classic client skins. |
| [`pi-session-hygiene`](packages/pi-session-hygiene/README.md)     | Status bar indicator for session cost, context, and cache rate to track session health                                                                                                                 |
| [`pi-spinner-verbs`](packages/pi-spinner-verbs/README.md)         | Customizes thinking text with themed verbs (e.g., "Paying the iron price...", "With fire and blood...") for sessions with more personality.                                                            |
| [`pi-yolo-seatbelt`](packages/pi-yolo-seatbelt/README.md)         | Configurable guardrails for destructive commands. Keep the YOLO workflow but avoid bash catastrophe.                                                                                                   |

## Install

### An individual package

```shell
pi install npm:@robhowley/[name-of-package]
```

`pi-troutline` isn't published to npm. See its [local install instructions](packages/pi-troutline/README.md#install-and-connect).

### The full bundle

```shell
pi install git:github.com/robhowley/pi-userland
```

To use the native components of `pi-cmux-junction` and `pi-remembrancer` from a Git install, install Rust and run `pnpm build:native` in each package directory. Their npm releases bundle binaries for supported platforms.

## Development

### Setup

```bash
pnpm install
```

### Checks

```bash
pnpm lint
pnpm typecheck
pnpm format:check
```

### Add a package

```bash
packages/<name>/
```

Requirements:

- independently publishable
- narrow scope
- minimal cross-package dependencies

### Add a private app or release builder

```bash
apps/<name>/
```

Private apps can be pnpm workspaces for CI/build coverage, but they are not added to release-please manifests or published to npm.

## Releasing

Packages are versioned and released independently using conventional commits.
Packages marked `"private": true` still receive tags and GitHub releases, but skip npm publishing and release-only native builds.
Publishing and recovery use the package metadata at the tagged commit; older public tags remain eligible for recovery only if their package is still in the Release Please config. Retired packages keep their tags but are no longer eligible for recovery.

## License

MIT
