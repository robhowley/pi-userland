use super::compiler_helpers::{number, regex, relative_if_absolute, status, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let raw = read_file(&ctx.stdout_path)?;
    let pattern = regex(r"^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.+)$");
    let global_pattern = regex(r"^error\s+(TS\d+):\s+(.+)$");
    let mut failures = Vec::new();
    let mut accepts_continuation = false;
    for line in raw.split('\n') {
        // SR-002: split CRLF lines without leaving a CR in the diagnostic text.
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some(m) = pattern.captures(line) {
            accepts_continuation = true;
            let file = relative_if_absolute(&ctx.cwd, &m[1]);
            failures.push(json!({"id":format!("{file}:{}:{}:{}",&m[2],&m[3],&m[4]),"file":file,
                "line":number(&m[2]),"column":number(&m[3]),"severity":"error","message":&m[5],"rule":&m[4]}));
        } else if let Some(m) = global_pattern.captures(line) {
            accepts_continuation = true;
            // SR-003: config/command errors have a TS code but no source location.
            failures.push(json!({"id":&m[1],"severity":"error","message":&m[2],"rule":&m[1]}));
        } else if accepts_continuation && line.starts_with([' ', '\t']) && !trim(line).is_empty() {
            if let Some(failure) = failures.last_mut() {
                let message = failure["message"].as_str().unwrap_or_default();
                failure["message"] = json!(format!("{message}\n{line}"));
            }
        } else {
            accepts_continuation = false;
        }
    }
    let summary = if failures.is_empty() {
        "no type errors".to_owned()
    } else {
        format!("{} type errors", failures.len())
    };
    Ok(result("tsc", status(&failures), summary, failures, ctx))
}
