use super::compiler_helpers::{number, regex, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stderr = read_file(&ctx.stderr_path)?;
    let issue = regex(r"^line (\d+) column \d+ - (Warning|Error): (.+)$");
    let summary_pattern = regex(r"^(\d+) warnings?, (\d+) errors? were found");
    let modern_summary = regex(r"^Tidy found \d+ warnings? and \d+ errors?[!.]?$");
    let files: Vec<_> = ctx
        .argv
        .iter()
        .skip(1)
        .filter(|arg| !arg.starts_with('-'))
        .map(String::as_str)
        .collect();
    let mut file_index = 0;
    let mut failures = Vec::new();
    let mut warnings = 0_f64;
    let mut errors = 0_f64;
    let mut observed_warnings = 0_f64;
    let mut observed_errors = 0_f64;
    let mut has_summary = false;
    for line in trim(&stderr).lines() {
        if let Some(m) = issue.captures(line) {
            let file = files.get(file_index).copied().unwrap_or("input");
            if &m[2] == "Error" {
                observed_errors += 1.0;
            } else {
                observed_warnings += 1.0;
            }
            failures.push(json!({"id":format!("{file}:{}:{}",&m[1],&m[3]),"file":file,
                "line":number(&m[1]),"message":&m[3],"rule":m[2].to_lowercase()}));
            continue;
        }
        if let Some(m) = summary_pattern.captures(line) {
            has_summary = true;
            warnings = m[1].parse().unwrap_or(f64::INFINITY);
            errors = m[2].parse().unwrap_or(f64::INFINITY);
            file_index += 1;
        } else if modern_summary.is_match(line) || line == "No warnings or errors were found." {
            file_index += 1;
        }
    }
    // Classic Tidy's error totals can carry over to later files. Count the
    // diagnostic records in a multi-file run, not the last or summed totals.
    // Preserve the single-file summary override and missing-summary fallback.
    if files.len() > 1 || !has_summary {
        warnings = observed_warnings;
        errors = observed_errors;
    }
    let mut parts = Vec::new();
    if errors > 0.0 {
        parts.push(format!(
            "{errors} error{}",
            if errors == 1.0 { "" } else { "s" }
        ));
    }
    if warnings > 0.0 {
        parts.push(format!(
            "{warnings} warning{}",
            if warnings == 1.0 { "" } else { "s" }
        ));
    }
    let summary = if parts.is_empty() {
        "no issues found".into()
    } else {
        parts.join(", ")
    };
    Ok(result(
        "tidy",
        if errors > 0.0 { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    ))
}
