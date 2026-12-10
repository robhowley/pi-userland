use super::compiler_helpers::{errors, node_relative, number, regex};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stderr = read_file(&ctx.stderr_path)?;
    let issue = regex(
        r"^(.+?):(\d+):(?:(\d+):)?\s+(error|fatal error|warning|note): (.+?)(?:\s+\[(-.+)\])?$",
    );
    let driver_issue = regex(
        r"^(?:clang(?:\+\+)?(?:-[0-9.]+)?|gcc|g\+\+|cc|c\+\+): (fatal error|error|warning|note): (.+)$",
    );
    let include_pattern = regex(r"^In file included from .+:\d+:$");
    let summary_pattern =
        regex(r"^\d+ (?:warnings?|errors?)(?: and \d+ (?:warnings?|errors?))? generated\.$");
    let mut failures: Vec<Value> = Vec::new();
    let mut leading = String::new();
    let mut pending = String::new();
    let mut summaries = Vec::new();
    let mut error_count = 0;
    let mut warning_count = 0;
    for line in stderr.lines() {
        if include_pattern.is_match(line) {
            pending.push_str(line);
            pending.push('\n');
            continue;
        }
        let is_summary = summary_pattern.is_match(line);
        // A related note stays in the previous finding, with its own preamble and header.
        let diagnostic = if is_summary {
            summaries.push(line);
            None
        } else if let Some(m) = issue
            .captures(line)
            .filter(|m| &m[4] != "note" || failures.is_empty())
        {
            let file = node_relative(&ctx.cwd, &m[1])?;
            let severity = match &m[4] {
                "warning" => "warning",
                "note" => "info",
                _ => "error",
            };
            let mut diagnostic = json!({"id":format!("{file}:{}:{}:{}:{}", &m[2], m.get(3).map_or("", |c| c.as_str()), &m[4], &m[5]),"file":file,"line":number(&m[2]),"message":&m[5],"severity":severity});
            if &m[4] == "fatal error" {
                diagnostic["details"] = json!(format!("{line}\n"));
            }
            if let Some(column) = m.get(3) {
                diagnostic["column"] = number(column.as_str());
            }
            if let Some(flag) = m.get(6) {
                diagnostic["rule"] = json!(flag.as_str());
            }
            Some(diagnostic)
        } else if let Some(m) = driver_issue.captures(line) {
            let severity = match &m[1] {
                "warning" => "warning",
                "note" => "info",
                _ => "error",
            };
            Some(
                json!({"id":line,"message":&m[2],"severity":severity,"details":format!("{line}\n")}),
            )
        } else {
            None
        };
        if let Some(mut diagnostic) = diagnostic {
            match diagnostic["severity"].as_str() {
                Some("error") => error_count += 1,
                Some("warning") => warning_count += 1,
                _ => {}
            }
            leading.push_str(&pending);
            if !leading.is_empty() {
                leading.push_str(diagnostic["details"].as_str().unwrap_or(""));
                diagnostic["details"] = Value::String(std::mem::take(&mut leading));
            }
            failures.push(diagnostic);
        } else {
            // A footer or other context ends an unpaired include preamble.
            if !is_summary {
                pending.push_str(line);
                pending.push('\n');
            }
            if let Some(previous) = failures.last_mut() {
                append_details(previous, &pending);
            } else {
                leading.push_str(&pending);
            }
        }
        pending.clear();
    }
    if let Some(previous) = failures.last_mut() {
        append_details(previous, &pending);
    } else {
        leading.push_str(&pending);
    }
    let mut summary = if !summaries.is_empty() {
        summaries
            .chunk_by(|a, b| a == b)
            .map(|run| {
                let line = run[0];
                if run.len() == 1 {
                    line.to_owned()
                } else {
                    format!("{} summaries: {line}", run.len())
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    } else if warning_count > 0 {
        format!(
            "{}, {warning_count} warning{}",
            errors(error_count, "0 errors"),
            if warning_count == 1 { "" } else { "s" }
        )
    } else {
        errors(error_count, "compilation successful")
    };
    if failures.is_empty() && leading.lines().any(|line| include_pattern.is_match(line)) {
        summary.push('\n');
        summary.push_str(leading.strip_suffix('\n').unwrap_or(&leading));
    }
    Ok(result(
        "clang",
        if error_count > 0 { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    ))
}

fn append_details(diagnostic: &mut Value, extra: &str) {
    if !extra.is_empty() {
        let details = diagnostic["details"].as_str().unwrap_or("");
        diagnostic["details"] = Value::String(format!("{details}{extra}"));
    }
}
