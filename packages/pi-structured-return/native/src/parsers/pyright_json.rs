use super::json_support::{
    add_one, copy_field, is_one, js_string, null_object, parse_error, relative_input,
    required_array, required_string,
};
use crate::common::{read_file, result, trim, truthy, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let source = read_file(&ctx.stdout_path)?;
    if trim(&source).is_empty() {
        return Ok(result("pyright", "pass", "no type errors", Vec::new(), ctx));
    }
    let report: Value = match super::json_support::parse_json(trim(&source)) {
        Ok(v) => v,
        Err(_) => return Ok(parse_error("pyright", ctx)),
    };
    null_object(&report, "generalDiagnostics")?;
    let diagnostics = match report.get("generalDiagnostics").filter(|v| !v.is_null()) {
        Some(v) => required_array(Some(v), "generalDiagnostics")?,
        None => &[],
    };
    let mut failures = Vec::new();
    for item in diagnostics {
        null_object(item, "severity")?;
        if item.get("severity").and_then(Value::as_str) != Some("error") {
            continue;
        }
        let file = relative_input(&ctx.cwd, required_string(item.get("file"), "file")?);
        let line = if let Some(range) = item.get("range").filter(|v| truthy(v)) {
            let start = range.get("start").ok_or("range.start is missing")?;
            null_object(start, "line")?;
            Some(add_one(start.get("line")))
        } else {
            None
        };
        let message = required_string(item.get("message"), "message")?
            .split('\n')
            .next()
            .unwrap_or("");
        let rule = item.get("rule").filter(|v| !v.is_null());
        let mut out = Map::new();
        let line_id = if line.as_ref().is_some_and(Value::is_null) {
            "NaN".into()
        } else {
            js_string(line.as_ref())
        };
        out.insert(
            "id".into(),
            json!(format!(
                "{}:{}:{}",
                file,
                line_id,
                rule.map(|v| js_string(Some(v)))
                    .unwrap_or_else(|| "error".into())
            )),
        );
        out.insert("file".into(), json!(file));
        copy_field(&mut out, "line", line.as_ref());
        out.insert("message".into(), json!(message));
        copy_field(&mut out, "rule", item.get("rule"));
        failures.push(Value::Object(out));
    }
    let mut parts = Vec::new();
    if let Some(summary) = report.get("summary").filter(|v| truthy(v)) {
        for (field, name) in [("errorCount", "error"), ("warningCount", "warning")] {
            if let Some(value) = summary.get(field).filter(|v| truthy(v)) {
                parts.push(format!(
                    "{} {}{}",
                    js_string(Some(value)),
                    name,
                    if is_one(Some(value)) { "" } else { "s" }
                ));
            }
        }
    }
    let summary = if parts.is_empty() {
        "no type errors".into()
    } else {
        parts.join(", ")
    };
    Ok(result(
        "pyright",
        if failures.is_empty() { "pass" } else { "fail" },
        summary,
        failures,
        ctx,
    ))
}
