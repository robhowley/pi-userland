use super::json_support::{
    copy_field, js_string, no_output, number, read_json, relative_input, required_array,
    required_string,
};
use super::test_helpers::stack_location;
use crate::common::{relative, result, truthy, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let report = read_json(&ctx.stdout_path, Value::Null)?;
    if !truthy(&report) {
        return Ok(no_output("vitest", ctx));
    }
    let mut failures = Vec::new();
    let mut suite_failures = 0;
    for suite in required_array(report.get("testResults"), "testResults")? {
        let before = failures.len();
        for test in required_array(suite.get("assertionResults"), "assertionResults")? {
            if test.get("status").and_then(Value::as_str) != Some("failed") {
                continue;
            }
            let messages = required_array(test.get("failureMessages"), "failureMessages")?;
            let fallback = vec![json!("test failed")];
            let messages = if messages.is_empty() {
                &fallback
            } else {
                messages
            };
            let file = relative_input(&ctx.cwd, required_string(suite.get("name"), "suite name")?);
            for raw in messages {
                let message = if raw.is_null() {
                    "test failed"
                } else {
                    required_string(Some(raw), "failure message")?
                };
                let mut out = Map::new();
                copy_field(&mut out, "id", test.get("fullName"));
                copy_field(&mut out, "testId", test.get("fullName"));
                copy_field(&mut out, "testName", test.get("title"));
                out.insert("file".into(), json!(file));
                if let Some(location) = test.get("location") {
                    copy_field(&mut out, "line", location.get("line"));
                    copy_field(&mut out, "column", location.get("column"));
                }
                if let Some((origin_file, line)) = stack_location(Some(raw))? {
                    out.insert(
                        "origin".into(),
                        json!({"file":relative(&ctx.cwd, &origin_file),"line":line}),
                    );
                }
                out.insert("message".into(), json!(message));
                out.insert("details".into(), json!(message));
                failures.push(Value::Object(out));
            }
        }
        // A load/setup failure has no failed assertion to carry its message.
        if suite.get("status").and_then(Value::as_str) == Some("failed") && failures.len() == before
        {
            suite_failures += 1;
            let file = relative_input(&ctx.cwd, required_string(suite.get("name"), "suite name")?);
            let message = suite
                .get("message")
                .and_then(Value::as_str)
                .filter(|message| !message.trim().is_empty())
                .unwrap_or("suite failed to load");
            failures.push(json!({"id":format!("suite::{file}"),"file":file,"message":message}));
        }
    }
    let failed = report.get("numFailedTests");
    let passed = js_string(report.get("numPassedTests"));
    let is_failure = number(failed) > 0.0 || suite_failures > 0;
    let mut parts = Vec::new();
    if number(failed) > 0.0 {
        parts.push(format!("{} failed", js_string(failed)));
    }
    if suite_failures > 0 {
        parts.push(format!(
            "{suite_failures} suite{} failed",
            if suite_failures == 1 { "" } else { "s" }
        ));
    }
    parts.push(format!("{passed} passed"));
    let summary = parts.join(", ");
    Ok(result(
        "vitest",
        if is_failure { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    ))
}
