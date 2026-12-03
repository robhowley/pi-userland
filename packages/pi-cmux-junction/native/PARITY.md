# Native coordinator parity

Supplied archive checkpoint, original source:
`42d545dd741ae1e29be2885df5d54f96c52f872e`, package 0.5.0.
These results describe archive author checks before the inherited bug fixes,
not this repository's current CI results.

The lifecycle differential suite matched 585 cases against unchanged JavaScript.
After the fixes in `BUGS.md`, it retained 580 unchanged comparisons and added five
explicit original-bug-to-corrected-output checks.

## Scope

- Lifecycle wire messages, ACKs, generations, reconnect fencing, leases,
  aggregation, ledgers, status publication order, retry budgets and shutdown.
- Same per-workspace socket, ledger and lock identity; the Rust process holds the lock itself.
- The original JavaScript lifecycle coordinator is retained under `__tests__/oracle`,
  with imports adjusted for its test-only location. It is not shipped or launched.
- All five inherited behaviors in `BUGS.md` were preserved and reproduced before fixes.
- Native port discrepancies were corrected before this checkpoint.

## Producer transport

The retained `pi-junction.presentation.v1` path accepts producer snapshots,
replacement snapshots, withdrawals and goodbye messages. It keeps source
generations, revisions, ACKs, reconnect fencing and in-memory producer state.
Producer state is separate from the durable lifecycle ledger.

Producer updates are accepted and retained in memory, but not yet displayed.
Producer ACKs confirm coordinator acceptance, not visible output. No workspace
description publication or producer status publication is implemented in this
release.

## Host limits

Unix socket creation was denied on the archive author's host. Runtime-boundary,
interoperability and live native socket checks could not all run there. Pure
runtime actor tests covered integration without sockets. This checkpoint is not
live macOS/cmux validation.

## Reproduce

From the package directory, with Rust and repository development dependencies installed:

```sh
cargo test --manifest-path native/Cargo.toml --locked --all-targets -- --nocapture
pnpm test
pnpm typecheck
pnpm lint
pnpm format:check
```

The TypeScript differential suites build their native driver automatically.
On a socket-restricted host, the runnable TypeScript subset is:

```sh
pnpm exec vitest run __tests__ --exclude __tests__/interoperability.test.ts \
  --testNamePattern '^(?!.*coordinator runtime boundary)'
```

Run `pnpm pack:smoke` after building the host native binary to check a packed
consumer's lifecycle socket, status publication, persistence and shutdown without
Cargo on PATH. The same smoke checks producer snapshot/replacement/withdrawal and
goodbye ACKs, and rejects description operations or producer status commands at
the fake cmux boundary. It does not prove native producer display. A host-only
smoke does not verify complete release artifacts.
