use super::compiler_helpers::{errors, node_relative, number, regex};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stderr = read_file(&ctx.stderr_path)?;
    let issue = regex(r"^(.+?):(\d+): (error|warning): (.+)$");
    let driver_issue = regex(r"^(?:javac: )?(error|warning): (.+)$");
    let note = regex(r"^Note: (.+)$");
    let rule = regex(r"^\[([^\]]+)\] ");
    let summary_pattern = regex(r"^\d+ (?:errors?|warnings?)$");
    let mut summaries = Vec::new();
    let mut failures: Vec<Value> = Vec::new();
    let mut leading = Vec::new();
    let mut error_count = 0;
    let mut warning_count = 0;
    for line in stderr.lines() {
        if summary_pattern.is_match(line) {
            summaries.push(line);
            continue;
        }
        let diagnostic = if let Some(m) = issue.captures(line) {
            let file = node_relative(&ctx.cwd, &m[1])?;
            let mut diagnostic = json!({"id":format!("{file}:{}:{}:{}", &m[2], &m[3], failures.len()),"file":file,"line":number(&m[2]),"message":&m[4],"severity":&m[3]});
            if let Some(rule) = rule.captures(&m[4]) {
                diagnostic["rule"] = json!(&rule[1]);
            }
            Some(diagnostic)
        } else if let Some(m) = driver_issue.captures(line) {
            Some(json!({"id":line,"message":&m[2],"severity":&m[1]}))
        } else if failures.is_empty() {
            note.captures(line)
                .map(|m| json!({"id":line,"message":&m[1],"severity":"info"}))
        } else {
            None
        };
        if let Some(mut diagnostic) = diagnostic {
            match diagnostic["severity"].as_str() {
                Some("error") => error_count += 1,
                Some("warning") => warning_count += 1,
                _ => {}
            }
            if !leading.is_empty() {
                diagnostic["details"] = json!(leading.join("\n") + "\n");
                leading.clear();
            }
            failures.push(diagnostic);
        } else if let Some(previous) = failures.last_mut() {
            // Preserve source/caret, symbol/location, generic bounds and verbose
            // required/found/reason text verbatim. A caret is not an explicit column.
            let details = previous["details"].as_str().unwrap_or("");
            previous["details"] = json!(format!("{details}{line}\n"));
        } else {
            leading.push(line);
        }
    }
    let summary = if !summaries.is_empty() {
        summaries.join(", ")
    } else if warning_count > 0 {
        format!(
            "{}, {warning_count} warning{}",
            errors(error_count, "0 errors"),
            if warning_count == 1 { "" } else { "s" }
        )
    } else {
        errors(error_count, "compilation successful")
    };
    Ok(result(
        "javac",
        if error_count > 0 { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    ))
}
