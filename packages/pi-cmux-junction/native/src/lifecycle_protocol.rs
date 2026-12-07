//! The existing lifecycle v1 wire contract. Validation order is intentional.
use serde_json::{json, Value};

pub const LIFECYCLE_PROTOCOL: &str = "pi-junction.lifecycle.v1";
pub const MAX_LIFECYCLE_FRAME_BYTES: usize = 16 * 1024;
pub const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
pub const STATES: &[&str] = &[
    "idle",
    "thinking",
    "tool-running",
    "awaiting-input",
    "compacting",
    "error",
    "unknown",
];
pub const IDENTITY_FIELDS: &[&str] = &[
    "workspaceId",
    "surfaceId",
    "sessionId",
    "runtimeId",
    "connectionId",
];
pub const COMMON_FIELDS: &[&str] = &[
    "protocol",
    "kind",
    "workspaceId",
    "surfaceId",
    "sessionId",
    "runtimeId",
    "pid",
    "processStartedAt",
    "connectionId",
    "ownerGeneration",
    "revision",
    "sentAt",
];
pub const SNAPSHOT_FIELDS: &[&str] = &[
    "protocol",
    "kind",
    "workspaceId",
    "surfaceId",
    "sessionId",
    "runtimeId",
    "pid",
    "processStartedAt",
    "connectionId",
    "ownerGeneration",
    "revision",
    "sentAt",
    "state",
    "toolName",
    "transitionAt",
    "lastEventAt",
    "compactionAt",
];
pub const DURABLE_SNAPSHOT_FIELDS: &[&str] = &[
    "state",
    "toolName",
    "transitionAt",
    "lastEventAt",
    "compactionAt",
];

pub fn exact_fields(value: &Value, expected: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == expected.len() && expected.iter().all(|key| object.contains_key(*key))
    })
}

pub fn has_control(value: &str) -> bool {
    value
        .chars()
        .any(|c| (c as u32) <= 31 || (127..=159).contains(&(c as u32)))
}

pub fn valid_identity(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= 256 && !has_control(s))
}

pub fn valid_time(value: &Value, nullable: bool) -> bool {
    (nullable && value.is_null()) || value.as_f64().is_some_and(|v| v.is_finite() && v >= 0.0)
}

pub fn safe_integer(value: &Value) -> bool {
    value
        .as_f64()
        .is_some_and(|v| v.is_finite() && v.fract() == 0.0 && v.abs() <= MAX_SAFE_INTEGER)
}

pub fn positive_integer(value: &Value) -> bool {
    safe_integer(value) && value.as_f64().unwrap_or(0.0) > 0.0
}

pub fn nonnegative_integer(value: &Value) -> bool {
    safe_integer(value) && value.as_f64().unwrap_or(-1.0) >= 0.0
}

pub fn valid_tool_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"._:+/@-".contains(b))
}

pub fn valid_snapshot(value: &Value, require_exact_fields: bool) -> bool {
    if !value.is_object()
        || (require_exact_fields && !exact_fields(value, DURABLE_SNAPSHOT_FIELDS))
        || !value["state"]
            .as_str()
            .is_some_and(|state| STATES.contains(&state))
    {
        return false;
    }
    if value.get("inputTitle").is_some_and(|title| {
        value["state"] != "awaiting-input"
            || !title.as_str().is_some_and(|title| {
                !title.trim().is_empty()
                    && title.len() <= 160
                    && !has_control(title)
                    && !title.contains(['\u{2028}', '\u{2029}'])
            })
    }) {
        return false;
    }
    if (!value["toolName"].is_null()
        && (!value["toolName"].as_str().is_some_and(valid_tool_name)
            || value["state"] != "tool-running"))
        || !valid_time(&value["transitionAt"], false)
        || !valid_time(&value["lastEventAt"], true)
        || !valid_time(&value["compactionAt"], true)
    {
        return false;
    }
    if value["state"] != "idle" && value["state"] != "unknown" && value["lastEventAt"].is_null() {
        return false;
    }
    if value["state"] == "compacting" && value["compactionAt"].is_null() {
        return false;
    }
    if !value["compactionAt"].is_null()
        && (value["lastEventAt"].is_null()
            || value["compactionAt"].as_f64() > value["lastEventAt"].as_f64())
    {
        return false;
    }
    true
}

pub fn decode_line(line: &str, target: &Value) -> Result<Value, String> {
    if line.len() > MAX_LIFECYCLE_FRAME_BYTES {
        return Err("size".into());
    }
    if line.contains(['\n', '\r', '\0']) {
        return Err("control".into());
    }
    let value: Value = serde_json::from_str(line).map_err(|_| "json".to_owned())?;
    validate_message(value, target)
}

pub fn decode_message(value: &Value, target: &Value) -> Result<Value, String> {
    let line = serde_json::to_string(value).map_err(|_| "json".to_owned())?;
    decode_line(&line, target)
}

fn validate_message(value: Value, target: &Value) -> Result<Value, String> {
    if !value.is_object() {
        return Err("type".into());
    }
    if value["protocol"] != LIFECYCLE_PROTOCOL {
        return Err("protocol".into());
    }
    if value["kind"] != "snapshot" && value["kind"] != "goodbye" {
        return Err("kind".into());
    }
    let fields = if value["kind"] == "snapshot" {
        SNAPSHOT_FIELDS
    } else {
        COMMON_FIELDS
    };
    let valid_fields = value.as_object().is_some_and(|object| {
        fields.iter().all(|field| object.contains_key(*field))
            && object.keys().all(|field| {
                fields.contains(&field.as_str())
                    || (value["kind"] == "snapshot" && field == "inputTitle")
            })
    });
    if !valid_fields {
        return Err("fields".into());
    }
    if !IDENTITY_FIELDS
        .iter()
        .all(|key| valid_identity(&value[*key]))
    {
        return Err("identity".into());
    }
    if value["workspaceId"] != target["workspaceId"] {
        return Err("target".into());
    }
    if !positive_integer(&value["pid"])
        || !valid_time(&value["processStartedAt"], false)
        || (!value["ownerGeneration"].is_null() && !positive_integer(&value["ownerGeneration"]))
        || !nonnegative_integer(&value["revision"])
        || !valid_time(&value["sentAt"], false)
    {
        return Err("number".into());
    }
    if value["kind"] == "goodbye" && value["ownerGeneration"].is_null() {
        return Err("generation".into());
    }
    if value["kind"] == "snapshot" && !valid_snapshot(&value, false) {
        return Err("snapshot".into());
    }
    Ok(value)
}

pub fn create_ack(message: &Value, generation: &Value, revision: &Value) -> Value {
    json!({
        "protocol": LIFECYCLE_PROTOCOL, "kind": "ack",
        "workspaceId": message["workspaceId"], "surfaceId": message["surfaceId"],
        "sessionId": message["sessionId"], "runtimeId": message["runtimeId"],
        "pid": message["pid"], "processStartedAt": message["processStartedAt"],
        "connectionId": message["connectionId"], "acceptedGeneration": generation,
        "acceptedRevision": revision, "acceptedKind": message["kind"]
    })
}

pub fn failed(reason: &str) -> Value {
    json!({"ok": false, "reason": reason})
}

/// JSON numbers have one numeric type in JavaScript.
pub fn same_value(left: &Value, right: &Value) -> bool {
    if left.is_number() && right.is_number() {
        left.as_f64() == right.as_f64()
    } else {
        left == right
    }
}

pub fn number(value: f64) -> Value {
    if value.is_finite()
        && value.fract() == 0.0
        && value >= i64::MIN as f64
        && value < i64::MAX as f64
    {
        Value::from(value as i64)
    } else {
        serde_json::Number::from_f64(value)
            .map(Value::Number)
            .unwrap_or(Value::Null)
    }
}
