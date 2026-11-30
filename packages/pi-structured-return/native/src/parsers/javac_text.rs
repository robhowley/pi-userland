use super::compiler_helpers::{errors, node_relative, number, regex, status, trim};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let stderr = read_file(&ctx.stderr_path)?;
    let lines: Vec<_> = trim(&stderr).split('\n').collect();
    let issue = regex(r"^(.+?):(\d+): error: (.+)$");
    let driver_issue = regex(r"^(?:javac: )?error: (.+)$");
    let symbol = regex(r"^\s+symbol:\s+(.+)$");
    let location = regex(r"^\s+location:");
    let caret = regex(r"^\s+\^");
    let snippet = regex(r"^\s{8,}\S");
    let summary_pattern = regex(r"^(\d+) errors?$");
    let mut summary_line = String::new();
    let mut failures = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if let Some(m) = issue.captures(line) {
            let file = node_relative(&ctx.cwd, &m[1])?;
            let mut message = m[3].to_owned();
            for following in &lines[index + 1..] {
                if let Some(symbol) = symbol.captures(following) {
                    message.push_str(&format!(": {}", &symbol[1]));
                } else if location.is_match(following)
                    || caret.is_match(following)
                    || snippet.is_match(following)
                {
                    continue;
                } else {
                    break;
                }
            }
            failures.push(json!({"id":format!("{file}:{}",&m[2]),"file":file,"line":number(&m[2]),"message":message}));
            continue;
        }
        if let Some(m) = driver_issue.captures(line) {
            failures.push(json!({"id":&m[1],"message":&m[1]}));
        }
        if summary_pattern.is_match(line) {
            summary_line = (*line).to_owned();
        }
    }
    let summary = if summary_line.is_empty() {
        errors(failures.len(), "compilation successful")
    } else {
        summary_line
    };
    Ok(result("javac", status(&failures), summary, failures, ctx))
}
