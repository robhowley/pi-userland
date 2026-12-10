# Parser regression replay

On 89 saved cases, Structured Return (SR) now returns **388,307 bytes**, down **77,738 bytes (16.7%)** from the parent and **118,998 bytes (23.5%)** from published 2.0.2. The 100-failure Minitest case now has 100 separate records, not 99. Most savings come from displaying the same diagnostic facts once, not reverting the evidence restored in 2.0.2.

## What was compared

- **Published:** npm `@robhowley/pi-structured-return@2.0.2` with its shipped macOS arm64 helper. The package files match [`215fccfdaf0540e1c6438bcd9539d36f98d61574`](https://github.com/robhowley/pi-userland/tree/215fccfdaf0540e1c6438bcd9539d36f98d61574/packages/pi-structured-return), whose package tree is unchanged from the `pi-structured-return-v2.0.2` tag (`7e56f5f36e40d1f25fb04fa24b1978ebb6cd21af`). Replay reproduced all 89 saved SR outputs byte for byte.
- **Parent:** `94ed7e93d05f2ab93e9935704218eb55e0433ef2`, which already compacts ordinary long pytest assertion bodies. It saved 41,260 bytes across six pytest cells relative to 2.0.2; the other 83 were identical. The combined repair makes no further size change on the saved pytest cells.
- **Combined:** this patch on that parent, using a source-matched helper built with Rust 1.88.0 and the Cargo lockfile. The replay fed the real tool handler the saved execution metadata and hash-checked stdout, stderr, combined logs and reports. It ran the selected native parser and actual formatter, preserving the original working directory and paths. It did not rerun benchmark commands or rewrite fixtures.

The matrix has 14 labels at 0, 1, 3, 5, 10 and 20 findings, plus five test runners at 100. Counts below are UTF-8 bytes of returned text, not transport JSON, tokens or timing. Quiet is a saved producer invocation, not an SR baseline: for example, Node uses `dot` rather than `spec`, pytest uses `--tb=line` rather than the JUnit report, and Swift uses LLVM rather than pretty diagnostics. Ruff's saved concise output includes 110 bytes of ANSI/OSC sequences per finding; at 20 it is 3,382 bytes as captured but 1,182 without those sequences. The GCC label is Apple's alias for the same Apple Clang 17 used by the Clang label, not GNU GCC coverage.

## Measured bytes

Each entry is **quiet / parent → combined**. Published matches the parent in this table except for pytest: published pytest is **3,587 / 12,923 / 62,764** bytes at 5 / 20 / 100 and **89,686** across its seven cells. `n/a` means the label was not measured at 100.

| Label             |            5 findings |              20 findings |               100 findings |                       All cells |
| ----------------- | --------------------: | -----------------------: | -------------------------: | ------------------------------: |
| Clang             |   360 / 1,319 → 1,231 |    1,440 / 4,042 → 3,865 |                        n/a |           2,808 / 9,164 → 8,737 |
| GCC (Apple Clang) |   360 / 1,315 → 1,227 |    1,440 / 4,038 → 3,861 |                        n/a |           2,808 / 9,142 → 8,715 |
| ESLint            |       965 / 974 → 774 |    1,807 / 2,895 → 2,030 |                        n/a |           4,837 / 6,798 → 5,173 |
| Go test           |     458 / 1,638 → 913 |    1,673 / 5,524 → 2,524 |    8,218 / 26,315 → 10,750 |        11,681 / 38,264 → 16,944 |
| javac             |   915 / 1,358 → 1,333 |    3,634 / 4,452 → 4,352 |                        n/a |           7,108 / 9,814 → 9,619 |
| Minitest          |   1,115 / 1,105 → 860 |    2,473 / 3,391 → 2,371 |    9,752 / 15,324 → 10,052 |        17,263 / 23,116 → 15,893 |
| mypy              |       390 / 755 → 755 |    1,565 / 1,916 → 1,916 |                        n/a |           3,047 / 4,984 → 4,984 |
| Node test         | 4,936 / 5,582 → 4,422 | 20,270 / 23,558 → 18,918 | 102,070 / 119,529 → 96,329 |     142,445 / 165,262 → 133,014 |
| Pyright           |     1,712 / 786 → 786 |    4,793 / 2,037 → 2,037 |                        n/a |          10,693 / 5,225 → 5,225 |
| pytest            | 2,222 / 2,112 → 2,112 |    6,633 / 7,013 → 7,013 |   30,154 / 33,019 → 33,019 |        45,962 / 48,426 → 48,426 |
| Ruff              |     856 / 1,060 → 715 |    3,382 / 3,261 → 1,801 |                        n/a |           6,657 / 7,488 → 4,717 |
| swiftc            |   796 / 1,911 → 1,666 |    3,184 / 8,423 → 7,443 |                        n/a |         6,204 / 16,233 → 14,322 |
| TypeScript        |       340 / 712 → 712 |    1,360 / 1,718 → 1,718 |                        n/a |           2,652 / 4,631 → 4,631 |
| unittest          | 3,996 / 4,485 → 4,140 | 15,647 / 16,926 → 15,546 |   77,808 / 83,327 → 76,427 |     108,763 / 117,498 → 107,907 |
| **Total**         |                       |                          |                            | **372,928 / 466,045 → 388,307** |

## Why 2.0.2 grew

[#296](https://github.com/robhowley/pi-userland/pull/296) made exit status and failure log/report references visible. [#297](https://github.com/robhowley/pi-userland/pull/297) restored JUnit/pytest detail and let the shared renderer show identities and bodies. [#298](https://github.com/robhowley/pi-userland/pull/298) supplied richer test evidence, [#299](https://github.com/robhowley/pi-userland/pull/299) restored compiler coordinates and context, and [#300](https://github.com/robhowley/pi-userland/pull/300) restored lint ranges and fixes. [#301](https://github.com/robhowley/pi-userland/pull/301) cut bytes, removing the echoed invocation and choosing smaller grouping and exact message references. Older-source replays and source comparisons explain what grew; they are not full benchmarks of historical releases. A smaller older or quiet output is not evidence that it carried the same facts.

## What changed and what stayed

**Correctness.** [Minitest](../__tests__/parsers/minitest-text.test.ts) now recognizes the unpadded `100) Failure:` header. `Contract2#test_contract_216` at `contract_2.rb:51` was folded into `test_contract_207`; recovering it took **15,324 → 15,352 bytes (+28)** before display compaction brought it to **10,052**. [mypy](../__tests__/parsers/mypy-json.test.ts) uses one-based displayed columns (`11` → `12`, `0` → `1`) while keeping raw offsets in IDs. The saved mypy 1.19.0 recipe was `mypy . --output json --no-incremental 1>&2`: a warm cache could emit plain output, and the SR reader takes NDJSON from stderr. Keep project arguments when using that version-specific workaround.

**Correctness outside the matrix.** Producer fixtures cover [Go](../__tests__/parsers/go-test-json.test.ts) assertions split across output events, [Node spec](../__tests__/parsers/node-test-text.test.ts) marker text and short or absent outer stacks, [Clang](../__tests__/parsers/clang-text.test.ts) include stacks that belong to the next diagnostic, [unittest](../__tests__/parsers/unittest-text.test.ts) chained or frame-shaped exception text, and [pytest](../__tests__/pytest-tracebacks.test.ts) short tracebacks with separate test and origin locations. Those repairs do not drive the savings on the ordinary saved cases.

**Presentation.** The [renderer](../extensions/structured-return/index.ts) folds only a complete matching Go failure envelope, keeping the name, duration, package and located assertion. It shows exact qualified Minitest and unittest IDs once; shortens only matching generated Node stack paths under the printed `cwd`; keeps Swift source and marker positions while removing an exact repeated primary annotation; and drops the phantom detail row made by splitting a final LF. See [producer rendering tests](../__tests__/compact-producers.test.ts) and [whitespace and detail tests](../__tests__/compact-output.test.ts). Clang's repeated count footers retain their multiplicity (`5 summaries: 1 error generated.`). [Ruff](../__tests__/parsers/ruff-json.test.ts) and [ESLint](../__tests__/parsers/eslint-json.test.ts) spell complete endpoints as `end: line:column` without changing diagnostic association, fix/suggestion data or partial-range fallback.

**No parser change needed.** javac and swiftc keep their source, caret/marker and notes; their saved parser JSON is unchanged. TypeScript and Pyright are unchanged throughout. TypeScript's added bytes versus quiet chiefly represent the visible exit and log reference, not a parser defect. The replay preserves the original exit, log and report references, and checks separate records even when findings share the same message.

## Verification and limits

All 89 cells replayed, with 65 parser results and 30 rendered outputs unchanged from the parent. The unchanged release validator flags 23 cells: it expects a time-free Go heading, separate Minitest/unittest name lines, or the old mypy column. A separate comparison checked the 417 affected rendered test records for identity, assertion and location (plus Go package/time and unittest traceback/origin) and all 39 mypy columns against raw offsets and source. This is a replay of one captured workload, not a guarantee of smaller output than quiet, equivalent content across modes, or general reporter coverage.
