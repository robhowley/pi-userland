use super::json_support::{
    array, copy_field, js_string, read_json, relative_input, required_array, required_string,
};
use crate::common::{result, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let files = read_json(&ctx.stdout_path, json!([]))?;
    if !files.is_array() {
        return Ok(result(
            "eslint",
            "error",
            "invalid eslint JSON report: expected an array",
            Vec::new(),
            ctx,
        ));
    }
    let mut failures = Vec::new();
    for file in array(&files) {
        let rel = relative_input(&ctx.cwd, required_string(file.get("filePath"), "filePath")?);
        let messages = match file.get("messages").filter(|v| !v.is_null()) {
            Some(v) => required_array(Some(v), "messages")?,
            None => &[],
        };
        for message in messages {
            let rule = message.get("ruleId").filter(|v| !v.is_null());
            let mut out = Map::new();
            out.insert(
                "id".into(),
                json!(format!(
                    "{}:{}:{}",
                    rel,
                    js_string(message.get("line")),
                    rule.map(|v| js_string(Some(v)))
                        .unwrap_or_else(|| "unknown".into())
                )),
            );
            out.insert("file".into(), json!(rel));
            copy_field(&mut out, "line", message.get("line"));
            copy_field(&mut out, "column", message.get("column"));
            let severity = match message.get("severity").and_then(Value::as_u64) {
                Some(1) => Some(json!("warning")),
                Some(2) => Some(json!("error")),
                _ => None,
            };
            copy_field(&mut out, "severity", severity.as_ref());
            let end = message
                .get("endLine")
                .and_then(Value::as_u64)
                .zip(message.get("endColumn").and_then(Value::as_u64))
                .filter(|&(line, column)| line > 0 && column > 0);
            let mut detail_parts = Vec::new();
            if let Some((line, column)) = end {
                detail_parts.push(format!("end: {line}:{column}"));
            }
            let mut details = Map::new();
            for key in ["fatal", "endLine", "endColumn", "fix", "suggestions"] {
                if end.is_some() && matches!(key, "endLine" | "endColumn") {
                    continue;
                }
                copy_field(&mut details, key, message.get(key).filter(|v| !v.is_null()));
            }
            if !details.is_empty() {
                detail_parts.push(serde_json::to_string_pretty(&details).unwrap());
            }
            if !detail_parts.is_empty() {
                out.insert("details".into(), json!(detail_parts.join("\n")));
            }
            copy_field(&mut out, "message", message.get("message"));
            copy_field(&mut out, "rule", rule);
            failures.push(Value::Object(out));
        }
    }
    let failed = !failures.is_empty();
    let summary = if failed {
        format!("{} lint errors", failures.len())
    } else {
        "no lint errors".into()
    };
    Ok(result(
        "eslint",
        if failed { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    ))
}
