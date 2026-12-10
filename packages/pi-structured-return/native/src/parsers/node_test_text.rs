use super::test_helpers::{relative_direct, stack_location};
use crate::common::{read_file, result, Context};
use regex::Regex;
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let combined = read_file(&ctx.stdout_path)? + "\n" + &read_file(&ctx.stderr_path)?;
    if combined.trim().is_empty() {
        return Ok(result(
            "node:test",
            "pass",
            "no tests found",
            Vec::new(),
            ctx,
        ));
    }
    let pass_re = Regex::new(r"(?m)^ℹ pass ([0-9]+)").unwrap();
    let fail_re = Regex::new(r"(?m)^ℹ fail ([0-9]+)").unwrap();
    let passed = pass_re
        .captures(&combined)
        .map(|m| m[1].parse::<u64>().unwrap_or(0))
        .unwrap_or(0);
    let failed = fail_re
        .captures(&combined)
        .map(|m| m[1].parse::<u64>().unwrap_or(0))
        .unwrap_or(0);
    let heading_re = Regex::new(r"(?m)^✖ failing tests:\r?$").unwrap();
    let section = heading_re.splitn(&combined, 2).nth(1).unwrap_or("");
    let split_re = Regex::new(r"(?m)^test at ").unwrap();
    let at_re = Regex::new(r"^test at (.+):([0-9]+):([0-9]+)").unwrap();
    let name_re = Regex::new(r"(?m)^✖ (.+) \([^\n]*\)\r?$").unwrap();
    let error_re = Regex::new(r"(?m)^\s+([A-Za-z0-9_]*Error)\b(?: \[([^\]]+)\])?:").unwrap();
    let stack_re = Regex::new(r"^\s+at ").unwrap();
    let mut starts = vec![0];
    starts.extend(
        split_re
            .find_iter(section)
            .map(|m| m.start())
            .filter(|position| *position != 0),
    );
    starts.push(section.len());
    let mut failures = Vec::new();
    for boundaries in starts.windows(2) {
        let block = &section[boundaries[0]..boundaries[1]];
        if block.trim().is_empty() {
            continue;
        }
        let location = at_re.captures(block).map(|m| {
            (
                relative_direct(&ctx.cwd, &m[1]),
                m[2].parse::<u64>().unwrap_or(0),
                m[3].parse::<u64>().unwrap_or(0),
            )
        });
        let name = name_re
            .captures(block)
            .map(|m| m[1].to_owned())
            .unwrap_or_else(|| "unknown test".to_owned());
        let details = name_re
            .find(block)
            .map(|header| {
                block[header.end()..]
                    .trim_start_matches(['\r', '\n'])
                    .trim_end()
            })
            .unwrap_or("");
        let message = details
            .lines()
            .take_while(|line| !stack_re.is_match(line))
            .collect::<Vec<_>>()
            .join("\n");
        let mut failure = Map::new();
        failure.insert(
            "id".to_owned(),
            json!(location
                .as_ref()
                .map(|(file, line, column)| format!("{file}:{line}:{column}:{name}"))
                .unwrap_or_else(|| name.clone())),
        );
        failure.insert("testName".to_owned(), json!(name));
        if let Some((file, line, column)) = location {
            failure.insert("file".to_owned(), json!(file));
            failure.insert("line".to_owned(), json!(line));
            failure.insert("column".to_owned(), json!(column));
        }
        if let Some(m) = error_re.captures(details) {
            let rule = m
                .get(2)
                .filter(|m| m.as_str().starts_with("ERR_"))
                .map(|m| m.as_str())
                .unwrap_or(&m[1]);
            failure.insert("rule".to_owned(), json!(rule));
        }
        if let Some((file, line)) = stack_location(Some(&json!(origin_stack(details))))? {
            failure.insert(
                "origin".to_owned(),
                json!({"file":relative_direct(&ctx.cwd, &file),"line":line}),
            );
        }
        failure.insert(
            "message".to_owned(),
            json!(if message.trim().is_empty() {
                &name
            } else {
                message.trim_end()
            }),
        );
        if !details.is_empty() {
            failure.insert("details".to_owned(), json!(details));
        }
        failures.push(Value::Object(failure));
    }
    let mut parts = Vec::new();
    if failed > 0 {
        parts.push(format!("{failed} failed"));
    }
    if passed > 0 {
        parts.push(format!("{passed} passed"));
    }
    let summary = if parts.is_empty() {
        "tests completed".to_owned()
    } else {
        parts.join(", ")
    };
    Ok(result(
        "node:test",
        if failed > 0 { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    ))
}

fn origin_stack(details: &str) -> String {
    // Inspect brackets errors with no frames. Their properties may have nested stacks.
    if details.starts_with("  [") {
        return String::new();
    }

    // Spec adds two spaces to V8's four. Nested stacks are indented further.
    const FRAME: &str = "      at ";
    let mut stack = String::new();
    for line in details.lines().skip_while(|line| !line.starts_with(FRAME)) {
        if line.starts_with("      ... ") {
            continue;
        }
        if !line.starts_with(FRAME) {
            break;
        }
        if let Some(frame) = line.strip_suffix(" {") {
            // Inspect opens its properties on the last outer frame.
            stack.push_str(frame);
            break;
        }
        stack.push_str(line);
        stack.push('\n');
    }
    stack
}
