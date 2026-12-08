use super::json_support::{
    copy_field, js_string, lint_result, parse_error, relative_absolute, required_array,
    required_string,
};
use crate::common::{read_file, result, trim, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stdout = read_file(&ctx.stdout_path)?;
    let stderr = read_file(&ctx.stderr_path)?;
    if trim(&stdout).is_empty() && trim(&stderr).is_empty() {
        return Ok(lint_result("stylelint", Vec::new(), ctx));
    }
    // Warning discovery is independent of stdout-first report selection.
    // Only a raw Node warning prefix counts, never text inside JSON fields.
    let deprecation = [&stdout, &stderr].into_iter().find_map(|source| {
        let source = trim(source);
        if !source.starts_with("(node:") || !source.contains("DeprecationWarning:") {
            return None;
        }
        let warning = match source.rsplit_once('\n') {
            Some((warning, report))
                if super::json_support::parse_json(trim(report))
                    .is_ok_and(|report| report.is_array()) =>
            {
                warning
            }
            _ => source,
        };
        Some(warning.to_owned())
    });
    let report = [&stdout, &stderr].into_iter().find_map(|source| {
        let source = trim(source);
        if let Ok(report) = super::json_support::parse_json(source) {
            return report.is_array().then_some(report);
        }
        // Stylelint 17 can print Node's deprecation warning before its
        // single-line JSON formatter output on stderr. Keep both parts.
        let (warning, report) = source.rsplit_once('\n')?;
        if !warning.starts_with("(node:") || !warning.contains("DeprecationWarning:") {
            return None;
        }
        let report = super::json_support::parse_json(trim(report)).ok()?;
        if !report.is_array() {
            return None;
        }
        Some(report)
    });
    let Some(report) = report else {
        return Ok(parse_error("stylelint", ctx));
    };
    let mut failures = Vec::new();
    let mut ancillary = 0;
    let mut failed = false;
    for file_entry in required_array(Some(&report), "stylelint results")? {
        let file = relative_absolute(
            &ctx.cwd,
            required_string(file_entry.get("source"), "source")?,
        );
        for kind in [
            "warnings",
            "parseErrors",
            "invalidOptionWarnings",
            "deprecations",
        ] {
            let diagnostics = if kind == "warnings" {
                required_array(file_entry.get(kind), kind)?
            } else {
                match file_entry.get(kind).filter(|v| !v.is_null()) {
                    Some(value) => required_array(Some(value), kind)?,
                    None => &[],
                }
            };
            for warning in diagnostics {
                let text = required_string(warning.get("text"), "text")?;
                let rule = warning.get("rule");
                let suffix = format!(" ({})", js_string(rule));
                let message = if kind == "warnings" && rule.is_some() {
                    text.strip_suffix(&suffix).unwrap_or(text)
                } else {
                    text
                };
                let mut out = Map::new();
                let id = format!(
                    "{}:{}:{}",
                    file,
                    js_string(warning.get("line")),
                    js_string(rule)
                );
                out.insert(
                    "id".into(),
                    json!(if kind == "warnings" {
                        id
                    } else {
                        format!("{id}:{kind}")
                    }),
                );
                out.insert("file".into(), json!(file));
                copy_field(&mut out, "line", warning.get("line"));
                copy_field(&mut out, "column", warning.get("column"));
                copy_field(&mut out, "severity", warning.get("severity"));
                let mut details = Map::new();
                for key in ["endLine", "endColumn"] {
                    copy_field(&mut details, key, warning.get(key).filter(|v| !v.is_null()));
                }
                if kind != "warnings" {
                    details.insert("kind".into(), json!(kind));
                    copy_field(&mut details, "reference", warning.get("reference"));
                    ancillary += 1;
                }
                if !details.is_empty() {
                    out.insert(
                        "details".into(),
                        json!(serde_json::to_string_pretty(&details).unwrap()),
                    );
                }
                out.insert("message".into(), json!(message));
                copy_field(&mut out, "rule", rule);
                failures.push(Value::Object(out));
                failed |= kind != "deprecations";
            }
        }
    }
    if let Some(message) = deprecation {
        failures.push(json!({
            "id": "stylelint:deprecation",
            "severity": "warning",
            "message": message,
        }));
        ancillary += 1;
    }
    if ancillary == 0 {
        return Ok(lint_result("stylelint", failures, ctx));
    }
    Ok(result(
        "stylelint",
        if failed { "fail" } else { "pass" },
        format!("{} lint diagnostics", failures.len()),
        failures,
        ctx,
    ))
}
