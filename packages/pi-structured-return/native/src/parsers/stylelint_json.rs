use super::json_support::{
    copy_field, js_string, lint_result, parse_error, relative_absolute, required_array,
    required_string,
};
use crate::common::{read_file, trim, Context};
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let source = read_file(&ctx.stdout_path)?;
    if trim(&source).is_empty() || trim(&source) == "[]" {
        return Ok(lint_result("stylelint", Vec::new(), ctx));
    }
    let report: Value = match super::json_support::parse_json(trim(&source)) {
        Ok(v) => v,
        Err(_) => return Ok(parse_error("stylelint", ctx)),
    };
    let mut failures = Vec::new();
    for file_entry in required_array(Some(&report), "stylelint results")? {
        let file = relative_absolute(
            &ctx.cwd,
            required_string(file_entry.get("source"), "source")?,
        );
        for warning in required_array(file_entry.get("warnings"), "warnings")? {
            let text = required_string(warning.get("text"), "text")?;
            let rule = warning.get("rule");
            let suffix = format!(" ({})", js_string(rule));
            let message = text.strip_suffix(&suffix).unwrap_or(text);
            let mut out = Map::new();
            out.insert(
                "id".into(),
                json!(format!(
                    "{}:{}:{}",
                    file,
                    js_string(warning.get("line")),
                    js_string(rule)
                )),
            );
            out.insert("file".into(), json!(file));
            copy_field(&mut out, "line", warning.get("line"));
            out.insert("message".into(), json!(message));
            copy_field(&mut out, "rule", rule);
            failures.push(Value::Object(out));
        }
    }
    Ok(lint_result("stylelint", failures, ctx))
}
