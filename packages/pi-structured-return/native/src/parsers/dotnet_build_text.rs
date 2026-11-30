use super::compiler_helpers::{errors, node_relative, number, regex, status, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};
use std::collections::HashSet;

pub fn parse(ctx: &Context) -> Result<Value, String> {
    // Preserve the original concatenation without a separator.
    let combined = read_file(&ctx.stdout_path)? + &read_file(&ctx.stderr_path)?;
    let issue = regex(r"^(.+?)\((\d+),\d+\): error (\w+): (.+?)(?:\s+\[.+\])?$");
    let mut seen = HashSet::new();
    let mut failures = Vec::new();
    for line in combined.split('\n') {
        let Some(m) = issue.captures(trim(line)) else {
            continue;
        };
        let file = node_relative(&ctx.cwd, &m[1])?;
        let key = format!("{file}:{}:{}", &m[2], &m[3]);
        if !seen.insert(key.clone()) {
            continue;
        }
        failures
            .push(json!({"id":key,"file":file,"line":number(&m[2]),"message":&m[4],"rule":&m[3]}));
    }
    Ok(result(
        "dotnet build",
        status(&failures),
        errors(failures.len(), "build succeeded"),
        failures,
        ctx,
    ))
}
