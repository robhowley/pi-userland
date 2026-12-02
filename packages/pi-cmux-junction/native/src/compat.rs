//! The legacy protocol uses JavaScript number formatting and English collation.
use icu_collator::{options::CollatorOptions, Collator};
use icu_locale::locale;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;

pub fn locale_compare(left: &str, right: &str) -> Ordering {
    // Compiled ICU data avoids an OS locale/package dependency.
    Collator::try_new(locale!("en").into(), CollatorOptions::default())
        .expect("compiled English collation data")
        .compare(left, right)
}

pub fn sha256(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}

pub fn lowercase_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Node's POSIX path.normalize without filesystem access.
pub fn normalize_path(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for component in path.split('/') {
        match component {
            "" | "." => {}
            ".." if parts.last().is_some_and(|p| *p != "..") => {
                parts.pop();
            }
            ".." if !absolute => parts.push(".."),
            ".." => {}
            p => parts.push(p),
        }
    }
    let mut result = format!("{}{}", if absolute { "/" } else { "" }, parts.join("/"));
    if result.is_empty() {
        result.push('.');
    }
    if trailing && !result.ends_with('/') {
        result.push('/');
    }
    result
}

/// Compact JSON with ECMAScript number formatting, used for stable identities.
pub fn js_json(value: &Value) -> String {
    match value {
        Value::Number(n) => ryu_js::Buffer::new().format(n.as_f64().unwrap()).to_owned(),
        Value::Array(values) => format!(
            "[{}]",
            values.iter().map(js_json).collect::<Vec<_>>().join(",")
        ),
        Value::Object(values) => format!(
            "{{{}}}",
            values
                .iter()
                .map(|(key, value)| format!(
                    "{}:{}",
                    serde_json::to_string(key).unwrap(),
                    js_json(value)
                ))
                .collect::<Vec<_>>()
                .join(",")
        ),
        _ => value.to_string(),
    }
}
