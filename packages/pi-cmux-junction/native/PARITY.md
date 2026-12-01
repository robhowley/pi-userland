# Parity checkpoint

Supplied archive checkpoint, original source:
`42d545dd741ae1e29be2885df5d54f96c52f872e`, package 0.5.0.
The numbers and host limits below describe archive author checks before the
inherited bug fixes, not this repository's CI results.

| Check before fixes                                        | Result                                                                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Package TypeScript tests available on this host           | 1,427 passed                                                                                                          |
| Lifecycle differential cases against unchanged JavaScript | 585 matched                                                                                                           |
| Presentation comparisons                                  | 105 projections; 46 protocol lines; 40 source scenarios; 2 numeric-spelling scenarios; 23 publisher scenarios matched |
| Existing J2 fixtures                                      | All 90 matched byte for byte                                                                                          |
| Native Rust tests                                         | 75 exercised and passed; 3 live socket tests skipped on `EPERM`                                                       |
| TypeScript checking                                       | Passed                                                                                                                |
| ESLint                                                    | No errors; 12 dynamic-JSON warnings in the test oracle                                                                |
| Formatting                                                | Rustfmt and Prettier applied                                                                                          |

## Scope

- Wire messages, ACKs, generations, reconnect fencing, leases, aggregation, ledgers,
  publication order, retry budgets, description ownership, projection bytes and shutdown.
- Same per-workspace socket, ledger and lock identity; the Rust process holds the lock itself.
- The original JavaScript coordinator is retained under `__tests__/oracle`, with
  imports adjusted for its test-only location. It is not shipped or launched.
- All five inherited behaviors in `BUGS.md` were preserved and reproduced before fixes.
- Native port discrepancies were corrected before this checkpoint.

## Host limits

- Unix socket creation is denied on this host: 18 existing runtime-boundary tests
  and 1 existing interoperability test could not run. Three new live native tests
  also skipped. Sixteen pure runtime actor tests cover integration without sockets.
- The 751 existing tests requiring the external pinned Swift interpreter were skipped.
- This checkpoint establishes tested behavior parity; it is not live macOS/cmux validation.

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
On this socket-restricted host, the runnable TypeScript subset was:

```sh
pnpm exec vitest run __tests__ --exclude __tests__/interoperability.test.ts \
  --testNamePattern '^(?!.*coordinator runtime boundary)'
```
