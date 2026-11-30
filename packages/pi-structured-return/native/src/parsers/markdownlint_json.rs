use super::json_support::{
    array, copy_field, js_string, parse_error, relative_input, required_array, required_string,
};
use crate::common::{read_file, result, trim, truthy, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let source = read_file(&ctx.stdout_path)?;
    if trim(&source).is_empty() {
        return Ok(result(
            "markdownlint",
            "pass",
            "no lint errors",
            Vec::new(),
            ctx,
        ));
    }
    let report: Value = match super::json_support::parse_json(trim(&source)) {
        Ok(v) => v,
        Err(_) => return Ok(parse_error("markdownlint", ctx)),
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
