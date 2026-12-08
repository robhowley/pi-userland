use super::compiler_helpers::{errors, number, regex, relative_if_absolute};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};
use std::collections::HashMap;

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stderr = read_file(&ctx.stderr_path)?;
    let issue = regex(r"^(.+?):(\d+):(\d+):\s+(error|warning|note):\s+(.+)$");
    let driver_issue = regex(r"^(?:(?:swiftc|<unknown>:0):\s*)?(error|warning|note):\s+(.+)$");
    let mut failures: Vec<Value> = Vec::new();
    let mut leading = Vec::new();
    for line in stderr.lines() {
        let diagnostic = if let Some(m) = issue.captures(line) {
            if &m[4] == "note" && !failures.is_empty() {
                let previous = failures.last_mut().unwrap();
                let details = previous["details"].as_str().unwrap_or("");
                previous["details"] = json!(format!("{details}{line}\n"));
                continue;
            }
            let file = relative_if_absolute(&ctx.cwd, &m[1]);
            let severity = match &m[4] {
                "warning" => "warning",
                "note" => "info",
                _ => "error",
            };
            Some(
                json!({"id":format!("{file}:{}:{}:{}:{}", &m[2], &m[3], &m[4], &m[5]),"file":file,"line":number(&m[2]),"column":number(&m[3]),"message":&m[5],"severity":severity}),
            )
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
            if !leading.is_empty() {
                diagnostic["details"] =
                    json!(leading.join("\n") + "\n" + diagnostic["details"].as_str().unwrap_or(""));
                leading.clear();
            }
            failures.push(diagnostic);
        } else if let Some(previous) = failures.last_mut() {
            let details = previous["details"].as_str().unwrap_or("");
            previous["details"] = json!(format!("{details}{line}\n"));
        } else {
            leading.push(line);
        }
    }
    // Merge completed blocks so repeated headers do not lose their notes or annotations.
    let mut unique: Vec<Value> = Vec::new();
    let mut seen = HashMap::<String, usize>::new();
    let mut error_count = 0;
    let mut warning_count = 0;
    for diagnostic in failures {
        let id = diagnostic["id"].as_str().unwrap().to_owned();
        if let Some(&index) = seen.get(&id) {
            let previous = &mut unique[index];
            let details = diagnostic["details"].as_str().unwrap_or("");
            let previous_details = previous["details"].as_str().unwrap_or("");
            if !details.is_empty() && !previous_details.contains(details) {
                previous["details"] = json!(format!("{previous_details}{details}"));
            }
            continue;
        }
        seen.insert(id, unique.len());
        match diagnostic["severity"].as_str() {
            Some("error") => error_count += 1,
            Some("warning") => warning_count += 1,
            _ => {}
        }
        unique.push(diagnostic);
    }
    let summary = if warning_count > 0 {
        format!(
            "{}, {warning_count} warning{}",
            errors(error_count, "0 errors"),
            if warning_count == 1 { "" } else { "s" }
        )
    } else {
        errors(error_count, "no errors")
    };
    Ok(result(
        "swiftc",
        if error_count > 0 { "fail" } else { "pass" },
        summary,
        unique,
        ctx,
    ))
}
