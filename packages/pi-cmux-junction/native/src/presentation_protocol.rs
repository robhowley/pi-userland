//! The presentation wire contract. All limits are UTF-8 byte limits.
use serde_json::{json, Map, Value};
use std::collections::HashSet;

pub const PROTOCOL: &str = "pi-junction.presentation.v1";
pub const MAX_REQUEST_BYTES: usize = 528 * 1024;
pub const MAX_RESPONSE_BYTES: usize = 4 * 1024;
pub const MAX_HREF_BYTES: usize = 2048;
pub const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const COMMON: &[&str] = &[
    "protocol",
    "kind",
    "workspaceId",
    "surfaceId",
    "sessionId",
    "runtimeId",
    "pid",
    "processStartedAt",
    "connectionId",
    "sourceGeneration",
    "revision",
];

pub fn has_control(s: &str) -> bool {
    s.chars()
        .any(|c| c <= '\u{1f}' || ('\u{7f}'..='\u{9f}').contains(&c))
}

pub fn js_whitespace(c: char) -> bool {
    matches!(c, '\u{9}'..='\u{d}' | '\u{20}' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn exact_fields(v: &Value, fields: &[&str]) -> bool {
    v.as_object()
        .is_some_and(|o| o.len() == fields.len() && fields.iter().all(|k| o.contains_key(*k)))
}

fn optional_fields(v: &Value, allowed: &[&str], required: &[&str]) -> bool {
    v.as_object().is_some_and(|o| {
        required.iter().all(|k| o.contains_key(*k))
            && o.keys().all(|k| allowed.contains(&k.as_str()))
    })
}

pub fn safe_integer(v: &Value, positive: bool) -> Option<u64> {
    let n = v.as_f64()?;
    (n.is_finite()
        && n >= if positive { 1.0 } else { 0.0 }
        && n <= MAX_SAFE_INTEGER
        && n.fract() == 0.0)
        .then_some(n as u64)
}

fn identity(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| !s.is_empty() && s.len() <= 256 && !has_control(s))
}

fn identifier(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        !s.is_empty()
            && s.len() <= 64
            && s.as_bytes()[0].is_ascii_alphanumeric()
            && s.bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._:+/@-".contains(&c))
    })
}

fn text(v: &Value, max: usize) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() <= max && !s.trim_matches(js_whitespace).is_empty() && !has_control(s)
    })
}

fn optional_text(v: &Value, key: &str, max: usize) -> bool {
    v.get(key).is_none_or(|x| text(x, max))
}

pub fn valid_url(v: &Value) -> bool {
    let Some(s) = v.as_str() else { return false };
    if s.len() > MAX_HREF_BYTES || has_control(s) || s.chars().any(js_whitespace) {
        return false;
    }
    url::Url::parse(s).is_ok_and(|u| {
        u.scheme() == "https"
            && u.host_str().is_some_and(|h| !h.is_empty())
            && u.username().is_empty()
            && u.password().is_none_or(str::is_empty)
    })
}

fn optional_url(v: &Value, key: &str) -> bool {
    v.get(key).is_none_or(valid_url)
}

fn add_optional(out: &mut Map<String, Value>, v: &Value, key: &str) {
    if let Some(value) = v.get(key) {
        out.insert(key.into(), value.clone());
    }
}

fn normalize_row(v: &Value) -> Option<Value> {
    if !optional_fields(v, &["label", "value", "detail", "href"], &["value"])
        || !optional_text(v, "label", 128)
        || !text(&v["value"], 256)
        || !optional_text(v, "detail", 256)
        || !optional_url(v, "href")
    {
        return None;
    }
    let mut out = Map::new();
    add_optional(&mut out, v, "label");
    out.insert("value".into(), v["value"].clone());
    add_optional(&mut out, v, "detail");
    add_optional(&mut out, v, "href");
    Some(Value::Object(out))
}

fn normalize_progress(v: &Value) -> Option<Value> {
    if !exact_fields(v, &["label", "value", "max"]) || !text(&v["label"], 128) {
        return None;
    }
    let value = safe_integer(&v["value"], false)?;
    let max = safe_integer(&v["max"], true)?;
    (value <= max).then(|| json!({"label": v["label"], "value": value, "max": max}))
}

fn normalize_item(v: &Value) -> Option<Value> {
    if !optional_fields(
        v,
        &[
            "key", "title", "status", "summary", "progress", "rows", "href",
        ],
        &["key", "title", "rows"],
    ) || !identifier(&v["key"])
        || !text(&v["title"], 128)
        || !optional_text(v, "status", 128)
        || !optional_text(v, "summary", 512)
        || !optional_url(v, "href")
    {
        return None;
    }
    let rows = v["rows"].as_array()?;
    if rows.len() > 16 {
        return None;
    }
    let rows = rows.iter().map(normalize_row).collect::<Option<Vec<_>>>()?;
    let progress = v
        .get("progress")
        .map(normalize_progress)
        .transpose_option()?;
    let mut out = Map::new();
    out.insert("key".into(), v["key"].clone());
    out.insert("title".into(), v["title"].clone());
    add_optional(&mut out, v, "status");
    add_optional(&mut out, v, "summary");
    if let Some(p) = progress {
        out.insert("progress".into(), p);
    }
    out.insert("rows".into(), Value::Array(rows));
    add_optional(&mut out, v, "href");
    Some(Value::Object(out))
}

trait TransposeOption<T> {
    fn transpose_option(self) -> Option<Option<T>>;
}
impl<T> TransposeOption<T> for Option<Option<T>> {
    fn transpose_option(self) -> Option<Option<T>> {
        match self {
            None => Some(None),
            Some(Some(v)) => Some(Some(v)),
            Some(None) => None,
        }
    }
}

pub fn normalize_view(v: &Value) -> Result<Value, String> {
    let bad = || "view".to_owned();
    if !exact_fields(v, &["producer", "items"])
        || !exact_fields(&v["producer"], &["key", "label"])
        || !identifier(&v["producer"]["key"])
        || !text(&v["producer"]["label"], 128)
    {
        return Err(bad());
    }
    let items = v["items"].as_array().ok_or_else(bad)?;
    if items.is_empty() || items.len() > 32 {
        return Err(bad());
    }
    let mut normalized = Vec::with_capacity(items.len());
    let mut keys = HashSet::new();
    let mut rows = 0;
    for item in items {
        let item = normalize_item(item).ok_or_else(bad)?;
        if !keys.insert(item["key"].as_str().unwrap().to_owned()) {
            return Err(bad());
        }
        rows += item["rows"].as_array().unwrap().len();
        if rows > 256 {
            return Err(bad());
        }
        normalized.push(item);
    }
    let out = json!({"producer": {"key":v["producer"]["key"], "label":v["producer"]["label"]}, "items":normalized});
    if serde_json::to_vec(&out).map_err(|_| bad())?.len() > 8192 {
        return Err(bad());
    }
    Ok(out)
}

pub fn decode_line(line: &str) -> Result<Value, String> {
    if line.len() > MAX_REQUEST_BYTES || line.contains(['\n', '\r', '\0']) {
        return Err("line".into());
    }
    let mut value: Value = serde_json::from_str(line).map_err(|_| "json".to_owned())?;
    if !value.is_object() {
        return Err("type".into());
    }
    if value["protocol"] != PROTOCOL {
        return Err("protocol".into());
    }
    let snapshot = match value["kind"].as_str() {
        Some("snapshot") => true,
        Some("goodbye") => false,
        _ => return Err("kind".into()),
    };
    let mut expected = COMMON.to_vec();
    if snapshot {
        expected.push("views");
    }
    if !exact_fields(&value, &expected) {
        return Err("fields".into());
    }
    let connection = value["connectionId"].as_str().is_some_and(|s| {
        !s.is_empty() && s.len() <= 64 && s.bytes().all(|c| (0x21..=0x7e).contains(&c))
    });
    let started = value["processStartedAt"]
        .as_f64()
        .is_some_and(|n| n.is_finite() && n >= 0.0);
    if !["workspaceId", "surfaceId", "sessionId", "runtimeId"]
        .iter()
        .all(|k| identity(&value[*k]))
        || safe_integer(&value["pid"], true).is_none()
        || !started
        || !connection
        || !(value["sourceGeneration"].is_null()
            || safe_integer(&value["sourceGeneration"], true).is_some())
        || safe_integer(&value["revision"], false).is_none()
    {
        return Err("identity".into());
    }
    if !snapshot {
        if value["sourceGeneration"].is_null() {
            return Err("generation".into());
        }
        return Ok(value);
    }
    let views = value["views"].as_array().ok_or("views")?;
    if views.len() > 64 {
        return Err("views".into());
    }
    let mut normalized = Vec::with_capacity(views.len());
    let mut previous = None::<String>;
    let (mut items, mut rows) = (0, 0);
    for view in views {
        let view = normalize_view(view)?;
        let key = view["producer"]["key"].as_str().unwrap();
        if previous.as_ref().is_some_and(|p| key <= p.as_str()) {
            return Err("producer-order".into());
        }
        previous = Some(key.into());
        items += view["items"].as_array().unwrap().len();
        rows += view["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["rows"].as_array().unwrap().len())
            .sum::<usize>();
        if items > 512 || rows > 4096 {
            return Err("capacity".into());
        }
        normalized.push(view);
    }
    value["views"] = Value::Array(normalized);
    Ok(value)
}

pub fn decode(value: &Value) -> Result<Value, String> {
    decode_line(&serde_json::to_string(value).map_err(|_| "json".to_owned())?)
}

fn response_identity(message: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert("protocol".into(), json!(PROTOCOL));
    for key in [
        "workspaceId",
        "surfaceId",
        "sessionId",
        "runtimeId",
        "pid",
        "processStartedAt",
        "connectionId",
    ] {
        out.insert(key.into(), message[key].clone());
    }
    out
}

pub fn ack(message: &Value, generation: u64) -> Value {
    let mut out = response_identity(message);
    out.insert("kind".into(), json!("ack"));
    out.insert("acceptedGeneration".into(), json!(generation));
    out.insert("acceptedRevision".into(), message["revision"].clone());
    out.insert("acceptedKind".into(), message["kind"].clone());
    Value::Object(out)
}

pub fn rejection(message: &Value, reason: &str) -> Value {
    let mut out = response_identity(message);
    out.insert("kind".into(), json!("rejection"));
    out.insert(
        "rejectedGeneration".into(),
        message["sourceGeneration"].clone(),
    );
    out.insert("rejectedRevision".into(), message["revision"].clone());
    out.insert("rejectedKind".into(), message["kind"].clone());
    out.insert("reason".into(), json!(reason));
    Value::Object(out)
}
