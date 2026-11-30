use super::compiler_helpers::{node_relative, regex, status, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let combined = read_file(&ctx.stdout_path)? + "\n" + &read_file(&ctx.stderr_path)?;
    let reformat = regex(r"^would reformat (.+)$");
    let parse_error = regex(r"^error: cannot format (.+?): (Cannot parse: .+)$");
    let error = regex(r"^error: cannot format (.+?): (.+)$");
    let mut failures = Vec::new();
    let mut reformats = 0;
    let mut errors = 0;
    for line in trim(&combined).lines() {
        if let Some(m) = reformat.captures(line) {
            reformats += 1;
            let file = node_relative(&ctx.cwd, &m[1])?;
            failures.push(json!({"id":file,"file":file,"message":"would reformat"}));
            continue;
        }
        if let Some(m) = parse_error.captures(line).or_else(|| error.captures(line)) {
            errors += 1;
            let file = node_relative(&ctx.cwd, &m[1])?;
            failures.push(json!({"id":file,"file":file,"message":&m[2]}));
        }
    }
    let mut parts = Vec::new();
    if reformats > 0 {
        parts.push(format!(
            "{reformats} file{} would be reformatted",
            if reformats == 1 { "" } else { "s" }
        ));
    }
    if errors > 0 {
        parts.push(format!(
            "{errors} file{} failed to format",
            if errors == 1 { "" } else { "s" }
        ));
    }
    let summary = if parts.is_empty() {
        "all files formatted".into()
    } else {
        parts.join(", ")
    };
    Ok(result("black", status(&failures), summary, failures, ctx))
}
