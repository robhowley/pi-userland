use super::test_helpers::{optional, text, without_failures};
use crate::common::{relative, result, trim, truthy, Context};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::io::Read;
use std::sync::LazyLock;

mod legacy_json;
mod report;

// Return None for an unfamiliar or absent totals line. A legacy report can
// still have reliable structured counts, but an explicit contradiction wins.
fn totals_match(line: &str, expected: [u64; 4]) -> Option<bool> {
    static COUNTS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\A([0-9]+) examples?, ([0-9]+) failures?(?:, ([0-9]+) pending)?(?:, ([0-9]+) errors? occurred outside of examples)?\z").unwrap()
    });
    let counts = COUNTS.captures(line)?;
    Some(expected.into_iter().enumerate().all(|(i, count)| {
        counts
            .get(i + 1)
            .map_or(count == 0, |n| n.as_str().parse::<u64>() == Ok(count))
    }))
}

fn failure(
    ctx: &Context,
    file: &str,
    id: Option<&Value>,
    name: Option<&Value>,
    line: Option<&Value>,
) -> Map<String, Value> {
    let mut f = Map::new();
    optional(&mut f, "id", id);
    optional(&mut f, "testId", id);
    optional(&mut f, "testName", name);
    optional(&mut f, "line", line);
    f.insert("problemKind".into(), json!("failure"));
    f.insert("file".into(), json!(relative(&ctx.cwd, file)));
    f
}

fn add_frames(failure: &mut Map<String, Value>, frames: &[String], ctx: &Context) {
    static FRAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(.+):([0-9]+)(?::|$)").unwrap());
    if let Some(frame) = frames.iter().find_map(|s| FRAME.captures(s)) {
        failure.insert("origin".into(), json!({"file":relative(&ctx.cwd, &frame[1]), "line":frame[2].parse::<u64>().unwrap_or(0)}));
    }
    failure.insert("details".into(), json!(frames.join("\n")));
}

pub fn parse(ctx: &Context) -> Result<Value, String> {
    const LIMIT: u64 = 32 * 1024 * 1024;
    let mut stdout = String::new();
    match std::fs::File::open(&ctx.stdout_path) {
        Ok(file) => {
            file.take(LIMIT + 1)
                .read_to_string(&mut stdout)
                .map_err(|e| format!("{}: {e}", ctx.stdout_path))?;
            if stdout.len() as u64 > LIMIT {
                return Err("RSpec report exceeds 32 MiB inspection limit".into());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(format!("{}: {e}", ctx.stdout_path)),
    }
    if let Some(result) = report::parse(&stdout, ctx) {
        return Ok(result);
    }
    // Keep supported older whole-document reports, never recover a fragment
    // from an unproved mixed stream. The handler labels the saved sources.
    let stdout = trim(&stdout);
    let report: Value = if stdout.is_empty() {
        Value::Null
    } else {
        legacy_json::parse(stdout)?
    };
    if !truthy(&report) {
        return Ok(without_failures("rspec", "error", "no output", ctx));
    }
    let examples = report
        .get("examples")
        .and_then(Value::as_array)
        .ok_or("RSpec examples must be an array")?;
    let mut failures = Vec::new();
    for example in examples
        .iter()
        .filter(|e| e.get("status").and_then(Value::as_str) == Some("failed"))
    {
        // The detailed renderer expects a printable scalar location/class and
        // splits the message into lines. Do not forward malformed objects.
        if [
            example.get("line_number"),
            example["exception"].get("class"),
        ]
        .into_iter()
        .flatten()
        .any(|v| v.is_array() || v.is_object())
        {
            return Err("invalid RSpec definition line or exception class".into());
        }
        let mut failure = failure(
            ctx,
            &text(example.get("file_path"), "file_path")?,
            example.get("id"),
            example.get("full_description"),
            example.get("line_number"),
        );
        if let Some(exception) = example.get("exception").filter(|v| truthy(v)) {
            let message = text(exception.get("message"), "exception.message")?;
            failure.insert("message".to_owned(), json!(message));
            optional(&mut failure, "rule", exception.get("class"));
            if let Some(backtrace) = exception.get("backtrace").and_then(Value::as_array) {
                let frames = backtrace
                    .iter()
                    .map(|frame| text(Some(frame), "exception.backtrace entry"))
                    .collect::<Result<Vec<_>, _>>()?;
                add_frames(&mut failure, &frames, ctx);
            }
        } else if let Some(name) = example.get("full_description").filter(|v| !v.is_null()) {
            failure.insert(
                "message".into(),
                json!(text(Some(name), "full_description")?),
            );
        }
        failures.push(Value::Object(failure));
    }
    let summary = &report["summary"];
    let total = examples.len() as u64;
    let failed = failures.len() as u64;
    let pending = examples.iter().filter(|e| e["status"] == "pending").count() as u64;
    let passed = examples.iter().filter(|e| e["status"] == "passed").count() as u64;
    // Some older formatters omit the outside count, but not the test counts.
    let outside = summary
        .get("errors_outside_of_examples_count")
        .map_or(Some(0), Value::as_u64);
    let line = report["summary_line"].as_str().unwrap_or_default();
    let coherent = summary["example_count"].as_u64() == Some(total)
        && summary["failure_count"].as_u64() == Some(failed)
        && summary["pending_count"].as_u64() == Some(pending)
        && passed + pending + failed == total
        && !examples.iter().any(|e| {
            e["status"] == "passed"
                && (!e["exception"].is_null() || !e["pending_message"].is_null())
        })
        && outside
            .is_some_and(|n| totals_match(line.trim(), [total, failed, pending, n]) != Some(false));
    let outside = outside.unwrap_or_default();
    let mut parts = Vec::new();
    if failed > 0 {
        parts.push(format!("{failed} failed"));
    }
    if outside > 0 {
        parts.push(format!(
            "{outside} error{} outside examples",
            if outside == 1 { "" } else { "s" }
        ));
        let message = if !coherent || line.trim().is_empty() {
            "error outside examples"
        } else {
            line
        };
        failures.push(json!({"id":"runner", "message":message}));
    }
    parts.push(format!("{passed} passed"));
    if pending > 0 {
        parts.push(format!("{pending} pending"));
    }
    let (status, mut heading) = if !coherent {
        ("error", "untrusted RSpec counts or example statuses".into())
    } else if failed > 0 || outside > 0 {
        ("fail", parts.join(", "))
    } else if report["version"] == "3.13.6" {
        // Malformed stock fields (for example a nonnumeric seed)
        // do not establish success even when all reported counts are zero.
        ("error", "unverified RSpec report structure".into())
    } else {
        ("pass", parts.join(", "))
    };
    if status == "error" && pending > 0 {
        heading.push_str(&format!("; pending example records: {pending}"));
    }
    if !coherent && outside > 0 {
        heading.push_str(&format!("; reported errors outside examples: {outside}"));
    }
    let mut parsed = result("rspec", status, heading, failures, ctx);
    if let Some(messages) = report["messages"]
        .as_array()
        .filter(|ms| !ms.is_empty() && ms.iter().all(Value::is_string))
    {
        parsed["rspecMessages"] = json!(messages);
    }
    Ok(parsed)
}
