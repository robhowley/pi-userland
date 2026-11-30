use crate::common::{read_file, trim, Context};
use serde_json::{json, Map, Value};

pub fn read_json(path: &str, empty: Value) -> Result<Value, String> {
    let source = read_file(path)?;
    if trim(&source).is_empty() {
        return Ok(empty);
    }
    serde_json::from_str(trim(&source)).map_err(|e| format!("Invalid JSON: {e}"))
}
pub fn array(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}
pub fn required_array<'a>(value: Option<&'a Value>, label: &str) -> Result<&'a [Value], String> {
    value
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or_else(|| format!("{label} is not an array"))
}
pub fn required_string<'a>(value: Option<&'a Value>, label: &str) -> Result<&'a str, String> {
    value
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{label} is not a string"))
}
pub fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => num_string(n.as_f64().unwrap_or(f64::NAN)),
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
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(v) => v.to_string(),
    }
}
pub fn number_text(text: &str) -> f64 {
    let text = text.trim();
    if text.is_empty() {
        return 0.0;
    }
    if text == "Infinity" || text == "+Infinity" {
        return f64::INFINITY;
    }
    if text == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0b", 2),
        ("0B", 2),
        ("0o", 8),
        ("0O", 8),
    ] {
        if let Some(rest) = text.strip_prefix(prefix) {
            return u64::from_str_radix(rest, radix)
                .map(|n| n as f64)
                .unwrap_or(f64::NAN);
        }
    }
    if text.contains("inf") || text.contains("NaN") {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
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
        Some(v) => number_text(&js_string(Some(v))),
    }
}
pub fn num_string(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n == f64::INFINITY {
        "Infinity".into()
    } else if n == f64::NEG_INFINITY {
        "-Infinity".into()
    } else if n == 0.0 {
        "0".into()
    } else if n.fract() == 0.0 {
        format!("{n:.0}")
    } else {
        n.to_string()
    }
}
pub fn num_value(n: f64) -> Value {
    serde_json::Number::from_f64(n)
        .map(Value::Number)
        .unwrap_or(Value::Null)
}
pub fn copy_field(out: &mut Map<String, Value>, name: &str, value: Option<&Value>) {
    if let Some(v) = value {
        out.insert(name.into(), v.clone());
    }
}
pub fn optional_string(out: &mut Map<String, Value>, name: &str, value: Option<String>) {
    if let Some(v) = value {
        out.insert(name.into(), Value::String(v));
    }
}
pub fn no_output(tool: &str, ctx: &Context) -> Value {
    json!({"tool":tool,"status":"error","summary":"no output","logPath":ctx.log_path})
}

pub fn parse_error(tool: &str, ctx: &Context) -> Value {
    json!({"tool":tool,"status":"error","summary":format!("failed to parse {tool} JSON output"),"logPath":ctx.log_path})
}
pub fn lint_result(tool: &str, failures: Vec<Value>, ctx: &Context) -> Value {
    let failed = !failures.is_empty();
    let summary = if failed {
        format!("{} lint errors", failures.len())
    } else {
        "no lint errors".into()
    };
    crate::common::result(
        tool,
        if failed { "fail" } else { "pass" },
        summary,
        failures,
        ctx,
    )
}
/// Report paths are emitted relative to the command's working directory.
pub fn relative_input(cwd: &str, file: &str) -> String {
    crate::common::relative(cwd, file)
}
pub fn relative_absolute(cwd: &str, file: &str) -> String {
    if std::path::Path::new(file).is_absolute() {
        crate::common::relative(cwd, file)
    } else {
        file.to_owned()
    }
}
pub fn null_object(value: &Value, label: &str) -> Result<(), String> {
    if value.is_null() {
        Err(format!("Cannot read properties of null ({label})"))
    } else {
        Ok(())
    }
}
pub fn is_one(value: Option<&Value>) -> bool {
    value.and_then(Value::as_f64) == Some(1.0)
}
pub fn add_one(value: Option<&Value>) -> Value {
    match value {
        Some(Value::String(s)) => json!(format!("{s}1")),
        _ => num_value(number(value) + 1.0),
    }
}
pub fn entries(value: &Value) -> Result<Vec<(String, &Value)>, String> {
    match value {
        Value::Object(map) => {
            let mut integer = Vec::new();
            let mut other = Vec::new();
            for (key, value) in map {
                if let Ok(n) = key.parse::<u32>() {
                    if n != u32::MAX && n.to_string() == *key {
                        integer.push((n, key.clone(), value));
                        continue;
                    }
                }
                other.push((key.clone(), value));
            }
            integer.sort_by_key(|(n, _, _)| *n);
            let mut out: Vec<_> = integer.into_iter().map(|(_, k, v)| (k, v)).collect();
            out.extend(other);
            Ok(out)
        }
        Value::Array(values) => Ok(values
            .iter()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v))
            .collect()),
        Value::Null => Err("Cannot convert null to object".into()),
        Value::String(_) => Err("String entries are not supported by this report schema".into()),
        _ => Ok(Vec::new()),
    }
}
