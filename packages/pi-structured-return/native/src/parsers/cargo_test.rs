use crate::common::{read_file, relative, result, Context};
use regex::Regex;
use serde_json::{json, Map, Value};

fn format_message(lines: &[&str]) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let left = lines
        .iter()
        .find(|line| line.trim_start().starts_with("left:"));
    let right = lines
        .iter()
        .find(|line| line.trim_start().starts_with("right:"));
    if let (Some(left), Some(right)) = (left, right) {
        format!("{}\n{}, {}", lines[0], left.trim(), right.trim())
    } else {
        lines
            .iter()
            .copied()
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("; ")
    }
}

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let log = read_file(&ctx.log_path)?;
    let lines: Vec<_> = log.split('\n').map(str::trim).collect();
    let count_re =
        Regex::new(r"^test result: [A-Za-z0-9_]+\. ([0-9]+) passed; ([0-9]+) failed").unwrap();
    let header_re = Regex::new(r"^---- (.+) stdout ----$").unwrap();
    let mut passed = 0_u64;
    let mut failed = 0_u64;
    let mut found_summary = false;
    let mut captured_stdout = false;
    for line in &lines {
        if header_re.is_match(line) {
            captured_stdout = true;
        } else if *line == "failures:" || *line == "successes:" {
            captured_stdout = false;
        } else if !captured_stdout {
            if let Some(m) = count_re.captures(line) {
                // Sum each binary/doc-test footer, not saved summaries printed
                // inside a test's captured stdout.
                found_summary = true;
                passed += m[1].parse::<u64>().unwrap_or(0);
                failed += m[2].parse::<u64>().unwrap_or(0);
            }
        }
    }
    if !found_summary {
        return Ok(result(
            "cargo",
            "error",
            "compilation failed — run `cargo build --message-format=json` for structured errors",
            Vec::new(),
            ctx,
        ));
    }
    let new_re =
        Regex::new(r"^thread '.+?' (?:\([0-9]+\) )?panicked at (.+?):([0-9]+):[0-9]+:?$").unwrap();
    let old_re = Regex::new(r"(?s)thread '.+?' panicked at '(.*)', (.+?):([0-9]+):[0-9]+").unwrap();
    let whitespace = Regex::new(r"\s+").unwrap();
    let mut blocks: Vec<(String, Vec<&str>)> = Vec::new();
    for line in &lines {
        if let Some(m) = header_re.captures(line) {
            blocks.push((m[1].to_owned(), Vec::new()));
        } else if let Some((_, block)) = blocks.last_mut() {
            block.push(line);
        }
    }
    let mut failures = Vec::new();
    for (name, lines) in blocks {
        let mut file: Option<String> = None;
        let mut line_number: Option<u64> = None;
        let mut message = None;
        for (i, line) in lines.iter().enumerate() {
            if let Some(m) = new_re.captures(line) {
                file = Some(relative(&ctx.cwd, &m[1]));
                line_number = Some(m[2].parse().unwrap_or(0));
                let following: Vec<_> = lines
                    .iter()
                    .skip(i + 1)
                    .copied()
                    .take_while(|line| {
                        !line.is_empty()
                            && !line.starts_with("note:")
                            && !line.starts_with("error:")
                    })
                    .collect();
                message = Some(format_message(&following));
                break;
            }
        }
        if file.as_ref().is_none_or(String::is_empty) {
            if let Some(m) = old_re.captures(&lines.join("\n")) {
                message = Some(whitespace.replace_all(&m[1], " ").trim().to_owned());
                file = Some(relative(&ctx.cwd, &m[2]));
                line_number = Some(m[3].parse().unwrap_or(0));
            }
        }
        let mut parts = Vec::new();
        if let Some(file) = file.as_ref().filter(|s| !s.is_empty()) {
            parts.push(file.clone());
        }
        if let Some(line) = line_number.filter(|n| *n != 0) {
            parts.push(line.to_string());
        }
        if !name.is_empty() {
            parts.push(name.clone());
        }
        let id = if parts.is_empty() {
            name.clone()
        } else {
            parts.join(":")
        };
        let mut value = Map::new();
        value.insert("id".to_owned(), json!(id));
        if let Some(file) = file {
            value.insert("file".to_owned(), json!(file));
        }
        if let Some(line) = line_number {
            value.insert("line".to_owned(), json!(line));
        }
        value.insert("message".to_owned(), json!(message.unwrap_or(name)));
        failures.push(Value::Object(value));
    }
    Ok(result(
        "cargo",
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
