use super::compiler_helpers::{node_relative, number, regex, status};
use crate::common::{read_file, result, Context};
use serde_json::{json, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let streams = [read_file(&ctx.stdout_path)?, read_file(&ctx.stderr_path)?];
    let warning = regex(r"^\[warn\] (.+)$");
    let syntax = regex(r"^(.+): (SyntaxError: .+?) \((\d+):(\d+)\)$");
    let continuation = regex(r"^(?:\s*(?:>?\s*\d+\s*\||\|)|\s+at\s)");
    let footer = regex(
        r"^Code style issues found in (?:the above file|\d+ files)\. Run Prettier with --write to fix\.$",
    );
    let mut failures: Vec<Value> = Vec::new();
    let mut formatting = 0;
    let mut errors = 0;
    // Streams are concatenated by the runner, not interleaved. Never attach
    // a source excerpt in one stream to a diagnostic from the other.
    for stream in streams {
        let mut active_error: Option<usize> = None;
        for line in stream.lines() {
            if let Some(text) = line.strip_prefix("[error]") {
                let text = text.strip_prefix(' ').unwrap_or(text);
                if let Some(m) = syntax.captures(text) {
                    let file = node_relative(&ctx.cwd, &m[1])?;
                    active_error = Some(failures.len());
                    errors += 1;
                    failures.push(json!({
                        "id":format!("{file}:{}:{}", &m[3], &m[4]),
                        "file":file,"line":number(&m[3]),"column":number(&m[4]),
                        "message":&m[2],"severity":"error"
                    }));
                } else if let Some(index) = active_error.filter(|&index| {
                    continuation.is_match(text)
                        // A fatal configuration error owns its remaining block;
                        // configuration parsers can emit arbitrary explanation text.
                        || failures[index]["message"]
                            .as_str()
                            .is_some_and(|message| message.starts_with("Invalid configuration"))
                }) {
                    let failure = &mut failures[index];
                    let details = match failure.get("details").and_then(Value::as_str) {
                        Some(previous) => format!("{previous}\n{text}"),
                        None => text.to_owned(),
                    };
                    failure["details"] = json!(details);
                } else {
                    active_error = Some(failures.len());
                    errors += 1;
                    failures.push(json!({
                        "id":format!("error:{errors}"),"message":text,"severity":"error"
                    }));
                }
                continue;
            }
            active_error = None;
            let Some(m) = warning.captures(line) else {
                continue;
            };
            if footer.is_match(&m[1]) || &m[1] == "Run Prettier with --write to fix." {
                continue;
            }
            let file = node_relative(&ctx.cwd, &m[1])?;
            formatting += 1;
            failures.push(json!({"id":file,"file":file,"message":"needs formatting"}));
        }
    }
    let mut parts = Vec::new();
    match formatting {
        0 => {}
        1 => parts.push("1 file has formatting issues".to_owned()),
        count => parts.push(format!("{count} files have formatting issues")),
    }
    if errors > 0 {
        parts.push(format!(
            "{errors} error{}",
            if errors == 1 { "" } else { "s" }
        ));
    }
    let summary = if parts.is_empty() {
        "all files formatted".into()
    } else {
        parts.join("; ")
    };
    Ok(result(
        "prettier",
        status(&failures),
        summary,
        failures,
        ctx,
    ))
}
