use junction_coordinator::description::{validate_reservation, DescriptionPublisher};
use junction_coordinator::presentation::{source_id, source_tuple, PresentationCore};
use junction_coordinator::presentation_protocol::{
    ack, decode, decode_line, rejection, MAX_REQUEST_BYTES, PROTOCOL,
};
use junction_coordinator::process::Probe;
use junction_coordinator::projection::{js_json, normalize_path, project, sha256};
use serde_json::{json, Value};
use std::path::Path;

fn target() -> Value {
    json!({"socketPath":"/tmp/a/../cmux.sock","workspaceId":"workspace-a"})
}
fn view(key: &str) -> Value {
    json!({"producer":{"key":key,"label":format!("Producer {key}")},"items":[{"key":"i","title":"Item","rows":[{"value":"Passed"}]}]})
}
fn snapshot() -> Value {
    json!({"protocol":PROTOCOL,"kind":"snapshot","workspaceId":"workspace-a","surfaceId":"surface-a","sessionId":"session-a","runtimeId":"runtime-a","pid":4321,"processStartedAt":1_700_000_000_000_u64,"connectionId":"connection-a","sourceGeneration":null,"revision":0,"views":[view("producer-a")]})
}
fn goodbye(generation: u64, revision: u64) -> Value {
    let mut message = snapshot();
    message["kind"] = json!("goodbye");
    message["sourceGeneration"] = json!(generation);
    message["revision"] = json!(revision);
    message.as_object_mut().unwrap().remove("views");
    message
}
fn matching(_: i32, _: f64) -> Probe {
    Probe::Match
}
fn unspecified(_: i32, _: f64) -> Probe {
    Probe::Unverifiable
}
fn accepted(result: &Value) -> u64 {
    assert_eq!(result["ok"], true, "{result}");
    result["acceptedGeneration"].as_u64().unwrap()
}

#[test]
fn source_identity_accepts_equivalent_integer_and_float_wire_numbers() {
    let mut core = PresentationCore::new(target());
    let original = snapshot();
    assert_eq!(
        accepted(&core.accept_snapshot(&original, "a", 0.0, &matching)),
        1
    );
    let mut update = original;
    update["pid"] = json!(4321.0);
    update["processStartedAt"] = json!(1_700_000_000_000.0);
    update["revision"] = json!(1.0);
    update["sourceGeneration"] = json!(1.0);
    assert_eq!(
        accepted(&core.accept_snapshot(&update, "a", 1.0, &matching)),
        1
    );
    // The final message uses integer spellings again and still owns the source.
    assert_eq!(core.goodbye(&goodbye(1, 2), "a")["removed"], true);
}

#[test]
fn all_existing_sidebar_projection_goldens_match_exact_bytes_and_metrics() {
    let directory =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../extensions/cmux-junction/sidebar/fixtures");
    let manifest: Value =
        serde_json::from_slice(&std::fs::read(directory.join("manifest.json")).unwrap()).unwrap();
    let mut count = 0;
    for case in manifest["cases"].as_array().unwrap() {
        let Some(blocks) = case.get("blocks") else {
            continue;
        };
        let expected =
            std::fs::read_to_string(directory.join(case["filename"].as_str().unwrap())).unwrap();
        let result = project(blocks);
        assert_eq!(result["kind"], "set", "{}: {result}", case["filename"]);
        assert_eq!(
            result["j1"].as_str().unwrap(),
            expected,
            "{}",
            case["filename"]
        );
        assert_eq!(result["digest"], case["sha256"], "{}", case["filename"]);
        assert_eq!(result["metrics"], case["metrics"], "{}", case["filename"]);
        count += 1;
    }
    assert_eq!(count, 90);
}

#[test]
fn projection_is_sorted_exact_and_uses_literal_unicode_and_absence_markers() {
    let a = "a".repeat(64);
    let b = "b".repeat(64);
    let blocks = json!([{"sourceId":b,"producer":{"key":"p","label":"e\u{301}"},"items":[{"key":"i","title":"%␞␟∅😀","rows":[]}]},{"sourceId":a,"producer":{"key":"p","label":"é"},"items":[{"key":"i","title":"Item","rows":[]}]}]);
    let first = project(&blocks);
    let mut reverse = blocks.clone();
    reverse.as_array_mut().unwrap().reverse();
    assert_eq!(first, project(&reverse));
    assert!(first["j1"].as_str().unwrap().contains("%␞␟∅😀"));
    assert!(first["j1"].as_str().unwrap().ends_with('\u{1d}'));
    let dup = json!([blocks[0], blocks[0]]);
    assert_eq!(project(&dup)["code"], "duplicate-block");
}

#[test]
fn protocol_rejects_unsafe_numbers_unknown_fields_and_bad_views() {
    let original = snapshot();
    assert!(decode(&original).is_ok());
    for (field, value) in [
        ("pid", json!(0)),
        ("pid", json!(9_007_199_254_740_992_u64)),
        ("revision", json!(-1)),
        ("revision", json!(0.5)),
        ("connectionId", json!("contains space")),
        ("processStartedAt", json!(-1)),
        ("sourceGeneration", json!(0)),
        ("workspaceId", json!("x\n")),
    ] {
        let mut value_to_test = original.clone();
        value_to_test[field] = value;
        assert!(decode(&value_to_test).is_err(), "{value_to_test}");
    }
    let mut extra = original.clone();
    extra["sentAt"] = json!(0);
    assert_eq!(decode(&extra).unwrap_err(), "fields");
    let mut dup = original.clone();
    dup["views"] = json!([view("p"), view("p")]);
    assert_eq!(decode(&dup).unwrap_err(), "producer-order");
    let mut unsorted = original.clone();
    unsorted["views"] = json!([view("z"), view("a")]);
    assert_eq!(decode(&unsorted).unwrap_err(), "producer-order");
    let mut nullable = goodbye(1, 1);
    nullable["sourceGeneration"] = Value::Null;
    assert_eq!(decode(&nullable).unwrap_err(), "generation");
}

#[test]
fn protocol_uses_exact_utf8_and_line_boundaries() {
    let mut value = snapshot();
    value["workspaceId"] = json!("é".repeat(128));
    assert!(decode(&value).is_ok());
    value["workspaceId"] = json!(format!("{}x", "é".repeat(128)));
    assert!(decode(&value).is_err());
    let base = serde_json::to_string(&snapshot()).unwrap();
    let exact = format!("{base}{}", " ".repeat(MAX_REQUEST_BYTES - base.len()));
    assert!(decode_line(&exact).is_ok());
    assert_eq!(decode_line(&(exact + " ")).unwrap_err(), "line");
    assert_eq!(decode_line("[]").unwrap_err(), "type");
    assert_eq!(decode_line("{").unwrap_err(), "json");
    assert_eq!(decode_line("{}\n").unwrap_err(), "line");
}

#[test]
fn protocol_normalizes_progress_negative_zero_and_rejects_blank_text() {
    let mut value = snapshot();
    value["views"][0]["items"][0]["progress"] = json!({"label":"Done","value":-0.0,"max":1});
    assert_eq!(
        decode(&value).unwrap()["views"][0]["items"][0]["progress"]["value"],
        0
    );
    for blank in [" ", "\u{feff}", "\u{a0}"] {
        value["views"][0]["items"][0]["title"] = json!(blank);
        assert!(decode(&value).is_err());
    }
}

#[test]
fn protocol_enforces_nested_limits_and_aggregate_counts() {
    let mut value = snapshot();
    let items: Vec<_> = (0..32)
        .map(|n| json!({"key":format!("i{n}"),"title":"I","rows":[]}))
        .collect();
    value["views"][0]["items"] = json!(items);
    assert!(decode(&value).is_ok());
    value["views"][0]["items"]
        .as_array_mut()
        .unwrap()
        .push(json!({"key":"extra","title":"I","rows":[]}));
    assert!(decode(&value).is_err());
    let views:Vec<_>=(0..64).map(|n|json!({"producer":{"key":format!("p{n:02}"),"label":"P"},"items":(0..8).map(|i|json!({"key":format!("i{i}"),"title":"I","rows":vec![json!({"value":"V"});8]})).collect::<Vec<_>>()})).collect();
    value["views"] = json!(views);
    assert!(decode(&value).is_ok());
    value["views"][0]["items"][0]["rows"]
        .as_array_mut()
        .unwrap()
        .push(json!({"value":"V"}));
    assert_eq!(decode(&value).unwrap_err(), "capacity");
}

#[test]
fn hrefs_use_https_without_credentials_and_normalize_at_projection() {
    let mut v = view("p");
    for url in [
        "http://example.com",
        "https://user@example.com",
        "https://example.com/a b",
        "https://example.com/\u{feff}",
    ] {
        v["items"][0]["href"] = json!(url);
        let mut m = snapshot();
        m["views"] = json!([v]);
        assert!(decode(&m).is_err(), "{url}");
    }
    v["items"][0]["href"] = json!("HTTPS://EXAMPLE.COM:0443/é");
    let result =
        project(&json!([{"sourceId":"a".repeat(64),"producer":v["producer"],"items":v["items"]}]));
    assert!(result["j1"]
        .as_str()
        .unwrap()
        .contains("https://example.com/%C3%A9"));
    let href = format!("https://example.com/{}", "é".repeat(1014));
    assert_eq!(href.len(), 2048);
    v["items"][0]["href"] = json!(href);
    let result =
        project(&json!([{"sourceId":"a".repeat(64),"producer":v["producer"],"items":v["items"]}]));
    assert!(result["j1"].as_str().unwrap().contains(&href));
}

#[test]
fn responses_echo_exact_identities_and_revision() {
    let message = snapshot();
    let response = ack(&message, 7);
    assert_eq!(response.as_object().unwrap().len(), 12);
    assert_eq!(response["acceptedGeneration"], 7);
    assert_eq!(response["acceptedRevision"], 0);
    for reason in [
        "wrong-target",
        "fenced",
        "stale-revision",
        "dead-source",
        "source-limit",
        "identity-collision",
        "capacity",
    ] {
        let response = rejection(&message, reason);
        assert_eq!(response.as_object().unwrap().len(), 13);
        assert_eq!(response["reason"], reason);
    }
}

#[test]
fn identity_matches_node_path_and_numeric_json_rules() {
    assert_eq!(normalize_path("/tmp/a/../cmux.sock"), "/tmp/cmux.sock");
    assert_eq!(normalize_path("../../a/./"), "../../a/");
    assert_eq!(
        js_json(&json!([1.0, -0.0, 1e20, 1e21, 1e-7])),
        "[1,0,100000000000000000000,1e+21,1e-7]"
    );
    let tuple = source_tuple(&target(), &snapshot());
    assert_eq!(source_id(&tuple),sha256("[\"/tmp/cmux.sock\",\"workspace-a\",\"surface-a\",\"session-a\",\"runtime-a\",4321,1700000000000]"));
}

#[test]
fn leases_renew_on_receipt_and_expire_at_exact_boundaries() {
    let mut core = PresentationCore::new(target());
    let generation = accepted(&core.accept_snapshot(&snapshot(), "a", 0.0, &matching));
    let mut next = snapshot();
    next["sourceGeneration"] = json!(generation);
    next["revision"] = json!(1);
    accepted(&core.accept_snapshot(&next, "a", 10_000.0, &matching));
    assert_eq!(core.projection_revision(), 2);
    assert_eq!(core.maintain(69_999.0, &matching)["changed"], false);
    assert_eq!(core.maintain(70_000.0, &matching)["changed"], true);
    assert!(core.is_quiescent());
    assert_eq!(core.projection()["kind"], "clear");
}

#[test]
fn reconnect_fences_old_socket_and_late_eof() {
    let mut core = PresentationCore::new(target());
    let generation = accepted(&core.accept_snapshot(&snapshot(), "old", 0.0, &matching));
    let mut next = snapshot();
    next["revision"] = json!(1);
    next["sourceGeneration"] = json!(generation);
    assert_eq!(
        accepted(&core.accept_snapshot(&next, "new", 1.0, &matching)),
        generation
    );
    assert_eq!(core.connection_closed("old", 2.0)["changed"], false);
    assert_eq!(
        core.goodbye(&goodbye(generation, 2), "old")["reason"],
        "fenced"
    );
    core.connection_closed("new", 3.0);
    assert_eq!(core.maintain(5002.0, &matching)["changed"], false);
    assert_eq!(core.maintain(5003.0, &matching)["changed"], true);
    next["revision"] = json!(2);
    assert_eq!(
        accepted(&core.accept_snapshot(&next, "third", 5004.0, &matching)),
        2
    );
}

#[test]
fn goodbye_retains_binding_until_eof_and_empty_views_keep_lease() {
    let mut core = PresentationCore::new(target());
    let mut m = snapshot();
    m["views"] = json!([]);
    let generation = accepted(&core.accept_snapshot(&m, "a", 0.0, &matching));
    assert!(!core.is_quiescent());
    assert_eq!(core.projection()["kind"], "clear");
    assert_eq!(core.goodbye(&goodbye(generation, 1), "a")["removed"], true);
    m["revision"] = json!(2);
    assert_eq!(
        core.accept_snapshot(&m, "a", 1.0, &matching)["reason"],
        "fenced"
    );
    core.connection_closed("a", 2.0);
    assert_eq!(accepted(&core.accept_snapshot(&m, "a", 3.0, &matching)), 2);
}

#[test]
fn rejected_candidates_do_not_consume_generations_or_renew_receipts() {
    let mut core = PresentationCore::new(target());
    core.set_reject_capacity(true);
    assert_eq!(
        core.accept_snapshot(&snapshot(), "a", 0.0, &matching)["reason"],
        "capacity"
    );
    assert_eq!(core.diagnostics()["nextGeneration"], 0);
    core.set_reject_capacity(false);
    let generation = accepted(&core.accept_snapshot(&snapshot(), "a", 0.0, &matching));
    let before = core.blocks();
    let mut next = snapshot();
    next["revision"] = json!(1);
    next["sourceGeneration"] = json!(generation);
    core.set_reject_capacity(true);
    assert_eq!(
        core.accept_snapshot(&next, "a", 59_999.0, &matching)["reason"],
        "capacity"
    );
    assert_eq!(core.blocks(), before);
    core.maintain(60_000.0, &matching);
    assert!(core.is_quiescent());
}

#[test]
fn source_limit_identity_collisions_and_dead_sources_are_fenced() {
    let mut core = PresentationCore::new(target());
    for i in 0..16 {
        let mut m = snapshot();
        m["surfaceId"] = json!(format!("surface-{i}"));
        accepted(&core.accept_snapshot(&m, &format!("socket-{i}"), 0.0, &matching));
    }
    let mut m = snapshot();
    m["surfaceId"] = json!("seventeenth");
    assert_eq!(
        core.accept_snapshot(&m, "new", 0.0, &matching)["reason"],
        "source-limit"
    );
    assert_eq!(core.diagnostics()["nextGeneration"], 16);
    let mut core = PresentationCore::new(target());
    core.set_source_id_override(Some("a".repeat(64)));
    accepted(&core.accept_snapshot(&snapshot(), "a", 0.0, &matching));
    assert_eq!(
        core.accept_snapshot(&m, "b", 0.0, &matching)["reason"],
        "identity-collision"
    );
    let mut core = PresentationCore::new(target());
    assert_eq!(
        core.accept_snapshot(&m, "b", 0.0, &|_, _| Probe::Reused)["reason"],
        "dead-source"
    );
    accepted(&core.accept_snapshot(&m, "b", 0.0, &unspecified));
    core.maintain(1.0, &|_, _| Probe::Missing);
    assert!(core.is_quiescent());
}

fn reservation() -> Value {
    json!({"socketPath":"/tmp/a/../cmux.sock","windowId":"AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA","workspaceId":"BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB"})
}
fn publisher() -> DescriptionPublisher {
    DescriptionPublisher::new(Some(reservation()), "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb")
}
fn projection(label: &str) -> Value {
    project(
        &json!([{"sourceId":"a".repeat(64),"producer":{"key":"p","label":label},"items":[{"key":"i","title":"Card","rows":[]}]}]),
    )
}
fn list(description: Value) -> Vec<u8> {
    serde_json::to_vec(&json!({"window_id":reservation()["windowId"],"workspaces":[{"id":reservation()["workspaceId"],"description":description}]})).unwrap()
}
fn complete_read(p: &mut DescriptionPublisher, value: Value) {
    let args = p.next_command().unwrap();
    assert!(args.contains(&"list".into()));
    p.complete(true, &list(value));
}
fn publish(p: &mut DescriptionPublisher, projection: &Value, current: Value) {
    assert!(p.set_desired(projection));
    p.reconcile();
    complete_read(p, current);
    let args = p.next_command().unwrap();
    assert!(args.contains(&"workspace-action".into()));
    p.complete(true, &[]);
    complete_read(p, projection.get("j1").cloned().unwrap_or(Value::Null));
    assert!(p.is_idle());
}

#[test]
fn reservation_is_exact_normalized_and_target_bound() {
    let v =
        validate_reservation(&reservation(), Some("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb")).unwrap();
    assert_eq!(v["socketPath"], "/tmp/cmux.sock");
    assert_eq!(v["windowId"], "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    assert!(validate_reservation(&reservation(), Some("different")).is_none());
    let mut wrong = reservation();
    wrong["extra"] = Value::Null;
    assert!(validate_reservation(&wrong, None).is_none());
    wrong = reservation();
    wrong["socketPath"] = json!("relative");
    assert!(validate_reservation(&wrong, None).is_none());
}

#[test]
fn publication_claims_replaces_and_clears_with_exact_readback() {
    let mut p = publisher();
    let first = projection("é");
    let second = projection("e\u{301}");
    assert!(p.next_command().is_none());
    publish(&mut p, &first, Value::Null);
    assert_eq!(p.diagnostics()["reservation"], "held");
    publish(&mut p, &second, first["j1"].clone());
    publish(&mut p, &project(&json!([])), second["j1"].clone());
    assert_eq!(p.diagnostics()["applied"], "clear");
    assert!(!p.needs_clear_retry());
}

#[test]
fn publisher_adopts_exact_text_but_preserves_foreign_and_empty_strings() {
    let intent = projection("label");
    let mut p = publisher();
    p.set_desired(&intent);
    p.reconcile();
    complete_read(&mut p, intent["j1"].clone());
    assert!(p.next_command().is_none());
    assert_eq!(p.diagnostics()["dirty"], false);
    for foreign in ["", "foreign", "J1 old"] {
        let mut p = publisher();
        p.set_desired(&intent);
        p.reconcile();
        complete_read(&mut p, json!(foreign));
        assert!(p.next_command().is_none());
        assert_eq!(p.diagnostics()["reservation"], "lost");
    }
}

#[test]
fn publisher_retains_uncertain_write_and_resolves_before_new_intent() {
    let first = projection("first");
    let second = projection("second");
    let mut p = publisher();
    p.set_desired(&first);
    p.reconcile();
    complete_read(&mut p, Value::Null);
    assert!(p
        .next_command()
        .unwrap()
        .contains(&"set-description".into()));
    p.complete(false, &[]);
    assert!(p.is_idle());
    assert_eq!(p.diagnostics()["dirty"], true);
    p.set_desired(&second);
    p.reconcile();
    complete_read(&mut p, first["j1"].clone());
    let write = p.next_command().unwrap();
    assert_eq!(write.last().unwrap(), second["j1"].as_str().unwrap());
    p.complete(true, &[]);
    complete_read(&mut p, second["j1"].clone());
    assert_eq!(p.diagnostics()["dirty"], false);
}

#[test]
fn publisher_detects_foreign_write_at_readback_without_undo() {
    let mut p = publisher();
    p.set_desired(&projection("p"));
    p.reconcile();
    complete_read(&mut p, Value::Null);
    p.next_command().unwrap();
    p.complete(true, &[]);
    complete_read(&mut p, json!("foreign"));
    assert_eq!(p.diagnostics()["reservation"], "lost");
    assert!(p.next_command().is_none());
}

#[test]
fn publisher_bounds_raw_bytes_and_retries_only_on_reconcile() {
    let mut p = publisher();
    let intent = project(&json!([]));
    p.set_desired(&intent);
    p.reconcile();
    p.next_command().unwrap();
    p.complete(true, &[0xff]);
    assert!(p.is_idle());
    assert!(p.needs_clear_retry());
    assert!(p.next_command().is_none());
    p.reconcile();
    complete_read(&mut p, Value::Null);
    assert!(!p.needs_clear_retry());
    let mut p = publisher();
    p.set_desired(&projection("p"));
    p.reconcile();
    p.next_command().unwrap();
    p.complete(true, &vec![b'x'; 1024 * 1024 + 1]);
    assert!(p.is_idle());
    assert_eq!(p.diagnostics()["reservation"], "unclaimed");
}

#[test]
fn queued_updates_coalesce_and_shutdown_stops_intake_without_clear() {
    let mut p = publisher();
    let first = projection("first");
    let second = projection("second");
    let newest = projection("newest");
    p.set_desired(&first);
    p.reconcile();
    p.next_command().unwrap();
    p.set_desired(&second);
    p.reconcile();
    p.set_desired(&newest);
    p.reconcile();
    p.complete(true, &list(Value::Null));
    let command = p.next_command().unwrap();
    assert_eq!(command.last().unwrap(), first["j1"].as_str().unwrap());
    p.complete(true, &[]);
    complete_read(&mut p, first["j1"].clone());
    assert!(!p.is_idle());
    complete_read(&mut p, first["j1"].clone());
    let command = p.next_command().unwrap();
    assert_eq!(command.last().unwrap(), newest["j1"].as_str().unwrap());
    p.complete(true, &[]);
    complete_read(&mut p, newest["j1"].clone());
    assert!(p.is_idle());
    p.shutdown();
    assert!(!p.set_desired(&project(&json!([]))));
    assert!(p.next_command().is_none());
}

#[test]
fn shutdown_during_preflight_does_not_issue_a_write() {
    let mut p = publisher();
    p.set_desired(&projection("p"));
    p.reconcile();
    p.next_command().unwrap();
    p.shutdown();
    assert!(!p.is_idle());
    p.complete(true, &list(Value::Null));
    assert!(p.is_idle());
    assert!(p.next_command().is_none());
}
