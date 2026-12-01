# Native session reader

`readSession` now uses an in-process Rust Node-API addon. The public TypeScript
function still returns the same compact session tree, including its `Map` of
entries. Evidence selection, context edits, quote offsets, checkpoints, page
construction, review orchestration, storage, and model calls remain in their
existing TypeScript modules.

## Installed package

The package includes these binaries:

| Platform            | Asset                                     | Deployment floor |
| ------------------- | ----------------------------------------- | ---------------- |
| macOS Apple Silicon | `native/darwin-arm64/session-reader.node` | macOS 11         |
| macOS Intel         | `native/darwin-x64/session-reader.node`   | macOS 11         |
| Linux ARM64         | `native/linux-arm64/session-reader.node`  | glibc 2.28       |
| Linux x64           | `native/linux-x64/session-reader.node`    | glibc 2.28       |

Node 22.19 or later remains required. Supported installed packages need no Rust
toolchain, install-time compilation, external helper process, or binary download.
The addon is loaded lazily from the installed package's own directory. Its
Node-API 9 interface is independent of Node's changing V8 ABI.

An unavailable or incompatible asset produces an explicit reader error with a
local rebuild instruction. The frozen TypeScript reader under `__tests__/fixtures`
is an independent test oracle, not a production fallback. Linux musl and Windows
are not covered by the bundled release binaries.

Windows and musl are unsupported. The release build script accepts only the four
listed targets.

## Source layout

- `native/session-reader/`: Rust crate, exact dependency lockfile, and unit tests.
- `extensions/remembrancer/native-reader.ts`: package-relative loading, limit
  encoding, and the compact JSON request/response boundary.
- `extensions/remembrancer/evidence.ts`: existing public API, `Map` reconstruction,
  and historical error classification.
- `__tests__/native-reader.test.ts`: differential and installed-layout tests.
- `__tests__/fixtures/legacy-session-reader.ts`: the original reader frozen from
  pi-userland `a38afca0cd053fa8a35d1b5bff1da3168fc787f0`.
- `native/<platform>/build.json`: binary hashes and a source fingerprint per target.

The addon reads raw session files itself. Only the request and compact retained
tree cross into JavaScript; discarded tool results, image data, and unknown
payloads do not become JavaScript objects. The scanner validates all JSON,
including discarded fields, while retaining spans only for selected fields.
Retained strings use JavaScript-compatible UTF-16, including isolated surrogate
code units. Ignored nesting is scanned iteratively.

## Behavior that must stay intact

The native implementation retains the reader's existing two-pass SHA-256 check,
opening file extent, path/file identity checks, and timestamp checks. Appends are
handled according to the original opening-extent contract. Historical review
still checks the live file against the exact retained prefix and requires that
prefix to end at a record boundary.

The raw record limit is enforced while accumulating bytes. Retained metadata,
visible text, entry count, leaf count, and branch expansion keep their existing
limits and accounting. Tree validation, insertion and leaf order, duplicate JSON
property behavior, malformed UTF-8 replacement, line numbering, blank lines,
context edits, and error categories are covered by parity tests. Aggregate review
budgets still belong to TypeScript.

Filesystem errors preserve the error codes used by existing callers. Their
platform-specific diagnostic wording can differ from Node's original wording.
Historical failures still use the existing TypeScript `InvalidSessionError`
classification.

The addon is synchronous, matching `readSession` today. It reduces parsing and
retained-payload overhead, but does not make the foreground event loop
asynchronous. Cancellation/offloading, avoiding repeated reads, and the remaining
TypeScript improvements have separate backlog tickets.

## Build and verify from source

From `packages/pi-remembrancer`, with Rust/Cargo 1.94.0 and the platform's native
linker installed (`rustup component add rust-docs` is also required):

```shell
npm run build:native
npm run test:native
npm run check:native
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
```

`build:native` uses the checked-in Cargo lockfile, builds the current Rust host
target in release mode, copies the library to the installed asset path, updates
its manifest entry, and smoke-tests it on the matching host. Rust is needed only
for building and native unit tests. Ordinary package tests require a source-built host addon and fail if it is absent.

The Rust unit-test gate is required: deterministic file-mutation tests now live
at the native filesystem boundary, where JavaScript `node:fs` mocks cannot reach.
Run it together with the TypeScript suite when changing the reader.

The reusable `.github/workflows/remembrancer-native.yml` builds from the selected
commit and runs Rust tests, mutation proofs, TypeScript differential tests, and
packed-consumer checks on all four native runner architectures. Package CI has no
path filters, so reader tests and packaging scripts always trigger its blocking gate. The
existing package CI also runs the package's `pack:smoke` script, which checks an
actual packed and relocated installation.

Release Please and recovery build artifacts from each release tag's immutable
commit, then assemble all four tested targets before publishing. Binaries and
build manifests are generated and gitignored. Archive binaries are not used.

License reports are also generated and gitignored. Builds copy the pinned Rust
1.94.0 standard-library report and accompanying license texts from that toolchain,
and collect every locked crate's notices (including assembly source headers).
The five napi crates omit their repository license from their archives; its exact
upstream text is retained under `native/licenses/`, with version and VCS-commit
checks in the generator. Reports and lockfile coverage travel with the native
artifacts, so release and recovery verification need no Rust installation or
crate cache. Each binary manifest binds the transported reports' provenance hash.
Linux CI uses cargo-zigbuild 0.24.1 and Zig 0.15.2 with the `.2.28` target
suffix, checks required GLIBC symbols are at most 2.28, and runs the relocated
packed consumer in AlmaLinux 8 (asserting glibc 2.28) on both native Linux
architectures before uploading artifacts. Reproduce the runtime check with
`node scripts/pack-smoke.mjs --host --glibc-228` on Linux with Docker.
macOS builds set `MACOSX_DEPLOYMENT_TARGET=11.0`; its minimum OS is not tested.

On ARM64, sha2's `asm` feature enables SHA-256 CPU acceleration with runtime
CPU detection and a software fallback. No build-time CPU feature assumption is
added.

For a local host-only packed-consumer check, run
`node scripts/pack-smoke.mjs --host`. This explicitly checks only your host;
release prepack and assembly require every supported asset. Neither install nor
runtime downloads or compiles an addon.

`npm pack` verifies every supported binary against the current source and
manifest, and smoke-tests the local target when available. Rebuild all release
targets after editing Rust source or dependencies; a local host build refreshes
only its own asset. Package file selection includes the Rust source, lockfile,
build scripts, and assets, while excluding Cargo build directories.
Builds remap local source/cache paths in diagnostics and use a stable macOS
library install name. The runtime loader still selects the actual package asset
by its absolute package-relative path.

## Reproduce the local performance comparison

In a development checkout with the monorepo's TypeScript dependency installed:

```shell
node benchmarks/native-reader.mjs 5 > native-reader-results.json
```

The harness generates ordinary sessions, a 199 MiB tool/image archive, and an
8,000-message visible-text session. It compares the complete compact tree against
the frozen TypeScript reader, runs each observation in a fresh process, and
reports medians plus raw observations. Timings include lazy addon loading,
compact JSON transfer, and `Map` reconstruction. Memory is whole-process peak RSS;
the filesystem cache is warm. The 100-read case repeatedly reads one ordinary
file. These synthetic measurements are useful for regression investigation, not
universal speedup promises or fixed CI thresholds.
