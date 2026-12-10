use super::json_support::{
    array, copy_field, js_string, lint_result, read_json, relative_input, required_string,
};
use crate::common::Context;
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let items = read_json(&ctx.stdout_path, json!([]))?;
    let mut failures = Vec::new();
    for item in array(&items) {
        let file = relative_input(&ctx.cwd, required_string(item.get("filename"), "filename")?);
        let line = item.get("location").and_then(|v| v.get("row"));
        let mut out = Map::new();
        out.insert(
            "id".into(),
            json!(format!(
                "{}:{}:{}",
                file,
                js_string(line),
                js_string(item.get("code"))
            )),
        );
        out.insert("file".into(), json!(file));
        copy_field(&mut out, "line", line);
        copy_field(
            &mut out,
            "column",
            item.get("location").and_then(|v| v.get("column")),
        );
        let end_location = item.get("end_location").filter(|v| !v.is_null());
        let end = end_location
            .and_then(Value::as_object)
            .filter(|v| v.len() == 2)
            .and_then(|v| Some((v.get("row")?.as_u64()?, v.get("column")?.as_u64()?)));
        let mut detail_parts = Vec::new();
        let mut details = Map::new();
        match end {
            Some((row, column)) if row > 0 && column > 0 => {
                detail_parts.push(format!("end: {row}:{column}"));
            }
            _ => copy_field(&mut details, "end_location", end_location),
        }
        copy_field(
            &mut details,
            "fix",
            item.get("fix").filter(|v| !v.is_null()),
        );
        if !details.is_empty() {
            detail_parts.push(serde_json::to_string_pretty(&details).unwrap());
        }
        if !detail_parts.is_empty() {
            out.insert("details".into(), json!(detail_parts.join("\n")));
        }
        copy_field(&mut out, "message", item.get("message"));
        copy_field(&mut out, "rule", item.get("code"));
        failures.push(Value::Object(out));
    }
    Ok(lint_result("ruff", failures, ctx))
}
