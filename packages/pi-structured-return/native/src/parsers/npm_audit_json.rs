use super::json_support::{
    copy_field, entries, is_one, js_string, null_object, number, parse_error, required_array,
};
use crate::common::{read_file, result, trim, truthy, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let source = read_file(&ctx.stdout_path)?;
    if trim(&source).is_empty() {
        return Ok(result(
            "npm audit",
            "pass",
            "no vulnerabilities found",
            Vec::new(),
            ctx,
        ));
    }
    let report: Value = match super::json_support::parse_json(trim(&source)) {
        Ok(v) => v,
        Err(_) => return Ok(parse_error("npm audit", ctx)),
    };
    if let Some(error) = report.get("error").filter(|value| truthy(value)) {
        let code = error
            .get("code")
            .filter(|value| truthy(value))
            .map(|value| js_string(Some(value)));
        let message = error
            .get("summary")
            .filter(|value| truthy(value))
            .or_else(|| error.get("message").filter(|value| truthy(value)))
            .map(|value| js_string(Some(value)))
            .or_else(|| {
                error
                    .as_str()
                    .filter(|text| !text.is_empty())
                    .map(str::to_owned)
            });
        let mut summary = "npm audit error".to_owned();
        if let Some(code) = code {
            summary.push(' ');
            summary.push_str(&code);
        }
        if let Some(message) = message {
            summary.push_str(": ");
            summary.push_str(&message);
        }
        return Ok(result("npm audit", "error", summary, Vec::new(), ctx));
    }
    null_object(&report, "vulnerabilities")?;
    let empty = json!({});
    let vulnerabilities = report
        .get("vulnerabilities")
        .filter(|v| !v.is_null())
        .unwrap_or(&empty);
    let mut failures = Vec::new();
    for (package, vulnerability) in entries(vulnerabilities)? {
        let mut titles = Vec::new();
        for via in required_array(vulnerability.get("via"), "via")? {
            if via.is_string() {
                continue;
            }
            null_object(via, "title")?;
            if let Some(title) = via.get("title").filter(|v| truthy(v)) {
                titles.push(js_string(Some(title)));
            }
        }
        let message = if titles.is_empty() {
            format!(
                "{} severity vulnerability",
                js_string(vulnerability.get("severity"))
            )
        } else {
            titles.join("; ")
        };
        let mut out = Map::new();
        out.insert("id".into(), json!(package));
        out.insert("file".into(), json!(package));
        out.insert("message".into(), json!(message));
        copy_field(&mut out, "rule", vulnerability.get("severity"));
        // Keep advisory IDs/ranges and dependency/fix objects together with
        // their package. Equal titles do not imply equal advisories or fixes.
        out.insert(
            "details".into(),
            json!(serde_json::to_string_pretty(vulnerability).map_err(|e| e.to_string())?),
        );
        failures.push(Value::Object(out));
    }
    let metadata = report
        .get("metadata")
        .and_then(|v| v.get("vulnerabilities"))
        .filter(|v| !v.is_null())
        .unwrap_or(&empty);
    let parts: Vec<_> = ["critical", "high", "moderate", "low", "info"]
        .iter()
        .filter_map(|name| {
            metadata
                .get(*name)
                .filter(|v| truthy(v))
                .map(|v| format!("{} {name}", js_string(Some(v))))
        })
        .collect();
    let count = json!(failures.len());
    let total = metadata
        .get("total")
        .filter(|v| !v.is_null())
        .unwrap_or(&count);
    let failed = number(Some(total)) > 0.0;
    let summary = if failed {
        format!(
            "{} vulnerabilit{} ({})",
            js_string(Some(total)),
            if is_one(Some(total)) { "y" } else { "ies" },
            parts.join(", ")
        )
    } else {
        "no vulnerabilities found".into()
    };
    Ok(result(
        "npm audit",
        if failed { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    ))
}
