use super::compiler_helpers::{number, regex, status, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let combined = read_file(&ctx.stdout_path)? + "\n" + &read_file(&ctx.stderr_path)?;
    let header = regex(r"^Error: Parse error on line (\d+):$");
    let expecting = regex(r"^(Expecting .+)$");
    let file = ctx
        .argv
        .iter()
        .filter(|arg| !arg.starts_with('-') && *arg != "jsonlint" && *arg != "npx")
        .last()
        .map(String::as_str)
        .unwrap_or("input");
    let mut line_number = None;
    let mut message = String::new();
    for line in trim(&combined).split('\n') {
        if let Some(m) = header.captures(line) {
            line_number = Some(number(&m[1]));
            continue;
        }
        if let Some(m) = expecting.captures(line) {
            message = m[1].to_owned();
        }
    }
    let mut failures = Vec::new();
    if let Some(line) = line_number {
        // The source id interpolates the parsed Number, not the original digits.
        let line_text = line
            .as_f64()
            .map(|line| line.to_string())
            .unwrap_or_else(|| "Infinity".into());
        failures.push(
            json!({"id":format!("{file}:{line_text}"),"file":file,"line":line,
            "message":if message.is_empty() {"parse error"} else {&message}}),
        );
    }
    Ok(result(
        "jsonlint",
        status(&failures),
        if failures.is_empty() {
            "valid JSON"
        } else {
            "parse error"
        },
        failures,
        ctx,
    ))
}
