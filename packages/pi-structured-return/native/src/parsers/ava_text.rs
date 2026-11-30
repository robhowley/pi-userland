use super::test_helpers::{stack_location, without_failures};
use crate::common::{read_file, relative, result, Context};
use regex::Regex;
use serde_json::{json, Map, Value};

fn parse_block(name: String, lines: &[&str], ctx: &Context) -> Result<Value, String> {
    let mut failure = Map::new();
    failure.insert("id".to_owned(), json!(name));
    if lines
        .iter()
        .any(|line| line.trim() == "Error thrown in test:")
    {
        let message_re = Regex::new(r"^message:\s*'(.+)',?$").unwrap();
        if let Some(message) = lines
            .iter()
            .find_map(|line| message_re.captures(line.trim()).map(|m| m[1].to_owned()))
        {
            failure.insert("message".to_owned(), json!(message));
        }
        let stack = json!(lines.join("\n"));
        if let Some((file, line)) = stack_location(Some(&stack))? {
            failure.insert("file".to_owned(), json!(relative(&ctx.cwd, &file)));
            failure.insert("line".to_owned(), json!(line));
        }
    } else {
        let location_re = Regex::new(r"^(.+\.[a-z]{1,4}):([0-9]+)$").unwrap();
        let mut file: Option<String> = None;
        let mut line_number = None;
        let mut actual = None;
        let mut expected = None;
        for line in lines {
            let line = line.trim();
            if file.as_ref().is_none_or(String::is_empty) {
                if let Some(m) = location_re.captures(line) {
                    file = Some(relative(&ctx.cwd, &m[1]));
                    line_number = Some(m[2].parse::<u64>().unwrap_or(0));
                    continue;
                }
            }
            if line.starts_with("- ") && actual.is_none() {
                actual = Some(line[2..].to_owned());
            } else if line.starts_with("+ ") && expected.is_none() {
                expected = Some(line[2..].to_owned());
            }
        }
        if let Some(file) = file {
            failure.insert("file".to_owned(), json!(file));
        }
        if let Some(line) = line_number {
            failure.insert("line".to_owned(), json!(line));
        }
        if let (Some(actual), Some(expected)) = (actual, expected) {
            failure.insert(
                "message".to_owned(),
                json!(format!("expected {expected}, got {actual}")),
            );
        }
    }
    Ok(Value::Object(failure))
}

pub fn parse(ctx: &Context) -> Result<Value, String> {
    // Preserve stdout selection despite the original local variable name and
    // skill description referring to stderr.
    let output = read_file(&ctx.stdout_path)?;
    if output.trim().is_empty() {
        return Ok(without_failures("ava", "error", "no output", ctx));
    }
    let summary_re = Regex::new(r"([0-9]+) tests? (passed|failed)").unwrap();
    let mut passed = 0_u64;
    let mut failed = 0_u64;
    for m in summary_re.captures_iter(&output) {
        if &m[2] == "passed" {
            passed = m[1].parse().unwrap_or(0);
        } else {
            failed = m[1].parse().unwrap_or(0);
        }
    }
    if passed == 0 && failed == 0 {
        return Ok(without_failures(
            "ava",
            "error",
            "could not parse ava output",
            ctx,
        ));
    }
    let marker_re = Regex::new(r"^\s*✘\s+\[fail\]:\s+(.+?)(?:\s+Error thrown in test)?$").unwrap();
    let separator_re = Regex::new(r"^\s*─\s*$").unwrap();
    let lines: Vec<_> = output.split('\n').collect();
    let names: Vec<_> = lines
        .iter()
        .filter_map(|line| marker_re.captures(line).map(|m| m[1].to_owned()))
        .collect();
    let separators: Vec<_> = lines
        .iter()
        .enumerate()
        .filter_map(|(index, line)| separator_re.is_match(line).then_some(index))
        .collect();
    let mut failures = Vec::new();
    if !names.is_empty() && separators.len() >= 2 {
        let mut blocks: Vec<(String, Vec<&str>)> = Vec::new();
        for line in &lines[separators[0] + 1..*separators.last().unwrap()] {
            let trimmed = line.trim();
            if names.iter().any(|name| name == trimmed) {
                blocks.push((trimmed.to_owned(), Vec::new()));
            } else if let Some((_, block)) = blocks.last_mut() {
                block.push(line);
            }
        }
        for (name, lines) in blocks {
            failures.push(parse_block(name, &lines, ctx)?);
        }
    }
    Ok(result(
        "ava",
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
