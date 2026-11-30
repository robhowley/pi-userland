use super::compiler_helpers::{number, regex, relative_if_absolute, status, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};
use std::collections::HashSet;

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stderr = read_file(&ctx.stderr_path)?;
    let issue = regex(r"^(.+?):(\d+):\d+:\s+(error|warning):\s+(.+)$");
    let driver_issue = regex(r"^(?:(?:swiftc|<unknown>:0):\s*)?error:\s+(.+)$");
    let mut seen = HashSet::new();
    let mut failures = Vec::new();
    for line in trim(&stderr).split('\n') {
        if let Some(m) = driver_issue.captures(line) {
            if seen.insert(m[1].to_owned()) {
                failures.push(json!({"id":&m[1],"message":&m[1]}));
            }
            continue;
        }
        let Some(m) = issue.captures(line) else {
            continue;
        };
        if &m[3] != "error" {
            continue;
        }
        let file = relative_if_absolute(&ctx.cwd, &m[1]);
        let id = format!("{file}:{}:{}", &m[2], &m[4]);
        if !seen.insert(id.clone()) {
            continue;
        }
        failures.push(json!({"id":id,"file":file,"line":number(&m[2]),"message":&m[4]}));
    }
    let summary = if failures.is_empty() {
        "no errors".into()
    } else {
        format!("{} errors", failures.len())
    };
    Ok(result("swiftc", status(&failures), summary, failures, ctx))
}
