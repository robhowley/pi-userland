//! Exact-byte description ownership and asynchronous preflight/write/readback.
use crate::presentation_protocol::{exact_fields, has_control, js_whitespace, safe_integer};
use crate::projection::{lowercase_hash, normalize_path, sha256, MAX_BYTES};
use serde_json::{json, Value};

pub const OUTPUT_BOUND: usize = 1024 * 1024;
const METRICS: &[&str] = &[
    "sourceCount",
    "blockCount",
    "itemCount",
    "rowCount",
    "recordCount",
    "fieldCount",
    "byteCount",
];

fn uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

pub fn validate_reservation(value: &Value, target: Option<&str>) -> Option<Value> {
    if !exact_fields(value, &["socketPath", "windowId", "workspaceId"]) {
        return None;
    }
    let socket = value["socketPath"].as_str()?;
    let window = value["windowId"].as_str()?;
    let workspace = value["workspaceId"].as_str()?;
    if socket.trim_matches(js_whitespace).is_empty()
        || !socket.starts_with('/')
        || has_control(socket)
        || !uuid(window)
        || !uuid(workspace)
        || target.is_some_and(|t| !t.eq_ignore_ascii_case(workspace))
    {
        return None;
    }
    Some(
        json!({"socketPath":normalize_path(socket),"windowId":window.to_ascii_lowercase(),"workspaceId":workspace.to_ascii_lowercase()}),
    )
}

pub fn valid_projection(value: &Value) -> bool {
    let clear = value["kind"] == "clear";
    if !exact_fields(
        value,
        if clear {
            &["kind", "metrics"]
        } else {
            &["kind", "j1", "digest", "metrics"]
        },
    ) || !exact_fields(&value["metrics"], METRICS)
        || !METRICS
            .iter()
            .all(|k| safe_integer(&value["metrics"][*k], false).is_some())
    {
        return false;
    }
    if clear {
        return METRICS
            .iter()
            .all(|k| safe_integer(&value["metrics"][*k], false) == Some(0));
    }
    let Some(j1) = value["j1"].as_str() else {
        return false;
    };
    let Some(tag) = j1.get(3..67).filter(|s| lowercase_hash(s)) else {
        return false;
    };
    value["kind"] == "set"
        && j1.starts_with("J2\u{1f}")
        && j1.get(67..70) == Some("\u{1e}S\u{1f}")
        && sha256(j1.get(68..).unwrap_or("")) == tag
        && j1.trim_matches(js_whitespace) == j1
        && !j1.contains('\0')
        && j1.len() <= MAX_BYTES
        && safe_integer(&value["metrics"]["byteCount"], false) == Some(j1.len() as u64)
        && value["digest"] == sha256(j1)
}

fn read_description(ok: bool, output: &[u8], reservation: &Value) -> Result<Option<String>, ()> {
    if !ok || output.len() > OUTPUT_BOUND {
        return Err(());
    }
    let text = std::str::from_utf8(output).map_err(|_| ())?;
    let v: Value = serde_json::from_str(text).map_err(|_| ())?;
    let window = v["window_id"].as_str().ok_or(())?;
    if !uuid(window) || !window.eq_ignore_ascii_case(reservation["windowId"].as_str().unwrap()) {
        return Err(());
    }
    let rows = v["workspaces"].as_array().ok_or(())?;
    let matches: Vec<_> = rows
        .iter()
        .filter(|row| {
            row["id"].as_str().is_some_and(|id| {
                uuid(id) && id.eq_ignore_ascii_case(reservation["workspaceId"].as_str().unwrap())
            })
        })
        .collect();
    if matches.len() != 1 {
        return Err(());
    }
    match matches[0].get("description") {
        Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(()),
    }
}

#[derive(Clone)]
struct Intent {
    bytes: Option<String>,
    revision: u64,
}
impl Intent {
    fn kind(&self) -> &str {
        if self.bytes.is_some() {
            "set"
        } else {
            "clear"
        }
    }
}

#[derive(Clone, Copy)]
enum Phase {
    Preflight,
    Write,
    Readback,
}

struct Attempt {
    intent: Intent,
    expected: Option<String>,
    phase: Phase,
}

pub struct DescriptionPublisher {
    reservation: Option<Value>,
    disabled_reason: &'static str,
    ownership: &'static str,
    desired: Option<Intent>,
    applied: Option<Intent>,
    uncertain: Option<Intent>,
    dirty: bool,
    running: bool,
    requested: bool,
    stopping: bool,
    revision: u64,
    attempt: Option<Attempt>,
    command_in_flight: bool,
}

impl DescriptionPublisher {
    pub fn new(input: Option<Value>, workspace_id: &str) -> Self {
        let reservation = input
            .as_ref()
            .and_then(|v| validate_reservation(v, Some(workspace_id)));
        let disabled_reason = if input.as_ref().is_none_or(Value::is_null) {
            "missing"
        } else {
            "invalid"
        };
        let ownership = if reservation.is_some() {
            "unclaimed"
        } else {
            "disabled"
        };
        Self {
            reservation,
            disabled_reason,
            ownership,
            desired: None,
            applied: None,
            uncertain: None,
            dirty: false,
            running: false,
            requested: false,
            stopping: false,
            revision: 0,
            attempt: None,
            command_in_flight: false,
        }
    }

    pub fn set_desired(&mut self, projection: &Value) -> bool {
        if self.stopping || !valid_projection(projection) {
            return false;
        }
        if self.ownership == "disabled" {
            return true;
        }
        self.revision += 1;
        self.desired = Some(Intent {
            bytes: if projection["kind"] == "set" {
                projection["j1"].as_str().map(str::to_owned)
            } else {
                None
            },
            revision: self.revision,
        });
        self.dirty = true;
        true
    }

    pub fn reconcile(&mut self) {
        if self.stopping || self.desired.is_none() || ["disabled", "lost"].contains(&self.ownership)
        {
            return;
        }
        self.requested = true;
        self.running = true;
    }

    fn read_args(&self) -> Vec<String> {
        let r = self.reservation.as_ref().unwrap();
        vec![
            "--socket".into(),
            r["socketPath"].as_str().unwrap().into(),
            "--json".into(),
            "--id-format".into(),
            "both".into(),
            "workspace".into(),
            "list".into(),
            "--window".into(),
            r["windowId"].as_str().unwrap().into(),
        ]
    }

    pub fn next_command(&mut self) -> Option<Vec<String>> {
        if self.command_in_flight {
            return None;
        }
        if self.attempt.is_none() {
            if !self.running || !self.requested || self.stopping || self.ownership == "lost" {
                self.running = false;
                return None;
            }
            self.requested = false;
            self.dirty = true;
            self.attempt = Some(Attempt {
                intent: self.desired.clone().unwrap(),
                expected: None,
                phase: Phase::Preflight,
            });
        }
        let attempt = self.attempt.as_ref().unwrap();
        let args = match attempt.phase {
            Phase::Preflight | Phase::Readback => self.read_args(),
            Phase::Write => {
                let r = self.reservation.as_ref().unwrap();
                let mut args = vec![
                    "--socket".into(),
                    r["socketPath"].as_str().unwrap().into(),
                    "--json".into(),
                    "--id-format".into(),
                    "both".into(),
                    "workspace-action".into(),
                    "--window".into(),
                    r["windowId"].as_str().unwrap().into(),
                    "--action".into(),
                    if attempt.intent.bytes.is_some() {
                        "set-description".into()
                    } else {
                        "clear-description".into()
                    },
                    "--workspace".into(),
                    r["workspaceId"].as_str().unwrap().into(),
                ];
                if let Some(text) = &attempt.intent.bytes {
                    args.push("--description".into());
                    args.push(text.clone());
                }
                args
            }
        };
        self.command_in_flight = true;
        Some(args)
    }

    fn finish_attempt(&mut self) {
        self.attempt = None;
        self.running = self.requested && !self.stopping && self.ownership != "lost";
    }

    pub fn complete(&mut self, ok: bool, output: &[u8]) {
        if !self.command_in_flight {
            return;
        }
        self.command_in_flight = false;
        let Some(mut attempt) = self.attempt.take() else {
            return;
        };
        match attempt.phase {
            Phase::Preflight => {
                let observed =
                    match read_description(ok, output, self.reservation.as_ref().unwrap()) {
                        Ok(v) => v,
                        Err(_) => {
                            self.finish_attempt();
                            return;
                        }
                    };
                if self.stopping {
                    self.finish_attempt();
                    return;
                }
                if self.uncertain.as_ref().is_some_and(|u| u.bytes == observed) {
                    self.applied = self.uncertain.take();
                    self.ownership = "held";
                }
                if observed == attempt.intent.bytes
                    && (self.ownership == "unclaimed"
                        || self.applied.as_ref().is_some_and(|i| i.bytes == observed))
                {
                    self.applied = Some(attempt.intent.clone());
                    self.uncertain = None;
                    self.ownership = "held";
                    self.dirty = self
                        .desired
                        .as_ref()
                        .is_none_or(|d| d.revision != attempt.intent.revision);
                    self.finish_attempt();
                    return;
                }
                let expected = if self.ownership == "held" {
                    self.applied.as_ref().and_then(|i| i.bytes.clone())
                } else {
                    None
                };
                if observed != expected {
                    self.ownership = "lost";
                    self.finish_attempt();
                    return;
                }
                attempt.expected = expected;
                self.uncertain = Some(attempt.intent.clone());
                attempt.phase = Phase::Write;
                self.attempt = Some(attempt);
            }
            Phase::Write => {
                if !ok {
                    self.finish_attempt();
                    return;
                }
                // Existing JS finishes readback even if shutdown occurred after write.
                attempt.phase = Phase::Readback;
                self.attempt = Some(attempt);
            }
            Phase::Readback => {
                if let Ok(verified) =
                    read_description(ok, output, self.reservation.as_ref().unwrap())
                {
                    if verified == attempt.intent.bytes {
                        self.uncertain = None;
                        self.applied = Some(attempt.intent.clone());
                        self.ownership = "held";
                        self.dirty = self
                            .desired
                            .as_ref()
                            .is_none_or(|d| d.revision != attempt.intent.revision);
                    } else if verified != attempt.expected {
                        self.ownership = "lost";
                    }
                }
                self.finish_attempt();
            }
        }
    }

    pub fn shutdown(&mut self) {
        self.stopping = true;
        self.requested = false;
        if !self.command_in_flight && self.attempt.is_none() {
            self.running = false;
        }
    }
    pub fn is_idle(&self) -> bool {
        !self.running
    }
    pub fn needs_clear_retry(&self) -> bool {
        !self.stopping
            && self.desired.as_ref().is_some_and(|d| d.bytes.is_none())
            && self.dirty
            && !["disabled", "lost"].contains(&self.ownership)
    }
    pub fn diagnostics(&self) -> Value {
        if self.ownership == "disabled" {
            json!({"reservation":"disabled","reason":self.disabled_reason})
        } else {
            json!({"reservation":self.ownership,"desired":self.desired.as_ref().map_or("no-intent",Intent::kind),"applied":self.applied.as_ref().map_or("unknown",Intent::kind),"dirty":self.dirty,"running":self.running,"stopping":self.stopping})
        }
    }
}

pub fn replay(input: &Value) -> Value {
    let mut publisher = DescriptionPublisher::new(
        input.get("reservation").cloned(),
        input["workspaceId"]
            .as_str()
            .or_else(|| input["reservation"]["workspaceId"].as_str())
            .unwrap_or(""),
    );
    let mut output = Vec::new();
    for action in input["actions"].as_array().into_iter().flatten() {
        let result = match action["op"].as_str() {
            Some("desired") => json!(publisher.set_desired(&action["projection"])),
            Some("reconcile") => {
                publisher.reconcile();
                Value::Null
            }
            Some("next") => publisher.next_command().map_or(Value::Null, |a| json!(a)),
            Some("complete") => {
                let bytes = if let Some(array) = action["bytes"].as_array() {
                    array
                        .iter()
                        .filter_map(Value::as_u64)
                        .map(|b| b as u8)
                        .collect()
                } else {
                    action["stdout"].as_str().map_or_else(
                        || serde_json::to_vec(&action["stdout"]).unwrap(),
                        |s| s.as_bytes().to_vec(),
                    )
                };
                publisher.complete(action["ok"].as_bool().unwrap_or(true), &bytes);
                Value::Null
            }
            Some("shutdown") => {
                publisher.shutdown();
                Value::Null
            }
            _ => Value::Null,
        };
        output.push(json!({"result":result,"diagnostics":publisher.diagnostics(),"idle":publisher.is_idle(),"needsClearRetry":publisher.needs_clear_retry()}));
    }
    Value::Array(output)
}
