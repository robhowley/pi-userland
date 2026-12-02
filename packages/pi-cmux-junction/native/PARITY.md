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

Producer ACKs still confirm in-memory coordinator acceptance, not visible output.
The native publisher now displays every item with a separate status keyed by
source, producer key and item key. Text is `producer.label: item.title`, with
`: item.status` appended only when distinct. There is no cross-source winner,
aggregation, truncation, inferred styling or workspace description publication.
The existing JavaScript oracle remains a source-state/transport comparison, not
an output oracle for this native-only publisher; wire fixtures are unchanged.

The publisher tracks desired, attempted and acknowledged output in memory.
Failed commands retry on deadlines without changing lifecycle ACK semantics.
Live replacement, withdrawal, goodbye and expiry clear only keys tracked by this
process, including possibly-set keys after failed or timed-out commands.
Ordinary shutdown attempts bounded cleanup. Abrupt process loss can leave
statuses behind: no producer-key persistence or prior-process startup recovery
is provided. Foreign keys, including Merge Ready's separate `pi-merge-ready`
output, remain untouched, so duplicate Merge Ready display is possible.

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
goodbye ACKs, actual all-item producer status output, exact 388-byte UTF-8 text,
replacement and withdrawal clearing. The fake cmux boundary accepts only
lifecycle and hashed producer set/clear operations, never descriptions or
foreign keys. `__tests__/producer-native.test.ts` additionally sends actual
Merge Ready and Session Hygiene emitters through Junction's listener, store,
presentation client and native runtime into fake cmux, with lifecycle status
both enabled and disabled. These are host checks, not live cmux validation or
verification of complete release artifacts.
