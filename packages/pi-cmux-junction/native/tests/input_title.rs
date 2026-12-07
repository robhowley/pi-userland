//! Private lifecycle titles affect only the existing in-memory publisher.
use junction_coordinator::{
    commands::status_args,
    lifecycle::{LifecycleCore, RECONNECT_GRACE_MS},
    lifecycle_protocol::decode_message,
    process::Probe,
};
use serde_json::{json, Value};

const NOW: f64 = 1_700_000_001_000.0;

fn target() -> Value {
    json!({"socketPath":"/tmp/cmux fixture.sock", "workspaceId":"workspace-fixture"})
}
fn waiting(title: Option<&str>) -> Value {
    let fixtures: Value = serde_json::from_str(include_str!(
        "../../extensions/cmux-junction/wire-fixtures/v1.json"
    ))
    .unwrap();
    let mut message = fixtures["valid"][0]["message"].clone();
    message["workspaceId"] = target()["workspaceId"].clone();
    message["state"] = json!("awaiting-input");
    message["lastEventAt"] = json!(NOW);
    if let Some(title) = title {
        message["inputTitle"] = json!(title);
    }
    message
}
fn matching(_: i32, _: f64) -> Probe {
    Probe::Match
}
fn store(_: &Value) -> Result<(), String> {
    Ok(())
}
fn accept(core: &mut LifecycleCore, message: &Value, socket: &str) {
    assert_eq!(
        core.accept_snapshot(message, socket, NOW, &matching, &mut store)
            .unwrap()["ok"],
        true
    );
}
fn publish(core: &mut LifecycleCore) -> Value {
    let attempted = core.next_publication(NOW, &mut store).unwrap().unwrap();
    core.complete_publication(&json!({"ok":true}), NOW, &mut store)
        .unwrap();
    attempted
}
fn goodbye(message: &Value) -> Value {
    let mut message = message.clone();
    message.as_object_mut().unwrap().retain(|key, _| {
        ![
            "state",
            "toolName",
            "transitionAt",
            "lastEventAt",
            "compactionAt",
            "inputTitle",
        ]
        .contains(&key.as_str())
    });
    message["kind"] = json!("goodbye");
    message["ownerGeneration"] = json!(1);
    message["revision"] = json!(10);
    message
}

#[test]
fn optional_title_wire_contract_is_bounded_and_only_for_waiting() {
    assert!(decode_message(&waiting(None), &target()).is_ok());
    for title in ["Initialize wiki sharing?".to_owned(), "🙂".repeat(40)] {
        assert!(decode_message(&waiting(Some(&title)), &target()).is_ok());
    }
    for title in [
        "".to_owned(),
        " \t ".to_owned(),
        "🙂".repeat(41),
        "x".repeat(161),
        "line\nline".to_owned(),
        "line\rline".to_owned(),
        "escape\u{1b}[0m".to_owned(),
        "delete\u{7f}".to_owned(),
        "control\u{85}".to_owned(),
        "separator\u{2028}".to_owned(),
        "separator\u{2029}".to_owned(),
    ] {
        assert_eq!(
            decode_message(&waiting(Some(&title)), &target()).unwrap_err(),
            "snapshot"
        );
    }
    for title in [Value::Null, json!(1), json!([])] {
        let mut message = waiting(None);
        message["inputTitle"] = title;
        assert_eq!(decode_message(&message, &target()).unwrap_err(), "snapshot");
    }
    let mut message = waiting(Some("Question?"));
    for state in [
        "idle",
        "thinking",
        "tool-running",
        "compacting",
        "error",
        "unknown",
    ] {
        message["state"] = json!(state);
        assert_eq!(decode_message(&message, &target()).unwrap_err(), "snapshot");
    }
    let mut message = goodbye(&waiting(None));
    message["inputTitle"] = json!("Question?");
    assert_eq!(decode_message(&message, &target()).unwrap_err(), "fields");
}

#[test]
fn exact_rendered_write_never_enters_ledger_or_diagnostics() {
    let mut core = LifecycleCore::new(target(), None, NOW);
    let mut persisted = Vec::new();
    let mut persist = |ledger: &Value| {
        persisted.push(ledger.clone());
        Ok(())
    };
    core.accept_snapshot(
        &waiting(Some("Initialize wiki sharing?")),
        "a",
        NOW,
        &matching,
        &mut persist,
    )
    .unwrap();
    let attempt = core.next_publication(NOW, &mut persist).unwrap().unwrap();
    assert_eq!(
        status_args(&target(), &attempt),
        vec![
            "--socket",
            "/tmp/cmux fixture.sock",
            "set-status",
            "pi-junction",
            "Needs input: Initialize wiki sharing?",
            "--workspace",
            "workspace-fixture",
            "--icon",
            "bell.fill",
            "--color",
            "#FF9F0A",
            "--priority",
            "100"
        ]
    );
    core.complete_publication(&json!({"ok":true}), NOW, &mut persist)
        .unwrap();
    assert!(core.next_publication(NOW, &mut persist).unwrap().is_none());
    for ledger in persisted.iter().chain(std::iter::once(&core.ledger())) {
        assert!(!ledger.to_string().contains("Initialize wiki sharing?"));
        assert!(!ledger.to_string().contains("inputTitle"));
        assert_eq!(ledger["desired"]["label"], "Needs input");
    }
    assert!(!core
        .diagnostics()
        .to_string()
        .contains("Initialize wiki sharing?"));
    assert_eq!(core.ledger()["applied"]["label"], "Needs input");
}

#[test]
fn title_only_updates_publish_without_changing_status_transition() {
    let mut core = LifecycleCore::new(target(), None, NOW);
    let mut message = waiting(Some("First?"));
    accept(&mut core, &message, "a");
    assert_eq!(publish(&mut core)["label"], "Needs input: First?");
    let desired = core.ledger()["desired"].clone();
    for (revision, title, expected) in [
        (1, Some("Second?"), Some("Needs input: Second?")),
        (2, Some("Second?"), None),
        (3, None, Some("Needs input")),
    ] {
        message["revision"] = json!(revision);
        message.as_object_mut().unwrap().remove("inputTitle");
        if let Some(title) = title {
            message["inputTitle"] = json!(title);
        }
        accept(&mut core, &message, "a");
        assert_eq!(core.ledger()["desired"], desired);
        if let Some(expected) = expected {
            assert_eq!(publish(&mut core)["label"], expected);
        } else {
            assert!(core.next_publication(NOW, &mut store).unwrap().is_none());
        }
    }
}

#[test]
fn in_flight_attempt_keeps_its_title_and_follows_newer_title_after_success_or_failure() {
    for success in [true, false] {
        let mut core = LifecycleCore::new(target(), None, NOW);
        let mut message = waiting(Some("First?"));
        accept(&mut core, &message, "a");
        let first = core.next_publication(NOW, &mut store).unwrap().unwrap();
        message["revision"] = json!(1);
        message["inputTitle"] = json!("Second?");
        accept(&mut core, &message, "a");
        assert_eq!(first["label"], "Needs input: First?");
        assert!(core.next_publication(NOW, &mut store).unwrap().is_none());
        core.complete_publication(&json!({"ok":success}), NOW, &mut store)
            .unwrap();
        assert_eq!(publish(&mut core)["label"], "Needs input: Second?");
        assert!(core.next_publication(NOW, &mut store).unwrap().is_none());
    }
}

#[test]
fn rich_applied_persistence_failure_does_not_repeat_the_child() {
    let mut core = LifecycleCore::new(target(), None, NOW);
    accept(&mut core, &waiting(Some("Question?")), "a");
    core.next_publication(NOW, &mut store).unwrap().unwrap();
    assert!(core
        .complete_publication(&json!({"ok":true}), NOW, &mut |_| Err("disk".into()))
        .is_err());
    assert!(core.next_publication(NOW, &mut store).unwrap().is_none());
    core.request_reconcile();
    assert!(core.next_publication(NOW, &mut store).unwrap().is_none());
    assert_eq!(core.ledger()["applied"]["label"], "Needs input");
}

#[test]
fn sibling_waiters_are_generic_and_closing_one_reveals_the_remaining_title() {
    for sibling_title in [None, Some("Sibling?")] {
        let mut core = LifecycleCore::new(target(), None, NOW);
        accept(&mut core, &waiting(Some("First?")), "a");
        assert_eq!(publish(&mut core)["label"], "Needs input: First?");
        let mut sibling = waiting(sibling_title);
        sibling["surfaceId"] = json!("surface-b");
        accept(&mut core, &sibling, "b");
        assert_eq!(publish(&mut core)["label"], "Needs input");
        core.connection_closed("b", NOW, &matching, &mut store)
            .unwrap();
        assert_eq!(publish(&mut core)["label"], "Needs input: First?");
    }
}

#[test]
fn winning_state_and_current_snapshot_fence_title() {
    let mut core = LifecycleCore::new(target(), None, NOW);
    let mut message = waiting(Some("Question?"));
    // Future event metadata cannot contribute a title or the awaiting state.
    message["transitionAt"] = json!(NOW + 5001.0);
    accept(&mut core, &message, "a");
    assert_eq!(publish(&mut core)["label"], "Unknown");
    message["transitionAt"] = json!(NOW);
    message["revision"] = json!(1);
    accept(&mut core, &message, "a");
    assert_eq!(publish(&mut core)["label"], "Needs input: Question?");
    let mut sibling = waiting(None);
    sibling["surfaceId"] = json!("surface-b");
    sibling["state"] = json!("error");
    accept(&mut core, &sibling, "b");
    assert_eq!(publish(&mut core)["label"], "Error");
    core.goodbye(&goodbye(&sibling), "b", NOW, &mut store)
        .unwrap();
    assert_eq!(publish(&mut core)["label"], "Needs input: Question?");
}

#[test]
fn replacement_rejected_revisions_and_late_eof_cannot_reuse_old_titles() {
    let mut core = LifecycleCore::new(target(), None, NOW);
    let mut message = waiting(Some("Old?"));
    accept(&mut core, &message, "old");
    publish(&mut core);
    message["revision"] = json!(1);
    message["inputTitle"] = json!("Reconnected?");
    accept(&mut core, &message, "new");
    core.connection_closed("old", NOW, &matching, &mut store)
        .unwrap();
    assert_eq!(publish(&mut core)["label"], "Needs input: Reconnected?");
    message["inputTitle"] = json!("Rejected?");
    assert_eq!(
        core.accept_snapshot(&message, "new", NOW, &matching, &mut store)
            .unwrap()["reason"],
        "revision"
    );
    assert!(core.next_publication(NOW, &mut store).unwrap().is_none());
    message["connectionId"] = json!("replacement");
    message["revision"] = json!(0);
    message.as_object_mut().unwrap().remove("inputTitle");
    accept(&mut core, &message, "replacement");
    assert_eq!(core.ledger()["owners"][0]["ownerGeneration"], 2);
    assert_eq!(publish(&mut core)["label"], "Needs input");
}

#[test]
fn eof_detaches_title_even_when_closure_persistence_fails() {
    let mut core = LifecycleCore::new(target(), None, NOW);
    accept(&mut core, &waiting(Some("Question?")), "a");
    publish(&mut core);
    assert!(core
        .connection_closed("a", NOW, &matching, &mut |_| Err("disk".into()))
        .is_err());
    assert_eq!(publish(&mut core)["label"], "Needs input");
    core.maintain(NOW, &matching, &mut store).unwrap();
    assert_eq!(publish(&mut core)["label"], "Unknown");
}

#[test]
fn uncommitted_snapshot_cannot_replace_title_and_liveness_loss_drops_it() {
    let mut core = LifecycleCore::new(target(), None, NOW);
    let mut message = waiting(Some("Accepted?"));
    accept(&mut core, &message, "a");
    publish(&mut core);
    message["revision"] = json!(1);
    message["inputTitle"] = json!("Uncommitted?");
    assert!(core
        .accept_snapshot(&message, "a", NOW, &matching, &mut |_| Err("disk".into()))
        .is_err());
    core.request_reconcile();
    assert!(core.next_publication(NOW, &mut store).unwrap().is_none());
    assert_eq!(core.ledger()["owners"][0]["acceptedRevision"], 0);
    core.maintain(NOW, &|_, _| Probe::Unverifiable, &mut store)
        .unwrap();
    assert_eq!(publish(&mut core)["label"], "Unknown");
    core.maintain(NOW, &matching, &mut store).unwrap();
    assert_eq!(publish(&mut core)["label"], "Needs input");
    accept(&mut core, &message, "a");
    assert_eq!(publish(&mut core)["label"], "Needs input: Uncommitted?");
}

#[test]
fn settled_non_waiting_restore_does_not_republish() {
    for state in [
        "idle",
        "thinking",
        "tool-running",
        "unknown",
        "error",
        "compacting",
    ] {
        let mut core = LifecycleCore::new(target(), None, NOW);
        let mut message = waiting(None);
        message["state"] = json!(state);
        if state == "tool-running" {
            message["toolName"] = json!("bash");
        }
        if state == "compacting" {
            message["compactionAt"] = json!(NOW);
        }
        accept(&mut core, &message, "a");
        assert_eq!(publish(&mut core)["state"], state);
        let ledger = core.ledger();
        assert_eq!(ledger["desired"], ledger["applied"]);
        let mut restored = LifecycleCore::new(target(), Some(ledger), NOW);
        assert!(
            restored
                .next_publication(NOW, &mut store)
                .unwrap()
                .is_none(),
            "{state}"
        );
        restored.request_reconcile();
        assert!(
            restored
                .next_publication(NOW, &mut store)
                .unwrap()
                .is_none(),
            "{state}"
        );
    }
}

#[test]
fn cold_restore_reconciles_in_flight_rich_write_after_desired_returns_to_idle() {
    let mut core = LifecycleCore::new(target(), None, NOW);
    let mut message = waiting(None);
    message["state"] = json!("idle");
    accept(&mut core, &message, "a");
    publish(&mut core);
    message["state"] = json!("awaiting-input");
    message["inputTitle"] = json!("Question?");
    message["revision"] = json!(1);
    accept(&mut core, &message, "a");
    assert_eq!(
        core.next_publication(NOW, &mut store).unwrap().unwrap()["label"],
        "Needs input: Question?"
    );
    message["state"] = json!("idle");
    message.as_object_mut().unwrap().remove("inputTitle");
    message["revision"] = json!(2);
    accept(&mut core, &message, "a");
    let ledger = core.ledger();
    assert_eq!(ledger["desired"]["label"], "Idle");
    assert_eq!(ledger["applied"]["label"], "Idle");
    assert!(
        ledger["desired"]["revision"].as_f64().unwrap()
            > ledger["applied"]["revision"].as_f64().unwrap()
    );
    assert!(!ledger.to_string().contains("Question?"));
    // The rich child may have written its title before the coordinator crashed.
    let mut restored = LifecycleCore::new(target(), Some(ledger), NOW);
    assert_eq!(publish(&mut restored)["label"], "Idle");
    assert!(restored
        .next_publication(NOW, &mut store)
        .unwrap()
        .is_none());
}

#[test]
fn cold_restore_reconciles_even_when_generic_desired_and_applied_match() {
    let mut core = LifecycleCore::new(target(), None, NOW);
    let mut message = waiting(Some("Question?"));
    accept(&mut core, &message, "a");
    publish(&mut core);
    let ledger = core.ledger();
    assert_eq!(ledger["desired"], ledger["applied"]);
    let mut restored = LifecycleCore::new(target(), Some(ledger), NOW);
    assert_eq!(publish(&mut restored)["label"], "Needs input");
    assert!(restored
        .next_publication(NOW, &mut store)
        .unwrap()
        .is_none());
    message["revision"] = json!(1);
    accept(&mut restored, &message, "b");
    assert_eq!(publish(&mut restored)["label"], "Needs input: Question?");
}

#[test]
fn failed_downgrade_keeps_the_existing_bounded_final_clear_retries() {
    let mut core = LifecycleCore::new(target(), None, NOW);
    let message = waiting(Some("Question?"));
    accept(&mut core, &message, "a");
    publish(&mut core);
    core.goodbye(&goodbye(&message), "a", NOW, &mut store)
        .unwrap();
    assert_eq!(publish_failure(&mut core, NOW)["label"], "Needs input");
    let first = NOW + RECONNECT_GRACE_MS;
    for time in [first, first + 500.0, first + 1500.0] {
        assert!(publish_failure(&mut core, time)["state"].is_null());
    }
    assert!(core.next_deadline().is_none());
    assert!(core.take_final_clear_event());
    assert!(core.is_quiescent());
}

fn publish_failure(core: &mut LifecycleCore, now: f64) -> Value {
    let attempted = core.next_publication(now, &mut store).unwrap().unwrap();
    core.complete_publication(
        &json!({"ok":false,"outcome":"exit-failed"}),
        now,
        &mut store,
    )
    .unwrap();
    attempted
}

#[test]
fn grace_downgrade_success_or_failure_never_blocks_final_clear() {
    for success in [true, false] {
        for completion_at in [NOW, NOW + RECONNECT_GRACE_MS] {
            let mut core = LifecycleCore::new(target(), None, NOW);
            let message = waiting(Some("Question?"));
            accept(&mut core, &message, "a");
            publish(&mut core);
            core.goodbye(&goodbye(&message), "a", NOW, &mut store)
                .unwrap();
            let downgrade = core.next_publication(NOW, &mut store).unwrap().unwrap();
            assert_eq!(downgrade["label"], "Needs input");
            let before = core.ledger();
            // Even unavailable persistence cannot affect this render-only result.
            core.complete_publication(&json!({"ok":success}), completion_at, &mut |_| {
                panic!("downgrade must not persist applied state")
            })
            .unwrap();
            assert_eq!(core.ledger(), before);
            if completion_at == NOW {
                assert!(core.next_publication(NOW, &mut store).unwrap().is_none());
                assert_eq!(core.next_deadline(), Some(NOW + RECONNECT_GRACE_MS));
            }
            let clear = core
                .next_publication(NOW + RECONNECT_GRACE_MS, &mut store)
                .unwrap()
                .unwrap();
            assert!(clear["state"].is_null());
            assert_eq!(status_args(&target(), &clear)[2], "clear-status");
            core.complete_publication(&json!({"ok":true}), NOW + RECONNECT_GRACE_MS, &mut store)
                .unwrap();
            assert!(core.take_final_clear_event());
            assert!(core.is_quiescent());
        }
    }
}
