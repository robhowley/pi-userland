use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    #[allow(dead_code)]
    // Part of the public parser context, retained for custom/report compatibility.
    pub command: String,
    pub argv: Vec<String>,
    pub cwd: String,
    pub artifact_paths: Vec<String>,
    pub stdout_path: String,
    pub stderr_path: String,
    pub log_path: String,
}

#[derive(Deserialize)]
pub struct Request {
    pub parser: String,
    pub context: Context,
}

pub fn read_file(path: &str) -> Result<String, String> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("{path}: {e}")),
    }
}

pub fn result(
    tool: &str,
    status: &str,
    summary: impl Into<String>,
    failures: Vec<Value>,
    ctx: &Context,
) -> Value {
    json!({"tool": tool, "status": status, "summary": summary.into(), "failures": failures, "logPath": ctx.log_path})
}

pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() && !path.is_absolute() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn relative(cwd: &str, file: &str) -> String {
    let cwd = if Path::new(cwd).is_absolute() {
        normalize(Path::new(cwd))
    } else {
        normalize(&std::env::current_dir().unwrap_or_default().join(cwd))
    };
    let target = normalize(&cwd.join(file));
    let a: Vec<_> = cwd.components().collect();
    let b: Vec<_> = target.components().collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let mut out = PathBuf::new();
    for _ in common..a.len() {
        out.push("..");
    }
    for c in &b[common..] {
        out.push(c.as_os_str());
    }
    out.to_string_lossy().into_owned()
}

pub fn basename(file: &str) -> String {
    Path::new(file)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
}

pub fn string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => "null".to_owned(),
        other => other.to_string(),
    }
}

pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

pub fn js_space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000D}' | '\u{0020}' | '\u{00A0}' | '\u{1680}'
        | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}'
        | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

pub fn trim(text: &str) -> &str {
    text.trim_matches(js_space)
}

pub fn trim_start(text: &str) -> &str {
    text.trim_start_matches(js_space)
}
pub fn trim_end(text: &str) -> &str {
    text.trim_end_matches(js_space)
}
