use super::test_helpers::relative_if_absolute;
use crate::common::{read_file, result, Context};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

mod display;

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let raw_stderr = read_file(&ctx.stderr_path)?;
    let stderr = raw_stderr.trim();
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
    let file_re = Regex::new(r#"^  File "(.+)", line ([1-9][0-9]*), in .+$"#).unwrap();
    let chain_re = Regex::new(concat!(
        r"\r?\n\r?\n(?:The above exception was the direct cause of the following exception:",
        r"|During handling of the above exception, another exception occurred:)\r?\n\r?\n",
    ))
    .unwrap();
    let dashed_re = Regex::new(r"^-{10,}\r?$").unwrap();
    let runner_separator_re = Regex::new(r"\n-{50,}\s*\z").unwrap();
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
        let details = block
            .split('\n')
            .skip_while(|line| !dashed_re.is_match(line.trim()))
            .skip(1)
            .collect::<Vec<_>>()
            .join("\n");
        let details = details.trim_end();
        let terminal = chain_re.split(details).last().unwrap_or(details);
        let mut lines = terminal.split('\n').peekable();
        let mut locations = Vec::new();
        let message = if lines.next().map(|line| line.trim_end_matches('\r'))
            == Some("Traceback (most recent call last):")
        {
            // Once the exception starts, even an exact frame header is message text.
            while lines.peek().is_some_and(|line| line.starts_with(' ')) {
                let line = lines.next().unwrap().trim_end_matches('\r');
                if let Some(frame) = file_re.captures(line) {
                    if let Ok(number) = frame[2].parse::<u64>() {
                        locations.push((frame[1].to_owned(), number));
                    }
                }
            }
            if lines.peek().is_some() {
                lines.collect::<Vec<_>>().join("\n")
            } else {
                terminal.to_owned()
            }
        } else {
            terminal.to_owned()
        };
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
            failure.insert(
                "file".to_owned(),
                json!(relative_if_absolute(&ctx.cwd, file)),
            );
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
    let summary = if is_failure {
        format!("{failed} failed, {passed} passed")
    } else {
        format!("{passed} passed")
    };
    let shared_origin =
        display::prove_shared_origin(&raw_stderr, ctx, &failures, &summary).is_some();
    let mut parsed = result(
        "unittest",
        if is_failure { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    );
    if shared_origin {
        parsed["unittestDisplay"] = Value::Bool(true);
    }
    Ok(parsed)
}
