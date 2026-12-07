---
name: structured-return
description: Choose compact, machine-readable commands across common test, lint, build, and log workflows. Use when raw terminal output would be noisy and the agent should prefer json, junit/xml, porcelain, quiet, no-pretty, or narrow-scope command forms.
---

# structured-return

Choose by invocation, not tool name. Use `structured_return` for noisy supported output or saved-log access; use `bash` when native output is already short. Full structured results can be larger on small runs. For missing diagnostics, inspect a bounded section of the saved log.

## Rules

Inspect the project's scripts/config first. Preserve its working directory, local tool runner, environment, setup steps, configuration, and scope. Invoke the tool directly only when equivalent; otherwise retain the wrapper and pass output flags through it.

Prefer a focused check unless the task requires broader coverage. Change output formatting, not the work requested: do not turn builds into type checks, remove required steps, or install a reporter just to shorten output.

Use the built-in `parseAs` ID below for the command's output format.

Preserve existing arguments in every recipe. Use only known flags. For an unsupported format, prefer concise plain/no-color output; requesting JSON alone does not make the tail fallback parse it.

Supply `artifactPaths` when results are written to files. Paths/globs are relative to `cwd`; use the actual paths for this run and avoid unrelated old reports. Preserve the checker's exit status through any pipeline.

## Invocation

```js
structured_return({
  command: 'pytest tests/unit --junitxml=.tmp/report.xml',
  parseAs: 'junit-xml',
  artifactPaths: ['.tmp/report.xml'],
});
```

Set `cwd` when needed; omit `artifactPaths` for output read directly from stdout/stderr.

## Verified invocation choices

- Node 24.22.3: `node --test --test-reporter=spec <args>` works with `node-test-text`. Native spec output is smaller on the checked-in three-test fixture. Use `bash` when that readable output suffices; use SR for parsed diagnostics and saved logs, not a guaranteed size reduction.
- Ruff 0.15.6: `ruff check <args> --output-format=concise` is a short native option for messages, locations and counts. Use `bash` for that output. It lacks JSON's full end range and edit object; keep `--output-format=json` with `ruff-json` when those facts matter. SR is larger on the checked-in one-finding JSON fixture. Neither command applies fixes.
- Vitest 3.2.4: `--reporter=minimal` is invalid. Keep the JSON recipe below; do not add `--outputFile`, since this parser reads stdout rather than a report file.
- JUnit: prefer a run-unique report path where supported, and use the same path in `artifactPaths`. Unchanged reports do not prove this run's result; shared paths/globs cannot establish authorship against concurrent writers. Preserve module selectors and multi-report globs.

These are limited fixture/version observations. Keep project configuration and scope; do not add Ruff's benchmark-only `--isolated` flag to a project recipe. See [reproducible comparisons](../../README.md#reproduce-the-comparisons) for commands, complete returned UTF-8 measurements (including losses), and saved-fixture versus live-run limits. All parsers remain available.

## Command recipes

`<args>` stands for the project's existing paths, filters, flags, and configuration. Keep its local runner (for example, `pnpm exec`, `uv run`, or `bundle exec`) where needed.

| Command/output form                                          | `parseAs`           |
| ------------------------------------------------------------ | ------------------- |
| `ruff check <args> --output-format=json`                     | `ruff-json`         |
| `mypy <args> --output json`                                  | `mypy-json`         |
| `htmlhint --format json <args>`                              | `htmlhint-json`     |
| `isort --check --diff <args>`                                | `isort-text`        |
| `npm audit --json`                                           | `npm-audit-json`    |
| `jsonlint <file>`                                            | `jsonlint-text`     |
| `tidy -errors <args>`                                        | `tidy-text`         |
| `vale --output JSON <args>`                                  | `vale-json`         |
| `prettier --check <args>`                                    | `prettier-text`     |
| `markdownlint --json <args>`                                 | `markdownlint-json` |
| `black --check <args>`                                       | `black-text`        |
| `bandit -f json <args>`                                      | `bandit-json`       |
| `gcc <args>`, `g++ <args>`, `clang <args>`, `clang++ <args>` | `clang-text`        |
| `dotnet build <args>`                                        | `dotnet-build-text` |
| `javac <args>`                                               | `javac-text`        |
| `pyright --outputjson <args>`                                | `pyright-json`      |
| `tsc <args> --pretty false`                                  | `tsc-text`          |
| `pylint <args> --output-format=json`                         | `pylint-json`       |
| `shellcheck <args> --format=json`                            | `shellcheck-json`   |
| `rubocop <args> --format json`                               | `rubocop-json`      |
| `swiftc <args>`                                              | `swiftc-text`       |
| `hadolint <args> --format json`                              | `hadolint-json`     |
| `stylelint <args> --formatter json`                          | `stylelint-json`    |
| `node --test --test-reporter=spec <args>`                    | `node-test-text`    |
| `ava <args> --no-color`                                      | `ava-text`          |
| `mocha <args> --reporter json`                               | `mocha-json`        |
| `python3 -m unittest <args>`                                 | `unittest-text`     |
| `go test -json <args>`                                       | `go-test-json`      |
| `vitest run <args> --reporter=json`                          | `vitest-json`       |
| `eslint <args> -f json`                                      | `eslint-json`       |
| `bundle exec rspec <args> --format json`                     | `rspec-json`        |
| `ruby <minitest args>`                                       | `minitest-text`     |
| `dbt run/test/compile <args> --log-format json`              | `dbt-json`          |
| `cargo build <args> --message-format=json`                   | `cargo-build`       |
| `cargo test <args>`                                          | `cargo-test`        |
| `checkstyle -c <config.xml> -f xml <files>`                  | `checkstyle-xml`    |
| `ktlint <files> --reporter=checkstyle`                       | `checkstyle-xml`    |

For dbt, choose one subcommand; compile returns compiled SQL. For Cargo test compilation errors in ordinary test targets, use `cargo test --no-run --message-format=json` with `parseAs: "cargo-build"` and the same relevant Cargo package/features/target selection. For doctests or incompatible selections, inspect the saved log instead. Use `tsc --noEmit` or `swiftc -typecheck` only for type-check tasks.

## JUnit reports

Use `parseAs: "junit-xml"` and the corresponding `artifactPaths`. Globs aggregate matching reports; Gradle and Maven write one XML per class, so retain their globs.

| Command/output form                                                                    | `artifactPaths` entry                |
| -------------------------------------------------------------------------------------- | ------------------------------------ |
| `pytest <args> --junitxml=.tmp/report.xml`                                             | `.tmp/report.xml`                    |
| `gradle test <args>`                                                                   | `build/test-results/test/TEST-*.xml` |
| `mvn <args> test`                                                                      | `target/surefire-reports/TEST-*.xml` |
| `dotnet test <args> --logger "junit;LogFilePath=.tmp/report.xml"`                      | `.tmp/report.xml`                    |
| `JEST_JUNIT_OUTPUT_FILE=.tmp/junit.xml jest <args> --reporters=jest-junit`             | `.tmp/junit.xml`                     |
| `PLAYWRIGHT_JUNIT_OUTPUT_FILE=.tmp/report.xml playwright test <args> --reporter=junit` | `.tmp/report.xml`                    |
| `vendor/bin/phpunit <args> --log-junit .tmp/report.xml`                                | `.tmp/report.xml`                    |
| `vendor/bin/pest <args> --log-junit .tmp/report.xml`                                   | `.tmp/report.xml`                    |
| `swift test <args> --xunit-output .tmp/report.xml`                                     | `.tmp/report.xml`                    |
| Xcode pipeline below                                                                   | `.tmp/report.junit.xml`              |

For Gradle/Maven modules, prefix the artifact pattern with the selected module directory, or `*/` when running across modules. Preserve selectors such as `--tests`, `-Dtest`, and `-pl`.

Gradle/Maven may reuse unchanged reports; those cannot prove current results, even when the command exits 0.

.NET needs `JunitXml.TestLogger`; Jest needs `jest-junit`; Xcode needs `xcbeautify`. Use these when available; otherwise choose an existing reporter or plain fallback. .NET test namespaces improve reported class names.

For Xcode, preserve the project's scheme and destination; use `xcodebuild -showdestinations -scheme <scheme>` if needed. Run the pipeline through Bash with `pipefail` so a failed build remains a failure. For Swift packages, `--xunit-output` requires Swift 5.7+.

Other JUnit producers work with the same parser when given their actual output file. For Go, prefer the built-in JSON recipe above.

Xcode command form (substitute and quote the project's arguments):

```bash
bash -o pipefail -c 'xcodebuild test <args> 2>&1 | xcbeautify --report junit --output .tmp'
```

## Usually compact

Use `bash` for short output from `flake8`, `ruff format --check`, `go build`, `go vet`, `golangci-lint run`, `yamllint`, `pydocstyle`, and `vulture`. If a run may produce substantial output, use `structured_return` to retain logs and bound the response.
