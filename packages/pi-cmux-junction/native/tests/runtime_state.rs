//! Runtime-level behavior without sockets: the same actor drives the Unix server.
use junction_coordinator::{
    args::Args,
    commands::CommandResult,
    framing::Protocol,
    process::Probe,
    runtime_state::{CommandKind, PendingCommand, RuntimeState},
};
use serde_json::{json, Value};

const NOW: f64 = 1_700_000_001_000.0;
const WORKSPACE: &str = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const WINDOW: &str = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";

fn matching(_: i32, _: f64) -> Probe {
    Probe::Match
}
fn lifecycle(kind: &str) -> Value {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../extensions/cmux-junction/wire-fixtures/v1.json"
    ))
    .unwrap();
    let mut message = fixtures["valid"][if kind == "snapshot" { 0 } else { 1 }]["message"].clone();
    message["workspaceId"] = json!(WORKSPACE);
    message
}
fn presentation(kind: &str, empty: bool) -> Value {
    let mut message = json!({
        "protocol":"pi-junction.presentation.v1", "kind":kind,
        "workspaceId":WORKSPACE, "surfaceId":"presentation-surface",
        "sessionId":"session-a", "runtimeId":"runtime-a", "pid":4321,
        "processStartedAt":1_700_000_000_000_u64, "connectionId":"presentation-connection",
        "sourceGeneration":null, "revision":0,
    });
    if kind == "snapshot" {
        message["views"] = if empty {
            json!([])
        } else {
            json!([{
                "producer":{"key":"build","label":"Build"},
                "items":[{"key":"checks","title":"Checks","rows":[{"value":"Passed"}]}]
            }])
        };
    } else {
        message["sourceGeneration"] = json!(1);
        message["revision"] = json!(1);
    }
    message
}

struct Harness {
    state: RuntimeState,
    now: f64,
    committed: Vec<Value>,
    fail_persistence: bool,
}
impl Harness {
    fn new(reserved: bool) -> Self {
        let args = Args {
            lock: "/tmp/actor.lock".into(),
            listen: "/tmp/actor.sock".into(),
            ledger: "/tmp/actor.json".into(),
            cmux_socket: "/tmp/cmux.sock".into(),
            workspace: WORKSPACE.into(),
            description_reservation: reserved.then(
                || json!({"socketPath":"/tmp/cmux.sock","windowId":WINDOW,"workspaceId":WORKSPACE}),
            ),
        };
        Self {
            state: RuntimeState::new(&args, None, NOW),
            now: NOW,
            committed: Vec::new(),
            fail_persistence: false,
        }
    }
    fn message(&mut self, protocol: Protocol, message: &Value, socket: &str) -> Option<Value> {
        let committed = &mut self.committed;
        let fail = self.fail_persistence;
        self.state.message(
            protocol,
            message,
            socket,
            self.now,
            &matching,
            &mut |ledger| {
                if fail {
                    Err("disk full".into())
                } else {
                    committed.push(ledger.clone());
                    Ok(())
                }
            },
        )
    }
    fn accepted(&mut self, protocol: Protocol, message: &Value, socket: &str) -> Value {
        let result = self
            .message(protocol, message, socket)
            .expect("accepted message has an acknowledgement");
        assert_eq!(result["kind"], "ack", "{result}");
        result
    }
    fn collect(&mut self) {
        let committed = &mut self.committed;
        self.state.collect_commands(self.now, &mut |ledger| {
            committed.push(ledger.clone());
            Ok(())
        });
    }
    fn next(&mut self, kind: CommandKind, verb: &str) -> PendingCommand {
        self.collect();
        let command = self.state.next_command().expect("expected queued command");
        assert_eq!(command.kind, kind);
        assert!(
            command.args.iter().any(|arg| arg == verb),
            "{:?}",
            command.args
        );
        command
    }
    fn no_command(&mut self) {
        self.collect();
        assert!(self.state.next_command().is_none());
    }
    fn finish(&mut self, command: PendingCommand, ok: bool, stdout: Value) {
        let committed = &mut self.committed;
        self.state.completed(
            command.kind,
            CommandResult {
                ok,
                outcome: if ok { "delivered" } else { "exit-failed" },
                stdout: serde_json::to_vec(&stdout).unwrap(),
            },
            self.now,
            &mut |ledger| {
                committed.push(ledger.clone());
                Ok(())
            },
        );
    }
    fn read(&mut self, description: Value) {
        let command = self.next(CommandKind::Description, "list");
        self.finish(
            command,
            true,
            json!({"window_id":WINDOW,"workspaces":[{"id":WORKSPACE,"description":description}]}),
        );
    }
    fn status(&mut self, verb: &str, ok: bool) {
        let command = self.next(CommandKind::Status, verb);
        self.finish(command, ok, Value::Null);
    }
    fn tick(&mut self, advance: f64) {
        self.now += advance;
        let committed = &mut self.committed;
        self.state.tick(self.now, &matching, &mut |ledger| {
            committed.push(ledger.clone());
            Ok(())
        });
    }
    fn can_stop(&mut self) -> bool {
        self.state.should_stop(self.now)
    }
    fn shutdown(&mut self) {
        let committed = &mut self.committed;
        self.state.shutdown(self.now, &mut |ledger| {
            committed.push(ledger.clone());
            Ok(())
        });
    }
    fn claim_description(&mut self) -> Value {
        self.accepted(
            Protocol::Presentation,
            &presentation("snapshot", false),
            "presentation",
        );
        self.state.acknowledged("presentation");
        let bytes = self.state.presentation.projection()["j1"].clone();
        self.read(Value::Null);
        let write = self.next(CommandKind::Description, "set-description");
        self.finish(write, true, Value::Null);
        self.read(bytes.clone());
        assert_eq!(self.state.description.diagnostics()["dirty"], false);
        bytes
    }
    fn failed_description_clear(&mut self, previous: &Value) {
        self.read(previous.clone());
        let clear = self.next(CommandKind::Description, "clear-description");
        self.finish(clear, false, Value::Null);
    }
}

#[test]
fn idle_startup_and_periodic_maintenance_do_not_exit_without_an_owner_lifetime() {
    let mut h = Harness::new(false);
    h.no_command();
    assert!(!h.can_stop());
    h.tick(30_000.0);
    h.no_command();
    assert!(!h.can_stop());
    assert!(h.state.lifecycle.is_quiescent());
    assert!(h.state.presentation.is_quiescent());
}

#[test]
fn description_preflight_accepts_the_pinned_cmux_workspace_list_shape() {
    let mut h = Harness::new(true);
    h.accepted(
        Protocol::Presentation,
        &presentation("snapshot", false),
        "presentation",
    );
    let read = h.next(CommandKind::Description, "list");
    let fixture = serde_json::from_str(include_str!(
        "../../extensions/cmux-junction/wire-fixtures/cmux-workspace-list-0.64.22.json"
    ))
    .unwrap();
    h.finish(read, true, fixture);
    let write = h.next(CommandKind::Description, "set-description");
    let bytes = h.state.presentation.projection()["j1"].clone();
    assert_eq!(
        write.args,
        vec![
            "--socket",
            "/tmp/cmux.sock",
            "--json",
            "--id-format",
            "both",
            "workspace-action",
            "--window",
            WINDOW,
            "--action",
            "set-description",
            "--workspace",
            WORKSPACE,
            "--description",
            bytes.as_str().unwrap(),
        ]
    );
    h.finish(write, true, Value::Null);
    h.read(bytes);
    assert_eq!(h.state.description.diagnostics()["reservation"], "held");
    assert_eq!(h.state.description.diagnostics()["applied"], "set");
    h.no_command();
}

#[test]
fn lifecycle_ack_follows_durable_commit_and_publication_does_not_delay_it() {
    let mut h = Harness::new(false);
    h.fail_persistence = true;
    assert!(h
        .message(Protocol::Lifecycle, &lifecycle("snapshot"), "lifecycle")
        .is_none());
    assert!(h.state.lifecycle.ledger()["owners"]
        .as_array()
        .unwrap()
        .is_empty());
    h.no_command();
    h.fail_persistence = false;
    let ack = h.accepted(Protocol::Lifecycle, &lifecycle("snapshot"), "lifecycle");
    assert_eq!(ack["acceptedGeneration"], 1);
    assert_eq!(
        h.committed.last().unwrap()["owners"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(h.state.lifecycle.ledger()["applied"]["state"].is_null());
    let pending = h.next(CommandKind::Status, "set-status");
    let mut update = lifecycle("snapshot");
    update["revision"] = json!(1);
    update["ownerGeneration"] = json!(1);
    assert_eq!(
        h.accepted(Protocol::Lifecycle, &update, "lifecycle")["acceptedRevision"],
        1
    );
    h.no_command();
    h.finish(pending, true, Value::Null);
    assert_eq!(h.state.lifecycle.ledger()["applied"]["state"], "idle");
}

#[test]
fn presentation_ack_and_new_lifecycle_input_do_not_wait_for_description_commands() {
    let mut h = Harness::new(true);
    let ack = h.accepted(
        Protocol::Presentation,
        &presentation("snapshot", false),
        "presentation",
    );
    assert_eq!(ack["acceptedRevision"], 0);
    let read = h.next(CommandKind::Description, "list");
    h.state.acknowledged("presentation");
    let mut update = presentation("snapshot", false);
    update["revision"] = json!(1);
    update["sourceGeneration"] = json!(1);
    assert_eq!(
        h.accepted(Protocol::Presentation, &update, "presentation")["acceptedRevision"],
        1
    );
    assert_eq!(
        h.accepted(Protocol::Lifecycle, &lifecycle("snapshot"), "lifecycle")["acceptedGeneration"],
        1
    );
    // This status effect queues behind the active description read in the runtime.
    h.collect();
    h.collect();
    let status = h.state.next_command().unwrap();
    assert_eq!(status.kind, CommandKind::Status);
    assert!(h.state.next_command().is_none());
    h.finish(read, false, Value::Null);
    h.finish(status, true, Value::Null);
}

#[test]
fn mixed_publications_keep_fifo_order_and_capture_the_attempted_status() {
    let mut h = Harness::new(true);
    h.accepted(
        Protocol::Presentation,
        &presentation("snapshot", false),
        "presentation",
    );
    let read = h.next(CommandKind::Description, "list");
    h.accepted(Protocol::Lifecycle, &lifecycle("snapshot"), "lifecycle");
    h.collect();
    let mut thinking = lifecycle("snapshot");
    thinking["ownerGeneration"] = json!(1);
    thinking["revision"] = json!(1);
    thinking["state"] = json!("thinking");
    thinking["lastEventAt"] = json!(NOW);
    h.accepted(Protocol::Lifecycle, &thinking, "lifecycle");
    h.finish(
        read,
        true,
        json!({"window_id":WINDOW,"workspaces":[{"id":WORKSPACE,"description":null}]}),
    );
    let idle = h.next(CommandKind::Status, "set-status");
    assert!(idle.args.iter().any(|arg| arg == "Idle"));
    h.finish(idle, true, Value::Null);
    assert_eq!(h.state.lifecycle.ledger()["applied"]["state"], "idle");
    assert_eq!(h.state.lifecycle.ledger()["desired"]["state"], "thinking");
    let write = h.next(CommandKind::Description, "set-description");
    h.finish(write, true, Value::Null);
    let thinking = h.next(CommandKind::Status, "set-status");
    assert!(thinking.args.iter().any(|arg| arg == "Thinking"));
    h.finish(thinking, true, Value::Null);
    let bytes = h.state.presentation.projection()["j1"].clone();
    h.read(bytes);
    h.no_command();
    assert_eq!(h.state.lifecycle.ledger()["applied"]["state"], "thinking");
    assert_eq!(h.state.description.diagnostics()["applied"], "set");
}

#[test]
fn presentation_goodbye_waits_for_the_ack_before_idle_exit() {
    let mut h = Harness::new(false);
    h.accepted(
        Protocol::Presentation,
        &presentation("snapshot", true),
        "presentation",
    );
    h.state.acknowledged("presentation");
    assert!(!h.can_stop());
    h.accepted(
        Protocol::Presentation,
        &presentation("goodbye", true),
        "presentation",
    );
    h.no_command();
    assert!(h.state.presentation.is_quiescent());
    assert!(!h.can_stop());
    h.state.acknowledged("presentation");
    assert!(h.can_stop());
}

#[test]
fn both_cores_must_finish_even_when_presentation_has_no_visible_blocks() {
    let mut h = Harness::new(false);
    h.accepted(
        Protocol::Presentation,
        &presentation("snapshot", true),
        "presentation",
    );
    h.state.acknowledged("presentation");
    h.accepted(Protocol::Lifecycle, &lifecycle("snapshot"), "lifecycle");
    h.status("set-status", true);
    h.accepted(Protocol::Lifecycle, &lifecycle("goodbye"), "lifecycle");
    h.no_command();
    h.tick(5_000.0);
    h.status("clear-status", true);
    assert!(h.state.lifecycle.is_quiescent());
    assert!(!h.can_stop());
    h.accepted(
        Protocol::Presentation,
        &presentation("goodbye", true),
        "presentation",
    );
    h.state.acknowledged("presentation");
    assert!(h.can_stop());
}

#[test]
fn lifecycle_final_clear_keeps_grace_and_three_attempt_deadlines() {
    let mut h = Harness::new(false);
    h.accepted(Protocol::Lifecycle, &lifecycle("snapshot"), "lifecycle");
    h.status("set-status", true);
    h.accepted(Protocol::Lifecycle, &lifecycle("goodbye"), "lifecycle");
    h.no_command();
    assert_eq!(h.state.next_deadline(), NOW + 5_000.0);
    assert!(!h.can_stop());
    h.tick(4_999.0);
    h.no_command();
    h.tick(1.0);
    h.status("clear-status", false);
    assert!(!h.can_stop());
    assert_eq!(h.state.next_deadline(), NOW + 5_500.0);
    h.tick(500.0);
    h.status("clear-status", false);
    assert!(!h.can_stop());
    assert_eq!(h.state.next_deadline(), NOW + 6_500.0);
    h.tick(1_000.0);
    h.status("clear-status", false);
    assert!(h.can_stop());
    h.no_command();
}

#[test]
fn final_description_clear_retries_three_times_before_idle_exit() {
    let mut h = Harness::new(true);
    let previous = h.claim_description();
    h.accepted(
        Protocol::Presentation,
        &presentation("goodbye", false),
        "presentation",
    );
    h.state.acknowledged("presentation");
    h.failed_description_clear(&previous);
    assert!(!h.can_stop());
    assert_eq!(h.state.next_deadline(), NOW + 500.0);
    h.tick(499.0);
    h.no_command();
    h.tick(1.0);
    h.failed_description_clear(&previous);
    assert!(!h.can_stop());
    assert_eq!(h.state.next_deadline(), NOW + 1_500.0);
    h.tick(1_000.0);
    h.failed_description_clear(&previous);
    assert!(h.can_stop());
    h.no_command();
    assert_eq!(h.state.description.diagnostics()["dirty"], true);
}

#[test]
fn successful_final_description_retry_verifies_clear_before_exit() {
    let mut h = Harness::new(true);
    let previous = h.claim_description();
    h.accepted(
        Protocol::Presentation,
        &presentation("goodbye", false),
        "presentation",
    );
    h.state.acknowledged("presentation");
    h.failed_description_clear(&previous);
    assert!(!h.can_stop());
    h.tick(500.0);
    h.read(previous);
    let clear = h.next(CommandKind::Description, "clear-description");
    h.finish(clear, true, Value::Null);
    assert!(!h.can_stop());
    h.read(Value::Null);
    assert!(h.can_stop());
    assert_eq!(h.state.description.diagnostics()["applied"], "clear");
    assert_eq!(h.state.description.diagnostics()["dirty"], false);
}

#[test]
fn reconnect_during_final_clear_wait_cancels_the_old_retry() {
    let mut h = Harness::new(true);
    let previous = h.claim_description();
    h.accepted(
        Protocol::Presentation,
        &presentation("goodbye", false),
        "presentation",
    );
    h.state.acknowledged("presentation");
    h.failed_description_clear(&previous);
    assert!(!h.can_stop());
    let mut newer = presentation("snapshot", false);
    newer["surfaceId"] = json!("second-surface");
    newer["connectionId"] = json!("second-connection");
    h.accepted(Protocol::Presentation, &newer, "second");
    h.state.acknowledged("second");
    let new_bytes = h.state.presentation.projection()["j1"].clone();
    h.read(previous);
    let set = h.next(CommandKind::Description, "set-description");
    h.finish(set, true, Value::Null);
    h.read(new_bytes);
    h.tick(500.0);
    h.no_command();
    assert!(!h.can_stop());
    assert_eq!(h.state.description.diagnostics()["applied"], "set");
}

#[test]
fn shutdown_commits_the_running_status_result_and_cancels_queued_effects() {
    let mut h = Harness::new(true);
    h.accepted(Protocol::Lifecycle, &lifecycle("snapshot"), "lifecycle");
    let active = h.next(CommandKind::Status, "set-status");
    h.accepted(
        Protocol::Presentation,
        &presentation("snapshot", false),
        "presentation",
    );
    h.collect();
    assert!(h.state.has_queued_commands());
    h.shutdown();
    assert!(!h.state.has_queued_commands());
    // The runtime joins the active process and delivers its completion after shutdown.
    h.finish(active, true, Value::Null);
    assert_eq!(h.state.lifecycle.ledger()["applied"]["state"], "idle");
    assert_eq!(h.committed.last().unwrap()["applied"]["state"], "idle");
    assert!(h.state.description.is_idle());
    assert!(h
        .message(
            Protocol::Presentation,
            &presentation("snapshot", false),
            "new"
        )
        .is_none());
    h.no_command();
}

#[test]
fn shutdown_during_description_preflight_finishes_without_mutating_cmux() {
    let mut h = Harness::new(true);
    h.accepted(
        Protocol::Presentation,
        &presentation("snapshot", false),
        "presentation",
    );
    let active = h.next(CommandKind::Description, "list");
    h.shutdown();
    h.finish(
        active,
        true,
        json!({"window_id":WINDOW,"workspaces":[{"id":WORKSPACE,"description":null}]}),
    );
    h.no_command();
    assert!(h.state.description.is_idle());
    assert_eq!(h.state.description.diagnostics()["applied"], "unknown");
}

#[test]
fn shutdown_after_description_write_cancels_readback_and_settles() {
    let mut h = Harness::new(true);
    h.accepted(
        Protocol::Presentation,
        &presentation("snapshot", false),
        "presentation",
    );
    h.read(Value::Null);
    let active = h.next(CommandKind::Description, "set-description");
    h.shutdown();
    h.finish(active, true, Value::Null);
    h.no_command();
    assert!(h.state.description.is_idle());
    // A successful write is still unverified without readback.
    assert_eq!(h.state.description.diagnostics()["applied"], "unknown");
}

#[test]
fn shutdown_settles_queued_status_without_recording_an_unexecuted_write() {
    let mut h = Harness::new(true);
    h.accepted(
        Protocol::Presentation,
        &presentation("snapshot", false),
        "presentation",
    );
    let active = h.next(CommandKind::Description, "list");
    h.accepted(Protocol::Lifecycle, &lifecycle("snapshot"), "lifecycle");
    h.collect();
    assert!(h.state.lifecycle.publication_in_flight());
    h.shutdown();
    assert!(!h.state.lifecycle.publication_in_flight());
    assert!(h.state.lifecycle.ledger()["applied"]["state"].is_null());
    assert_eq!(h.state.lifecycle.diagnostics()["deliveryOutcome"], "failed");
    h.finish(active, false, Value::Null);
    h.no_command();
    assert!(h.state.description.is_idle());
}

#[test]
fn shutdown_keeps_an_already_running_description_readback_result() {
    let mut h = Harness::new(true);
    h.accepted(
        Protocol::Presentation,
        &presentation("snapshot", false),
        "presentation",
    );
    let bytes = h.state.presentation.projection()["j1"].clone();
    h.read(Value::Null);
    let write = h.next(CommandKind::Description, "set-description");
    h.finish(write, true, Value::Null);
    let active = h.next(CommandKind::Description, "list");
    h.shutdown();
    h.finish(
        active,
        true,
        json!({"window_id":WINDOW,"workspaces":[{"id":WORKSPACE,"description":bytes}]}),
    );
    h.no_command();
    assert!(h.state.description.is_idle());
    assert_eq!(h.state.description.diagnostics()["applied"], "set");
    assert_eq!(h.state.description.diagnostics()["dirty"], false);
}
