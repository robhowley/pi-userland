use super::json_support::{
    copy_field, js_string, lint_result, parse_error, relative_absolute, required_array,
    required_string,
};
use crate::common::{read_file, trim, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let source = read_file(&ctx.stdout_path)?;
    if trim(&source).is_empty() || trim(&source) == "[]" {
        return Ok(lint_result("pylint", Vec::new(), ctx));
    }
    let data: Value = match super::json_support::parse_json(trim(&source)) {
        Ok(value) => value,
        Err(_) => return Ok(parse_error("pylint", ctx)),
    };
    let mut failures = Vec::new();
    for item in required_array(Some(&data), "pylint items")? {
        let file = relative_absolute(&ctx.cwd, required_string(item.get("path"), "path")?);
        let mut out = Map::new();
        out.insert(
            "id".into(),
            json!(format!(
                "{}:{}:{}",
                file,
                js_string(item.get("line")),
                js_string(item.get("message-id"))
            )),
        );
        out.insert("file".into(), json!(file));
        copy_field(&mut out, "line", item.get("line"));
        // Pylint columns are zero-based, unlike the displayed locations.
        if let Some(column) = item.get("column").and_then(Value::as_u64) {
            out.insert("column".into(), json!(column + 1));
        }
        let severity = match item.get("type").and_then(Value::as_str) {
            Some("fatal" | "error") => Some(json!("error")),
            Some("warning") => Some(json!("warning")),
            Some("convention" | "refactor" | "info") => Some(json!("info")),
            _ => None,
        };
        copy_field(&mut out, "severity", severity.as_ref());
        let mut details = Map::new();
        copy_field(&mut details, "category", item.get("type"));
        copy_field(
            &mut details,
            "endLine",
            item.get("endLine").filter(|v| !v.is_null()),
        );
        if let Some(column) = item.get("endColumn").and_then(Value::as_u64) {
            details.insert("endColumn".into(), json!(column + 1));
        }
        if !details.is_empty() {
            out.insert(
                "details".into(),
                json!(serde_json::to_string_pretty(&details).unwrap()),
            );
        }
        copy_field(&mut out, "message", item.get("message"));
        out.insert(
            "rule".into(),
            json!(format!(
                "{}({})",
                js_string(item.get("message-id")),
                js_string(item.get("symbol"))
            )),
        );
        failures.push(Value::Object(out));
    }
    Ok(lint_result("pylint", failures, ctx))
}
