use super::test_helpers::{js_string, number, optional, stack_location, text, without_failures};
use crate::common::{read_file, relative, result, trim, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stdout = read_file(&ctx.stdout_path)?;
    let stdout = trim(&stdout);
    if stdout.is_empty() {
        return Ok(without_failures("mocha", "error", "no output", ctx));
    }
    let report: Value = match super::json_support::parse_json(stdout) {
        Ok(value) => value,
        Err(_) => {
            return Ok(without_failures(
                "mocha",
                "error",
                "failed to parse mocha JSON output",
                ctx,
            ))
        }
    };
    let tests = report
        .get("failures")
        .and_then(Value::as_array)
        .ok_or("Mocha failures must be an array")?;
    let mut failures = Vec::new();
    for test in tests {
        let err = test
            .get("err")
            .filter(|value| !value.is_null())
            .ok_or("Mocha test err is missing")?;
        let location = stack_location(err.get("stack"))?;
        let mut failure = Map::new();
        optional(&mut failure, "id", test.get("fullTitle"));
        if let Some((file, line)) = location {
            failure.insert("file".to_owned(), json!(relative(&ctx.cwd, &file)));
            failure.insert("line".to_owned(), json!(line));
        }
        let message = if err.get("actual").is_some() && err.get("expected").is_some() {
            format!(
                "expected {}, got {}",
                js_string(err.get("expected")),
                js_string(err.get("actual"))
            )
        } else {
            let message = match err.get("message").filter(|v| !v.is_null()) {
                Some(value) => text(Some(value), "err.message")?,
                None => "test failed".to_owned(),
            };
            message.split('\n').next().unwrap_or("").trim().to_owned()
        };
        failure.insert("message".to_owned(), json!(message));
        optional(
            &mut failure,
            "rule",
            err.get("code")
                .filter(|v| !v.is_null())
                .or_else(|| err.get("name")),
        );
        failures.push(Value::Object(failure));
    }
    let stats = report
        .get("stats")
        .filter(|v| !v.is_null())
        .ok_or("Mocha stats are missing")?;
    let failed = stats.get("failures");
    let passed = stats.get("passes");
    let status = if number(failed) > 0.0 { "fail" } else { "pass" };
    let summary = if status == "fail" {
        format!("{} failed, {} passed", js_string(failed), js_string(passed))
    } else {
        format!("{} passed", js_string(passed))
    };
    Ok(result("mocha", status, summary, failures, ctx))
}
