use super::json_support::{
    copy_field, js_string, lint_result, parse_error, relative_absolute, required_array,
    required_string,
};
use crate::common::{read_file, trim, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let source = read_file(&ctx.stdout_path)?;
    if trim(&source).is_empty() {
        return Ok(lint_result("rubocop", Vec::new(), ctx));
    }
    let report: Value = match super::json_support::parse_json(trim(&source)) {
        Ok(v) => v,
        Err(_) => return Ok(parse_error("rubocop", ctx)),
    };
    let mut failures = Vec::new();
    for file_entry in required_array(report.get("files"), "files")? {
        let file = relative_absolute(&ctx.cwd, required_string(file_entry.get("path"), "path")?);
        for item in required_array(file_entry.get("offenses"), "offenses")? {
            let rule = required_string(item.get("cop_name"), "cop_name")?;
            let message = required_string(item.get("message"), "message")?;
            let prefix = format!("{rule}:");
            let message = message
                .strip_prefix(&prefix)
                .map(str::trim_start)
                .unwrap_or(message);
            let location = item
                .get("location")
                .filter(|v| !v.is_null())
                .ok_or("location is missing")?;
            let line = location.get("line");
            let mut out = Map::new();
            out.insert(
                "id".into(),
                json!(format!("{}:{}:{}", file, js_string(line), rule)),
            );
            out.insert("file".into(), json!(file));
            copy_field(&mut out, "line", line);
            copy_field(
                &mut out,
                "column",
                location
                    .get("column")
                    .or_else(|| location.get("start_column")),
            );
            let severity = match item.get("severity").and_then(Value::as_str) {
                Some("fatal" | "error") => Some(json!("error")),
                Some("warning") => Some(json!("warning")),
                Some("convention" | "refactor" | "info") => Some(json!("info")),
                _ => None,
            };
            copy_field(&mut out, "severity", severity.as_ref());
            let mut details = Map::new();
            // 'corrected' records an applied correction, not its availability.
            for key in ["severity", "corrected", "correctable"] {
                copy_field(&mut details, key, item.get(key).filter(|v| !v.is_null()));
            }
            for key in ["last_line", "last_column", "length"] {
                copy_field(
                    &mut details,
                    key,
                    location.get(key).filter(|v| !v.is_null()),
                );
            }
            if !details.is_empty() {
                out.insert(
                    "details".into(),
                    json!(serde_json::to_string_pretty(&details).unwrap()),
                );
            }
            out.insert("message".into(), json!(message));
            out.insert("rule".into(), json!(rule));
            failures.push(Value::Object(out));
        }
    }
    Ok(lint_result("rubocop", failures, ctx))
}
