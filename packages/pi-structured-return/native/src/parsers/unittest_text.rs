use super::test_helpers::relative_if_absolute;
use crate::common::{read_file, result, Context};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stderr = read_file(&ctx.stderr_path)?;
    let stderr = stderr.trim();
    if stderr.is_empty() {
        return Ok(result("unittest", "pass", "no output", Vec::new(), ctx));
    }
    // Only the terminal runner footer owns totals/status, never traceback text.
    let footer_re = Regex::new(
        r"(?m)^Ran\s+([0-9]+)\s+tests? in [^\n]+\n\s*\n(OK|FAILED)(?: \(([^\n)]*)\))?\s*\z",
    )
    .unwrap();
    let footer = footer_re.captures(stderr);
    let skip_re = Regex::new(r"(?:^|,\s*)skipped=([0-9]+)(?:,|$)").unwrap();
    let total = footer
        .as_ref()
        .map(|m| m[1].parse::<i64>().unwrap_or(0))
        .unwrap_or(0);
    let skipped = footer
        .as_ref()
        .and_then(|m| m.get(3))
        .and_then(|counts| skip_re.captures(counts.as_str()))
        .map(|m| m[1].parse::<i64>().unwrap_or(0))
        .unwrap_or(0);
    if footer.as_ref().is_some_and(|m| &m[2] == "OK") {
        return Ok(result(
            "unittest",
            "pass",
            format!("{} passed", (total - skipped).max(0)),
            Vec::new(),
            ctx,
        ));
    }
    let header_re =
        Regex::new(r"(?m)^={50,}\r?\n(ERROR|FAIL):\s+(\S+)\s+\(([^)]+)\)([^\n]*)$").unwrap();
    let file_re = Regex::new(r#"^\s+File\s+"([^"]+)",\s+line\s+([0-9]+)"#).unwrap();
    let dashed_re = Regex::new(r"^-{10,}\r?$").unwrap();
    let runner_separator_re = Regex::new(r"\n-{50,}\s*\z").unwrap();
    let exception_re = Regex::new(r"^[A-Za-z_][A-Za-z0-9_.]*:").unwrap();
    let mut failures = Vec::new();
    let mut failed_methods = HashSet::new();
    let trace_output = footer
        .as_ref()
        .map(|m| &stderr[..m.get(0).unwrap().start()])
        .unwrap_or(stderr);
    let trace_output = runner_separator_re.replace(trace_output, "");
    let headers: Vec<_> = header_re.captures_iter(&trace_output).collect();
    for (index, header) in headers.iter().enumerate() {
        let end = headers
            .get(index + 1)
            .map(|next| next.get(0).unwrap().start())
            .unwrap_or(trace_output.len());
        let block = &trace_output[header.get(0).unwrap().end()..end];
        failed_methods.insert((header[2].to_owned(), header[3].to_owned()));
        let lines: Vec<_> = block.split('\n').collect();
        let locations: Vec<_> = lines
            .iter()
            .filter_map(|line| file_re.captures(line))
            .map(|m| (m[1].to_owned(), m[2].parse::<u64>().unwrap_or(0)))
            .collect();
        let mut past_header = false;
        let mut trace = Vec::new();
        for line in &lines {
            if !past_header {
                if dashed_re.is_match(line.trim()) {
                    past_header = true;
                }
                continue;
            }
            trace.push(*line);
        }
        let details = trace.join("\n").trim_end().to_owned();
        let last_traceback = trace
            .iter()
            .rposition(|line| line.starts_with("Traceback (most recent call last):"))
            .unwrap_or(0);
        let message_start = trace[last_traceback..]
            .iter()
            .position(|line| exception_re.is_match(line))
            .map(|index| last_traceback + index);
        let message = message_start
            .map(|start| trace[start..].join("\n").trim_end().to_owned())
            .unwrap_or_else(|| details.clone());
        let mut failure = Map::new();
        let test_id = format!("{}{}", &header[3], &header[4]);
        failure.insert("id".to_owned(), json!(test_id));
        failure.insert("testId".to_owned(), json!(test_id));
        failure.insert("testName".to_owned(), json!(&header[2]));
        if let Some(class) = header[3].strip_suffix(&format!(".{}", &header[2])) {
            failure.insert("className".to_owned(), json!(class));
        }
        failure.insert("details".to_owned(), json!(details));
        failure.insert(
            "problemKind".to_owned(),
            json!(if &header[1] == "ERROR" {
                "error"
            } else {
                "failure"
            }),
        );
        if let Some((file, line)) = locations.last() {
            failure.insert(
                "origin".to_owned(),
                json!({
                    "file": relative_if_absolute(&ctx.cwd, file), "line": line
                }),
            );
        }
        if let Some((file, line)) = locations.first() {
            if !file.is_empty() {
                failure.insert(
                    "file".to_owned(),
                    json!(relative_if_absolute(&ctx.cwd, file)),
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
    let failed = failed_methods.len() as i64;
    let passed = (total - failed - skipped).max(0);
    let is_failure = failed > 0 || footer.as_ref().is_some_and(|m| &m[2] == "FAILED");
    Ok(result(
        "unittest",
        if is_failure { "fail" } else { "pass" },
        if is_failure {
            format!("{failed} failed, {passed} passed")
        } else {
            format!("{passed} passed")
        },
        failures,
        ctx,
    ))
}
