use super::json_support::{
    copy_field, js_string, lint_result, parse_error, relative_absolute, required_array,
    required_string,
};
use crate::common::{read_file, trim, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let source = read_file(&ctx.stdout_path)?;
    if trim(&source).is_empty() || trim(&source) == "[]" {
        return Ok(lint_result("hadolint", Vec::new(), ctx));
    }
    let data: Value = match super::json_support::parse_json(trim(&source)) {
        Ok(value) => value,
        Err(_) => return Ok(parse_error("hadolint", ctx)),
    };
    let mut failures = Vec::new();
    for item in required_array(Some(&data), "hadolint items")? {
        let file = relative_absolute(&ctx.cwd, required_string(item.get("file"), "file")?);
        let mut out = Map::new();
        out.insert(
            "id".into(),
            json!(format!(
                "{}:{}:{}",
                file,
                js_string(item.get("line")),
                js_string(item.get("code"))
            )),
        );
        out.insert("file".into(), json!(file));
        copy_field(&mut out, "line", item.get("line"));
        copy_field(&mut out, "column", item.get("column"));
        let level = item.get("level").and_then(Value::as_str);
        let severity = match level {
            Some("error" | "warning" | "info") => item.get("level").cloned(),
            Some("style") => Some(json!("info")),
            _ => None,
        };
        copy_field(&mut out, "severity", severity.as_ref());
        let mut details = Map::new();
        if level.is_some_and(|level| !matches!(level, "error" | "warning" | "info")) {
            copy_field(&mut details, "level", item.get("level"));
        }
        if !details.is_empty() {
            out.insert(
                "details".into(),
                json!(serde_json::to_string_pretty(&details).unwrap()),
            );
        }
        copy_field(&mut out, "message", item.get("message"));
        copy_field(&mut out, "rule", item.get("code"));
        failures.push(Value::Object(out));
    }
    Ok(lint_result("hadolint", failures, ctx))
}
