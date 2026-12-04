//! Per-workspace presentation leases and physical-connection fencing.
use crate::compat::{js_json, lowercase_hash, normalize_path, sha256};
use crate::lifecycle_protocol::same_value;
use crate::presentation_protocol::{decode, safe_integer};
use crate::process::Probe;
use serde_json::{json, Value};
use std::collections::HashMap;

pub const MAX_SOURCES: usize = 16;
pub const DISCONNECT_GRACE_MS: f64 = 5_000.0;
pub const RECEIPT_EXPIRY_MS: f64 = 60_000.0;
pub const MAINTENANCE_MS: u64 = 30_000;

#[derive(Clone)]
struct Source {
    id: String,
    tuple: Value,
    pid: i32,
    started_at: f64,
    connection_id: String,
    generation: u64,
    revision: u64,
    socket: String,
    receipt_at: f64,
    connected: bool,
    disconnected_at: Option<f64>,
    snapshots: Vec<Value>,
}

#[derive(Clone)]
struct Binding {
    source_id: String,
    connection_id: String,
    generation: u64,
}

pub struct PresentationCore {
    target: Value,
    sources: Vec<Source>,
    bindings: HashMap<String, Binding>,
    next_generation: u64,
    blocks: Value,
    source_id_override: Option<String>,
}

fn reject(reason: &str) -> Value {
    json!({"ok":false, "reason":reason})
}

fn ordered_blocks(sources: &[Source]) -> Value {
    let mut blocks = Vec::new();
    for source in sources {
        for snapshot in &source.snapshots {
            blocks.push(json!({"sourceId":source.id, "producer":snapshot["producer"], "statuses":snapshot["statuses"]}));
        }
    }
    blocks.sort_by(|a, b| {
        a["producer"]
            .as_str()
            .cmp(&b["producer"].as_str())
            .then(a["sourceId"].as_str().cmp(&b["sourceId"].as_str()))
    });
    Value::Array(blocks)
}

pub fn source_tuple(target: &Value, message: &Value) -> Value {
    json!([
        normalize_path(target["socketPath"].as_str().unwrap_or("")),
        message["workspaceId"],
        message["surfaceId"],
        message["sessionId"],
        message["runtimeId"],
        message["pid"],
        message["processStartedAt"]
    ])
}

pub fn source_id(tuple: &Value) -> String {
    sha256(js_json(tuple))
}

fn same_tuple(left: &Value, right: &Value) -> bool {
    // Wire JSON may spell an equal JavaScript number as 4321 or 4321.0.
    // Source tuples contain only strings and finite numbers; compare numeric
    // values rather than serde_json's distinct integer/float representations.
    let (Some(left), Some(right)) = (left.as_array(), right.as_array()) else {
        return false;
    };
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .all(|(left, right)| same_value(left, right))
}

impl PresentationCore {
    pub fn new(target: Value) -> Self {
        let blocks = json!([]);
        Self {
            target,
            sources: Vec::new(),
            bindings: HashMap::new(),
            next_generation: 0,
            blocks,
            source_id_override: None,
        }
    }

    /// Test seam matching the JavaScript core's injectable source digest.
    pub fn set_source_id_override(&mut self, id: Option<String>) {
        self.source_id_override = id;
    }

    fn identify(&self, message: &Value) -> Option<(Value, String)> {
        let tuple = source_tuple(&self.target, message);
        let id = self
            .source_id_override
            .clone()
            .unwrap_or_else(|| source_id(&tuple));
        lowercase_hash(&id).then_some((tuple, id))
    }

    pub fn accept_snapshot(
        &mut self,
        input: &Value,
        socket: &str,
        now: f64,
        probe: &dyn Fn(i32, f64) -> Probe,
    ) -> Value {
        let message = match decode(input) {
            Ok(v) if v["kind"] == "snapshot" => v,
            _ => return reject("fenced"),
        };
        if message["workspaceId"] != self.target["workspaceId"] {
            return reject("wrong-target");
        }
        if socket.is_empty() {
            return reject("fenced");
        }
        let Some((tuple, id)) = self.identify(&message) else {
            return reject("identity-collision");
        };
        let position = self.sources.iter().position(|s| s.id == id);
        let existing = position.map(|i| &self.sources[i]);
        if existing.is_some_and(|s| !same_tuple(&s.tuple, &tuple)) {
            return reject("identity-collision");
        }
        let binding = self.bindings.get(socket);
        if binding.is_some_and(|b| b.source_id != id)
            || binding.is_some() && existing.is_none_or(|s| s.socket != socket)
        {
            return reject("fenced");
        }
        let connection_id = message["connectionId"].as_str().unwrap();
        let mut next_generation = self.next_generation;
        let generation = if let Some(source) = existing.filter(|s| s.connection_id == connection_id)
        {
            if !message["sourceGeneration"].is_null()
                && safe_integer(&message["sourceGeneration"], true) != Some(source.generation)
            {
                return reject("fenced");
            }
            if safe_integer(&message["revision"], false).unwrap() <= source.revision {
                return reject("stale-revision");
            }
            source.generation
        } else if message["sourceGeneration"].is_null() || existing.is_none() {
            next_generation = self.next_generation + 1;
            next_generation
        } else {
            return reject("fenced");
        };
        if binding.is_some_and(|b| b.generation != generation) {
            return reject("fenced");
        }
        let pid = i32::try_from(safe_integer(&message["pid"], true).unwrap()).unwrap_or(-1);
        let started_at = message["processStartedAt"].as_f64().unwrap();
        if matches!(probe(pid, started_at), Probe::Missing | Probe::Reused) {
            return reject("dead-source");
        }
        let candidate = Source {
            id: id.clone(),
            tuple,
            pid,
            started_at,
            connection_id: connection_id.into(),
            generation,
            revision: safe_integer(&message["revision"], false).unwrap(),
            socket: socket.into(),
            receipt_at: now,
            connected: true,
            disconnected_at: None,
            snapshots: message["snapshots"].as_array().unwrap().clone(),
        };
        let mut draft = self.sources.clone();
        match position {
            Some(i) => draft[i] = candidate,
            None => draft.push(candidate),
        }
        if draft.len() > MAX_SOURCES {
            return reject("source-limit");
        }
        let blocks = ordered_blocks(&draft);
        self.sources = draft;
        self.bindings.insert(
            socket.into(),
            Binding {
                source_id: id,
                connection_id: connection_id.into(),
                generation,
            },
        );
        self.next_generation = next_generation;
        self.blocks = blocks;
        json!({"ok":true,"acceptedGeneration":generation,"acceptedRevision":message["revision"]})
    }

    /// Notification admission advances only revision/receipt, never status blocks.
    pub fn accept_notification(
        &mut self,
        input: &Value,
        socket: &str,
        now: f64,
        probe: &dyn Fn(i32, f64) -> Probe,
    ) -> Value {
        let message = match decode(input) {
            Ok(v) if v["kind"] == "notify" => v,
            _ => return reject("fenced"),
        };
        if message["workspaceId"] != self.target["workspaceId"] {
            return reject("wrong-target");
        }
        let Some((tuple, id)) = self.identify(&message) else {
            return reject("identity-collision");
        };
        let Some(source) = self.sources.iter_mut().find(|s| s.id == id) else {
            return reject("fenced");
        };
        if !same_tuple(&source.tuple, &tuple) {
            return reject("identity-collision");
        }
        let Some(binding) = self.bindings.get(socket) else {
            return reject("fenced");
        };
        if !source.connected
            || source.socket != socket
            || binding.source_id != id
            || binding.connection_id != message["connectionId"]
            || binding.generation != source.generation
            || source.connection_id != message["connectionId"]
            || safe_integer(&message["sourceGeneration"], true) != Some(source.generation)
        {
            return reject("fenced");
        }
        let revision = safe_integer(&message["revision"], false).unwrap();
        if revision <= source.revision {
            return reject("stale-revision");
        }
        if matches!(
            probe(source.pid, source.started_at),
            Probe::Missing | Probe::Reused
        ) {
            return reject("dead-source");
        }
        source.revision = revision;
        source.receipt_at = now;
        json!({"ok":true,"acceptedGeneration":source.generation,"acceptedRevision":revision})
    }

    pub fn notification_identity(&self, message: &Value) -> Option<(String, u64)> {
        let (_, id) = self.identify(message)?;
        self.sources
            .iter()
            .find(|s| s.id == id)
            .map(|s| (id, s.generation))
    }
    // Admitted FIFO work belongs to the lease, not the physical socket.
    // Temporary disconnect does not revoke it before source retirement.
    pub fn notification_source_live(&self, id: &str, generation: u64) -> bool {
        self.sources
            .iter()
            .any(|s| s.id == id && s.generation == generation)
    }

    pub fn goodbye(&mut self, input: &Value, socket: &str) -> Value {
        let message = match decode(input) {
            Ok(v) if v["kind"] == "goodbye" || v["kind"] == "retire" => v,
            _ => return reject("fenced"),
        };
        if message["workspaceId"] != self.target["workspaceId"] {
            return reject("wrong-target");
        }
        let Some((tuple, id)) = self.identify(&message) else {
            return reject("identity-collision");
        };
        let Some(position) = self.sources.iter().position(|s| s.id == id) else {
            return reject("fenced");
        };
        let source = &self.sources[position];
        if !same_tuple(&source.tuple, &tuple) {
            return reject("identity-collision");
        }
        let generation = source.generation;
        let physical_binding = self.bindings.get(socket).is_some_and(|binding| {
            source.socket == socket
                && binding.source_id == source.id
                && binding.connection_id == message["connectionId"]
                && binding.generation == generation
        });
        // Explicit retirement can arrive on an unbound socket after a lost ACK.
        // The original connection token, tuple and revision cannot retire a takeover.
        if (message["kind"] == "goodbye" && !physical_binding)
            || source.connection_id != message["connectionId"]
            || (!message["sourceGeneration"].is_null()
                && safe_integer(&message["sourceGeneration"], true) != Some(generation))
            || safe_integer(&message["revision"], false).unwrap() <= source.revision
        {
            return reject("fenced");
        }
        let mut draft = self.sources.clone();
        draft.remove(position);
        self.sources = draft;
        self.blocks = ordered_blocks(&self.sources);
        // Keep the physical binding until EOF, including after goodbye.
        json!({"ok":true,"removed":true,"acceptedGeneration":generation,"acceptedRevision":message["revision"]})
    }

    pub fn connection_closed(&mut self, socket: &str, now: f64) -> Value {
        let Some(binding) = self.bindings.remove(socket) else {
            return json!({"ok":true,"changed":false});
        };
        let Some(source) = self
            .sources
            .iter_mut()
            .find(|s| s.id == binding.source_id && s.socket == socket)
        else {
            return json!({"ok":true,"changed":false});
        };
        source.connected = false;
        source.disconnected_at = Some(now);
        json!({"ok":true,"changed":true})
    }

    pub fn maintain(&mut self, now: f64, probe: &dyn Fn(i32, f64) -> Probe) -> Value {
        let previous = self.sources.len();
        self.sources.retain(|source| {
            let dead = matches!(
                probe(source.pid, source.started_at),
                Probe::Missing | Probe::Reused
            );
            let disconnected = source
                .disconnected_at
                .is_some_and(|at| now - at >= DISCONNECT_GRACE_MS);
            let expired = now - source.receipt_at >= RECEIPT_EXPIRY_MS;
            if !dead && !disconnected && !expired {
                return true;
            }
            if self
                .bindings
                .get(&source.socket)
                .is_some_and(|b| b.source_id == source.id)
            {
                self.bindings.remove(&source.socket);
            }
            false
        });
        let changed = previous != self.sources.len();
        if changed {
            self.blocks = ordered_blocks(&self.sources);
        }
        json!({"ok":true,"changed":changed})
    }

    pub fn blocks(&self) -> Value {
        self.blocks.clone()
    }
    pub fn is_quiescent(&self) -> bool {
        self.sources.is_empty()
    }
    pub fn shutdown(&mut self) {
        self.sources.clear();
        self.bindings.clear();
        self.blocks = json!([]);
    }
    pub fn diagnostics(&self) -> Value {
        json!({"sourceCount":self.sources.len(),"blockCount":self.blocks.as_array().unwrap().len(),"connectedCount":self.sources.iter().filter(|s|s.connected).count(),"nextGeneration":self.next_generation})
    }
}

pub fn replay(input: &Value) -> Value {
    let mut core = PresentationCore::new(input["target"].clone());
    if let Some(id) = input["sourceIdOverride"].as_str() {
        core.set_source_id_override(Some(id.into()));
    }
    let mut now = input["now"].as_f64().unwrap_or(0.0);
    let mut results = Vec::new();
    for action in input["actions"].as_array().into_iter().flatten() {
        now = action["now"].as_f64().unwrap_or(now);
        let probe = |_: i32, _: f64| match action["probe"].as_str().unwrap_or("unverifiable") {
            "match" => Probe::Match,
            "missing" => Probe::Missing,
            "reused" => Probe::Reused,
            _ => Probe::Unverifiable,
        };
        let socket = action["socket"].as_str().unwrap_or("socket-a");
        let result = match action["op"].as_str() {
            Some("snapshot") => core.accept_snapshot(&action["message"], socket, now, &probe),
            Some("notify") => core.accept_notification(&action["message"], socket, now, &probe),
            Some("goodbye") => core.goodbye(&action["message"], socket),
            Some("close") => core.connection_closed(socket, now),
            Some("maintain") => core.maintain(now, &probe),
            _ => Value::Null,
        };
        results.push(json!({"result":result,"blocks":core.blocks(),"diagnostics":core.diagnostics(),"quiescent":core.is_quiescent()}));
    }
    Value::Array(results)
}
