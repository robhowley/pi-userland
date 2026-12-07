use super::json_support::{
    copy_field, js_string, parse_error, relative_input, required_array, required_string,
};
use crate::common::{read_file, result, trim, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stderr = read_file(&ctx.stderr_path)?;
    let stdout = read_file(&ctx.stdout_path)?;
    if trim(&stderr).is_empty() && trim(&stdout).is_empty() {
        return Ok(result(
            "htmlhint",
            "pass",
            "no lint errors",
            Vec::new(),
            ctx,
        ));
    }
    // Report JSON can be on either stream. Keep stderr precedence without
    // letting chatter on the other stream invalidate a complete report.
    let report = [&stderr, &stdout]
        .into_iter()
        .filter_map(|source| super::json_support::parse_json(trim(source)).ok())
        .find(Value::is_array);
    let Some(report) = report else {
        return Ok(parse_error("htmlhint", ctx));
    };
    let mut failures = Vec::new();
    for entry in required_array(Some(&report), "htmlhint files")? {
        let file = relative_input(&ctx.cwd, required_string(entry.get("file"), "file")?);
        for message in required_array(entry.get("messages"), "messages")? {
            let rule_object = message
                .get("rule")
                .filter(|v| !v.is_null())
                .ok_or("rule is missing")?;
            let rule = rule_object.get("id");
            let mut out = Map::new();
            out.insert(
                "id".into(),
                json!(format!(
                    "{}:{}:{}",
                    file,
                    js_string(message.get("line")),
                    js_string(rule)
                )),
            );
            out.insert("file".into(), json!(file));
            copy_field(&mut out, "line", message.get("line"));
            copy_field(&mut out, "column", message.get("col"));
            if matches!(
                message.get("type").and_then(Value::as_str),
                Some("error" | "warning" | "info")
            ) {
                copy_field(&mut out, "severity", message.get("type"));
            }
            copy_field(&mut out, "message", message.get("message"));
            copy_field(&mut out, "rule", rule);
            failures.push(Value::Object(out));
        }
    }
    let failed = !failures.is_empty();
    let summary = if failed {
        format!(
            "{} lint error{}",
            failures.len(),
            if failures.len() == 1 { "" } else { "s" }
        )
    } else {
        "no lint errors".into()
    };
    Ok(result(
        "htmlhint",
        if failed { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    ))
}
