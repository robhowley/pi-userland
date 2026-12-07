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
    let summary_pattern =
        regex(r"^\d+ (?:warnings?|errors?)(?: and \d+ (?:warnings?|errors?))? generated\.$");
    let mut failures: Vec<Value> = Vec::new();
    let mut leading = Vec::new();
    let mut summaries = Vec::new();
    let mut error_count = 0;
    let mut warning_count = 0;
    for line in stderr.lines() {
        if summary_pattern.is_match(line) {
            summaries.push(line);
            continue;
        }
        let diagnostic = if let Some(m) = issue.captures(line) {
            // Located notes belong to the preceding diagnostic. Keep their full
            // headers, locations and bodies together rather than guessing a new origin.
            if &m[4] == "note" && !failures.is_empty() {
                let previous = failures.last_mut().unwrap();
                let details = previous["details"].as_str().unwrap_or("");
                previous["details"] = json!(format!("{details}{line}\n"));
                continue;
            }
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
    let summary = if !summaries.is_empty() {
        summaries.join("\n")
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
        "clang",
        if error_count > 0 { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    ))
}
