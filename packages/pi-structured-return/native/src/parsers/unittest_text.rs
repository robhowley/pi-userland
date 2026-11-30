use super::test_helpers::relative_if_absolute;
use crate::common::{read_file, result, Context};
use regex::Regex;
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stderr = read_file(&ctx.stderr_path)?;
    let stderr = stderr.trim();
    if stderr.is_empty() {
        return Ok(result("unittest", "pass", "no output", Vec::new(), ctx));
    }
    let ran_re = Regex::new(r"Ran\s+([0-9]+)\s+test").unwrap();
    let skip_re = Regex::new(r"skipped=([0-9]+)").unwrap();
    let total = ran_re
        .captures(stderr)
        .map(|m| m[1].parse::<i64>().unwrap_or(0))
        .unwrap_or(0);
    let skipped = skip_re
        .captures(stderr)
        .map(|m| m[1].parse::<i64>().unwrap_or(0))
        .unwrap_or(0);
    if stderr.contains("\nOK") {
        return Ok(result(
            "unittest",
            "pass",
            format!("{} passed", total - skipped),
            Vec::new(),
            ctx,
        ));
    }
    let split_re = Regex::new(r"={50,}").unwrap();
    let header_re = Regex::new(r"(ERROR|FAIL):\s+(\S+)\s+\(([^)]+)\)").unwrap();
    let file_re = Regex::new(r#"File\s+"([^"]+)",\s+line\s+([0-9]+)"#).unwrap();
    let dashed_re = Regex::new(r"^-{10,}").unwrap();
    let ran_line_re = Regex::new(r"^Ran\s+[0-9]+\s+test").unwrap();
    let assertion_re = Regex::new(r"AssertionError:\s*(.+)").unwrap();
    let mut failures = Vec::new();
    for block in split_re.split(stderr) {
        let Some(header) = header_re.captures(block) else {
            continue;
        };
        let lines: Vec<_> = block.split('\n').collect();
        let mut location = None;
        for line in &lines {
            if let Some(m) = file_re.captures(line) {
                location = Some((m[1].to_owned(), m[2].parse::<u64>().unwrap_or(0)));
            }
        }
        let mut past_header = false;
        let mut trace = Vec::new();
        for line in &lines {
            let line = line.trim();
            if !past_header {
                if dashed_re.is_match(line) {
                    past_header = true;
                }
                continue;
            }
            if dashed_re.is_match(line)
                || ran_line_re.is_match(line)
                || line.starts_with("FAILED")
                || line.starts_with("OK")
            {
                break;
            }
            if !line.is_empty() {
                trace.push(line);
            }
        }
        let error_line = trace.last().copied().unwrap_or("test failed");
        let message = assertion_re
            .captures(error_line)
            .map(|m| m[1].to_owned())
            .unwrap_or_else(|| error_line.to_owned());
        let mut failure = Map::new();
        failure.insert("id".to_owned(), json!(&header[2]));
        if let Some((file, line)) = location {
            if !file.is_empty() {
                failure.insert(
                    "file".to_owned(),
                    json!(relative_if_absolute(&ctx.cwd, &file)),
                );
            }
            failure.insert("line".to_owned(), json!(line));
        }
        failure.insert("message".to_owned(), json!(message));
        failure.insert(
            "rule".to_owned(),
            json!(if &header[1] == "ERROR" {
                "error"
            } else {
                "assertion"
            }),
        );
        failures.push(Value::Object(failure));
    }
    let failed = failures.len() as i64;
    let passed = total - failed - skipped;
    Ok(result(
        "unittest",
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
