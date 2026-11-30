use crate::common::relative;
use regex::Regex;
use serde_json::{Number, Value};
use std::path::Path;

pub use crate::common::trim;

/// Preserve JavaScript's non-Unicode RegExp character classes and dot semantics.
pub fn regex(source: &str) -> Regex {
    let mut pattern = String::new();
    let mut chars = source.chars();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('d') => pattern.push_str("[0-9]"),
                Some('w') => pattern.push_str("[A-Za-z0-9_]"),
                Some('s') => pattern.push_str(r"[\x09-\x0D \u{00A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]"),
                Some('S') => pattern.push_str(r"[^\x09-\x0D \u{00A0}\u{1680}\u{2000}-\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}]"),
                Some(next) => { pattern.push('\\'); pattern.push(next); },
                None => pattern.push('\\'),
            }
        } else {
            if c == '[' {
                in_class = true;
            }
            if c == ']' {
                in_class = false;
            }
            if c == '.' && !in_class {
                pattern.push_str(r"[^\r\n\u{2028}\u{2029}]");
            } else {
                pattern.push(c);
            }
        }
    }
    Regex::new(&pattern).expect("constant JavaScript-compatible pattern")
}

pub fn number(text: &str) -> Value {
    text.parse::<f64>()
        .ok()
        .and_then(Number::from_f64)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}

/// Resolve report paths against the command directory, independent of Pi's cwd.
pub fn node_relative(cwd: &str, file: &str) -> Result<String, String> {
    Ok(relative(cwd, file))
}
pub fn relative_if_absolute(cwd: &str, file: &str) -> String {
    if Path::new(file).is_absolute() {
        relative(cwd, file)
    } else {
        file.to_owned()
    }
}

pub fn status(failures: &[Value]) -> &'static str {
    if failures.is_empty() {
        "pass"
    } else {
        "fail"
    }
}

pub fn errors(count: usize, success: &str) -> String {
    if count == 0 {
        success.to_owned()
    } else {
        format!("{count} error{}", if count == 1 { "" } else { "s" })
    }
}
