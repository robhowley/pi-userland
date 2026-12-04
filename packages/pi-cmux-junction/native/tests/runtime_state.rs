//! Runtime-level behavior without sockets: the same actor drives the Unix server.
use junction_coordinator::{
    args::Args,
    commands::CommandResult,
    framing::Protocol,
    process::Probe,
    runtime_state::{RuntimeCommand, RuntimeState},
};
use serde_json::{json, Value};

const NOW: f64 = 1_700_000_001_000.0;
const WORKSPACE: &str = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

fn matching(_: i32, _: f64) -> Probe {
    Probe::Match
}
fn presentation(kind: &str, empty: bool) -> Value {
    let mut message = json!({
        "protocol":"pi-junction.presentation.v2", "kind":kind,
        "workspaceId":WORKSPACE, "surfaceId":"presentation-surface",
        "sessionId":"session-a", "runtimeId":"runtime-a", "pid":1234,
        "processStartedAt":1_700_000_000_000_u64, "connectionId":"presentation-connection",
        "sourceGeneration":null, "revision":0
    });
    if kind == "snapshot" {
        message["snapshots"] = if empty {
            json!([])
        } else {
            json!([{"producer":"p","statuses":[{"key":"i","value":"Passed"}]}])
        };
    } else {
        message["sourceGeneration"] = json!(1);
        message["revision"] = json!(1);
    }
    message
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

struct Harness {
    state: RuntimeState,
    now: f64,
    committed: Vec<Value>,
    fail_persistence: bool,
    active: Option<RuntimeCommand>,
}
impl Harness {
    fn new() -> Self {
        let args = Args {
            lock: "/tmp/actor.lock".into(),
            listen: "/tmp/actor.sock".into(),
            ledger: "/tmp/actor.json".into(),
            cmux_socket: "/tmp/cmux.sock".into(),
            workspace: WORKSPACE.into(),
        };
        Self {
            state: RuntimeState::new(&args, None, NOW),
            now: NOW,
            committed: Vec::new(),
            fail_persistence: false,
            active: None,
        }
    }
    fn message(&mut self, message: &Value, socket: &str) -> Option<Value> {
        let committed = &mut self.committed;
        let fail = self.fail_persistence;
        self.state.message(
            if message["protocol"] == "pi-junction.presentation.v2" {
                Protocol::Presentation
            } else {
                Protocol::Lifecycle
            },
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
    fn accepted(&mut self, message: &Value, socket: &str) -> Value {
        let result = self
            .message(message, socket)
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
    fn next(&mut self, verb: &str) -> Vec<String> {
        self.collect();
        let command = self.state.next_command().expect("expected queued command");
        assert!(
            command.args.iter().any(|arg| arg == verb),
            "{:?}",
            command.args
        );
        let args = command.args.clone();
        self.active = Some(command);
        args
    }
    fn no_command(&mut self) {
        self.collect();
        assert!(self.state.next_command().is_none());
    }
    fn finish(&mut self, ok: bool) {
        let committed = &mut self.committed;
        self.state.completed(
            self.active
                .take()
                .expect("running command")
                .complete(CommandResult {
                    ok,
                    outcome: if ok { "delivered" } else { "exit-failed" },
                    stdout: b"OK\n".to_vec(),
                }),
            self.now,
            &mut |ledger| {
                committed.push(ledger.clone());
                Ok(())
            },
        );
    }
    fn status(&mut self, verb: &str, ok: bool) {
        self.next(verb);
        self.finish(ok);
    }
    fn tick(&mut self, advance: f64) {
        self.now += advance;
        let committed = &mut self.committed;
        self.state.tick(self.now, &matching, &mut |ledger| {
            committed.push(ledger.clone());
            Ok(())
        });
    }
    fn can_stop(&self) -> bool {
        self.state.should_stop()
    }
    fn close_presentation(&mut self) {
        let committed = &mut self.committed;
        self.state.closed(
            "presentation",
            Some(Protocol::Presentation),
            self.now,
            &matching,
            &mut |ledger| {
                committed.push(ledger.clone());
                Ok(())
            },
        );
    }
    fn shutdown(&mut self) {
        let committed = &mut self.committed;
        self.state.shutdown(self.now, &mut |ledger| {
            committed.push(ledger.clone());
            Ok(())
        });
    }
}

#[test]
fn idle_startup_and_periodic_maintenance_do_not_exit_without_an_owner_lifetime() {
    let mut h = Harness::new();
    h.no_command();
    assert!(!h.can_stop());
    h.tick(30_000.0);
    h.no_command();
    assert!(!h.can_stop());
    assert!(h.state.lifecycle.is_quiescent());
}

#[test]
fn lifecycle_ack_follows_durable_commit_and_publication_does_not_delay_it() {
    let mut h = Harness::new();
    h.fail_persistence = true;
    assert!(h.message(&lifecycle("snapshot"), "lifecycle").is_none());
    assert!(h.state.lifecycle.ledger()["owners"]
        .as_array()
        .unwrap()
        .is_empty());
    h.no_command();
    h.fail_persistence = false;
    let ack = h.accepted(&lifecycle("snapshot"), "lifecycle");
    assert_eq!(ack["acceptedGeneration"], 1);
    assert_eq!(
        h.committed.last().unwrap()["owners"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(h.state.lifecycle.ledger()["applied"]["state"].is_null());
    h.next("set-status");
    let mut update = lifecycle("snapshot");
    update["revision"] = json!(1);
    update["ownerGeneration"] = json!(1);
    assert_eq!(h.accepted(&update, "lifecycle")["acceptedRevision"], 1);
    h.no_command();
    h.finish(true);
    assert_eq!(h.state.lifecycle.ledger()["applied"]["state"], "idle");
}

#[test]
fn status_completion_records_the_attempted_state_before_publishing_new_input() {
    let mut h = Harness::new();
    h.accepted(&lifecycle("snapshot"), "lifecycle");
    let idle = h.next("set-status");
    let mut thinking = lifecycle("snapshot");
    thinking["ownerGeneration"] = json!(1);
    thinking["revision"] = json!(1);
    thinking["state"] = json!("thinking");
    thinking["lastEventAt"] = json!(NOW);
    h.accepted(&thinking, "lifecycle");
    h.no_command();
    assert!(idle.iter().any(|arg| arg == "Idle"));
    h.finish(true);
    assert_eq!(h.state.lifecycle.ledger()["applied"]["state"], "idle");
    assert_eq!(h.state.lifecycle.ledger()["desired"]["state"], "thinking");
    let thinking = h.next("set-status");
    assert!(thinking.iter().any(|arg| arg == "Thinking"));
    h.finish(true);
    h.no_command();
    assert_eq!(h.state.lifecycle.ledger()["applied"]["state"], "thinking");
}

#[test]
fn lifecycle_goodbye_exits_only_after_grace_and_final_clear() {
    let mut h = Harness::new();
    h.accepted(&lifecycle("snapshot"), "lifecycle");
    h.status("set-status", true);
    assert!(!h.can_stop());
    h.accepted(&lifecycle("goodbye"), "lifecycle");
    h.no_command();
    assert!(!h.can_stop());
    h.tick(5_000.0);
    h.collect();
    assert!(!h.can_stop());
    h.next("clear-status");
    assert!(!h.can_stop());
    h.finish(true);
    assert!(h.state.lifecycle.is_quiescent());
    assert!(h.can_stop());
}

#[test]
fn lifecycle_final_clear_keeps_grace_and_three_attempt_deadlines() {
    let mut h = Harness::new();
    h.accepted(&lifecycle("snapshot"), "lifecycle");
    h.status("set-status", true);
    h.accepted(&lifecycle("goodbye"), "lifecycle");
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
fn shutdown_commits_the_running_status_result_and_rejects_new_input() {
    let mut h = Harness::new();
    h.accepted(&lifecycle("snapshot"), "lifecycle");
    h.next("set-status");
    h.shutdown();
    // The runtime joins the active process and delivers its completion after shutdown.
    h.finish(true);
    assert_eq!(h.state.lifecycle.ledger()["applied"]["state"], "idle");
    assert_eq!(h.committed.last().unwrap()["applied"]["state"], "idle");
    assert!(h.message(&lifecycle("snapshot"), "new").is_none());
    h.no_command();
    assert!(!h.can_stop());
}

#[test]
fn shutdown_settles_queued_status_without_recording_an_unexecuted_write() {
    let mut h = Harness::new();
    h.accepted(&lifecycle("snapshot"), "lifecycle");
    h.collect();
    assert!(h.state.has_queued_commands());
    assert!(h.state.lifecycle.publication_in_flight());
    h.shutdown();
    assert!(!h.state.has_queued_commands());
    assert!(!h.state.lifecycle.publication_in_flight());
    assert!(h.state.lifecycle.ledger()["applied"]["state"].is_null());
    assert_eq!(h.state.lifecycle.diagnostics()["deliveryOutcome"], "failed");
    h.no_command();
}

#[test]
fn producer_input_is_acknowledged_and_published_without_ledger_writes() {
    let mut h = Harness::new();
    h.fail_persistence = true;
    let ack = h.accepted(&presentation("snapshot", false), "presentation");
    assert_eq!(ack["acceptedGeneration"], 1);
    h.state.acknowledged("presentation");
    assert_eq!(
        h.state.presentation.blocks()[0]["statuses"][0]["value"],
        "Passed"
    );
    assert!(h.committed.is_empty());
    assert!(!h.can_stop());
    let command = h.next("set-status");
    assert_eq!(command[4], "Passed");
    assert!(command[3].starts_with("pi-junction-producer-v1-"));
    assert!(h.committed.is_empty());
    h.finish(false);
    assert!(h.committed.is_empty());
    assert_eq!(h.state.next_deadline(), NOW + 500.0);
}

#[test]
fn producer_goodbye_waits_for_ack_before_idle_exit() {
    let mut h = Harness::new();
    h.accepted(&presentation("snapshot", true), "presentation");
    h.state.acknowledged("presentation");
    assert!(!h.can_stop());
    h.accepted(&presentation("goodbye", true), "presentation");
    h.no_command();
    assert!(h.state.presentation.is_quiescent());
    assert!(!h.can_stop());
    h.state.acknowledged("presentation");
    assert!(h.can_stop());
}

#[test]
fn producer_owner_keeps_coordinator_alive_after_lifecycle_clear() {
    for empty in [false, true] {
        let mut h = Harness::new();
        h.accepted(&presentation("snapshot", empty), "presentation");
        h.state.acknowledged("presentation");
        h.accepted(&lifecycle("snapshot"), "lifecycle");
        h.status("set-status", true);
        if !empty {
            h.status("set-status", true);
        }
        h.accepted(&lifecycle("goodbye"), "lifecycle");
        h.tick(5_000.0);
        h.status("clear-status", true);
        assert!(h.state.lifecycle.is_quiescent());
        assert!(!h.can_stop());
        h.accepted(&presentation("goodbye", empty), "presentation");
        h.state.acknowledged("presentation");
        if !empty {
            h.status("clear-status", true);
        }
        h.no_command();
        assert!(h.can_stop());
    }
}

#[test]
fn producer_disconnect_retires_at_grace_and_clears_output() {
    let mut h = Harness::new();
    h.accepted(&presentation("snapshot", false), "presentation");
    h.status("set-status", true);
    h.close_presentation();
    h.tick(4_999.0);
    assert!(!h.can_stop());
    h.tick(1.0);
    assert!(h.state.presentation.is_quiescent());
    h.status("clear-status", true);
    h.no_command();
    assert!(h.can_stop());
    assert!(h.committed.is_empty());
}

#[test]
fn failed_producer_clear_does_not_prevent_ownerless_bounded_cleanup() {
    let mut h = Harness::new();
    h.accepted(&presentation("snapshot", false), "presentation");
    h.state.acknowledged("presentation");
    let key = h.next("set-status")[3].clone();
    h.finish(true);
    h.accepted(&presentation("goodbye", true), "presentation");
    assert!(!h.can_stop());
    h.state.acknowledged("presentation");
    h.next("clear-status");
    assert!(!h.can_stop());
    h.finish(false);
    assert!(h.can_stop());
    assert_eq!(h.state.cleanup_commands()[0][3], key);
    assert!(h.committed.is_empty());
}

#[test]
fn connected_producer_expiry_releases_the_coordinator() {
    let mut h = Harness::new();
    h.accepted(&presentation("snapshot", false), "presentation");
    h.state.acknowledged("presentation");
    h.status("set-status", true);
    h.tick(30_000.0);
    assert!(!h.can_stop());
    h.tick(30_000.0);
    h.status("clear-status", true);
    h.no_command();
    assert!(h.can_stop());
    assert!(h.state.lifecycle.ledger()["owners"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(h.state.lifecycle.ledger()["applied"]["state"].is_null());
}

#[test]
fn shutdown_retires_unattempted_producer_state_and_pending_ack_without_output() {
    let mut h = Harness::new();
    h.accepted(&presentation("snapshot", false), "presentation");
    h.shutdown();
    assert!(h.state.presentation.is_quiescent());
    assert_eq!(h.state.presentation.blocks(), json!([]));
    assert!(h.message(&presentation("snapshot", false), "new").is_none());
    h.close_presentation();
    h.no_command();
    assert!(h.committed.is_empty());
    assert!(!h.can_stop());
}

#[test]
fn lifecycle_completion_keeps_process_success_semantics_without_producer_ok_stdout() {
    let mut h = Harness::new();
    h.accepted(&lifecycle("snapshot"), "lifecycle");
    h.next("set-status");
    let completion = h.active.take().unwrap().complete(CommandResult {
        ok: true,
        outcome: "delivered",
        stdout: Vec::new(),
    });
    h.state.completed(completion, h.now, &mut |_| Ok(()));
    assert_eq!(h.state.lifecycle.ledger()["applied"]["state"], "idle");
    h.no_command();
}

#[test]
fn producer_retry_deadline_survives_unchanged_updates_without_lifecycle_writes() {
    let mut h = Harness::new();
    let mut message = presentation("snapshot", false);
    h.accepted(&message, "presentation");
    h.status("set-status", false);
    assert_eq!(h.state.next_deadline(), NOW + 500.0);
    for revision in 1..4 {
        h.tick(100.0);
        message["sourceGeneration"] = json!(1);
        message["revision"] = json!(revision);
        h.accepted(&message, "presentation");
        h.state.acknowledged("presentation");
        h.no_command();
        assert_eq!(h.state.next_deadline(), NOW + 500.0);
    }
    h.tick(200.0);
    h.status("set-status", true);
    h.no_command();
    assert!(h.committed.is_empty());
}

#[test]
fn lifecycle_and_producer_work_alternate_and_completions_stay_with_their_owner() {
    let mut h = Harness::new();
    let mut producer = presentation("snapshot", false);
    producer["snapshots"][0]["statuses"]
        .as_array_mut()
        .unwrap()
        .push(json!({"key":"second","value":"Second"}));
    h.accepted(&producer, "presentation");
    h.accepted(&lifecycle("snapshot"), "lifecycle");
    let lifecycle_command = h.next("set-status");
    assert_eq!(lifecycle_command[3], "pi-junction");
    h.finish(true);
    let mut update = lifecycle("snapshot");
    update["ownerGeneration"] = json!(1);
    update["revision"] = json!(1);
    update["state"] = json!("thinking");
    update["lastEventAt"] = json!(NOW);
    h.accepted(&update, "lifecycle");
    let producer_command = h.next("set-status");
    assert!(producer_command[3].starts_with("pi-junction-producer-v1-"));
    let committed = h.committed.len();
    h.finish(true);
    assert_eq!(h.committed.len(), committed);
    assert_eq!(h.state.lifecycle.ledger()["applied"]["state"], "idle");
    assert_eq!(h.next("set-status")[3], "pi-junction");
    h.finish(true);
    assert_eq!(h.state.lifecycle.ledger()["applied"]["state"], "thinking");
    assert_ne!(h.next("set-status")[3], producer_command[3]);
    h.finish(true);
    h.no_command();
}

#[test]
fn source_replacement_and_goodbye_clear_old_keys_without_changing_other_sources() {
    let mut h = Harness::new();
    let mut first = presentation("snapshot", false);
    let mut second = first.clone();
    second["sessionId"] = json!("session-b");
    second["connectionId"] = json!("second-connection");
    assert_eq!(h.accepted(&first, "presentation")["acceptedGeneration"], 1);
    assert_eq!(h.accepted(&second, "second")["acceptedGeneration"], 2);
    let keys = [h.next("set-status")[3].clone(), {
        h.finish(true);
        h.next("set-status")[3].clone()
    }];
    h.finish(true);
    first["connectionId"] = json!("replacement");
    first["snapshots"][0]["statuses"][0]["key"] = json!("new-item");
    assert_eq!(h.accepted(&first, "replacement")["acceptedGeneration"], 3);
    let mut cleared = String::new();
    let mut added = String::new();
    for _ in 0..2 {
        h.collect();
        let command = h.state.next_command().unwrap();
        if command.args[2] == "clear-status" {
            cleared = command.args[3].clone();
        } else {
            added = command.args[3].clone();
        }
        h.active = Some(command);
        h.finish(true);
    }
    assert!(keys.contains(&cleared));
    assert!(!keys.contains(&added));
    h.no_command();
    let mut goodbye = presentation("goodbye", true);
    goodbye["connectionId"] = json!("replacement");
    goodbye["sourceGeneration"] = json!(3);
    h.accepted(&goodbye, "replacement");
    assert_eq!(h.next("clear-status")[3], added);
    h.finish(true);
    h.no_command();
    assert_eq!(h.state.presentation.diagnostics()["sourceCount"], 1);
}

#[test]
fn dead_and_reused_producer_processes_clear_output_on_existing_maintenance_events() {
    for probe_result in [Probe::Missing, Probe::Reused] {
        let mut h = Harness::new();
        h.accepted(&presentation("snapshot", false), "presentation");
        h.state.acknowledged("presentation");
        let key = h.next("set-status")[3].clone();
        h.finish(true);
        h.now += 30_000.0;
        h.state.tick(h.now, &|_, _| probe_result, &mut |_| Ok(()));
        assert!(h.state.presentation.is_quiescent());
        assert_eq!(h.next("clear-status")[3], key);
        assert!(!h.can_stop());
        h.finish(true);
        assert!(h.can_stop());
        assert!(h.committed.is_empty());
    }
}

#[test]
fn notifications_lifecycle_and_status_each_dispatch_within_three_completions() {
    let mut h = Harness::new();
    let mut producer = presentation("snapshot", false);
    producer["snapshots"][0]["statuses"]
        .as_array_mut()
        .unwrap()
        .push(json!({"key":"second","value":"Second"}));
    h.accepted(&producer, "presentation");
    let mut request = producer.clone();
    request.as_object_mut().unwrap().remove("snapshots");
    request["kind"] = json!("notify");
    request["sourceGeneration"] = json!(1);
    for revision in 1..=3 {
        request["revision"] = json!(revision);
        request["notification"] = json!({"producer":"p","title":format!("Notice {revision}")});
        h.accepted(&request, "presentation");
    }
    h.accepted(&lifecycle("snapshot"), "lifecycle");
    assert_eq!(h.next("rpc")[3], "notification.create");
    h.finish(false);
    assert_eq!(h.next("set-status")[3], "pi-junction");
    h.finish(true);
    assert!(h.next("set-status")[3].starts_with("pi-junction-producer-v1-"));
    h.finish(true);
    // Failed notice 1 is consumed; FIFO progresses to 2, not a retry.
    let next = h.next("rpc");
    assert_eq!(
        serde_json::from_str::<Value>(&next[4]).unwrap()["title"],
        "Notice 2"
    );
    h.finish(false);
}

#[test]
fn shutdown_tracks_active_producer_set_and_does_not_consume_queued_lifecycle_completion() {
    let mut h = Harness::new();
    h.accepted(&presentation("snapshot", false), "presentation");
    let key = h.next("set-status")[3].clone();
    h.accepted(&lifecycle("snapshot"), "lifecycle");
    h.collect();
    assert!(h.state.lifecycle.publication_in_flight());
    h.shutdown();
    assert!(!h.state.lifecycle.publication_in_flight());
    assert_eq!(h.state.lifecycle.diagnostics()["deliveryOutcome"], "failed");
    assert_eq!(h.state.cleanup_commands()[0][3], key);
    h.finish(true);
    assert_eq!(h.state.cleanup_commands()[0][3], key);
    assert!(h.state.lifecycle.ledger()["applied"]["state"].is_null());
    h.no_command();
}
