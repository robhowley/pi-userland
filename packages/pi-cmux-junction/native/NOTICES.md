# Native attribution

`THIRD_PARTY_LICENSES.txt` covers the locked Cargo sources and Rust standard
library used by the coordinator. Regenerate it when dependencies or the release
compiler change. Do not copy a whole Rust toolchain copyright inventory.

## Generate and check

Use Python 3.11+ and the release compiler, currently Rust 1.88.0:

```sh
cd /absolute/path/to/pi-userland/packages/pi-cmux-junction
rustup component add rust-docs --toolchain 1.88.0
RUSTUP_TOOLCHAIN=1.88.0 pnpm notices:generate
RUSTUP_TOOLCHAIN=1.88.0 pnpm notices:check
```

`rustc` must be on PATH. `RUSTC`, `RUSTUP_TOOLCHAIN` and `CARGO_HOME` are respected.
The generator uses only Python's standard library. It reads the installed
`COPYRIGHT-library.html` and referenced in-tree license texts, fetches Rust's
`library/Cargo.lock` at the compiler's full commit, and reads registry archives.
Archive bytes must match their lockfile checksums. Cached Cargo archives are
preferred; missing archives come from `https://static.crates.io`. Other downloads
are cached under `$XDG_CACHE_HOME/pi-junction-notices` (default `~/.cache`). Delete
that directory to repeat the download. No extracted cached source is trusted.
Network access is needed on a cold cache, not during package installation.

`--check` regenerates in memory and fails on any difference, including third-party
versions, sources, checksums, inventory, compiler commit, source notices and notice
hashes. The locked third-party inventory fingerprint hashes sorted lines of
`name`, `version`, `source` and `checksum`, separated by tabs and ending in a newline.
It excludes the coordinator's own version, so Release Please can bump npm and
Cargo versions without regenerating third-party attribution. CI checks existing
notices with the same compiler as the native build; it does not rewrite them.
Each notice-file mapping records its original SHA-256. Repeated texts share a body only when their words
and punctuation match, ignoring whitespace. Explicit Apache and MIT boundaries
allow copyrights, appendices and exceptions to remain separately mapped in source
order. Every split is checked against the original non-whitespace text.

Build metadata records the actual `rustc --version` and notice-file digest.
Notice validation checks the locked external inventory without requiring Rust on
the consumer's PATH. Separately, binary verification still rejects any changed
manifest/lock or native source, changed notices, own-version changes and compiler
mismatches. A version-only release therefore requires rebuilt binaries, not new
attribution. A source build with a different compiler remains possible, but its
attribution must be regenerated
before package verification succeeds. Packed-consumer smoke checks require both
the notices and these regeneration instructions in the npm archive.

## Scope and evidence

- **Native dependencies:** every registry package in `native/Cargo.lock`, not just
  direct dependencies. Include target-conditional and build dependencies because
  the package distributes native source and supports source builds. Cargo sources
  themselves are downloaded dependencies, not vendored in npm. Complete license,
  copyright, copying, authors and notice files (including license directories and
  manifest `license-file` paths) are retained without choosing one side of dual
  licensing. New dependency sources or missing notice files fail generation.
- **Standard library:** the installed Rust 1.88.0
  `share/doc/rust/COPYRIGHT-library.html` is a library-only inventory. Rust's
  [copyright generator](https://github.com/rust-lang/rust/blob/1.88.0/src/tools/generate-copyright/src/main.rs)
  filters in-tree files to `library` and collects only library manifest dependencies.
  All its in-tree copyright/exception mappings and dependency notice files remain.
- **Missing optional-library notices:** compare that inventory with Rust's
  [library lock](https://github.com/rust-lang/rust/blob/1.88.0/library/Cargo.lock).
  Five registry entries are absent from the HTML: `addr2line 0.24.2`, `adler2 2.0.0`,
  `memchr 2.7.4`, `miniz_oxide 0.8.8` and `object 0.36.7`. Their locked archives
  supply the supplement. Rust's [std manifest](https://github.com/rust-lang/rust/blob/1.88.0/library/std/Cargo.toml)
  declares optional backtrace dependencies; its [library manifest](https://github.com/rust-lang/rust/blob/1.88.0/library/Cargo.toml)
  describes their release-build settings. The installed macOS sysroots also
  contain these rlibs. Absence from the HTML is not proof of absence from binaries.
- **Not shipped:** rustc, Cargo, rustdoc, Clippy, LLVM executables and their
  dependency inventories. Compiler-builtins' complete combined license and LLVM
  exception remain, because builtins are standard-library dependencies. Excluding
  the LLVM tool inventory does not exclude linked runtime code's notices.

The standard-library inventory is deliberately a conservative superset, not a
linker map. It retains other-target entries (including SGX, WASI and Windows),
build/test entries and unique notices. Some other-target entries have only a
license expression in Rust's inventory. They are not claims that those components
are shipped: the std manifest gates SGX/WASI/UEFI/Hermit dependencies by target;
published binaries are macOS-only. No attempt is made to infer which individual
functions survive LTO or to remove uncertain library notices. This is technical
source attribution, not a legal guarantee.
