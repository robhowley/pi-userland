use super::json_support::{
    array, copy_field, js_string, parse_error, relative_input, required_array, required_string,
};
use crate::common::{read_file, result, trim, truthy, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stdout = read_file(&ctx.stdout_path)?;
    let stderr = read_file(&ctx.stderr_path)?;
    if trim(&stdout).is_empty() && trim(&stderr).is_empty() {
        return Ok(result(
            "markdownlint",
            "pass",
            "no lint errors",
            Vec::new(),
            ctx,
        ));
    }
    let report = [&stdout, &stderr]
        .into_iter()
        .filter_map(|source| super::json_support::parse_json(trim(source)).ok())
        .find(Value::is_array);
    let Some(report) = report else {
        return Ok(parse_error("markdownlint", ctx));
    };
    let mut failures = Vec::new();
    for item in array(&report) {
        let file = relative_input(&ctx.cwd, required_string(item.get("fileName"), "fileName")?);
        let rule = required_array(item.get("ruleNames"), "ruleNames")?.first();
        let message = if item.get("errorDetail").is_some_and(truthy) {
            Some(json!(format!(
                "{}: {}",
                js_string(item.get("ruleDescription")),
                js_string(item.get("errorDetail"))
            )))
        } else {
            item.get("ruleDescription").cloned()
        };
        let mut out = Map::new();
        out.insert(
            "id".into(),
            json!(format!(
                "{}:{}:{}",
                file,
                js_string(item.get("lineNumber")),
                js_string(rule)
            )),
        );
        out.insert("file".into(), json!(file));
        copy_field(&mut out, "line", item.get("lineNumber"));
        // errorRange is a one-based start column followed by a length.
        copy_field(
            &mut out,
            "column",
            item.get("errorRange").and_then(|v| v.get(0)),
        );
        copy_field(&mut out, "severity", item.get("severity"));
        let mut details = Map::new();
        for key in ["errorRange", "fixInfo", "errorContext"] {
            copy_field(&mut details, key, item.get(key).filter(|v| !v.is_null()));
        }
        if !details.is_empty() {
            out.insert(
                "details".into(),
                json!(serde_json::to_string_pretty(&details).unwrap()),
            );
        }
        copy_field(&mut out, "message", message.as_ref());
        copy_field(&mut out, "rule", rule);
        failures.push(Value::Object(out));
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
        "markdownlint",
        if failed { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    ))
}
