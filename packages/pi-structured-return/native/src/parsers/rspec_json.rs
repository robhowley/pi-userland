use super::test_helpers::{js_string, number, number_text, optional, text, without_failures};
use crate::common::{read_file, relative, result, trim, truthy, Context};
use regex::Regex;
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stdout = read_file(&ctx.stdout_path)?;
    let stdout = trim(&stdout);
    let report: Value = if stdout.is_empty() {
        Value::Null
    } else {
        super::json_support::parse_json(stdout).map_err(|e| e.to_string())?
    };
    if !truthy(&report) {
        return Ok(without_failures("rspec", "error", "no output", ctx));
    }
    let examples = report
        .get("examples")
        .and_then(Value::as_array)
        .ok_or("RSpec examples must be an array")?;
    let mut failures = Vec::new();
    let frame_re = Regex::new(r"^(.+):([0-9]+)(?::|$)").unwrap();
    for example in examples
        .iter()
        .filter(|e| e.get("status").and_then(Value::as_str) == Some("failed"))
    {
        let mut failure = Map::new();
        optional(&mut failure, "id", example.get("id"));
        optional(&mut failure, "testId", example.get("id"));
        optional(&mut failure, "testName", example.get("full_description"));
        failure.insert("problemKind".to_owned(), json!("failure"));
        failure.insert(
            "file".to_owned(),
            json!(relative(
                &ctx.cwd,
                &text(example.get("file_path"), "file_path")?
            )),
        );
        optional(&mut failure, "line", example.get("line_number"));
        if let Some(exception) = example.get("exception").filter(|v| truthy(v)) {
            let message = text(exception.get("message"), "exception.message")?;
            failure.insert("message".to_owned(), json!(message));
            optional(&mut failure, "rule", exception.get("class"));
            if let Some(backtrace) = exception.get("backtrace").and_then(Value::as_array) {
                let frames = backtrace
                    .iter()
                    .map(|frame| text(Some(frame), "exception.backtrace entry"))
                    .collect::<Result<Vec<_>, _>>()?;
                if let Some(frame) = frames.iter().find_map(|frame| frame_re.captures(frame)) {
                    failure.insert(
                        "origin".to_owned(),
                        json!({
                            "file": relative(&ctx.cwd, &frame[1]),
                            "line": frame[2].parse::<u64>().unwrap_or(0)
                        }),
                    );
                }
                failure.insert("details".to_owned(), json!(frames.join("\n")));
            }
        } else {
            optional(&mut failure, "message", example.get("full_description"));
        }
        failures.push(Value::Object(failure));
    }
    let summary = report
        .get("summary")
        .filter(|v| !v.is_null())
        .ok_or("RSpec summary is missing")?;
    let failed = summary.get("failure_count");
    let passed = number(summary.get("example_count"))
        - number(failed)
        - number(summary.get("pending_count"));
    let outside = number(summary.get("errors_outside_of_examples_count"));
    let mut parts = Vec::new();
    if number(failed) > 0.0 {
        parts.push(format!("{} failed", js_string(failed)));
    }
    if outside > 0.0 {
        parts.push(format!(
            "{} error{} outside examples",
            number_text(outside),
            if outside == 1.0 { "" } else { "s" }
        ));
        let message = report
            .get("summary_line")
            .and_then(Value::as_str)
            .filter(|message| !message.trim().is_empty())
            .unwrap_or("error outside examples");
        failures.push(json!({"id":"runner","message":message}));
    }
    parts.push(format!("{} passed", number_text(passed)));
    let status = if number(failed) > 0.0 || outside > 0.0 {
        "fail"
    } else {
        "pass"
    };
    let summary = parts.join(", ");
    Ok(result("rspec", status, summary, failures, ctx))
}
