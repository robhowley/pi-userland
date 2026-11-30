use super::compiler_helpers::{node_relative, regex, status, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let combined = read_file(&ctx.stdout_path)? + "\n" + &read_file(&ctx.stderr_path)?;
    let reformat = regex(r"^would reformat (.+)$");
    let error = regex(r"^error: cannot format (.+?): (.+)$");
    let mut failures = Vec::new();
    for line in trim(&combined).split('\n') {
        if let Some(m) = reformat.captures(line) {
            let file = node_relative(&ctx.cwd, &m[1])?;
            failures.push(json!({"id":file,"file":file,"message":"would reformat"}));
            continue;
        }
        if let Some(m) = error.captures(line) {
            let file = node_relative(&ctx.cwd, &m[1])?;
            failures.push(json!({"id":file,"file":file,"message":&m[2]}));
        }
    }
    let count = failures.len();
    let summary = if count == 0 {
        "all files formatted".into()
    } else {
        format!(
            "{count} file{} would be reformatted",
            if count == 1 { "" } else { "s" }
        )
    };
    Ok(result("black", status(&failures), summary, failures, ctx))
}
