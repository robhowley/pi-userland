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
    let header_re = Regex::new(r"^\s+[0-9]+\) (Failure|Error):$").unwrap();
    let failure_re = Regex::new(r"^(.+?)\s+\[(.+):([0-9]+)\]:$").unwrap();
    let error_re = Regex::new(r"^(.+):$").unwrap();
    let backtrace_re = Regex::new(r"^\s+(.+\.rb):([0-9]+):").unwrap();
    let lines: Vec<_> = output.split('\n').collect();
    let mut i = 0;
    let mut failures = Vec::new();
    while i < lines.len() {
        let Some(header) = header_re.captures(lines[i]) else {
            i += 1;
            continue;
        };
        let kind = header[1].to_owned();
        i += 1;
        if kind == "Failure" {
            if let Some(m) = lines.get(i).and_then(|line| failure_re.captures(line)) {
                i += 1;
                let mut messages = Vec::new();
                while i < lines.len() && !lines[i].trim().is_empty() {
                    messages.push(lines[i].trim());
                    i += 1;
                }
                let mut failure = Map::new();
                failure.insert("id".to_owned(), json!(&m[1]));
                failure.insert("file".to_owned(), json!(relative(&ctx.cwd, &m[2])));
                failure.insert("line".to_owned(), json!(m[3].parse::<u64>().unwrap_or(0)));
                let message = messages
                    .into_iter()
                    .filter(|message| !message.is_empty())
                    .collect::<Vec<_>>()
                    .join(" / ");
                if !message.is_empty() {
                    failure.insert("message".to_owned(), json!(message));
                }
                failures.push(Value::Object(failure));
            }
        } else if let Some(m) = lines.get(i).and_then(|line| error_re.captures(line)) {
            let id = m[1].to_owned();
            i += 1;
            let exception = lines.get(i).map(|line| line.trim()).unwrap_or("");
            let message = exception
                .split_once(": ")
                .map(|(_, message)| message)
                .unwrap_or(exception);
            i += 1;
            let mut failure = Map::new();
            failure.insert("id".to_owned(), json!(id));
            if let Some(backtrace) = lines.get(i).and_then(|line| backtrace_re.captures(line)) {
                failure.insert("file".to_owned(), json!(relative(&ctx.cwd, &backtrace[1])));
                failure.insert(
                    "line".to_owned(),
                    json!(backtrace[2].parse::<u64>().unwrap_or(0)),
                );
            }
            if !message.is_empty() {
                failure.insert("message".to_owned(), json!(message));
            }
            failures.push(Value::Object(failure));
        }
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
