use super::compiler_helpers::{relative_if_absolute, trim};
use crate::common::{read_file, result, string, truthy, Context};
use serde_json::{Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let raw = read_file(&ctx.stderr_path)?;
    let mut failures = Vec::new();
    for line in trim(&raw).split('\n') {
        if trim(line).is_empty() {
            continue;
        }
        let Ok(item) = super::json_support::parse_json(trim(line)) else {
            continue;
        };
        if item.is_null() {
            return Err("Cannot read properties of null (reading 'severity')".into());
        }
        let severity = match item.get("severity").and_then(Value::as_str) {
            Some("error") => "error",
            Some("warning") => "warning",
            Some("note") => "info",
            _ => continue,
        };
        let file = item
            .get("file")
            .and_then(Value::as_str)
            .ok_or("mypy file is not a string")?;
        let file = relative_if_absolute(&ctx.cwd, file);
        let code = item.get("code").filter(|value| !value.is_null());
        let mut failure = Map::new();
        let column = item.get("column");
        let position = [item.get("line"), column]
            .into_iter()
            .map(|v| v.map(string).unwrap_or_else(|| "undefined".into()))
            .collect::<Vec<_>>()
            .join(":");
        failure.insert(
            "id".into(),
            Value::String(format!(
                "{file}:{position}:{}:{}",
                code.map(string).unwrap_or_else(|| severity.into()),
                failures.len()
            )),
        );
        failure.insert("file".into(), Value::String(file));
        failure.insert("severity".into(), Value::String(severity.into()));
        for field in ["line", "message"] {
            if let Some(value) = item.get(field) {
                failure.insert(field.into(), value.clone());
            }
        }
        // mypy JSON columns are zero-based. Keep the raw offset in the ID.
        if let Some(column) = column
            .and_then(Value::as_u64)
            .and_then(|offset| offset.checked_add(1))
        {
            failure.insert("column".into(), Value::from(column));
        }
        if let Some(hint) = item.get("hint").filter(|hint| truthy(hint)) {
            let message = item
                .get("message")
                .map(string)
                .unwrap_or_else(|| "undefined".into());
            failure.insert(
                "message".into(),
                Value::String(format!("{message} ({})", string(hint))),
            );
        }
        if let Some(code) = code {
            failure.insert("rule".into(), code.clone());
        }
        // The flat JSON records provide no parent ID. Keep notes at their own
        // locations instead of assigning them to every error on the same line.
        failures.push(Value::Object(failure));
    }
    let error_count = failures.iter().filter(|f| f["severity"] == "error").count();
    let warning_count = failures
        .iter()
        .filter(|f| f["severity"] == "warning")
        .count();
    let mut summary = if error_count == 0 {
        "no type errors".into()
    } else {
        format!("{error_count} type errors")
    };
    if warning_count > 0 {
        summary.push_str(&format!(
            ", {warning_count} warning{}",
            if warning_count == 1 { "" } else { "s" }
        ));
    }
    Ok(result(
        "mypy",
        if error_count == 0 { "pass" } else { "fail" },
        summary,
        failures,
        ctx,
    ))
}
