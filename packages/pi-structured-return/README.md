# pi-structured-return

A Rust-powered [Pi](https://pi.dev/) extension that runs commands, extracts supported diagnostics, and saves full logs. Adds the `structured_return` tool. Output size depends on the invocation and retained evidence, not just the tool name.

## Installation

```bash
pi install npm:@robhowley/pi-structured-return
```

Supports macOS 11+ and Linux on x64/arm64. Windows is not supported.

For a noisy run, preserve the project's command and scope and select its output format:

```js
structured_return({
  command: 'node --test --test-reporter=spec test_math.mjs',
  cwd: '/absolute/project',
  parseAs: 'node-test-text',
});
```

Use `bash` instead when native output is already short. This small Node example is **not** a size win; see the measured comparison below.

## Choose by invocation

- **Node 24.22.3:** `node --test --test-reporter=spec <args>` works with `node-test-text`. The checked-in three-test fixture retains both failed identities, test/origin locations, assertion operands and complete diagnostic bodies. Native spec output is smaller on this fixture. Prefer `bash` if that readable output suffices; use SR when parsed diagnostics and saved logs are useful.
- **Ruff 0.15.6:** `ruff check <args> --output-format=concise` is a short native option for messages, locations and counts. It does not carry JSON's complete end range or edit object. Use `ruff check <args> --output-format=json` with `ruff-json` when those supplied facts matter. The one-finding JSON fixture below is also smaller natively than the full SR return. Neither recipe applies fixes.
- **Vitest:** use `vitest run <args> --reporter=json` with `vitest-json`, leaving JSON on stdout. `--outputFile` redirects the report away from this parser's input. Do not use `--reporter=minimal`: installed Vitest 3.2.4 rejected that reporter.
- **JUnit:** use a run-unique report path when the producer supports it and pass that path in `artifactPaths`. Missing or unchanged reports cannot prove a clean current run. Shared paths/globs cannot establish authorship against a concurrent writer. Keep Gradle/Maven report globs and module scope intact.

These are invocation-specific observations, not a replacement for project scripts, configuration, environment or selectors. Do not switch a build to a type check, suppress warnings, install reporters, or rerun a command just to make its output smaller.

See the shipped skill's [command recipes](skills/structured-return/SKILL.md#command-recipes) for supported formats and built-in `parseAs` IDs, and [JUnit reports](skills/structured-return/SKILL.md#junit-reports) for report-file commands. All existing parsers remain available.

## Reproduce the comparisons

From a source checkout with workspace dependencies already installed, Rust 1.88.0, Node and Ruff on PATH:

```bash
scratch=$(mktemp -d)
cargo +1.88.0 build --offline --locked \
  --manifest-path packages/pi-structured-return/native/Cargo.toml \
  --target-dir "$scratch/target" --message-format=json
STRUCTURED_RETURN_NATIVE="$scratch/target/debug/structured-return-native" \
  node packages/pi-structured-return/benchmarks/verified-guidance.mjs "$scratch/results"
```

The offline build requires cached Cargo dependencies. Supply exactly one output directory that does not yet exist (`"$scratch/results"` above). Its parent must exist; an existing destination is refused without modifying its files. Use a new destination for each run.

The script uses the workspace's existing Vitest/Vite loader and copies checked-in fixtures to scratch. It prints the evidence directory first, saves each live invocation, native capture and complete returned result, then checks the selected parser and distinguishing fixture diagnostics before writing `measurements.json`. An unexpected result fails with that evidence retained and no measurements published. Inspect saved text with `wc -c "$scratch/results/"*/{native,returned}.txt`.

Live commands, run once each inside the corresponding scratch directory:

```bash
node --test --test-reporter=spec test_math.mjs
ruff check --isolated --output-format=json lint_check.py
```

`--isolated` excludes local Ruff configuration only for this fixture comparison. Do not add it to a project's existing lint command. To inspect the shorter native message-only alternative on the same copied fixture:

```bash
(cd "$scratch/results/ruff-json" && ruff check --isolated --output-format=concise lint_check.py)
```

All three commands intentionally exit 1 on these fixtures. Compare facts and exits before bytes. The concise Ruff alternative lacks the full edit object, so it is not an equivalent replacement when fix details are required.

### Observed results

Measured on macOS arm64, package source after the diagnostic-retention and compact-rendering fixes (2.0.1 source checkout), Rust 1.88.0, Node 24.22.3 and Ruff 0.15.6. These are UTF-8 bytes, **not token counts**. SR includes the entire `content[0].text`, including cwd, nonzero exit and log reference, with no added newline. Native is the same execution's captured combined output, without that SR context. Paths and timings change live totals.

| Case                    | Native bytes | Complete SR bytes |           Exit | Scope                                                                               |
| ----------------------- | -----------: | ----------------: | -------------: | ----------------------------------------------------------------------------------- |
| Node spec, live         |        2,171 |             2,477 |              1 | Checked-in `benchmarks/test-runners/node-test/test_math.mjs`, 1 pass and 2 failures |
| Ruff JSON, live         |          826 |               876 |              1 | Checked-in `benchmarks/linters/lint_check.py`, one F841 finding with an unsafe fix  |
| Cargo fixture replay    |          955 |               518 | 101 (supplied) | Saved Rust 1.88.0 output, 1 failure and 1 ignored test                              |
| unittest fixture replay |        1,303 |             1,168 |   1 (supplied) | Saved Python 3.13.18 output, 1 failure and 1 error                                  |

The replay rows are **not live producer benchmarks**. The script parses `__tests__/fixtures/cargo-test/native-1.88.0.txt` and `__tests__/fixtures/unittest/diagnostics.txt` with controlled cwd `/project` and log reference `/benchmark/combined.log`. That illustrative log reference is not a real captured run; the original fixture text is saved as `native.txt`. These reproduce the corrected full-text measurements, not the earlier association-losing renderer. Cargo retains captured output, the custom multiline assertion and both arrays; unittest retains both qualified identities, failure/error kinds, traceback locations and complete diff. Primary messages either appear in full or explicitly refer to exact lines in a labelled details block.

Node and Ruff lose this small-run byte comparison. Ruff's finding location, rule, end range, fix applicability and every edit survive; URL/noqa metadata remain in the raw log, not the displayed diagnostic. Node retains diagnostic bodies but does not reproduce passing-test names or timing/footer telemetry. The columns therefore compare actual output sizes, not byte-for-byte semantic equivalence of every producer field. No universal reduction, larger-suite scaling, native-passthrough equivalence, other-platform performance or RTK/tokf comparison is claimed.

Regression coverage, from the package directory with the same built helper:

```bash
STRUCTURED_RETURN_NATIVE="$scratch/target/debug/structured-return-native" \
  pnpm exec vitest run __tests__/verified-guidance.test.ts \
  __tests__/compact-output.test.ts __tests__/native-runtime.test.ts \
  __tests__/parsers/node-test-text.test.ts --reporter=json
```

## How it works

`structured_return` is separate from `bash`: it does not intercept calls, rewrite commands or execute a second native comparison. Rust captures stdout/stderr and parses supported reports; TypeScript renders the result. The combined log concatenates stdout and stderr, not a time-interleaved stream.

- The tool call retains the invocation; returned text does not repeat it.
- Failures, warnings and incomplete results include log references. Report-file evidence paths are retained when relevant.
- An unmatched successful command returns `command completed; no parser matched`, with its log path in details. An unmatched unsuccessful command returns the last 200 log lines and a log reference.
- Parse errors and missing/stale reports are not evidence of success. Process outcome remains separate from report availability.

Full logs remain on disk. Read a bounded section when displayed diagnostics are insufficient. The internal parsed result carries `tool`, `status`, `summary`, findings and optional identity/location/detail fields; the tool's `details` carries actual exit, termination/cancellation, stdout/stderr/combined log paths and report paths. Not every producer supplies every field.

## Native engine

- Prebuilt binaries ship with npm. No Rust toolchain or install-time downloads required.
- Linux binaries support glibc and musl; Node/Pi requirements still apply.
- There is no TypeScript runtime fallback.

### Building and publishing

Source checkouts require Rust 1.88.0 via rustup. Linux also needs `musl-gcc` and the host's Rust musl target.

```bash
pnpm install --frozen-lockfile
pnpm --filter @robhowley/pi-structured-return build
```

Build before testing or loading the extension. CI assembles all four platform binaries for publishing; `prepack` rejects incomplete or stale artifacts.
