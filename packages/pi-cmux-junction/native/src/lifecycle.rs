//! Lifecycle v1 coordinator. Mutations commit only after durable persistence.
//!
//! Publication is a two-phase effect: the event loop may accept another message
//! while a cmux child is running, then records the exact attempted status after
//! that child succeeds. Failed applied-state persistence never repeats the child.
use crate::lifecycle_protocol::{
    decode_message, exact_fields, failed, has_control, nonnegative_integer, number,
    positive_integer, safe_integer, same_value, valid_identity, valid_snapshot, valid_time,
    valid_tool_name, IDENTITY_FIELDS, STATES,
};
use crate::process::Probe;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};

pub const RECONNECT_GRACE_MS: f64 = 5_000.0;
pub type ProbeFn<'a> = dyn Fn(i32, f64) -> Probe + 'a;
pub type PersistFn<'a> = dyn FnMut(&Value) -> Result<(), String> + 'a;

const LEDGER_FIELDS: &[&str] = &[
    "schemaVersion",
    "target",
    "nextGenerationBySurface",
    "owners",
    "desired",
    "applied",
    "updatedAt",
];
const OWNER_FIELDS: &[&str] = &[
    "workspaceId",
    "surfaceId",
    "sessionId",
    "runtimeId",
    "pid",
    "processStartedAt",
    "connectionId",
    "ownerGeneration",
    "acceptedRevision",
    "heartbeatAt",
    "connected",
    "replayPending",
    "disconnectedAt",
    "liveness",
    "snapshot",
];

fn n(value: &Value) -> f64 {
    value.as_f64().unwrap_or(f64::NAN)
}
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(_) => n(value) != 0.0 && !n(value).is_nan(),
        Value::String(v) => !v.is_empty(),
        _ => true,
    }
}

fn identity_matches(owner: &Value, message: &Value) -> bool {
    [
        "surfaceId",
        "sessionId",
        "runtimeId",
        "pid",
        "processStartedAt",
        "connectionId",
    ]
    .iter()
    .all(|key| same_value(&owner[*key], &message[*key]))
}

fn binding_matches(binding: &Value, message: &Value) -> bool {
    identity_matches(binding, message)
        && (message["ownerGeneration"].is_null()
            || same_value(&binding["ownerGeneration"], &message["ownerGeneration"]))
}

fn status_equal(left: &Value, right: &Value) -> bool {
    left["state"] == right["state"] && left["label"] == right["label"]
}

pub fn aggregate_label(state: &str, tool: Option<&str>) -> Option<String> {
    Some(match state {
        "compacting" => "Compacting".into(),
        "error" => "Error".into(),
        "awaiting-input" => "Needs input".into(),
        "tool-running" => tool
            .filter(|tool| !tool.is_empty())
            .map(|tool| format!("Tool running: {tool}"))
            .unwrap_or_else(|| "Tool running".into()),
        "thinking" => "Thinking".into(),
        "unknown" => "Unknown".into(),
        "idle" => "Idle".into(),
        _ => return None,
    })
}

fn probe_owner(owner: &Value, probe: &ProbeFn<'_>) -> Probe {
    let pid = n(&owner["pid"]);
    // Node's process.kill rejects out-of-range PIDs. Such identities remain
    // unverifiable rather than being narrowed to another live process ID.
    if pid > i32::MAX as f64 || pid < 1.0 {
        return Probe::Unverifiable;
    }
    probe(pid as i32, n(&owner["processStartedAt"]))
}

pub fn classify_owner(owner: &Value, now: f64, probe: &ProbeFn<'_>) -> &'static str {
    let result = probe_owner(owner, probe);
    let age = now - n(&owner["heartbeatAt"]);
    if matches!(result, Probe::Missing | Probe::Reused) || age > 300_000.0 {
        return "dead";
    }
    if truthy(&owner["replayPending"]) || n(&owner["heartbeatAt"]) > now + 10_000.0 {
        return "stale";
    }
    if matches!(result, Probe::Match) && age <= 30_000.0 && owner["disconnectedAt"].is_null() {
        return "live";
    }
    "stale"
}

fn display_state(owner: &Value, now: f64) -> &str {
    if owner["liveness"] != "live" {
        return "unknown";
    }
    let snapshot = &owner["snapshot"];
    if !valid_snapshot(snapshot, true) {
        return "unknown";
    }
    let compaction_present = !snapshot["compactionAt"].is_null();
    if n(&snapshot["transitionAt"]) > now + 5_000.0
        || (!snapshot["lastEventAt"].is_null() && n(&snapshot["lastEventAt"]) > now + 5_000.0)
        || (compaction_present
            && (n(&snapshot["compactionAt"]) > now + 5_000.0
                || now - n(&snapshot["compactionAt"]) > 600_000.0
                || snapshot["lastEventAt"].is_null()
                || n(&snapshot["compactionAt"]) > n(&snapshot["lastEventAt"])))
    {
        return "unknown";
    }
    if compaction_present
        && snapshot["state"] != "compacting"
        && now - n(&snapshot["compactionAt"]) <= 120_000.0
    {
        return "unknown";
    }
    if snapshot["state"] == "unknown" {
        return "unknown";
    }
    if snapshot["state"] == "idle" {
        return "idle";
    }
    if snapshot["lastEventAt"].is_null() {
        return "unknown";
    }
    if snapshot["state"] == "compacting"
        && (!compaction_present || now - n(&snapshot["compactionAt"]) > 120_000.0)
    {
        return "unknown";
    }
    snapshot["state"].as_str().unwrap_or("unknown")
}

pub fn aggregate_owners(owners: &[Value], now: f64) -> Value {
    let mut winner = None;
    let mut winner_rank = 0;
    let mut unresolved = false;
    let mut live_non_idle = Vec::new();
    for owner in owners {
        let state = display_state(owner, now);
        let rank = match state {
            "thinking" => 1,
            "tool-running" => 2,
            "awaiting-input" => 3,
            "error" => 4,
            "compacting" => 5,
            _ => 0,
        };
        if owner["liveness"] == "live" && state != "idle" {
            live_non_idle.push((owner, state));
        }
        if rank > 0 {
            if rank > winner_rank {
                winner = Some(state);
                winner_rank = rank;
            }
        } else if state == "unknown" {
            unresolved = true;
        }
    }
    if owners.is_empty() {
        return json!({"state": null, "label": null});
    }
    if let Some(state) = winner {
        let tool = if state == "tool-running"
            && live_non_idle.len() == 1
            && live_non_idle[0].1 == "tool-running"
        {
            live_non_idle[0].0["snapshot"]["toolName"].as_str()
        } else {
            None
        };
        return json!({"state": state, "label": aggregate_label(state, tool)});
    }
    let state = if unresolved { "unknown" } else { "idle" };
    json!({"state": state, "label": aggregate_label(state, None)})
}

fn empty_ledger(target: &Value, now: f64) -> Value {
    json!({
        "schemaVersion": 1, "target": target, "nextGenerationBySurface": {}, "owners": [],
        "desired": {"state": null, "label": null, "revision": 0, "transitionAt": number(now)},
        "applied": {"state": null, "label": null, "revision": 0, "transitionAt": number(now)},
        "updatedAt": number(now)
    })
}

fn valid_status(value: &Value) -> bool {
    if !exact_fields(value, &["state", "label", "revision", "transitionAt"])
        || !nonnegative_integer(&value["revision"])
        || !valid_time(&value["transitionAt"], false)
    {
        return false;
    }
    if value["state"].is_null() {
        return value["label"].is_null();
    }
    let Some(state) = value["state"]
        .as_str()
        .filter(|state| STATES.contains(state))
    else {
        return false;
    };
    let Some(label) = value["label"].as_str().filter(|label| !has_control(label)) else {
        return false;
    };
    if state == "tool-running" {
        return label == "Tool running"
            || label
                .strip_prefix("Tool running: ")
                .is_some_and(valid_tool_name);
    }
    aggregate_label(state, None).as_deref() == Some(label)
}

fn valid_durable_owner(owner: &Value, target: &Value, counters: &Value, updated_at: f64) -> bool {
    if !exact_fields(owner, OWNER_FIELDS)
        || !IDENTITY_FIELDS
            .iter()
            .all(|field| valid_identity(&owner[*field]))
    {
        return false;
    }
    let Some(surface) = owner["surfaceId"].as_str() else {
        return false;
    };
    owner["workspaceId"] == target["workspaceId"]
        && positive_integer(&owner["pid"])
        && valid_time(&owner["processStartedAt"], false)
        && positive_integer(&owner["ownerGeneration"])
        && nonnegative_integer(&owner["acceptedRevision"])
        && valid_time(&owner["heartbeatAt"], false)
        && n(&owner["heartbeatAt"]) <= updated_at
        && owner["connected"].is_boolean()
        && owner["replayPending"].is_boolean()
        && valid_time(&owner["disconnectedAt"], true)
        && (if owner["connected"] == true {
            owner["disconnectedAt"].is_null()
        } else {
            !owner["disconnectedAt"].is_null()
        })
        && (if owner["liveness"] == "live" {
            owner["connected"] == true
                && owner["replayPending"] == false
                && owner["disconnectedAt"].is_null()
        } else {
            owner["liveness"] == "stale"
        })
        && n(&counters[surface]) >= n(&owner["ownerGeneration"])
        && valid_snapshot(&owner["snapshot"], true)
}

/// Deterministic parity adapter; performs no OS I/O. Normal actions drain the
/// publisher with successful results. `hold: true` leaves effects pending;
/// `begin`/`complete` allow interleaving input with a running publication.
///
/// Input: { target, initialLedger?, now?, probe?, actions: [
///   {op: "snapshot"|"goodbye", message, socket?, now?, advance?, probe?, hold?},
///   {op: "close", socket}, {op: "maintain"|"reconcile"|"advance"},
///   {op: "begin"}, {op: "complete", result}, {op: "restart", initialLedger?}
/// ]}. `failNextPersist: n` on an action injects n failed durable writes;
/// `publishResult` chooses automatic publication's result for that action.
pub fn replay(input: &Value) -> Value {
    use std::cell::{Cell, RefCell};
    let target = input.get("target").cloned().unwrap_or_else(
        || json!({"socketPath":"/tmp/cmux fixture.sock","workspaceId":"workspace-fixture"}),
    );
    let mut now = input["now"].as_f64().unwrap_or(1_700_000_001_000.0);
    match input["op"].as_str() {
        Some("decode") => {
            let result = if let Some(line) = input["line"].as_str() {
                crate::lifecycle_protocol::decode_line(line, &target)
            } else {
                decode_message(&input["message"], &target)
            };
            return match result {
                Ok(value) => json!({"ok":true,"value":value}),
                Err(reason) => failed(&reason),
            };
        }
        Some("aggregate") => {
            return aggregate_owners(
                input["owners"].as_array().map(Vec::as_slice).unwrap_or(&[]),
                now,
            )
        }
        Some("classify") => {
            return json!(classify_owner(&input["owner"], now, &|_, _| replay_probe(
                &input["probe"]
            )))
        }
        _ => {}
    }
    let mut core = LifecycleCore::new(target.clone(), input.get("initialLedger").cloned(), now);
    let initial = core.ledger();
    let mut probe_value = input
        .get("probe")
        .cloned()
        .unwrap_or_else(|| json!("match"));
    let writes = Cell::new(0usize);
    let fail_remaining = Cell::new(0u64);
    let mut publications = Vec::new();
    let events = RefCell::new(Vec::new());
    let mut steps = Vec::new();
    let mut finalized = 0;
    for action in input["actions"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[])
    {
        if let Some(time) = action["now"].as_f64() {
            now = time;
        }
        if let Some(delta) = action["advance"].as_f64() {
            now += delta;
        }
        if let Some(probe) = action.get("probe") {
            probe_value = probe.clone();
        }
        if let Some(count) = action["failNextPersist"].as_u64() {
            fail_remaining.set(count);
        }
        let mut persist = |ledger: &Value| {
            writes.set(writes.get() + 1);
            events
                .borrow_mut()
                .push(json!({"type":"persist","ledger":ledger}));
            if fail_remaining.get() > 0 {
                fail_remaining.set(fail_remaining.get() - 1);
                Err("injected persistence failure".to_owned())
            } else {
                Ok(())
            }
        };
        let probe = |pid: i32, _start: f64| {
            if probe_value.is_object() {
                replay_probe(
                    probe_value
                        .get(pid.to_string())
                        .or_else(|| probe_value.get("default"))
                        .unwrap_or(&Value::Null),
                )
            } else {
                replay_probe(&probe_value)
            }
        };
        let socket = action["socket"].as_str().unwrap_or("socket-a");
        let op = action["op"].as_str().unwrap_or("snapshot");
        let result = match op {
            "snapshot" => {
                core.accept_snapshot(&action["message"], socket, now, &probe, &mut persist)
            }
            "goodbye" => core.goodbye(&action["message"], socket, now, &mut persist),
            "close" => core.connection_closed(socket, now, &probe, &mut persist),
            "maintain" => core.maintain(now, &probe, &mut persist),
            "reconcile" => {
                core.request_reconcile();
                Ok(json!({"ok":true}))
            }
            "begin" => core.next_publication(now, &mut persist).map(|attempt| {
                if let Some(attempted) = &attempt {
                    let status = json!({"state":attempted["state"],"label":attempted["label"]});
                    publications.push(status.clone());
                    events
                        .borrow_mut()
                        .push(json!({"type":"publish","status":status}));
                }
                attempt.unwrap_or(Value::Null)
            }),
            "complete" => core
                .complete_publication(&action["result"], now, &mut persist)
                .map(|_| json!({"ok":true})),
            "restart" => {
                let ledger = action
                    .get("initialLedger")
                    .cloned()
                    .unwrap_or_else(|| core.ledger());
                core = LifecycleCore::new(target.clone(), Some(ledger), now);
                Ok(json!({"ok":true}))
            }
            "advance" => Ok(json!({"ok":true})),
            _ => Ok(failed("unknown-action")),
        };
        let result = result.unwrap_or_else(|error| json!({"error":error}));
        if action["hold"] != true && input["autoPublish"] != false && op != "begin" {
            loop {
                let attempt = match core.next_publication(now, &mut persist) {
                    Ok(Some(attempt)) => attempt,
                    _ => break,
                };
                let status = json!({"state":attempt["state"],"label":attempt["label"]});
                publications.push(status.clone());
                events
                    .borrow_mut()
                    .push(json!({"type":"publish","status":status}));
                let success = json!({"ok":true});
                let publication_result = action.get("publishResult").unwrap_or(&success);
                if core
                    .complete_publication(publication_result, now, &mut persist)
                    .is_err()
                {
                    break;
                }
            }
        }
        if core.take_final_clear_event() {
            finalized += 1;
        }
        steps.push(json!({
            "result":result,"ledger":core.ledger(),"diagnostics":core.diagnostics(),
            "quiescent":core.is_quiescent(),"deadline":core.next_deadline().map(number),
            "writes":writes.get(),"publications":publications.len(),"finalized":finalized
        }));
    }
    json!({"initial":initial,"steps":steps,"publications":publications,"events":events.into_inner()})
}

fn replay_probe(value: &Value) -> Probe {
    match value.as_str() {
        Some("match") => Probe::Match,
        Some("missing") => Probe::Missing,
        Some("reused") => Probe::Reused,
        _ => Probe::Unverifiable,
    }
}

fn safe_initial_ledger(initial: Option<Value>, target: &Value, now: f64) -> Value {
    let invalid = || empty_ledger(target, now);
    let Some(mut value) = initial else {
        return invalid();
    };
    if !exact_fields(&value, LEDGER_FIELDS)
        || !same_value(&value["schemaVersion"], &json!(1))
        || !exact_fields(&value["target"], &["socketPath", "workspaceId"])
        || value["target"]["socketPath"] != target["socketPath"]
        || value["target"]["workspaceId"] != target["workspaceId"]
        || !valid_identity(&value["target"]["socketPath"])
        || !valid_identity(&value["target"]["workspaceId"])
        || !value["owners"].is_array()
        || !value["nextGenerationBySurface"].is_object()
        || !valid_status(&value["desired"])
        || !valid_status(&value["applied"])
        || !valid_time(&value["updatedAt"], false)
        || n(&value["applied"]["revision"]) > n(&value["desired"]["revision"])
        || n(&value["desired"]["transitionAt"]) > n(&value["updatedAt"])
        || n(&value["applied"]["transitionAt"]) > n(&value["updatedAt"])
    {
        return invalid();
    }
    for (surface, generation) in value["nextGenerationBySurface"].as_object().unwrap() {
        if !valid_identity(&Value::String(surface.clone())) || !positive_integer(generation) {
            return invalid();
        }
    }
    let mut surfaces = HashSet::new();
    for owner in value["owners"].as_array().unwrap() {
        if !valid_durable_owner(
            owner,
            target,
            &value["nextGenerationBySurface"],
            n(&value["updatedAt"]),
        ) || !surfaces.insert(owner["surfaceId"].as_str().unwrap_or_default().to_owned())
        {
            return invalid();
        }
    }
    for owner in value["owners"].as_array_mut().unwrap() {
        owner["connected"] = json!(false);
        owner["replayPending"] = json!(true);
        owner["disconnectedAt"] = number(now);
        owner["liveness"] = json!("stale");
        owner["socketToken"] = Value::Null;
    }
    value
}

#[derive(Clone)]
struct State {
    ledger: Value,
    // Map keeps insertion order like JavaScript's Map. Stable locale sorting
    // must preserve that order when two distinct identifiers collate equally.
    owners: Map<String, Value>,
    bindings: BTreeMap<String, Value>,
    // Updated atomically with accepted owners, never included in snapshot().
    input_titles: BTreeMap<String, String>,
    final_clear_obligated: bool,
    final_clear_ready_at: Option<f64>,
    final_clear_started_at: Option<f64>,
    final_clear_attempts: u8,
}

impl State {
    fn snapshot(&self) -> Value {
        let mut ledger = self.ledger.clone();
        let mut owners: Vec<Value> = self.owners.values().cloned().collect();
        // Surface IDs emitted by cmux are UUIDs. The shared comparator also
        // preserves Node's localeCompare order for arbitrary valid identities.
        owners.sort_by(|a, b| {
            crate::compat::locale_compare(
                a["surfaceId"].as_str().unwrap_or_default(),
                b["surfaceId"].as_str().unwrap_or_default(),
            )
        });
        for owner in &mut owners {
            owner.as_object_mut().unwrap().remove("socketToken");
        }
        ledger["owners"] = Value::Array(owners);
        ledger
    }

    fn persist(&mut self, now: f64, persist: &mut PersistFn<'_>) -> Result<(), String> {
        self.ledger["updatedAt"] = number(now);
        persist(&self.snapshot())
    }

    fn recompute(&mut self, now: f64, clear_immediately: bool) {
        let aggregate = aggregate_owners(&self.owners.values().cloned().collect::<Vec<_>>(), now);
        if status_equal(&aggregate, &self.ledger["desired"]) {
            return;
        }
        if aggregate["state"].is_null() {
            self.final_clear_obligated = true;
            self.final_clear_ready_at = Some(if clear_immediately {
                now
            } else {
                now + RECONNECT_GRACE_MS
            });
        } else {
            self.final_clear_obligated = false;
            self.final_clear_ready_at = None;
        }
        self.final_clear_started_at = None;
        self.final_clear_attempts = 0;
        self.ledger["desired"] = json!({
            "state": aggregate["state"], "label": aggregate["label"],
            "revision": number(n(&self.ledger["desired"]["revision"]) + 1.0), "transitionAt": number(now)
        });
    }

    fn assign_generation(&mut self, surface: &str, existing: Option<&Value>) -> Value {
        let previous = &self.ledger["nextGenerationBySurface"][surface];
        let previous = if safe_integer(previous) {
            n(previous)
        } else {
            0.0
        };
        let generation = previous.max(
            existing
                .map(|owner| n(&owner["ownerGeneration"]))
                .unwrap_or(0.0),
        ) + 1.0;
        self.ledger["nextGenerationBySurface"][surface] = number(generation);
        number(generation)
    }
}

struct Publication {
    // Grace-period downgrades change only the display, not durable applied state.
    durable: Option<Value>,
    rendered: Value,
}

pub struct LifecycleCore {
    target: Value,
    state: State,
    pending_closures: BTreeMap<String, (Value, f64)>,
    in_flight: Option<Publication>,
    rendered_applied: Option<Value>,
    pending_applied: Option<Value>,
    publication_requested: bool,
    retry_deadline: Option<f64>,
    delivery_outcome: Option<String>,
    final_clear_event: bool,
}

impl LifecycleCore {
    pub fn new(target: Value, initial: Option<Value>, now: f64) -> Self {
        let ledger = safe_initial_ledger(initial, &target, now);
        // Settled non-waiting statuses cannot hide a private title. A newer
        // desired revision may have superseded an unfinished rich publication.
        let restoring = ledger["desired"]["state"] == "awaiting-input"
            || ledger["applied"]["state"] == "awaiting-input"
            || n(&ledger["desired"]["revision"]) > n(&ledger["applied"]["revision"]);
        let rendered_applied = (!restoring).then(|| ledger["applied"].clone());
        let owners = ledger["owners"]
            .as_array()
            .unwrap()
            .iter()
            .map(|owner| {
                (
                    owner["surfaceId"].as_str().unwrap().to_owned(),
                    owner.clone(),
                )
            })
            .collect();
        Self {
            target,
            state: State {
                ledger,
                owners,
                bindings: BTreeMap::new(),
                input_titles: BTreeMap::new(),
                final_clear_obligated: false,
                final_clear_ready_at: None,
                final_clear_started_at: None,
                final_clear_attempts: 0,
            },
            pending_closures: BTreeMap::new(),
            in_flight: None,
            rendered_applied,
            pending_applied: None,
            publication_requested: restoring,
            retry_deadline: None,
            delivery_outcome: None,
            final_clear_event: false,
        }
    }

    pub fn ledger(&self) -> Value {
        self.state.snapshot()
    }

    fn commit(&mut self, draft: State) {
        self.state = draft;
        self.request_reconcile();
    }

    pub fn accept_snapshot(
        &mut self,
        input: &Value,
        socket: &str,
        now: f64,
        probe: &ProbeFn<'_>,
        persist: &mut PersistFn<'_>,
    ) -> Result<Value, String> {
        let message = match decode_message(input, &self.target) {
            Ok(v) => v,
            Err(reason) => return Ok(failed(&reason)),
        };
        if message["kind"] != "snapshot" {
            return Ok(json!({"ok": true, "value": message}));
        }
        if !valid_identity(&json!(socket)) {
            return Ok(failed("socket"));
        }
        let mut draft = self.state.clone();
        let binding = draft.bindings.get(socket).cloned();
        if binding
            .as_ref()
            .is_some_and(|binding| !binding_matches(binding, &message))
        {
            return Ok(failed("socket-owner"));
        }
        let surface = message["surfaceId"].as_str().unwrap();
        let existing = draft.owners.get(surface).cloned();
        if binding.is_some()
            && existing
                .as_ref()
                .is_none_or(|owner| owner["socketToken"] != socket)
        {
            return Ok(failed("fence"));
        }
        let mut generation = message["ownerGeneration"].clone();
        if generation.is_null() {
            generation = if existing
                .as_ref()
                .is_some_and(|owner| identity_matches(owner, &message))
            {
                existing.as_ref().unwrap()["ownerGeneration"].clone()
            } else {
                draft.assign_generation(surface, existing.as_ref())
            };
        } else if existing.is_none() {
            generation = draft.assign_generation(surface, None);
        } else if existing.as_ref().is_some_and(|owner| {
            !same_value(&owner["ownerGeneration"], &generation)
                || !identity_matches(owner, &message)
        }) {
            return Ok(failed("fence"));
        }
        if let Some(owner) = existing
            .as_ref()
            .filter(|owner| same_value(&owner["ownerGeneration"], &generation))
        {
            if !identity_matches(owner, &message) {
                return Ok(failed("fence"));
            }
            if !owner["socketToken"].is_null()
                && owner["socketToken"] != socket
                && binding.is_some()
            {
                return Ok(failed("fence"));
            }
            if n(&message["revision"]) <= n(&owner["acceptedRevision"]) {
                return Ok(failed("revision"));
            }
        }
        let mut candidate = json!({
            "workspaceId": message["workspaceId"], "surfaceId": message["surfaceId"],
            "sessionId": message["sessionId"], "runtimeId": message["runtimeId"], "pid": message["pid"],
            "processStartedAt": message["processStartedAt"], "connectionId": message["connectionId"],
            "ownerGeneration": generation, "acceptedRevision": message["revision"], "heartbeatAt": number(now),
            "connected": true, "replayPending": false, "disconnectedAt": null, "liveness": "stale", "socketToken": socket,
            "snapshot": {"state": message["state"], "toolName": message["toolName"],
                "transitionAt": message["transitionAt"], "lastEventAt": message["lastEventAt"], "compactionAt": message["compactionAt"]}
        });
        candidate["liveness"] = json!(classify_owner(&candidate, now, probe));
        if candidate["liveness"] == "dead" {
            // A rejected replacement cannot evict the current owner. When this
            // is the current socket's exact identity, make the observed death
            // durable before rejecting its heartbeat.
            if existing.as_ref().is_some_and(|owner| {
                owner["socketToken"] == socket
                    && identity_matches(owner, &message)
                    && same_value(&owner["ownerGeneration"], &generation)
            }) {
                draft.owners.shift_remove(surface);
                draft.input_titles.remove(surface);
                draft.recompute(now, false);
                draft.persist(now, persist)?;
                self.commit(draft);
            }
            return Ok(failed("dead"));
        }
        draft.input_titles.remove(surface);
        if candidate["liveness"] == "live" {
            if let Some(title) = message["inputTitle"].as_str() {
                draft
                    .input_titles
                    .insert(surface.to_owned(), title.to_owned());
            }
        }
        draft.owners.insert(surface.to_owned(), candidate);
        let mut owner_binding = Map::new();
        for key in [
            "surfaceId",
            "sessionId",
            "runtimeId",
            "pid",
            "processStartedAt",
            "connectionId",
        ] {
            owner_binding.insert(key.to_owned(), message[key].clone());
        }
        owner_binding.insert("ownerGeneration".into(), generation.clone());
        draft
            .bindings
            .insert(socket.to_owned(), Value::Object(owner_binding));
        draft.recompute(now, false);
        draft.persist(now, persist)?;
        self.commit(draft);
        Ok(
            json!({"ok": true, "acceptedGeneration": generation, "acceptedRevision": message["revision"]}),
        )
    }

    pub fn goodbye(
        &mut self,
        input: &Value,
        socket: &str,
        now: f64,
        persist: &mut PersistFn<'_>,
    ) -> Result<Value, String> {
        let message = match decode_message(input, &self.target) {
            Ok(v) => v,
            Err(reason) => return Ok(failed(&reason)),
        };
        if message["kind"] != "goodbye" {
            return Ok(json!({"ok": true, "value": message}));
        }
        if !valid_identity(&json!(socket)) {
            return Ok(failed("socket"));
        }
        let surface = message["surfaceId"].as_str().unwrap();
        let binding = self.state.bindings.get(socket);
        let owner = self.state.owners.get(surface);
        if binding.is_none_or(|binding| !binding_matches(binding, &message))
            || owner.is_none_or(|owner| {
                owner["socketToken"] != socket
                    || !identity_matches(owner, &message)
                    || !same_value(&owner["ownerGeneration"], &message["ownerGeneration"])
                    || n(&message["revision"]) <= n(&owner["acceptedRevision"])
            })
        {
            return Ok(failed("fence"));
        }
        let mut draft = self.state.clone();
        draft.owners.shift_remove(surface);
        draft.input_titles.remove(surface);
        draft.bindings.remove(socket);
        draft.recompute(now, false);
        draft.persist(now, persist)?;
        self.commit(draft);
        Ok(
            json!({"ok": true, "removed": true, "acceptedGeneration": message["ownerGeneration"], "acceptedRevision": message["revision"]}),
        )
    }

    pub fn connection_closed(
        &mut self,
        socket: &str,
        now: f64,
        probe: &ProbeFn<'_>,
        persist: &mut PersistFn<'_>,
    ) -> Result<Value, String> {
        let Some(binding) = self.state.bindings.get(socket).cloned() else {
            return Ok(json!({"ok": true, "changed": false}));
        };
        let surface = binding["surfaceId"].as_str().unwrap();
        // EOF invalidates private metadata even if persisting the closure fails.
        if self
            .state
            .owners
            .get(surface)
            .is_some_and(|owner| owner["socketToken"] == socket)
        {
            self.state.input_titles.remove(surface);
            self.request_reconcile();
        }
        let mut draft = self.state.clone();
        draft.bindings.remove(socket);
        let mut changed = false;
        if let Some(owner) = draft
            .owners
            .get_mut(surface)
            .filter(|owner| owner["socketToken"] == socket)
        {
            changed = true;
            owner["connected"] = json!(false);
            owner["disconnectedAt"] = number(now);
            owner["liveness"] = json!(classify_owner(owner, now, probe));
            if owner["liveness"] == "dead" {
                draft.owners.shift_remove(surface);
            }
        }
        draft.recompute(now, false);
        if let Err(error) = draft.persist(now, persist) {
            self.pending_closures
                .insert(socket.to_owned(), (binding, now));
            return Err(error);
        }
        self.commit(draft);
        Ok(json!({"ok": true, "changed": changed}))
    }

    pub fn maintain(
        &mut self,
        now: f64,
        probe: &ProbeFn<'_>,
        persist: &mut PersistFn<'_>,
    ) -> Result<Value, String> {
        let mut draft = self.state.clone();
        for (socket, (binding, disconnected_at)) in &self.pending_closures {
            draft.bindings.remove(socket);
            if let Some(owner) = draft
                .owners
                .get_mut(binding["surfaceId"].as_str().unwrap())
                .filter(|owner| owner["socketToken"] == *socket)
            {
                owner["connected"] = json!(false);
                owner["disconnectedAt"] = number(*disconnected_at);
            }
        }
        let mut clear_immediately = false;
        draft.owners.retain(|_, owner| {
            owner["liveness"] = json!(classify_owner(owner, now, probe));
            if truthy(&owner["replayPending"]) {
                owner["liveness"] = json!("stale");
            }
            let remove = owner["liveness"] == "dead"
                || (!owner["disconnectedAt"].is_null()
                    && now - n(&owner["disconnectedAt"]) >= RECONNECT_GRACE_MS);
            if remove && truthy(&owner["replayPending"]) {
                clear_immediately = true;
            }
            !remove
        });
        draft.input_titles.retain(|surface, _| {
            draft
                .owners
                .get(surface)
                .is_some_and(|owner| owner["liveness"] == "live")
        });
        draft.recompute(now, clear_immediately);
        draft.persist(now, persist)?;
        self.commit(draft);
        self.pending_closures.clear();
        Ok(json!({"ok": true}))
    }

    /// Explicit requests are dropped during an in-flight publication, matching
    /// the original serial publisher. Completion itself follows newer desired state.
    pub fn request_reconcile(&mut self) {
        if self.in_flight.is_none() {
            self.publication_requested = true;
        }
    }

    pub fn next_deadline(&self) -> Option<f64> {
        self.retry_deadline
    }

    fn apply_pending(&mut self, now: f64, persist: &mut PersistFn<'_>) -> Result<(), String> {
        let Some(attempted) = self.pending_applied.clone() else {
            return Ok(());
        };
        let mut draft = self.state.clone();
        draft.ledger["applied"] = attempted.clone();
        if let Err(error) = draft.persist(now, persist) {
            self.delivery_outcome = Some("persistence-failed".into());
            self.publication_requested = false;
            return Err(error);
        }
        self.state = draft;
        self.pending_applied = None;
        self.delivery_outcome = Some("delivered".into());
        if attempted["state"].is_null() && status_equal(&attempted, &self.state.ledger["desired"]) {
            self.state.final_clear_obligated = false;
            if self.state.owners.is_empty() {
                self.final_clear_event = true;
            }
        }
        Ok(())
    }

    fn rendered_desired(&self, now: f64) -> Value {
        let mut rendered = self.state.ledger["desired"].clone();
        if rendered["state"] == "awaiting-input" {
            let mut waiters = self
                .state
                .owners
                .iter()
                .filter(|(_, owner)| display_state(owner, now) == "awaiting-input");
            if let Some((surface, _)) = waiters.next() {
                if waiters.next().is_none() {
                    if let Some(title) = self.state.input_titles.get(surface) {
                        rendered["label"] = json!(format!("Needs input: {title}"));
                    }
                }
            }
        }
        rendered
    }

    pub fn next_publication(
        &mut self,
        now: f64,
        persist: &mut PersistFn<'_>,
    ) -> Result<Option<Value>, String> {
        if self.retry_deadline.is_some_and(|deadline| now >= deadline) {
            self.retry_deadline = None;
            self.request_reconcile();
        }
        if self.in_flight.is_some() || !self.publication_requested {
            return Ok(None);
        }
        self.publication_requested = false;
        self.apply_pending(now, persist)?;
        let rendered = self.rendered_desired(now);
        if (!self.state.final_clear_obligated
            && status_equal(&self.state.ledger["desired"], &self.state.ledger["applied"])
            && self
                .rendered_applied
                .as_ref()
                .is_some_and(|applied| status_equal(applied, &rendered)))
            || (rendered["state"].is_null() && self.state.final_clear_attempts >= 3)
        {
            return Ok(None);
        }
        if rendered["state"].is_null() {
            if let Some(ready) = self.state.final_clear_ready_at.filter(|ready| now < *ready) {
                self.retry_deadline = Some(ready);
                // Do not leave a departed owner's question visible during grace.
                // This write has no durable applied-state obligation of its own.
                let previous = self
                    .rendered_applied
                    .as_ref()
                    .unwrap_or(&self.state.ledger["applied"]);
                let generic = json!({"state":"awaiting-input", "label":"Needs input"});
                if previous["state"] == "awaiting-input"
                    && (self.rendered_applied.is_none() || !status_equal(previous, &generic))
                {
                    self.in_flight = Some(Publication {
                        durable: None,
                        rendered: generic.clone(),
                    });
                    return Ok(Some(generic));
                }
                return Ok(None);
            }
            self.state.final_clear_started_at.get_or_insert(now);
            self.state.final_clear_attempts += 1;
        }
        self.in_flight = Some(Publication {
            durable: Some(self.state.ledger["desired"].clone()),
            rendered: rendered.clone(),
        });
        Ok(Some(rendered))
    }

    pub fn complete_publication(
        &mut self,
        result: &Value,
        now: f64,
        persist: &mut PersistFn<'_>,
    ) -> Result<(), String> {
        let Some(attempted) = self.in_flight.take() else {
            return Ok(());
        };
        self.delivery_outcome = Some(
            if result["ok"] == true {
                "delivered"
            } else {
                match result["outcome"].as_str() {
                    Some("exit-failed") => "exit-failed",
                    Some("timed-out") => "timed-out",
                    Some("signaled") => "signaled",
                    Some("spawn-failed") => "spawn-failed",
                    _ => "failed",
                }
            }
            .into(),
        );
        if result["ok"] == true {
            self.rendered_applied = Some(attempted.rendered);
            self.pending_applied = attempted.durable;
            self.publication_requested = true;
            self.apply_pending(now, persist)?;
        } else if attempted.durable.is_none() {
            // A failed grace-period downgrade must still reach the final clear.
            if self.state.ledger["desired"]["state"].is_null() {
                self.retry_deadline = self.state.final_clear_ready_at;
            } else {
                self.publication_requested = true;
            }
        } else if !status_equal(&attempted.rendered, &self.rendered_desired(now)) {
            self.publication_requested = true;
        } else if attempted.rendered["state"].is_null() {
            let offset = match self.state.final_clear_attempts {
                1 => Some(500.0),
                2 => Some(1_500.0),
                _ => None,
            };
            if let Some(offset) = offset {
                if self.retry_deadline.is_none() {
                    self.retry_deadline =
                        Some((self.state.final_clear_started_at.unwrap_or(now) + offset).max(now));
                }
            } else {
                self.final_clear_event = true;
            }
        }
        Ok(())
    }

    pub fn take_final_clear_event(&mut self) -> bool {
        std::mem::take(&mut self.final_clear_event)
    }
    pub fn publication_in_flight(&self) -> bool {
        self.in_flight.is_some()
    }
    pub fn is_quiescent(&self) -> bool {
        self.state.owners.is_empty()
            && ((!self.state.final_clear_obligated
                && status_equal(&self.state.ledger["desired"], &self.state.ledger["applied"]))
                || self.state.final_clear_attempts >= 3)
    }
    pub fn diagnostics(&self) -> Value {
        let target = format!(
            "{}\0{}",
            self.target["socketPath"].as_str().unwrap_or_default(),
            self.target["workspaceId"].as_str().unwrap_or_default()
        );
        let digest = format!("{:x}", Sha256::digest(target.as_bytes()));
        json!({
            "targetHash": &digest[..16], "ownerCount": self.state.owners.len(),
            "desired": {"state": self.state.ledger["desired"]["state"], "revision": self.state.ledger["desired"]["revision"]},
            "applied": {"state": self.state.ledger["applied"]["state"], "revision": self.state.ledger["applied"]["revision"]},
            "queueDepth": if self.in_flight.is_some() { 1 } else { 0 }, "deliveryOutcome": self.delivery_outcome
        })
    }
}
