//! Presentation v2. Public event budgets count compact normalized JSON before defaults.
use crate::compat::js_json;
pub use crate::lifecycle_protocol::{exact_fields, has_control};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

pub const PROTOCOL: &str = "pi-junction.presentation.v2";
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
const EFFECTS: &[&str] = &[
    "desktop",
    "sound",
    "record",
    "markUnread",
    "reorderWorkspace",
    "paneFlash",
    "command",
];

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
fn text(v: &Value, max: usize, multiline: bool) -> bool {
    v.as_str().is_some_and(|s| {
        if s.len() > max || s.chars().all(char::is_whitespace) {
            return false;
        }
        let mut chars = s.chars().peekable();
        while let Some(c) = chars.next() {
            if matches!(c, '\u{2028}' | '\u{2029}') {
                return false;
            }
            if c.is_control() {
                if multiline && (c == '\t' || c == '\n' || c == '\r' && chars.peek() == Some(&'\n'))
                {
                    continue;
                }
                return false;
            }
        }
        true
    })
}
fn optional_text(v: &Value, key: &str, max: usize, multiline: bool) -> bool {
    v.get(key).is_none_or(|x| text(x, max, multiline))
}
pub fn valid_url(v: &Value) -> bool {
    let Some(s) = v.as_str() else { return false };
    if !text(v, MAX_HREF_BYTES, false) || s.chars().any(char::is_whitespace) {
        return false;
    }
    let Some((scheme, rest)) = s.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    if rest
        .split(['/', '?', '#'])
        .next()
        .is_some_and(|a| a.contains('@'))
    {
        return false;
    }
    url::Url::parse(s).is_ok_and(|u| {
        matches!(u.scheme(), "http" | "https")
            && u.host_str().is_some_and(|h| !h.is_empty())
            && u.username().is_empty()
            && u.password().is_none()
    })
}
fn budget(v: Value) -> Result<Value, String> {
    if js_json(&v).len() > 8192 {
        Err("event-limit".into())
    } else {
        Ok(v)
    }
}
pub fn normalize_status_snapshot(v: &Value) -> Result<Value, String> {
    let bad = || "snapshot".to_owned();
    if !exact_fields(v, &["producer", "statuses"]) || !text(&v["producer"], 128, false) {
        return Err(bad());
    }
    let statuses = v["statuses"].as_array().ok_or_else(bad)?;
    if statuses.len() > 32 {
        return Err(bad());
    }
    let mut keys = HashSet::new();
    let mut normalized = Vec::new();
    for entry in statuses {
        if !optional_fields(
            entry,
            &["key", "value", "icon", "color", "priority", "format", "url"],
            &["key", "value"],
        ) || !text(&entry["key"], 128, false)
            || !text(&entry["value"], 1024, false)
            || !optional_text(entry, "icon", 128, false)
            || !keys.insert(entry["key"].as_str().unwrap())
        {
            return Err(bad());
        }
        if entry["value"].as_str().unwrap().starts_with("--") {
            return Err("unsupported-native-value".into());
        }
        if let Some(color) = entry.get("color") {
            if !color.as_str().is_some_and(|s| {
                s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|b| b.is_ascii_hexdigit())
            }) {
                return Err(bad());
            }
        }
        let mut entry = entry.clone();
        if let Some(priority) = entry.get("priority") {
            let Some(n) = priority
                .as_f64()
                .filter(|n| n.is_finite() && n.fract() == 0.0 && (-9999.0..=9999.0).contains(n))
            else {
                return Err(bad());
            };
            entry["priority"] = json!(n as i64);
        }
        if entry
            .get("format")
            .is_some_and(|f| f != "plain" && f != "markdown")
            || entry.get("url").is_some_and(|u| !valid_url(u))
        {
            return Err(bad());
        }
        normalized.push(entry);
    }
    budget(json!({"producer":v["producer"],"statuses":normalized}))
}
pub fn normalize_notification_request(v: &Value) -> Result<Value, String> {
    let bad = || "notification".to_owned();
    if !optional_fields(
        v,
        &["producer", "title", "subtitle", "body", "effects"],
        &["producer", "title"],
    ) || !text(&v["producer"], 128, false)
        || !text(&v["title"], 256, false)
        || !optional_text(v, "subtitle", 256, false)
        || !optional_text(v, "body", 4096, true)
    {
        return Err(bad());
    }
    if let Some(effects) = v.get("effects") {
        if !optional_fields(effects, EFFECTS, &[])
            || !effects.as_object().unwrap().values().all(Value::is_boolean)
        {
            return Err(bad());
        }
    }
    budget(v.clone())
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
    let content = match value["kind"].as_str() {
        Some("snapshot") => Some("snapshots"),
        Some("notify") => Some("notification"),
        Some("goodbye" | "retire") => None,
        _ => return Err("kind".into()),
    };
    let mut expected = COMMON.to_vec();
    if let Some(key) = content {
        expected.push(key);
    }
    if value["kind"] == "notify" && value.get("automationOrigin").is_some() {
        expected.push("automationOrigin");
        let origin = &value["automationOrigin"];
        if !exact_fields(origin, &["rule_id", "chain"])
            || !origin["rule_id"].as_str().is_some_and(|s| !s.is_empty())
            || !origin["chain"].as_array().is_some_and(|chain| {
                chain
                    .iter()
                    .all(|v| v.as_str().is_some_and(|s| !s.is_empty()))
            })
        {
            return Err("automation-origin".into());
        }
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
    if value["kind"] != "snapshot" {
        if value["kind"] != "retire" && value["sourceGeneration"].is_null() {
            return Err("generation".into());
        }
        if value["kind"] == "notify" {
            value["notification"] = normalize_notification_request(&value["notification"])
                .map_err(|_| "notification".to_owned())?;
        }
        return Ok(value);
    }
    let snapshots = value["snapshots"].as_array().ok_or("snapshots")?;
    if snapshots.len() > 64 {
        return Err("snapshots".into());
    }
    let mut normalized = Vec::new();
    let mut previous = None::<String>;
    let mut count = 0;
    for snapshot in snapshots {
        let snapshot = normalize_status_snapshot(snapshot).map_err(|_| "snapshot".to_owned())?;
        let statuses = snapshot["statuses"].as_array().unwrap();
        if statuses.is_empty() {
            return Err("snapshot".into());
        }
        let key = snapshot["producer"].as_str().unwrap();
        if previous.as_ref().is_some_and(|p| key <= p.as_str()) {
            return Err("producer-order".into());
        }
        previous = Some(key.into());
        count += statuses.len();
        if count > 512 {
            return Err("capacity".into());
        }
        normalized.push(snapshot);
    }
    value["snapshots"] = Value::Array(normalized);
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
