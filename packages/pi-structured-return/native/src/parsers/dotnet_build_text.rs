use super::compiler_helpers::{errors, node_relative, number, regex, status, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};
use std::collections::HashSet;

pub fn parse(ctx: &Context) -> Result<Value, String> {
    // Preserve the original concatenation without a separator.
    let combined = read_file(&ctx.stdout_path)? + &read_file(&ctx.stderr_path)?;
    let issue = regex(r"^(.+?)\((\d+),(\d+)\): error (\w+): (.+?)(?:\s+\[.+\])?$");
    let driver_issue = regex(r"^MSBUILD\s*:\s*error (\w+): (.+)$");
    let mut seen = HashSet::new();
    let mut failures = Vec::new();
    for line in combined.split('\n') {
        let line = trim(line);
        if let Some(m) = driver_issue.captures(line) {
            if seen.insert((
                String::new(),
                String::new(),
                String::new(),
                m[1].to_owned(),
                m[2].to_owned(),
            )) {
                failures.push(json!({"id":&m[1],"rule":&m[1],"message":&m[2]}));
            }
            continue;
        }
        let Some(m) = issue.captures(line) else {
            continue;
        };
        let file = node_relative(&ctx.cwd, &m[1])?;
        let key = format!("{file}:{}:{}", &m[2], &m[4]);
        if !seen.insert((
            file.clone(),
            m[2].to_owned(),
            m[3].to_owned(),
            m[4].to_owned(),
            m[5].to_owned(),
        )) {
            continue;
        }
        failures
            .push(json!({"id":key,"file":file,"line":number(&m[2]),"message":&m[5],"rule":&m[4]}));
    }
    Ok(result(
        "dotnet build",
        status(&failures),
        errors(failures.len(), "build succeeded"),
        failures,
        ctx,
    ))
}
