use junction_coordinator::{
    commands::{self, CommandResult},
    producer_status::{status_args, status_key, status_text, ProducerStatus},
};
use serde_json::{json, Value};

fn target() -> Value {
    json!({"socketPath":"socket; not a shell", "workspaceId":"workspace"})
}
fn blocks(title: &str) -> Value {
    json!([{"sourceId":"source-a","producer":{"key":"checks","label":"Checks"},
        "items":[{"key":"test","title":title,"status":"Passed","rows":[]}]}])
}
fn result(ok: bool, stdout: &[u8]) -> CommandResult {
    CommandResult {
        ok,
        stdout: stdout.to_vec(),
        outcome: if ok { "delivered" } else { "timed-out" },
    }
}
fn next(publisher: &mut ProducerStatus, now: f64, verb: &str) -> Vec<String> {
    let args = publisher
        .next_command(&target(), now)
        .expect("due producer command");
    assert_eq!(args[2], verb);
    args
}

#[test]
fn exact_text_keys_and_utf8_maximum_without_presentation_decoration() {
    assert_eq!(
        status_text("Checks", "Passed", Some("Passed")),
        "Checks: Passed"
    );
    assert_eq!(
        status_text("Checks", "Tests", Some("Passed")),
        "Checks: Tests: Passed"
    );
    assert_eq!(status_text("Checks", "Tests", None), "Checks: Tests");
    let label = "é".repeat(64);
    let title = "界".repeat(42) + "ab";
    let status = "🦀".repeat(32);
    let text = status_text(&label, &title, Some(&status));
    assert_eq!(text.len(), 388);
    assert_eq!(text, format!("{label}: {title}: {status}"));
    let key = status_key("source", "producer", "item");
    assert_eq!(key.len(), "pi-junction-producer-v1-".len() + 64);
    assert!(key["pi-junction-producer-v1-".len()..]
        .chars()
        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    assert_ne!(status_key("a", "b:c", "d"), status_key("a:b", "c", "d"));
    assert_ne!(key, status_key("other", "producer", "item"));
    let args = status_args(&target(), &key, Some(&text));
    assert_eq!(
        args,
        [
            "--socket",
            "socket; not a shell",
            "set-status",
            &key,
            &text,
            "--workspace",
            "workspace"
        ]
    );
    assert_eq!(
        status_args(&target(), &key, None),
        [
            "--socket",
            "socket; not a shell",
            "clear-status",
            &key,
            "--workspace",
            "workspace"
        ]
    );
}

#[test]
fn renders_all_items_and_sources_then_clears_only_attempted_keys() {
    let mut p = ProducerStatus::default();
    let mut views = blocks("Tests");
    views[0]["items"][0]["summary"] = json!("not rendered");
    views[0]["items"]
        .as_array_mut()
        .unwrap()
        .push(json!({"key":"lint","title":"Lint","rows":[]}));
    let mut second = views[0].clone();
    second["sourceId"] = json!("source-b");
    views.as_array_mut().unwrap().push(second);
    p.reconcile(&views, 0.0);
    let mut keys = Vec::new();
    for _ in 0..4 {
        let args = next(&mut p, 0.0, "set-status");
        assert!(args[4] == "Checks: Tests: Passed" || args[4] == "Checks: Lint");
        assert!(!keys.contains(&args[3]));
        keys.push(args[3].clone());
        p.completed(&result(true, b"OK"), 0.0);
    }
    assert!(p.next_command(&target(), 0.0).is_none());
    p.reconcile(&json!([]), 1.0);
    for _ in 0..4 {
        let args = next(&mut p, 1.0, "clear-status");
        assert!(keys.contains(&args[3]));
        assert_ne!(args[3], "pi-junction");
        assert_ne!(args[3], "pi-merge-ready");
        p.completed(&result(true, b"OK"), 1.0);
    }
    assert!(p.is_quiescent());
    // A source withdrawn before dispatch never acquired a possibly-set key.
    p.reconcile(&blocks("Unsent"), 2.0);
    p.reconcile(&json!([]), 2.0);
    assert!(p.cleanup_commands(&target()).is_empty());
    assert!(p.is_quiescent());
}

#[test]
fn every_item_is_published_beyond_preview_and_single_view_limits() {
    let mut blocks = Vec::new();
    for source in 0..3 {
        for producer in 0..2 {
            let items: Vec<_> = (0..32)
                .map(|item| {
                    json!({
                        "key":format!("item-{item}"), "title":format!("Item {item}"), "rows":[]
                    })
                })
                .collect();
            blocks.push(json!({"sourceId":format!("source-{source}"),
                "producer":{"key":format!("producer-{producer}"),"label":"Checks"},
                "items":items}));
        }
    }
    let mut p = ProducerStatus::default();
    p.reconcile(&json!(blocks), 0.0);
    let mut keys = std::collections::HashSet::new();
    for _ in 0..192 {
        let args = next(&mut p, 0.0, "set-status");
        assert!(keys.insert(args[3].clone()));
        assert!(args[4].starts_with("Checks: Item "));
        p.completed(&result(true, b"OK"), 0.0);
    }
    assert_eq!(keys.len(), 192);
    assert!(p.next_command(&target(), 0.0).is_none());
    assert_eq!(p.cleanup_commands(&target()).len(), 192);
}

#[test]
fn unchanged_heartbeats_preserve_backoff_and_strict_ok_is_required() {
    for invalid in [
        result(false, b"OK"),
        result(true, b""),
        result(true, b"OK extra"),
        result(true, b"OK\nOK"),
        result(true, &[0xff]),
    ] {
        let mut p = ProducerStatus::default();
        p.reconcile(&blocks("Tests"), 0.0);
        let mut now = 0.0;
        for delay in [500.0, 1_000.0, 2_000.0, 5_000.0, 5_000.0] {
            next(&mut p, now, "set-status");
            p.completed(&invalid, now);
            assert_eq!(p.next_deadline(), Some(now + delay));
            p.reconcile(&blocks("Tests"), now + 1.0);
            assert_eq!(p.next_deadline(), Some(now + delay));
            assert!(p.next_command(&target(), now + delay - 1.0).is_none());
            now += delay;
        }
        next(&mut p, now, "set-status");
        p.completed(&result(true, b" \tOK\r\n"), now);
        assert_eq!(p.next_deadline(), None);
    }
}

#[test]
fn in_flight_updates_and_desired_during_clear_publish_latest_content() {
    let mut p = ProducerStatus::default();
    p.reconcile(&blocks("Old"), 0.0);
    next(&mut p, 0.0, "set-status");
    p.reconcile(&blocks("Intermediate"), 1.0);
    p.reconcile(&blocks("Latest"), 2.0);
    assert!(p.next_command(&target(), 2.0).is_none());
    p.completed(&result(true, b"OK"), 3.0);
    assert_eq!(next(&mut p, 3.0, "set-status")[4], "Checks: Latest: Passed");
    p.completed(&result(true, b"OK"), 3.0);
    p.reconcile(&json!([]), 4.0);
    next(&mut p, 4.0, "clear-status");
    p.reconcile(&blocks("Returned"), 5.0);
    p.completed(&result(true, b"OK"), 6.0);
    assert_eq!(
        next(&mut p, 6.0, "set-status")[4],
        "Checks: Returned: Passed"
    );
}

#[test]
fn failures_invalidate_previous_ack_and_track_possibly_set_keys_for_cleanup() {
    let mut p = ProducerStatus::default();
    p.reconcile(&blocks("Old"), 0.0);
    let key = next(&mut p, 0.0, "set-status")[3].clone();
    p.completed(&result(true, b"OK"), 0.0);
    p.reconcile(&blocks("New"), 1.0);
    next(&mut p, 1.0, "set-status");
    p.completed(&result(false, b""), 1.0);
    p.reconcile(&blocks("Old"), 2.0);
    assert_eq!(next(&mut p, 2.0, "set-status")[4], "Checks: Old: Passed");
    p.reconcile(&json!([]), 3.0);
    assert_eq!(p.cleanup_commands(&target())[0][3], key);
    p.completed(&result(false, b""), 3.0);
    next(&mut p, 3.0, "clear-status");
    p.completed(&result(true, b"not OK"), 3.0);
    assert_eq!(p.next_deadline(), Some(503.0));
    assert!(!p.is_quiescent());
    next(&mut p, 503.0, "clear-status");
    p.completed(&result(true, b"OK"), 503.0);
    assert!(p.is_quiescent());
}

#[test]
fn continuously_changed_first_key_cannot_starve_other_due_keys() {
    let mut p = ProducerStatus::default();
    let mut views = blocks("Tests");
    for i in 0..7 {
        views[0]["items"]
            .as_array_mut()
            .unwrap()
            .push(json!({"key":format!("item-{i}"),"title":"Tests","rows":[]}));
    }
    let mut seen = Vec::new();
    for now in 0..8 {
        // Every completion fails and all keys change, making every key due.
        for item in views[0]["items"].as_array_mut().unwrap() {
            item["title"] = json!(format!("Tests {now}"));
        }
        p.reconcile(&views, now as f64);
        let args = next(&mut p, now as f64, "set-status");
        assert!(!seen.contains(&args[3]));
        seen.push(args[3].clone());
        p.completed(&result(false, b""), now as f64);
    }
    assert_eq!(seen.len(), 8);
}

#[tokio::test(flavor = "current_thread")]
async fn real_runner_failures_and_timeouts_stay_retryable() {
    for (file, args, outcome) in [
        ("/does-not-exist-junction", vec![], "spawn-failed"),
        (
            "/bin/sh",
            vec!["-c".to_string(), "exit 7".to_string()],
            "exit-failed",
        ),
        ("/bin/sleep", vec!["30".to_string()], "timed-out"),
    ] {
        let mut p = ProducerStatus::default();
        p.reconcile(&blocks("Tests"), 0.0);
        next(&mut p, 0.0, "set-status");
        let result = commands::run(file, &args).await;
        assert_eq!(result.outcome, outcome);
        p.completed(&result, 1.0);
        assert_eq!(p.next_deadline(), Some(501.0));
        assert_eq!(p.cleanup_commands(&target()).len(), 1);
    }
}
