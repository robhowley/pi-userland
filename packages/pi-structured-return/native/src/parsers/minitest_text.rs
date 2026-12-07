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
    let header_re = Regex::new(r"^\s+[0-9]+\) (Failure|Error|Skipped):$").unwrap();
    let failure_re = Regex::new(r"^(.+?)\s+\[(.+):([0-9]+)\]:$").unwrap();
    let error_re = Regex::new(r"^(.+):$").unwrap();
    let backtrace_re = Regex::new(r"^\s+(.+\.rb):([0-9]+):").unwrap();
    let lines: Vec<_> = output.lines().collect();
    let mut i = 0;
    let mut failures = Vec::new();
    while i < lines.len() {
        let Some(header) = header_re.captures(lines[i]) else {
            i += 1;
            continue;
        };
        let kind = header[1].to_owned();
        i += 1;
        if kind == "Skipped" {
            continue;
        }
        let identity = lines.get(i).and_then(|line| {
            if kind == "Failure" {
                failure_re.captures(line)
            } else {
                error_re.captures(line)
            }
        });
        let Some(identity) = identity else { continue };
        let id = identity[1].to_owned();
        i += 1;
        let start = i;
        while i < lines.len() && !header_re.is_match(lines[i]) && !summary_re.is_match(lines[i]) {
            i += 1;
        }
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
