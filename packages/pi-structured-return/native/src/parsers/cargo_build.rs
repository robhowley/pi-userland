use super::compiler_helpers::{errors, trim};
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
        let severity = match message.get("level").and_then(Value::as_str) {
            Some("error") => "error",
            Some("warning") => "warning",
            Some("note" | "help" | "failure-note") => "info",
            _ => continue,
        };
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
        let column = primary.and_then(|span| span.get("column_start"));
        let label = primary
            .and_then(|span| span.get("label"))
            .filter(|label| !label.is_null());
        let code = message
            .get("code")
            .and_then(|code| code.get("code"))
            .filter(|v| !v.is_null());
        let id = [file.as_ref(), line_number, column, code]
            .into_iter()
            .flatten()
            .filter(|value| truthy(value))
            .map(string)
            .collect::<Vec<_>>()
            .join(":");
        let mut failure = Map::new();
        failure.insert(
            "id".into(),
            Value::String(format!("{id}:{}", failures.len())),
        );
        failure.insert("severity".into(), Value::String(severity.into()));
        if let Some(file) = file {
            failure.insert("file".into(), file);
        }
        if let Some(line) = line_number {
            failure.insert("line".into(), line.clone());
        }
        if let Some(column) = column {
            failure.insert("column".into(), column.clone());
        }
        // Keep every related span, child and suggestion, including facts that
        // rustc may omit from its rendered block. No parent association is guessed.
        let mut details = Map::new();
        for field in ["spans", "children"] {
            if let Some(value) = message
                .get(field)
                .filter(|v| v.as_array().is_some_and(|v| !v.is_empty()))
            {
                details.insert(field.into(), value.clone());
            }
        }
        if let Some(rendered) = message
            .get("rendered")
            .and_then(Value::as_str)
            .filter(|v| !trim(v).is_empty())
        {
            details.insert("rendered".into(), Value::String(rendered.into()));
        }
        if let Some(explanation) = message
            .get("code")
            .and_then(|code| code.get("explanation"))
            .filter(|v| !v.is_null())
        {
            details.insert("explanation".into(), explanation.clone());
        }
        if !details.is_empty() {
            failure.insert(
                "details".into(),
                Value::String(serde_json::to_string_pretty(&details).map_err(|e| e.to_string())?),
            );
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
    let error_count = failures.iter().filter(|f| f["severity"] == "error").count();
    let warning_count = failures
        .iter()
        .filter(|f| f["severity"] == "warning")
        .count();
    let mut summary = if build_failed && error_count == 0 {
        "build failed".into()
    } else {
        errors(error_count, "build succeeded")
    };
    if warning_count > 0 {
        summary.push_str(&format!(
            ", {warning_count} warning{}",
            if warning_count == 1 { "" } else { "s" }
        ));
    }
    Ok(result(
        "cargo",
        if error_count > 0 {
            "fail"
        } else if build_failed {
            "error"
        } else {
            "pass"
        },
        summary,
        failures,
        ctx,
    ))
}
