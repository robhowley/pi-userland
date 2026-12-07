use super::json_support::{
    copy_field, entries, js_string, parse_error, relative_input, required_array, required_string,
};
use crate::common::{read_file, result, trim, Context};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let source = read_file(&ctx.stdout_path)?;
    if trim(&source).is_empty() {
        return Ok(result("vale", "pass", "no prose issues", Vec::new(), ctx));
    }
    let report: Value = match super::json_support::parse_json(trim(&source)) {
        Ok(v) => v,
        Err(_) => return Ok(parse_error("vale", ctx)),
    };
    let mut failures = Vec::new();
    let mut severities: HashMap<String, usize> = HashMap::new();
    for (file_name, alerts) in entries(&report)? {
        let file = relative_input(&ctx.cwd, &file_name);
        for alert in required_array(Some(alerts), "alerts")? {
            let severity = required_string(alert.get("Severity"), "Severity")?.to_lowercase();
            *severities.entry(severity.clone()).or_default() += 1;
            let mut out = Map::new();
            out.insert(
                "id".into(),
                json!(format!(
                    "{}:{}:{}",
                    file,
                    js_string(alert.get("Line")),
                    js_string(alert.get("Check"))
                )),
            );
            out.insert("file".into(), json!(file));
            copy_field(&mut out, "line", alert.get("Line"));
            copy_field(&mut out, "column", alert.get("Span").and_then(|v| v.get(0)));
            let display_severity = match severity.as_str() {
                "error" | "warning" => Some(json!(severity)),
                "suggestion" => Some(json!("info")),
                _ => None,
            };
            copy_field(&mut out, "severity", display_severity.as_ref());
            let mut details = Map::new();
            for key in ["Severity", "Span", "Action"] {
                copy_field(&mut details, key, alert.get(key).filter(|v| !v.is_null()));
            }
            if !details.is_empty() {
                out.insert(
                    "details".into(),
                    json!(serde_json::to_string_pretty(&details).unwrap()),
                );
            }
            copy_field(&mut out, "message", alert.get("Message"));
            copy_field(&mut out, "rule", alert.get("Check"));
            failures.push(Value::Object(out));
        }
    }
    let parts: Vec<_> = ["error", "warning", "suggestion"]
        .iter()
        .filter_map(|s| {
            severities
                .get(*s)
                .filter(|n| **n > 0)
                .map(|n| format!("{n} {s}{}", if *n == 1 { "" } else { "s" }))
        })
        .collect();
    let summary = if failures.is_empty() {
        "no prose issues".into()
    } else {
        parts.join(", ")
    };
    Ok(result(
        "vale",
        if severities.get("error").is_some_and(|n| *n > 0) {
            "fail"
        } else {
            "pass"
        },
        summary,
        failures,
        ctx,
    ))
}
