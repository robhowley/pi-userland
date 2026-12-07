use super::compiler_helpers::{number, regex, trim};
use crate::common::{read_file, relative, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stderr = read_file(&ctx.stderr_path)?;
    let issue = regex(r"^line (\d+) column (\d+) - (Warning|Error): (.+)$");
    let gnu_issue = regex(r"^(.+):(\d+):(\d+): (Warning|Error): (.+)$");
    let summary_pattern = regex(r"^(\d+) warnings?, (\d+) errors? were found");
    let modern_summary = regex(r"^Tidy found \d+ warnings? and \d+ errors?[!.]?$");
    let mut files = Vec::new();
    let mut args = ctx.argv.iter().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--" {
            files.extend(args.map(String::as_str));
            break;
        }
        // Tidy's --config-property form takes a value; CLI switches use one
        // dash. Values are not input files, even when they look like paths.
        if matches!(
            arg.as_str(),
            "-config"
                | "-o"
                | "-output"
                | "-f"
                | "-file"
                | "-wrap"
                | "-access"
                | "-language"
                | "-lang"
        ) || (arg.starts_with("--")
            && !arg.contains('=')
            && !matches!(arg.as_str(), "--help" | "--version"))
        {
            args.next();
        } else if !arg.starts_with('-') {
            files.push(arg.as_str());
        }
    }
    let mut file_index = 0;
    let mut failures = Vec::new();
    let mut warnings = 0_f64;
    let mut errors = 0_f64;
    let mut observed_warnings = 0_f64;
    let mut observed_errors = 0_f64;
    let mut has_summary = false;
    for line in trim(&stderr).lines() {
        let diagnostic = if let Some(m) = gnu_issue.captures(line) {
            Some((
                relative(&ctx.cwd, &m[1]),
                m[2].to_owned(),
                m[3].to_owned(),
                m[4].to_owned(),
                m[5].to_owned(),
            ))
        } else {
            issue.captures(line).map(|m| {
                let file = files
                    .get(file_index)
                    .map(|file| relative(&ctx.cwd, file))
                    .unwrap_or_else(|| "input".to_owned());
                (
                    file,
                    m[1].to_owned(),
                    m[2].to_owned(),
                    m[3].to_owned(),
                    m[4].to_owned(),
                )
            })
        };
        if let Some((file, line, column, severity, message)) = diagnostic {
            if severity == "Error" {
                observed_errors += 1.0;
            } else {
                observed_warnings += 1.0;
            }
            let severity = severity.to_lowercase();
            failures.push(
                json!({"id":format!("{file}:{line}:{column}:{message}"),"file":file,
                "line":number(&line),"column":number(&column),"message":message,"rule":severity,"severity":severity}),
            );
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
