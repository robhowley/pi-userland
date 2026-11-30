use super::compiler_helpers::{node_relative, regex, status, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let combined = read_file(&ctx.stdout_path)? + "\n" + &read_file(&ctx.stderr_path)?;
    let warning = regex(r"^\[warn\] (.+)$");
    let mut failures = Vec::new();
    for line in trim(&combined).split('\n') {
        let Some(m) = warning.captures(line) else {
            continue;
        };
        if m[1].starts_with("Code style issues") || m[1].starts_with("Run Prettier") {
            continue;
        }
        let file = node_relative(&ctx.cwd, &m[1])?;
        failures.push(json!({"id":file,"file":file,"message":"needs formatting"}));
    }
    let summary = match failures.len() {
        0 => "all files formatted".into(),
        1 => "1 file has formatting issues".into(),
        count => format!("{count} files have formatting issues"),
    };
    Ok(result(
        "prettier",
        status(&failures),
        summary,
        failures,
        ctx,
    ))
}
