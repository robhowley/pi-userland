use super::compiler_helpers::{errors, node_relative, number, regex, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};
use std::collections::HashSet;

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let combined = read_file(&ctx.stdout_path)? + "\n" + &read_file(&ctx.stderr_path)?;
    let issue = regex(r"^(.+?)\((\d+),(\d+)\): (error|warning) (\w+): (.+?)(?:\s+\[(.+)\])?$");
    let driver_issue = regex(r"^(?:(.+?)\s*:\s*)?(error|warning) (\w+): (.+?)(?:\s+\[(.+)\])?$");
    let count = regex(r"^(\d+) (Warning|Error)\(s\)$");
    let mut seen = HashSet::new();
    let mut failures = Vec::new();
    let mut error_count = 0;
    let mut warning_count = 0;
    let mut reported_errors = None;
    let mut reported_warnings = None;
    for line in combined.lines() {
        let line = trim(line);
        if let Some(m) = count.captures(line) {
            let value = m[1].parse::<usize>().ok();
            if &m[2] == "Error" {
                reported_errors = value;
            } else {
                reported_warnings = value;
            }
            continue;
        }
        let diagnostic = if let Some(m) = issue.captures(line) {
            let file = node_relative(&ctx.cwd, &m[1])?;
            let project = m.get(7).map(|p| p.as_str());
            let mut diagnostic = json!({"id":format!("{file}:{}:{}:{}:{}:{}:{}", &m[2], &m[3], &m[4], &m[5], project.unwrap_or(""), &m[6]),"file":file,"line":number(&m[2]),"column":number(&m[3]),"severity":&m[4],"rule":&m[5],"message":&m[6]});
            if let Some(project) = project {
                diagnostic["details"] = json!(format!("project: {project}"));
            }
            Some(diagnostic)
        } else if let Some(m) = driver_issue.captures(line) {
            let mut diagnostic = json!({"id":line,"severity":&m[2],"rule":&m[3],"message":&m[4]});
            let mut details = Vec::new();
            if let Some(producer) = m.get(1) {
                details.push(format!("producer: {}", trim(producer.as_str())));
            }
            if let Some(project) = m.get(5) {
                details.push(format!("project: {}", project.as_str()));
            }
            if !details.is_empty() {
                diagnostic["details"] = json!(details.join("\n"));
            }
            Some(diagnostic)
        } else {
            None
        };
        let Some(diagnostic) = diagnostic else {
            continue;
        };
        // MSBuild repeats diagnostics in its footer. Project, column, severity
        // and message are all part of identity, not just source line and code.
        if !seen.insert(diagnostic.to_string()) {
            continue;
        }
        if diagnostic["severity"] == "error" {
            error_count += 1;
        } else {
            warning_count += 1;
        }
        failures.push(diagnostic);
    }
    let total_errors = reported_errors.unwrap_or(error_count);
    let total_warnings = reported_warnings.unwrap_or(warning_count);
    let summary = if total_warnings > 0 {
        format!(
            "{}, {total_warnings} warning{}",
            errors(total_errors, "0 errors"),
            if total_warnings == 1 { "" } else { "s" }
        )
    } else {
        errors(total_errors, "build succeeded")
    };
    Ok(result(
        "dotnet build",
        if error_count > 0 || total_errors > 0 {
            "fail"
        } else {
            "pass"
        },
        summary,
        failures,
        ctx,
    ))
}
