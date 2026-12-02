//! Ported behavioral cases from __tests__/coordinator.test.ts.
use junction_coordinator::lifecycle::{
    aggregate_owners, classify_owner, replay, LifecycleCore, RECONNECT_GRACE_MS,
};
use junction_coordinator::lifecycle_protocol::{
    create_ack, decode_line, decode_message, MAX_LIFECYCLE_FRAME_BYTES,
};
use junction_coordinator::process::Probe;
use serde_json::{json, Value};
use std::cell::Cell;

const NOW: f64 = 1_700_000_001_000.0;
fn fixtures() -> Value {
    serde_json::from_str(include_str!(
        "../../extensions/cmux-junction/wire-fixtures/v1.json"
    ))
    .unwrap()
}
fn target() -> Value {
    fixtures()["target"].clone()
}
fn snapshot() -> Value {
    fixtures()["valid"][0]["message"].clone()
}
fn goodbye() -> Value {
    let mut v = fixtures()["valid"][1]["message"].clone();
    v["ownerGeneration"] = json!(1);
    v
}
fn core() -> LifecycleCore {
    LifecycleCore::new(target(), None, NOW)
}
fn ok_store(_: &Value) -> Result<(), String> {
    Ok(())
}
fn match_probe(_: i32, _: f64) -> Probe {
    Probe::Match
}
fn drain(
    core: &mut LifecycleCore,
    now: f64,
    store: &mut dyn FnMut(&Value) -> Result<(), String>,
) -> Vec<Value> {
    let mut published = Vec::new();
    while let Ok(Some(attempt)) = core.next_publication(now, store) {
        published.push(json!({"state":attempt["state"],"label":attempt["label"]}));
        if core
            .complete_publication(&json!({"ok":true}), now, store)
            .is_err()
        {
            break;
        }
    }
    published
}

#[test]
fn every_existing_wire_fixture_has_the_same_acceptance_and_ack() {
    let f = fixtures();
    for fixture in f["valid"].as_array().unwrap() {
        assert!(
            decode_message(&fixture["message"], &f["target"]).is_ok(),
            "{}",
            fixture["name"]
        );
    }
    for fixture in f["invalid"].as_array().unwrap() {
        assert!(
            decode_message(&fixture["message"], &f["target"]).is_err(),
            "{}",
            fixture["name"]
        );
    }
    for fixture in f["validAcks"].as_array().unwrap() {
        let input = f["valid"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["name"] == fixture["messageName"])
            .unwrap();
        let expected = &fixture["message"];
        assert_eq!(
            create_ack(
                &input["message"],
                &expected["acceptedGeneration"],
                &expected["acceptedRevision"]
            ),
            *expected
        );
    }
}

#[test]
fn frame_limits_controls_and_utf16_identity_length_match() {
    let mut message = snapshot();
    message["surfaceId"] = json!("🙂".repeat(128));
    assert!(decode_message(&message, &target()).is_ok());
    message["surfaceId"] = json!("🙂".repeat(129));
    assert_eq!(decode_message(&message, &target()).unwrap_err(), "identity");
    assert_eq!(
        decode_line(&" ".repeat(MAX_LIFECYCLE_FRAME_BYTES + 1), &target()).unwrap_err(),
        "size"
    );
    assert_eq!(decode_line("{}\n", &target()).unwrap_err(), "control");
    assert_eq!(decode_line("[]", &target()).unwrap_err(), "type");
}

#[test]
fn rejects_incoherent_activity_and_preserves_exact_future_boundaries() {
    for (key, value) in [
        ("state", json!("thinking")),
        ("state", json!("compacting")),
        ("compactionAt", json!(NOW)),
    ] {
        let mut message = snapshot();
        message[key] = value;
        assert_eq!(decode_message(&message, &target()).unwrap_err(), "snapshot");
    }
    let mut c = core();
    let mut message = snapshot();
    message["transitionAt"] = json!(NOW + 5000.0);
    assert_eq!(
        c.accept_snapshot(&message, "a", NOW, &match_probe, &mut ok_store)
            .unwrap()["ok"],
        true
    );
    assert_eq!(c.ledger()["desired"]["state"], "idle");
    message["revision"] = json!(1);
    message["transitionAt"] = json!(NOW + 5001.0);
    c.accept_snapshot(&message, "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    assert_eq!(c.ledger()["desired"]["state"], "unknown");
}

#[test]
fn stable_reconnect_late_eof_and_old_socket_are_fenced() {
    let mut c = core();
    assert_eq!(
        c.accept_snapshot(&snapshot(), "old", NOW, &match_probe, &mut ok_store)
            .unwrap()["acceptedGeneration"],
        1
    );
    let mut message = snapshot();
    message["ownerGeneration"] = json!(1);
    message["revision"] = json!(1);
    c.accept_snapshot(&message, "new", NOW, &match_probe, &mut ok_store)
        .unwrap();
    assert_eq!(
        c.connection_closed("old", NOW, &match_probe, &mut ok_store)
            .unwrap(),
        json!({"ok":true,"changed":false})
    );
    assert_eq!(
        c.goodbye(&goodbye(), "old", NOW, &mut ok_store).unwrap()["reason"],
        "fence"
    );
    assert_eq!(
        c.connection_closed("new", NOW, &match_probe, &mut ok_store)
            .unwrap()["changed"],
        true
    );
    c.maintain(NOW + RECONNECT_GRACE_MS - 1.0, &match_probe, &mut ok_store)
        .unwrap();
    assert_eq!(c.ledger()["owners"].as_array().unwrap().len(), 1);
    c.maintain(NOW + RECONNECT_GRACE_MS, &match_probe, &mut ok_store)
        .unwrap();
    assert!(c.ledger()["owners"].as_array().unwrap().is_empty());
    message["revision"] = json!(2);
    assert_eq!(
        c.accept_snapshot(
            &message,
            "fresh",
            NOW + RECONNECT_GRACE_MS,
            &match_probe,
            &mut ok_store
        )
        .unwrap()["acceptedGeneration"],
        2
    );
    assert!(c.ledger()["owners"][0].get("socketToken").is_none());
}

#[test]
fn receipt_time_renews_without_changing_event_time_or_republishing() {
    let mut c = core();
    let mut message = snapshot();
    message["state"] = json!("thinking");
    message["lastEventAt"] = json!(NOW - 120001.0);
    message["transitionAt"] = json!(NOW - 120001.0);
    message["sentAt"] = json!(1);
    c.accept_snapshot(&message, "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    assert_eq!(drain(&mut c, NOW, &mut ok_store).len(), 1);
    message["ownerGeneration"] = json!(1);
    message["revision"] = json!(1);
    c.accept_snapshot(&message, "a", NOW + 10000.0, &match_probe, &mut ok_store)
        .unwrap();
    assert!(drain(&mut c, NOW + 10000.0, &mut ok_store).is_empty());
    assert_eq!(
        c.ledger()["owners"][0]["heartbeatAt"].as_f64(),
        Some(NOW + 10000.0)
    );
    assert_eq!(
        c.ledger()["owners"][0]["snapshot"]["lastEventAt"].as_f64(),
        Some(NOW - 120001.0)
    );
    c.maintain(NOW + 40001.0, &match_probe, &mut ok_store)
        .unwrap();
    assert_eq!(c.ledger()["desired"]["state"], "unknown");
}

#[test]
fn failed_desired_persistence_does_not_publish_or_consume_generation() {
    let mut c = core();
    assert!(c
        .accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut |_| Err(
            "disk".into()
        ))
        .is_err());
    assert_eq!(c.ledger()["nextGenerationBySurface"], json!({}));
    assert!(c.next_publication(NOW, &mut ok_store).unwrap().is_none());
    assert_eq!(
        c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
            .unwrap()["acceptedGeneration"],
        1
    );
}

#[test]
fn failed_applied_persistence_retries_without_republishing() {
    let mut c = core();
    c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    let attempted = c.next_publication(NOW, &mut ok_store).unwrap().unwrap();
    assert_eq!(attempted["state"], "idle");
    assert!(c
        .complete_publication(&json!({"ok":true}), NOW, &mut |_| Err("disk".into()))
        .is_err());
    assert!(c.ledger()["applied"]["state"].is_null());
    assert!(c.next_publication(NOW, &mut ok_store).unwrap().is_none());
    c.request_reconcile();
    assert!(c.next_publication(NOW, &mut ok_store).unwrap().is_none());
    assert_eq!(c.ledger()["applied"]["state"], "idle");
}

#[test]
fn in_flight_set_commits_before_later_clear_and_clear_waits_for_grace() {
    let mut c = core();
    c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    c.next_publication(NOW, &mut ok_store).unwrap().unwrap();
    c.goodbye(&goodbye(), "a", NOW, &mut ok_store).unwrap();
    c.complete_publication(&json!({"ok":true}), NOW, &mut ok_store)
        .unwrap();
    assert_eq!(c.ledger()["applied"]["state"], "idle");
    assert!(c.ledger()["desired"]["state"].is_null());
    assert!(c.next_publication(NOW, &mut ok_store).unwrap().is_none());
    assert_eq!(c.next_deadline(), Some(NOW + RECONNECT_GRACE_MS));
    assert_eq!(
        drain(&mut c, NOW + RECONNECT_GRACE_MS, &mut ok_store),
        vec![json!({"state":null,"label":null})]
    );
    assert!(c.take_final_clear_event());
    assert!(c.is_quiescent());
}

#[test]
fn failed_active_set_does_not_self_retry_and_final_clear_still_happens() {
    let mut c = core();
    c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    c.next_publication(NOW, &mut ok_store).unwrap().unwrap();
    c.complete_publication(
        &json!({"ok":false,"outcome":"timed-out"}),
        NOW,
        &mut ok_store,
    )
    .unwrap();
    assert!(c.next_deadline().is_none());
    assert!(c.next_publication(NOW, &mut ok_store).unwrap().is_none());
    c.goodbye(&goodbye(), "a", NOW, &mut ok_store).unwrap();
    assert!(!c.is_quiescent());
    c.next_publication(NOW, &mut ok_store).unwrap();
    assert_eq!(
        drain(&mut c, NOW + RECONNECT_GRACE_MS, &mut ok_store).len(),
        1
    );
    assert!(c.is_quiescent());
}

#[test]
fn failed_final_clear_retries_at_500_and_1500_ms_then_stops() {
    let mut c = core();
    c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    drain(&mut c, NOW, &mut ok_store);
    c.goodbye(&goodbye(), "a", NOW, &mut ok_store).unwrap();
    c.next_publication(NOW, &mut ok_store).unwrap();
    let first = NOW + RECONNECT_GRACE_MS;
    for time in [first, first + 500.0, first + 1500.0] {
        assert!(c.next_publication(time, &mut ok_store).unwrap().unwrap()["state"].is_null());
        c.complete_publication(
            &json!({"ok":false,"outcome":"exit-failed"}),
            time,
            &mut ok_store,
        )
        .unwrap();
    }
    assert!(c.next_deadline().is_none());
    assert!(c.is_quiescent());
    assert!(c.take_final_clear_event());
    c.request_reconcile();
    assert!(c
        .next_publication(first + 9999.0, &mut ok_store)
        .unwrap()
        .is_none());
}

#[test]
fn failed_close_is_retried_on_maintenance_and_preserves_other_surfaces() {
    let mut c = core();
    c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    drain(&mut c, NOW, &mut ok_store);
    assert!(c
        .connection_closed("a", NOW, &match_probe, &mut |_| Err("disk".into()))
        .is_err());
    assert_eq!(c.ledger()["owners"][0]["connected"], true);
    c.maintain(NOW, &match_probe, &mut ok_store).unwrap();
    assert_eq!(c.ledger()["owners"][0]["connected"], false);
    assert_eq!(
        c.connection_closed("a", NOW, &match_probe, &mut ok_store)
            .unwrap()["changed"],
        false
    );
}

#[test]
fn restored_owner_requires_new_revision_and_expires_without_replay() {
    let mut first = core();
    first
        .accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    drain(&mut first, NOW, &mut ok_store);
    let ledger = first.ledger();
    let mut c = LifecycleCore::new(target(), Some(ledger.clone()), NOW);
    assert_eq!(c.ledger()["owners"][0]["replayPending"], true);
    let mut message = snapshot();
    message["ownerGeneration"] = json!(1);
    assert_eq!(
        c.accept_snapshot(&message, "b", NOW, &match_probe, &mut ok_store)
            .unwrap()["reason"],
        "revision"
    );
    message["revision"] = json!(1);
    assert_eq!(
        c.accept_snapshot(&message, "b", NOW, &match_probe, &mut ok_store)
            .unwrap()["ok"],
        true
    );
    let mut c = LifecycleCore::new(target(), Some(ledger), NOW);
    c.maintain(NOW + RECONNECT_GRACE_MS, &match_probe, &mut ok_store)
        .unwrap();
    assert_eq!(
        drain(&mut c, NOW + RECONNECT_GRACE_MS, &mut ok_store),
        vec![json!({"state":null,"label":null})]
    );
}

#[test]
fn malformed_ledger_discards_every_owner_and_counter() {
    let mut c = core();
    c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    drain(&mut c, NOW, &mut ok_store);
    let original = c.ledger();
    for path in [
        "/desired/label",
        "/owners/0/sessionId",
        "/owners/0/snapshot/compactionAt",
        "/target/socketPath",
        "/updatedAt",
    ] {
        let mut ledger = original.clone();
        *ledger.pointer_mut(path).unwrap() = json!(false);
        let loaded = LifecycleCore::new(target(), Some(ledger), NOW + 1000.0).ledger();
        assert_eq!(loaded["owners"], json!([]), "{path}");
        assert_eq!(loaded["nextGenerationBySurface"], json!({}), "{path}");
    }
}

#[test]
fn liveness_exact_boundaries_and_pid_reuse() {
    let mut c = core();
    c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    let owner = c.ledger()["owners"][0].clone();
    assert_eq!(classify_owner(&owner, NOW + 30000.0, &match_probe), "live");
    assert_eq!(classify_owner(&owner, NOW + 30001.0, &match_probe), "stale");
    assert_eq!(
        classify_owner(&owner, NOW + 300000.0, &match_probe),
        "stale"
    );
    assert_eq!(classify_owner(&owner, NOW + 300001.0, &match_probe), "dead");
    assert_eq!(classify_owner(&owner, NOW, &|_, _| Probe::Reused), "dead");
    assert_eq!(
        classify_owner(&owner, NOW, &|_, _| Probe::Unverifiable),
        "stale"
    );
}

#[test]
fn aggregate_precedence_unknown_siblings_and_tool_name() {
    let mut c = core();
    c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    let base = c.ledger()["owners"][0].clone();
    let owner = |state: &str| {
        let mut o = base.clone();
        o["snapshot"]["state"] = json!(state);
        o["snapshot"]["lastEventAt"] = json!(NOW);
        if state == "tool-running" {
            o["snapshot"]["toolName"] = json!("bash");
        }
        if state == "compacting" {
            o["snapshot"]["compactionAt"] = json!(NOW);
        }
        o
    };
    assert_eq!(
        aggregate_owners(&[], NOW),
        json!({"state":null,"label":null})
    );
    assert_eq!(
        aggregate_owners(&[owner("tool-running")], NOW)["label"],
        "Tool running: bash"
    );
    assert_eq!(
        aggregate_owners(&[owner("tool-running"), owner("unknown")], NOW)["label"],
        "Tool running"
    );
    assert_eq!(
        aggregate_owners(
            &[owner("error"), owner("compacting"), owner("thinking")],
            NOW
        )["state"],
        "compacting"
    );
    assert_eq!(
        aggregate_owners(&[owner("idle"), owner("unknown")], NOW)["state"],
        "unknown"
    );
}

#[test]
fn dead_current_owner_rejection_durably_removes_owner_and_schedules_clear() {
    let mut c = core();
    c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    drain(&mut c, NOW, &mut ok_store);
    let mut message = snapshot();
    message["ownerGeneration"] = json!(1);
    message["revision"] = json!(1);
    assert_eq!(
        c.accept_snapshot(&message, "a", NOW, &|_, _| Probe::Missing, &mut ok_store)
            .unwrap()["reason"],
        "dead"
    );
    assert!(c.ledger()["owners"].as_array().unwrap().is_empty());
    assert!(c.ledger()["desired"]["state"].is_null());
    assert_eq!(c.ledger()["applied"]["state"], "idle");
    assert_eq!(c.ledger()["nextGenerationBySurface"]["surface-a"], 1);
    assert!(drain(&mut c, NOW, &mut ok_store).is_empty());
    assert_eq!(c.next_deadline(), Some(NOW + RECONNECT_GRACE_MS));
    assert_eq!(
        drain(&mut c, NOW + RECONNECT_GRACE_MS, &mut ok_store),
        vec![json!({"state":null,"label":null})]
    );
    assert!(c.take_final_clear_event());
}

#[test]
fn failed_dead_owner_removal_preserves_state_and_retries_durably() {
    let mut c = core();
    c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut ok_store)
        .unwrap();
    drain(&mut c, NOW, &mut ok_store);
    let before = c.ledger();
    let mut message = snapshot();
    message["ownerGeneration"] = json!(1);
    message["revision"] = json!(1);
    let mut attempted = Value::Null;
    assert_eq!(
        c.accept_snapshot(
            &message,
            "a",
            NOW + 1.0,
            &|_, _| Probe::Reused,
            &mut |ledger| {
                attempted = ledger.clone();
                Err("disk full".into())
            }
        ),
        Err("disk full".into())
    );
    assert!(attempted["owners"].as_array().unwrap().is_empty());
    assert!(attempted["desired"]["state"].is_null());
    assert_eq!(c.ledger(), before);
    assert!(drain(&mut c, NOW + 1.0, &mut ok_store).is_empty());
    assert!(c.next_deadline().is_none());
    assert_eq!(
        c.accept_snapshot(
            &message,
            "a",
            NOW + 2.0,
            &|_, _| Probe::Reused,
            &mut ok_store
        )
        .unwrap(),
        json!({"ok":false,"reason":"dead"})
    );
    assert!(c.ledger()["owners"].as_array().unwrap().is_empty());
    assert_eq!(c.ledger()["desired"]["revision"], 2);
    assert_eq!(c.ledger()["desired"]["transitionAt"], json!(NOW as u64 + 2));
    assert_eq!(
        c.ledger()["nextGenerationBySurface"],
        before["nextGenerationBySurface"]
    );
}

#[test]
fn dead_snapshot_from_old_socket_foreign_generation_or_replacement_cannot_evict_owner() {
    let mut c = core();
    c.accept_snapshot(&snapshot(), "old", NOW, &match_probe, &mut ok_store)
        .unwrap();
    let mut message = snapshot();
    message["ownerGeneration"] = json!(1);
    message["revision"] = json!(1);
    c.accept_snapshot(&message, "current", NOW, &match_probe, &mut ok_store)
        .unwrap();
    drain(&mut c, NOW, &mut ok_store);
    let before = c.ledger();
    message["revision"] = json!(2);
    let mut writes = 0;
    let mut store = |_: &Value| {
        writes += 1;
        Ok(())
    };

    // The superseded physical socket cannot remove its replacement.
    assert_eq!(
        c.accept_snapshot(&message, "old", NOW, &|_, _| Probe::Missing, &mut store)
            .unwrap()["reason"],
        "fence"
    );
    // A fresh, unbound socket with the same identity also lacks removal authority.
    assert_eq!(
        c.accept_snapshot(&message, "unbound", NOW, &|_, _| Probe::Missing, &mut store)
            .unwrap()["reason"],
        "dead"
    );
    let mut foreign_generation = message.clone();
    foreign_generation["ownerGeneration"] = json!(2);
    assert_eq!(
        c.accept_snapshot(
            &foreign_generation,
            "current",
            NOW,
            &|_, _| Probe::Missing,
            &mut store
        )
        .unwrap()["reason"],
        "socket-owner"
    );
    let mut replacement = message.clone();
    replacement["ownerGeneration"] = Value::Null;
    replacement["connectionId"] = json!("replacement");
    replacement["pid"] = json!(99);
    assert_eq!(
        c.accept_snapshot(
            &replacement,
            "replacement",
            NOW,
            &|_, _| Probe::Missing,
            &mut store
        )
        .unwrap()["reason"],
        "dead"
    );
    assert_eq!(writes, 0);
    assert_eq!(c.ledger(), before);
}

#[test]
fn epoch_zero_disconnect_is_stale_and_preserves_a_valid_restart_ledger() {
    let mut c = LifecycleCore::new(target(), None, 0.0);
    let mut message = snapshot();
    message["processStartedAt"] = json!(0);
    message["transitionAt"] = json!(0);
    message["sentAt"] = json!(0);
    c.accept_snapshot(&message, "a", 0.0, &match_probe, &mut ok_store)
        .unwrap();
    drain(&mut c, 0.0, &mut ok_store);
    c.connection_closed("a", 0.0, &match_probe, &mut ok_store)
        .unwrap();
    let ledger = c.ledger();
    assert_eq!(ledger["owners"][0]["disconnectedAt"], 0);
    assert_eq!(ledger["owners"][0]["liveness"], "stale");
    assert_eq!(
        classify_owner(&ledger["owners"][0], 0.0, &match_probe),
        "stale"
    );
    assert_eq!(ledger["desired"]["state"], "unknown");
    let restored = LifecycleCore::new(target(), Some(ledger), 1.0);
    assert_eq!(restored.ledger()["owners"].as_array().unwrap().len(), 1);
    assert_eq!(restored.ledger()["nextGenerationBySurface"]["surface-a"], 1);
}

#[test]
fn replay_adapter_records_durable_order_and_sanitized_diagnostics() {
    let mut message = snapshot();
    message["sessionId"] = json!("private-session");
    let result =
        replay(&json!({"target":target(),"actions":[{"op":"snapshot","message":message}]}));
    let events = result["events"].as_array().unwrap();
    assert_eq!(
        events
            .iter()
            .map(|e| e["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["persist", "publish", "persist"]
    );
    assert!(!result["steps"][0]["diagnostics"]
        .to_string()
        .contains("private-session"));
    assert_eq!(result["steps"][0]["publications"], 1);
}

#[test]
fn retrying_applied_persistence_does_not_consume_new_publication() {
    let writes = Cell::new(0);
    let mut c = core();
    let mut store = |_: &Value| {
        writes.set(writes.get() + 1);
        if writes.get() == 2 {
            Err("once".into())
        } else {
            Ok(())
        }
    };
    c.accept_snapshot(&snapshot(), "a", NOW, &match_probe, &mut store)
        .unwrap();
    c.next_publication(NOW, &mut store).unwrap().unwrap();
    assert!(c
        .complete_publication(&json!({"ok":true}), NOW, &mut store)
        .is_err());
    let mut message = snapshot();
    message["revision"] = json!(1);
    message["ownerGeneration"] = json!(1);
    c.accept_snapshot(&message, "a", NOW, &match_probe, &mut store)
        .unwrap();
    assert!(drain(&mut c, NOW, &mut store).is_empty());
    assert_eq!(c.ledger()["applied"]["state"], "idle");
    assert_eq!(writes.get(), 4);
}
