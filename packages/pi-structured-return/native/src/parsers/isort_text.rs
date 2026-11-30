use super::compiler_helpers::{node_relative, regex, status, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let combined = read_file(&ctx.stdout_path)? + "\n" + &read_file(&ctx.stderr_path)?;
    let issue = regex(r"^ERROR: (.+?) Imports are incorrectly sorted");
    let mut failures = Vec::new();
    for line in trim(&combined).split('\n') {
        let Some(m) = issue.captures(line) else {
            continue;
        };
        let file = node_relative(&ctx.cwd, &m[1])?;
        failures.push(json!({"id":file,"file":file,"message":"imports are incorrectly sorted"}));
    }
    let summary = match failures.len() {
        0 => "all imports sorted".into(),
        1 => "1 file has incorrectly sorted imports".into(),
        count => format!("{count} files have incorrectly sorted imports"),
    };
    Ok(result("isort", status(&failures), summary, failures, ctx))
}
