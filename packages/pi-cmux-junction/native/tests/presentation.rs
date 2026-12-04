use junction_coordinator::compat::{js_json, normalize_path, sha256};
use junction_coordinator::presentation::{source_id, source_tuple, PresentationCore};
use junction_coordinator::presentation_protocol::{
    ack, decode, decode_line, rejection, MAX_REQUEST_BYTES, PROTOCOL,
};
use junction_coordinator::process::Probe;
use serde_json::{json, Value};

fn target() -> Value {
    json!({"socketPath":"/tmp/a/../cmux.sock","workspaceId":"workspace-a"})
}
fn view(key: &str) -> Value {
    json!({"producer":key,"statuses":[{"key":"i","value":"Passed"}]})
}
fn snapshot() -> Value {
    json!({"protocol":PROTOCOL,"kind":"snapshot","workspaceId":"workspace-a","surfaceId":"surface-a","sessionId":"session-a","runtimeId":"runtime-a","pid":4321,"processStartedAt":1_700_000_000_000_u64,"connectionId":"connection-a","sourceGeneration":null,"revision":0,"snapshots":[view("producer-a")]})
}
fn goodbye(generation: u64, revision: u64) -> Value {
    let mut message = snapshot();
    message["kind"] = json!("goodbye");
    message["sourceGeneration"] = json!(generation);
    message["revision"] = json!(revision);
    message.as_object_mut().unwrap().remove("snapshots");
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
fn retirement_and_automation_provenance_have_distinct_wire_shapes() {
    let mut retire = goodbye(1, 1);
    retire["kind"] = json!("retire");
    retire["sourceGeneration"] = Value::Null;
    assert!(decode(&retire).is_ok());
    let mut notification = goodbye(1, 1);
    notification["kind"] = json!("notify");
    notification["notification"] = json!({"producer":"p","title":"T"});
    notification["automationOrigin"] = json!({"rule_id":"rule","chain":["parent","rule"]});
    assert!(decode(&notification).is_ok());
    for invalid in [
        Value::Null,
        json!({"rule_id":"rule","chain":[1]}),
        json!({"rule_id":"rule","chain":[],"password":"synthetic"}),
    ] {
        notification["automationOrigin"] = invalid;
        assert!(decode(&notification).is_err());
    }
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
    dup["snapshots"] = json!([view("p"), view("p")]);
    assert_eq!(decode(&dup).unwrap_err(), "producer-order");
    let mut unsorted = original.clone();
    unsorted["snapshots"] = json!([view("z"), view("a")]);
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
fn protocol_normalizes_priority_negative_zero_and_rejects_blank_text() {
    let mut value = snapshot();
    value["snapshots"][0]["statuses"][0]["priority"] = json!(-0.0);
    assert_eq!(
        decode(&value).unwrap()["snapshots"][0]["statuses"][0]["priority"],
        0
    );
    for blank in [" ", "\u{85}", "\u{a0}"] {
        value["snapshots"][0]["statuses"][0]["value"] = json!(blank);
        assert!(decode(&value).is_err());
    }
}

#[test]
fn protocol_enforces_nested_limits_and_aggregate_counts() {
    let mut value = snapshot();
    let items: Vec<_> = (0..32)
        .map(|n| json!({"key":format!("i{n}"),"value":"I"}))
        .collect();
    value["snapshots"][0]["statuses"] = json!(items);
    assert!(decode(&value).is_ok());
    value["snapshots"][0]["statuses"]
        .as_array_mut()
        .unwrap()
        .push(json!({"key":"extra","value":"I"}));
    assert!(decode(&value).is_err());
    let views:Vec<_>=(0..64).map(|n|json!({"producer":format!("p{n:02}"),"statuses":(0..8).map(|i|json!({"key":format!("i{i}"),"value":"I"})).collect::<Vec<_>>()})).collect();
    value["snapshots"] = json!(views);
    assert!(decode(&value).is_ok());
    value["snapshots"][0]["statuses"]
        .as_array_mut()
        .unwrap()
        .push(json!({"key":"extra","value":"V"}));
    assert_eq!(decode(&value).unwrap_err(), "capacity");
}

#[test]
fn urls_use_http_or_https_without_credentials_and_preserve_the_wire_value() {
    let mut v = view("p");
    for url in [
        "ftp://example.com",
        "https://user@example.com",
        "https://example.com/a b",
        "https://example.com/\u{85}",
    ] {
        v["statuses"][0]["url"] = json!(url);
        let mut m = snapshot();
        m["snapshots"] = json!([v]);
        assert!(decode(&m).is_err(), "{url}");
    }
    let href = "HTTPS://EXAMPLE.COM:0443/é";
    v["statuses"][0]["url"] = json!(href);
    let mut message = snapshot();
    message["snapshots"] = json!([v]);
    assert_eq!(
        decode(&message).unwrap()["snapshots"][0]["statuses"][0]["url"],
        href
    );
    let href = format!("https://example.com/{}", "é".repeat(1014));
    assert_eq!(href.len(), 2048);
    message["snapshots"][0]["statuses"][0]["url"] = json!(href);
    assert_eq!(
        decode(&message).unwrap()["snapshots"][0]["statuses"][0]["url"],
        href
    );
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
    assert_eq!(core.maintain(69_999.0, &matching)["changed"], false);
    assert_eq!(core.maintain(70_000.0, &matching)["changed"], true);
    assert!(core.is_quiescent());
    assert_eq!(core.blocks(), json!([]));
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
    m["snapshots"] = json!([]);
    let generation = accepted(&core.accept_snapshot(&m, "a", 0.0, &matching));
    assert!(!core.is_quiescent());
    assert_eq!(core.blocks(), json!([]));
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
    assert_eq!(
        core.accept_snapshot(&snapshot(), "a", 0.0, &|_, _| Probe::Missing)["reason"],
        "dead-source"
    );
    assert_eq!(core.diagnostics()["nextGeneration"], 0);
    let generation = accepted(&core.accept_snapshot(&snapshot(), "a", 0.0, &matching));
    let before = core.blocks();
    let mut next = snapshot();
    next["sourceGeneration"] = json!(generation);
    assert_eq!(
        core.accept_snapshot(&next, "a", 59_999.0, &matching)["reason"],
        "stale-revision"
    );
    assert_eq!(core.blocks(), before);
    core.maintain(60_000.0, &matching);
    assert!(core.is_quiescent());
}

#[test]
fn replacement_connection_changes_generation_and_fences_old_owner() {
    let mut core = PresentationCore::new(target());
    accepted(&core.accept_snapshot(&snapshot(), "old", 0.0, &matching));
    let mut replacement = snapshot();
    replacement["connectionId"] = json!("replacement");
    replacement["sourceGeneration"] = json!(1);
    assert_eq!(
        core.accept_snapshot(&replacement, "new", 1.0, &matching)["reason"],
        "fenced"
    );
    replacement["sourceGeneration"] = Value::Null;
    assert_eq!(
        accepted(&core.accept_snapshot(&replacement, "new", 2.0, &matching)),
        2
    );
    let mut old = snapshot();
    old["revision"] = json!(1);
    assert_eq!(
        core.accept_snapshot(&old, "old", 3.0, &matching)["reason"],
        "fenced"
    );
    assert_eq!(core.goodbye(&goodbye(1, 1), "old")["reason"], "fenced");
    assert_eq!(core.connection_closed("old", 4.0)["changed"], false);
    assert_eq!(core.diagnostics()["sourceCount"], 1);
    assert_eq!(core.diagnostics()["connectedCount"], 1);
}

#[test]
fn snapshots_replace_only_their_source_and_empty_views_withdraw_content_not_owner() {
    let mut core = PresentationCore::new(target());
    accepted(&core.accept_snapshot(&snapshot(), "a", 0.0, &matching));
    let mut sibling = snapshot();
    sibling["surfaceId"] = json!("surface-b");
    sibling["snapshots"] = json!([view("producer-b")]);
    assert_eq!(
        accepted(&core.accept_snapshot(&sibling, "b", 0.0, &matching)),
        2
    );
    let mut update = snapshot();
    update["revision"] = json!(1);
    update["sourceGeneration"] = json!(1);
    update["snapshots"] = json!([]);
    accepted(&core.accept_snapshot(&update, "a", 1.0, &matching));
    let blocks = core.blocks();
    assert_eq!(blocks.as_array().unwrap().len(), 1);
    assert_eq!(blocks[0]["producer"], "producer-b");
    assert_eq!(core.diagnostics()["sourceCount"], 2);
    assert_eq!(core.goodbye(&goodbye(1, 2), "a")["removed"], true);
    assert_eq!(core.blocks(), blocks);
    assert_eq!(core.diagnostics()["sourceCount"], 1);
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
