use super::compiler_helpers::{errors, node_relative, number, regex, status, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stderr = read_file(&ctx.stderr_path)?;
    let issue = regex(r"^(.+?):(\d+):\d+: (error|fatal error): (.+?)(\s+\[-.+\])?$");
    let driver_issue =
        regex(r"^(?:clang(?:\+\+)?(?:-[0-9.]+)?|gcc|g\+\+|cc|c\+\+): (?:fatal )?error: (.+)$");
    let summary_pattern = regex(r"^(\d+) errors? generated");
    let mut failures = Vec::new();
    let mut summary_line = String::new();
    for line in trim(&stderr).split('\n') {
        if let Some(m) = issue.captures(line) {
            let file = node_relative(&ctx.cwd, &m[1])?;
            let mut failure = json!({"id":format!("{file}:{}",&m[2]),"file":file,"line":number(&m[2]),"message":&m[4]});
            if let Some(flag) = m.get(5) {
                let flag = trim(flag.as_str());
                let flag = flag.strip_prefix('[').unwrap_or(flag);
                let flag = flag.strip_suffix(']').unwrap_or(flag);
                failure["rule"] = Value::String(flag.to_owned());
            }
            failures.push(failure);
            continue;
        }
        if let Some(m) = driver_issue.captures(line) {
            failures.push(json!({"id":&m[1],"message":&m[1]}));
        }
        if summary_pattern.is_match(line) {
            summary_line = line.to_owned();
        }
    }
    let summary = if summary_line.is_empty() {
        errors(failures.len(), "compilation successful")
    } else {
        summary_line
    };
    Ok(result("clang", status(&failures), summary, failures, ctx))
}
