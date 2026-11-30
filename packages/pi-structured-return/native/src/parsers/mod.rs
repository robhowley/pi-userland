use crate::common::Context;
use serde_json::Value;
mod ava_text;
mod bandit_json;
mod black_text;
mod cargo_build;
mod cargo_test;
mod checkstyle_xml;
mod clang_text;
mod compiler_helpers;
mod dbt_json;
mod dotnet_build_text;
mod eslint_json;
mod go_test_json;
mod hadolint_json;
mod htmlhint_json;
mod isort_text;
mod javac_text;
mod json_support;
mod jsonlint_text;
mod junit_xml;
mod markdownlint_json;
mod minitest_text;
mod mocha_json;
mod mypy_json;
mod node_test_text;
mod npm_audit_json;
mod prettier_text;
mod pylint_json;
mod pyright_json;
mod rspec_json;
mod rubocop_json;
mod ruff_json;
mod shellcheck_json;
mod stylelint_json;
mod swiftc_text;
mod tail_fallback;
mod test_helpers;
mod tidy_text;
mod tsc_text;
mod unittest_text;
mod vale_json;
mod vitest_json;
mod xml_support;
pub fn parse(id: &str, ctx: &Context) -> Result<Value, String> {
    match id {
        "ava-text" => ava_text::parse(ctx),
        "bandit-json" => bandit_json::parse(ctx),
        "black-text" => black_text::parse(ctx),
        "cargo-build" => cargo_build::parse(ctx),
        "cargo-test" => cargo_test::parse(ctx),
        "checkstyle-xml" => checkstyle_xml::parse(ctx),
        "clang-text" => clang_text::parse(ctx),
        "dbt-json" => dbt_json::parse(ctx),
        "dotnet-build-text" => dotnet_build_text::parse(ctx),
        "eslint-json" => eslint_json::parse(ctx),
        "go-test-json" => go_test_json::parse(ctx),
        "hadolint-json" => hadolint_json::parse(ctx),
        "htmlhint-json" => htmlhint_json::parse(ctx),
        "isort-text" => isort_text::parse(ctx),
        "javac-text" => javac_text::parse(ctx),
        "jsonlint-text" => jsonlint_text::parse(ctx),
        "junit-xml" => junit_xml::parse(ctx),
        "markdownlint-json" => markdownlint_json::parse(ctx),
        "minitest-text" => minitest_text::parse(ctx),
        "mocha-json" => mocha_json::parse(ctx),
        "mypy-json" => mypy_json::parse(ctx),
        "node-test-text" => node_test_text::parse(ctx),
        "npm-audit-json" => npm_audit_json::parse(ctx),
        "prettier-text" => prettier_text::parse(ctx),
        "pylint-json" => pylint_json::parse(ctx),
        "pyright-json" => pyright_json::parse(ctx),
        "rspec-json" => rspec_json::parse(ctx),
        "rubocop-json" => rubocop_json::parse(ctx),
        "ruff-json" => ruff_json::parse(ctx),
        "shellcheck-json" => shellcheck_json::parse(ctx),
        "stylelint-json" => stylelint_json::parse(ctx),
        "swiftc-text" => swiftc_text::parse(ctx),
        "tail-fallback" => tail_fallback::parse(ctx),
        "tidy-text" => tidy_text::parse(ctx),
        "tsc-text" => tsc_text::parse(ctx),
        "unittest-text" => unittest_text::parse(ctx),
        "vale-json" => vale_json::parse(ctx),
        "vitest-json" => vitest_json::parse(ctx),
        _ => Err(format!("unknown parser: {id}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn junit_derives_missing_counts_and_preserves_empty_failures() {
        let directory = std::env::temp_dir().join(format!("sr-rust-test-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let report = directory.join("junit.xml");
        fs::write(
            &report,
            "<testsuite><testcase name=\"broken\"><failure/></testcase></testsuite>",
        )
        .unwrap();
        let ctx = Context {
            command: String::new(),
            argv: vec![],
            cwd: directory.to_string_lossy().into_owned(),
            artifact_paths: vec![report.to_string_lossy().into_owned()],
            stdout_path: String::new(),
            stderr_path: String::new(),
            log_path: String::new(),
        };
        let parsed = parse("junit-xml", &ctx).unwrap();
        fs::remove_dir_all(directory).unwrap();
        assert_eq!(parsed["status"], "fail");
        assert_eq!(parsed["summary"], "1 failed, 0 passed");
        assert_eq!(parsed["failures"].as_array().unwrap().len(), 1);
    }
}
