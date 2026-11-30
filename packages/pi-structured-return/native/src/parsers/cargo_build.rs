use super::compiler_helpers::{errors, status, trim};
use crate::common::{read_file, relative, result, string, truthy, Context};
use serde_json::{Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stdout = read_file(&ctx.stdout_path)?;
    // SR-018: a UTF-8 BOM marks the stream, not its first JSON record.
    let stdout = stdout.strip_prefix('\u{feff}').unwrap_or(&stdout);
    let mut failures = Vec::new();
    let mut build_failed = false;
    for line in stdout.split('\n') {
        if !trim(line).starts_with('{') {
            continue;
        }
        let Ok(obj) = super::json_support::parse_json(line) else {
            continue;
        };
        if obj.get("reason").and_then(Value::as_str) == Some("build-finished")
            && obj.get("success").and_then(Value::as_bool) == Some(false)
        {
            build_failed = true;
        }
        if obj.get("reason").and_then(Value::as_str) != Some("compiler-message") {
            continue;
        }
        let Some(message) = obj.get("message") else {
            continue;
        };
        if message.get("level").and_then(Value::as_str) != Some("error") {
            continue;
        }
        let primary = message
            .get("spans")
            .and_then(Value::as_array)
            .and_then(|spans| {
                spans
                    .iter()
                    .find(|span| span.get("is_primary").is_some_and(truthy))
            });
        let file = match primary {
            Some(span) => Some(Value::String(relative(
                &ctx.cwd,
                span.get("file_name")
                    .and_then(Value::as_str)
                    .ok_or("primary span file_name is not a string")?,
            ))),
            None => None,
        };
        let line_number = primary.and_then(|span| span.get("line_start"));
        let label = primary
            .and_then(|span| span.get("label"))
            .filter(|label| !label.is_null());
        let code = message.get("code").and_then(|code| code.get("code"));
        let id = [file.as_ref(), line_number, code]
            .into_iter()
            .flatten()
            .filter(|value| truthy(value))
            .map(string)
            .collect::<Vec<_>>()
            .join(":");
        let mut failure = Map::new();
        failure.insert("id".into(), Value::String(id));
        if let Some(file) = file {
            failure.insert("file".into(), file);
        }
        if let Some(line) = line_number {
            failure.insert("line".into(), line.clone());
        }
        if let Some(label) = label.filter(|label| truthy(label)) {
            let text = message
                .get("message")
                .map(string)
                .unwrap_or_else(|| "undefined".into());
            failure.insert(
                "message".into(),
                Value::String(format!("{text}\n{}", string(label))),
            );
        } else if let Some(text) = message.get("message") {
            failure.insert("message".into(), text.clone());
        }
        if let Some(code) = code {
            failure.insert("rule".into(), code.clone());
        }
        failures.push(Value::Object(failure));
    }
    if build_failed && failures.is_empty() {
        return Ok(result("cargo", "error", "build failed", failures, ctx));
    }
    Ok(result(
        "cargo",
        status(&failures),
        errors(failures.len(), "build succeeded"),
        failures,
        ctx,
    ))
}
