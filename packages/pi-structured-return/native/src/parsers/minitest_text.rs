use super::test_helpers::without_failures;
use crate::common::{read_file, relative, result, Context};
use regex::Regex;
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let output = read_file(&ctx.stdout_path)?;
    let summary_re = Regex::new(r"([0-9]+) runs?, [0-9]+ assertions?, ([0-9]+) failures?, ([0-9]+) errors?, ([0-9]+) skips?").unwrap();
    let Some(summary) = summary_re.captures(&output) else {
        return Ok(without_failures(
            "minitest",
            "error",
            "no minitest output found",
            ctx,
        ));
    };
    let count = |index: usize| summary[index].parse::<i64>().unwrap_or(0);
    let failed = count(2) + count(3);
    let passed = count(1) - failed - count(4);
    // Minitest formats ordinals with %3d, so 100 and above have no padding.
    let header_re = Regex::new(r"^(?:\s+[0-9]+|[0-9]{3,})\) (Failure|Error|Skipped):$").unwrap();
    let failure_re = Regex::new(r"^(.+?)\s+\[(.+):([0-9]+)\]:$").unwrap();
    let error_re = Regex::new(r"^(.+):$").unwrap();
    let backtrace_re = Regex::new(r"^\s+(.+\.rb):([0-9]+):").unwrap();
    let lines: Vec<_> = output.lines().collect();
    let block_at = |i: usize| {
        // A numbered line alone can be part of a multiline diagnostic.
        if i > 0 && !lines[i - 1].is_empty() {
            return None;
        }
        let kind = header_re.captures(lines[i])?.get(1)?.as_str();
        let identity_line = lines.get(i + 1)?;
        let identity = if kind == "Failure" {
            failure_re.captures(identity_line)
        } else {
            error_re.captures(identity_line)
        }?;
        // Keep accepting plain names on padded headers, but require the native identity
        // on unpadded headers to avoid treating diagnostic prose as a new test.
        if !lines[i].starts_with(char::is_whitespace)
            && identity[1]
                .split_once('#')
                .is_none_or(|(_, method)| method.trim().is_empty())
        {
            return None;
        }
        Some((kind, identity))
    };
    let mut i = 0;
    let mut failures = Vec::new();
    while i < lines.len() {
        let Some((kind, identity)) = block_at(i) else {
            i += 1;
            continue;
        };
        i += 2;
        let start = i;
        while i < lines.len() && block_at(i).is_none() && !summary_re.is_match(lines[i]) {
            i += 1;
        }
        if kind == "Skipped" {
            continue;
        }
        let id = identity[1].to_owned();
        let body = &lines[start..i];
        let mut failure = Map::new();
        failure.insert("id".to_owned(), json!(id));
        failure.insert("testId".to_owned(), json!(id));
        if let Some((class, method)) = id.split_once('#') {
            failure.insert("className".to_owned(), json!(class));
            failure.insert("testName".to_owned(), json!(method));
        }
        failure.insert(
            "problemKind".to_owned(),
            json!(if kind == "Failure" {
                "failure"
            } else {
                "error"
            }),
        );
        if kind == "Failure" {
            failure.insert("file".to_owned(), json!(relative(&ctx.cwd, &identity[2])));
            failure.insert(
                "line".to_owned(),
                json!(identity[3].parse::<u64>().unwrap_or(0)),
            );
        } else {
            if let Some(backtrace) = body.iter().find_map(|line| backtrace_re.captures(line)) {
                failure.insert("file".to_owned(), json!(relative(&ctx.cwd, &backtrace[1])));
                failure.insert(
                    "line".to_owned(),
                    json!(backtrace[2].parse::<u64>().unwrap_or(0)),
                );
            }
            if let Some((class, _)) = body.first().and_then(|line| line.split_once(':')) {
                failure.insert("rule".to_owned(), json!(class));
            }
        }
        let message = body.join("\n").trim_end().to_owned();
        if !message.is_empty() {
            failure.insert("message".to_owned(), json!(message));
        }
        failures.push(Value::Object(failure));
    }
    Ok(result(
        "minitest",
        if failed > 0 { "fail" } else { "pass" },
        if failed > 0 {
            format!("{failed} failed, {passed} passed")
        } else {
            format!("{passed} passed")
        },
        failures,
        ctx,
    ))
}
