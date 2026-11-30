use super::test_helpers::relative_direct;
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
    let section = combined.split("✖ failing tests:").nth(1).unwrap_or("");
    let split_re = Regex::new(r"(?m)^test at ").unwrap();
    let at_re = Regex::new(r"^test at (.+?):([0-9]+):[0-9]+").unwrap();
    let name_re = Regex::new(r"(?m)^✖ (.+?) \(").unwrap();
    let strict_re = Regex::new(r"Expected values to be strictly equal:\s*\n\s*\n\s*(.+)").unwrap();
    let falsy_re =
        Regex::new(r"The expression evaluated to a falsy value:\s*\n\s*\n\s*(.+)").unwrap();
    let error_re = Regex::new(r"(?m)^\s+([A-Za-z0-9_]*Error\b.*?)$").unwrap();
    let code_re = Regex::new(r"\s*\[ERR_[A-Za-z0-9_]+\]:\s*").unwrap();
    let type_re = Regex::new(r"^[A-Za-z0-9_]+Error: ").unwrap();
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
            )
        });
        let name = name_re
            .captures(block)
            .map(|m| m[1].to_owned())
            .unwrap_or_else(|| "unknown test".to_owned());
        let message = if let Some(m) = strict_re.captures(block) {
            format!("Expected values to be strictly equal: {}", m[1].trim())
        } else if let Some(m) = falsy_re.captures(block) {
            format!("The expression evaluated to a falsy value: {}", m[1].trim())
        } else if let Some(m) = error_re.captures(block) {
            type_re
                .replace(&code_re.replace(&m[1], ": "), "")
                .into_owned()
        } else {
            name
        };
        let mut failure = Map::new();
        failure.insert(
            "id".to_owned(),
            json!(location
                .as_ref()
                .map(|(file, line)| format!("{file}:{line}"))
                .unwrap_or_else(|| "undefined:undefined".to_owned())),
        );
        if let Some((file, line)) = location {
            failure.insert("file".to_owned(), json!(file));
            failure.insert("line".to_owned(), json!(line));
        }
        failure.insert("message".to_owned(), json!(message));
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
