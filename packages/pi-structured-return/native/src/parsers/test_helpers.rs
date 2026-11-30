use crate::common::Context;
use regex::Regex;
use serde_json::{json, Map, Value};

pub fn without_failures(tool: &str, status: &str, summary: &str, ctx: &Context) -> Value {
    json!({"tool":tool,"status":status,"summary":summary,"logPath":ctx.log_path})
}

pub fn optional(out: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    if let Some(value) = value {
        out.insert(key.to_owned(), value.clone());
    }
}

pub fn text(value: Option<&Value>, name: &str) -> Result<String, String> {
    value
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| format!("{name} must be a string"))
}

pub fn number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(v)) => {
            if *v {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(v)) => v.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(v)) => {
            if v.trim().is_empty() {
                0.0
            } else {
                v.trim().parse().unwrap_or(f64::NAN)
            }
        }
        Some(_) => f64::NAN,
    }
}

pub fn number_text(value: f64) -> String {
    if value.is_nan() {
        "NaN".to_owned()
    } else if value == 0.0 {
        "0".to_owned()
    } else if value == f64::INFINITY {
        "Infinity".to_owned()
    } else if value == f64::NEG_INFINITY {
        "-Infinity".to_owned()
    } else {
        value.to_string()
    }
}

// JavaScript interpolation is intentionally retained, including the legacy
// "[object Object]" representation of assertion values in Mocha reports.
pub fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::Null) => "null".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => number_text(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(Some(v))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
    }
}

// Stack traces use canonical local file URLs for ESM. Accept only an empty
// authority or localhost: a remote file host is not a local filesystem path.
fn local_file_url(url: &str) -> Option<String> {
    let rest = url.strip_prefix("file://")?;
    let slash = rest.find('/')?;
    let (host, path) = rest.split_at(slash);
    if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
        return None;
    }
    let path = path.split(['?', '#']).next()?;
    let bytes = path.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let high = (*bytes.get(index + 1)? as char).to_digit(16)?;
            let low = (*bytes.get(index + 2)? as char).to_digit(16)?;
            let byte = (high * 16 + low) as u8;
            // Encoded separators are not valid local file-URL path segments.
            if byte == b'/' || byte == 0 || (cfg!(windows) && byte == b'\\') {
                return None;
            }
            decoded.push(byte);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    let decoded = String::from_utf8(decoded).ok()?;
    #[cfg(windows)]
    let decoded = {
        let bytes = decoded.as_bytes();
        if bytes.len() >= 4
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
            && bytes[3] == b'/'
        {
            decoded[1..].to_owned()
        } else {
            return None;
        }
    };
    Some(decoded)
}

pub fn stack_location(stack: Option<&Value>) -> Result<Option<(String, u64)>, String> {
    let Some(stack) = stack.filter(|v| crate::common::truthy(v)) else {
        return Ok(None);
    };
    let stack = stack.as_str().ok_or("stack must be a string")?;
    // Take the final line/column suffix before decoding the URL. The path
    // can contain ')' and the module URL can have a query or fragment.
    let with_parens = Regex::new(r"^\s*at\s+.+?\s+\((.+):([0-9]+):[0-9]+\)\s*$").unwrap();
    let bare = Regex::new(r"^\s*at\s+(.+):([0-9]+):[0-9]+\s*$").unwrap();
    let extension = Regex::new(r"\.(?:[jt]sx?|mjs|cjs)$").unwrap();
    for line in stack.split('\n') {
        if let Some(m) = with_parens.captures(line).or_else(|| bare.captures(line)) {
            let file = if m[1].starts_with("file://") {
                let Some(local) = local_file_url(&m[1]) else {
                    continue;
                };
                local
            } else {
                m[1].to_owned()
            };
            if extension.is_match(&file)
                && !file.contains("node_modules")
                && !file.contains("node:")
            {
                return Ok(Some((file, m[2].parse().map_err(|e| format!("{e}"))?)));
            }
        }
    }
    Ok(None)
}

pub fn relative_if_absolute(cwd: &str, file: &str) -> String {
    if std::path::Path::new(file).is_absolute() {
        crate::common::relative(cwd, file)
    } else {
        file.to_owned()
    }
}

// Test reporters emit paths relative to the command directory.
pub fn relative_direct(cwd: &str, file: &str) -> String {
    crate::common::relative(cwd, file)
}
