use super::compiler_helpers::{relative_if_absolute, status, trim};
use crate::common::{read_file, result, string, truthy, Context};
use serde_json::{Map, Value};
use std::collections::HashMap;

fn location(item: &Value, ctx: &Context) -> Result<(String, String), String> {
    let file = item
        .get("file")
        .and_then(Value::as_str)
        .ok_or("mypy file is not a string")?;
    let file = relative_if_absolute(&ctx.cwd, file);
    let line = item
        .get("line")
        .map(string)
        .unwrap_or_else(|| "undefined".into());
    Ok((file.clone(), format!("{file}:{line}")))
}

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let raw = read_file(&ctx.stderr_path)?;
    let mut items = Vec::new();
    for line in trim(&raw).split('\n') {
        if trim(line).is_empty() {
            continue;
        }
        if let Ok(item) = super::json_support::parse_json(trim(line)) {
            if item.is_null() {
                return Err("Cannot read properties of null (reading 'severity')".into());
            }
            items.push(item);
        }
    }
    let mut notes: HashMap<String, Vec<String>> = HashMap::new();
    for item in &items {
        if item.get("severity").and_then(Value::as_str) != Some("note") {
            continue;
        }
        let (_, key) = location(item, ctx)?;
        let message = item
            .get("message")
            .filter(|value| !value.is_null())
            .map(string)
            .unwrap_or_default();
        notes.entry(key).or_default().push(message);
    }
    let mut failures = Vec::new();
    for item in &items {
        if item.get("severity").and_then(Value::as_str) != Some("error") {
            continue;
        }
        let (file, key) = location(item, ctx)?;
        let code = item.get("code").filter(|value| !value.is_null());
        let hint = item
            .get("hint")
            .filter(|value| !value.is_null())
            .cloned()
            .or_else(|| notes.get(&key).map(|notes| Value::String(notes.join("; "))));
        let mut failure = Map::new();
        failure.insert(
            "id".into(),
            Value::String(format!(
                "{key}:{}",
                code.map(string).unwrap_or_else(|| "error".into())
            )),
        );
        failure.insert("file".into(), Value::String(file));
        if let Some(line) = item.get("line") {
            failure.insert("line".into(), line.clone());
        }
        if let Some(hint) = hint.as_ref().filter(|hint| truthy(hint)) {
            let message = item
                .get("message")
                .map(string)
                .unwrap_or_else(|| "undefined".into());
            failure.insert(
                "message".into(),
                Value::String(format!("{message} ({})", string(hint))),
            );
        } else if let Some(message) = item.get("message") {
            failure.insert("message".into(), message.clone());
        }
        if let Some(code) = code {
            failure.insert("rule".into(), code.clone());
        }
        failures.push(Value::Object(failure));
    }
    let summary = if failures.is_empty() {
        "no type errors".into()
    } else {
        format!("{} type errors", failures.len())
    };
    Ok(result("mypy", status(&failures), summary, failures, ctx))
}
