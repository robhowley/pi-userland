use super::json_support::{
    copy_field, js_string, null_object, parse_error, relative_input, required_array,
    required_string,
};
use crate::common::{read_file, result, trim, Context};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let source = read_file(&ctx.stdout_path)?;
    if trim(&source).is_empty() {
        return Ok(result(
            "bandit",
            "pass",
            "no security issues",
            Vec::new(),
            ctx,
        ));
    }
    let report: Value = match super::json_support::parse_json(trim(&source)) {
        Ok(v) => v,
        Err(_) => return Ok(parse_error("bandit", ctx)),
    };
    null_object(&report, "results")?;
    let items = match report.get("results").filter(|v| !v.is_null()) {
        Some(v) => required_array(Some(v), "results")?,
        None => &[],
    };
    let scan_errors = match report.get("errors").filter(|v| !v.is_null()) {
        Some(v) => required_array(Some(v), "errors")?,
        None => &[],
    };
    let mut failures = Vec::new();
    let mut severities: HashMap<String, usize> = HashMap::new();
    for item in items {
        let file = relative_input(&ctx.cwd, required_string(item.get("filename"), "filename")?);
        let mut out = Map::new();
        out.insert(
            "id".into(),
            json!(format!(
                "{}:{}:{}",
                file,
                js_string(item.get("line_number")),
                js_string(item.get("test_id"))
            )),
        );
        out.insert("file".into(), json!(file));
        copy_field(&mut out, "line", item.get("line_number"));
        copy_field(&mut out, "message", item.get("issue_text"));
        out.insert(
            "rule".into(),
            json!(format!(
                "{}:{}",
                js_string(item.get("test_id")),
                js_string(item.get("test_name"))
            )),
        );
        let severity = required_string(item.get("issue_severity"), "issue_severity")?;
        let mut details = format!("severity: {severity}");
        if let Some(confidence) = item.get("issue_confidence").filter(|v| !v.is_null()) {
            details.push_str(&format!("\nconfidence: {}", js_string(Some(confidence))));
        }
        // HIGH/MEDIUM/LOW describe Bandit risk, not error/warning/info levels.
        out.insert("details".into(), json!(details));
        failures.push(Value::Object(out));
        *severities.entry(severity.to_lowercase()).or_default() += 1;
    }
    let parts: Vec<_> = ["high", "medium", "low"]
        .iter()
        .filter_map(|s| {
            severities
                .get(*s)
                .filter(|n| **n > 0)
                .map(|n| format!("{n} {s}"))
        })
        .collect();
    for error in scan_errors {
        let file = relative_input(
            &ctx.cwd,
            required_string(error.get("filename"), "filename")?,
        );
        failures.push(json!({
            "id": format!("{file}:scan-error"),
            "file": file,
            "message": required_string(error.get("reason"), "reason")?,
        }));
    }
    let summary = if items.is_empty() {
        "no security issues".into()
    } else {
        format!(
            "{} issue{} ({})",
            items.len(),
            if items.len() == 1 { "" } else { "s" },
            parts.join(", ")
        )
    };
    let summary = if scan_errors.is_empty() {
        summary
    } else {
        let errors = format!(
            "{} scan error{}",
            scan_errors.len(),
            if scan_errors.len() == 1 { "" } else { "s" }
        );
        if items.is_empty() {
            errors
        } else {
            format!("{summary}; {errors}")
        }
    };
    Ok(result(
        "bandit",
        if !scan_errors.is_empty() {
            "error"
        } else if failures.is_empty() {
            "pass"
        } else {
            "fail"
        },
        summary,
        failures,
        ctx,
    ))
}
