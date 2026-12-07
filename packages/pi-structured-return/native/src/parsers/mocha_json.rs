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
        optional(&mut failure, "testId", test.get("fullTitle"));
        optional(&mut failure, "testName", test.get("title"));
        let test_file = test.get("file").and_then(Value::as_str);
        if let Some(file) = test_file {
            failure.insert("file".to_owned(), json!(relative(&ctx.cwd, file)));
        }
        if let Some((file, line)) = location {
            let file = relative(&ctx.cwd, &file);
            if test_file.is_none_or(|test_file| relative(&ctx.cwd, test_file) == file) {
                failure.insert("file".to_owned(), json!(file));
                failure.insert("line".to_owned(), json!(line));
            }
            failure.insert("origin".to_owned(), json!({"file":file,"line":line}));
        }
        let mut message = match err.get("message").filter(|v| !v.is_null()) {
            Some(value) => text(Some(value), "err.message")?,
            None => "test failed".to_owned(),
        };
        // JSON keeps object structure, array entries and string/number/null types.
        match (err.get("expected"), err.get("actual")) {
            (Some(expected), Some(actual)) => {
                message.push_str(&format!("\nexpected {expected}, got {actual}"));
            }
            (Some(expected), None) => message.push_str(&format!("\nexpected: {expected}")),
            (None, Some(actual)) => message.push_str(&format!("\nactual: {actual}")),
            (None, None) => {}
        }
        failure.insert("message".to_owned(), json!(message));
        failure.insert(
            "details".to_owned(),
            json!(serde_json::to_string_pretty(err).map_err(|e| e.to_string())?),
        );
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
    let mut summary = if status == "fail" {
        format!("{} failed, {} passed", js_string(failed), js_string(passed))
    } else {
        format!("{} passed", js_string(passed))
    };
    if number(stats.get("pending")) > 0.0 {
        summary.push_str(&format!(", {} pending", js_string(stats.get("pending"))));
    }
    Ok(result("mocha", status, summary, failures, ctx))
}
