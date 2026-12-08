use super::json_support::{num_string, num_value, number_text, optional_string};
use super::xml_support::read_report;
use crate::common::{relative, result, Context};
use regex::Regex;
use serde_json::{Map, Value};
use std::{path::Path, sync::LazyLock};

static RULE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.([A-Z][a-zA-Z0-9]*Check)$").unwrap());
fn normalize_rule(source: Option<&str>) -> Option<String> {
    let source = source.filter(|s| !s.is_empty())?;
    if source.contains(':') {
        return Some(source.into());
    }
    Some(
        RULE.captures(source)
            .map(|m| m[1].to_owned())
            .unwrap_or_else(|| source.into()),
    )
}
fn category(severity: Option<&str>) -> &'static str {
    match severity.unwrap_or("").to_lowercase().as_str() {
        "" | "error" | "critical" | "fatal" => "error",
        "warning" | "warn" => "warning",
        "info" | "information" => "info",
        _ => "unknown",
    }
}
pub fn parse(ctx: &Context) -> Result<Value, String> {
    let sources: Vec<&str> = if ctx.artifact_paths.is_empty() {
        vec![&ctx.stdout_path]
    } else {
        ctx.artifact_paths.iter().map(String::as_str).collect()
    };
    let mut failures = Vec::new();
    let mut issues = Vec::new();
    let (mut errors, mut warnings, mut info) = (0, 0, 0);
    for source in sources {
        let (doc, error) = match read_report(source) {
            Ok(report) => report,
            Err(error) => {
                issues.push(error);
                continue;
            }
        };
        if let Some(error) = error {
            issues.push(error);
        }
        let report = match doc.child("checkstyle") {
            Some(report) if doc.children.len() == 1 && doc.text.trim().is_empty() => report,
            _ => {
                issues.push(format!(
                    "wrong-format checkstyle report {source:?}: expected checkstyle root"
                ));
                continue;
            }
        };
        for file in report.children_named("file") {
            let Some(name) = file.attr("name").filter(|s| !s.is_empty()) else {
                issues.push(format!(
                    "partial checkstyle report {source:?}: file without name"
                ));
                continue;
            };
            let file_name = if Path::new(name).is_absolute() {
                relative(&ctx.cwd, name)
            } else {
                name.into()
            };
            for error in file.children_named("error") {
                if error.attr("severity") == Some("ignore") {
                    continue;
                }
                let line = error.attr("line").map(number_text);
                let column = error.attr("column").map(number_text);
                let rule = normalize_rule(error.attr("source"));
                let severity = category(error.attr("severity"));
                match severity {
                    "error" => errors += 1,
                    "warning" => warnings += 1,
                    "info" => info += 1,
                    _ => {}
                }
                let mut out = Map::new();
                out.insert(
                    "id".into(),
                    Value::String(format!(
                        "{}:{}:{}",
                        file_name,
                        num_string(line.unwrap_or(0.0)),
                        rule.as_deref().unwrap_or("unknown")
                    )),
                );
                out.insert("file".into(), Value::String(file_name.clone()));
                if let Some(n) = line {
                    out.insert("line".into(), num_value(n));
                }
                if let Some(n) = column {
                    out.insert("column".into(), num_value(n));
                }
                optional_string(
                    &mut out,
                    "message",
                    error
                        .attr("message")
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned),
                );
                optional_string(&mut out, "rule", rule);
                if severity != "unknown" && error.attr("severity").is_some_and(|s| !s.is_empty()) {
                    out.insert("severity".into(), Value::String(severity.into()));
                }
                failures.push(Value::Object(out));
            }
        }
    }
    if !issues.is_empty() {
        return Ok(result(
            "checkstyle",
            "error",
            format!(
                "failed to parse checkstyle XML output (partial results); {}",
                issues.join("; ")
            ),
            failures,
            ctx,
        ));
    }
    let status = if errors > 0 || warnings > 0 {
        "fail"
    } else {
        "pass"
    };
    let summary = if failures.is_empty() {
        "no lint errors".into()
    } else {
        let mut parts = Vec::new();
        if errors > 0 {
            parts.push(format!("{errors} errors"));
        }
        if warnings > 0 {
            parts.push(format!("{warnings} warnings"));
        }
        if info > 0 {
            parts.push(format!("{info} info"));
        }
        format!("{} findings ({})", failures.len(), parts.join(", "))
    };
    Ok(result("checkstyle", status, summary, failures, ctx))
}
