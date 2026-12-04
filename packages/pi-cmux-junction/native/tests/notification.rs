use junction_coordinator::{
    args::Args,
    commands::CommandResult,
    framing::Protocol,
    notification::{run_with_authorization, Authorization},
    presentation_protocol::{
        decode, normalize_notification_request, normalize_status_snapshot, PROTOCOL,
    },
    process::Probe,
    runtime_state::{RuntimeCommand, RuntimeState},
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixListener,
};

fn args() -> Args {
    Args {
        lock: "lock".into(),
        listen: "listen".into(),
        ledger: "ledger".into(),
        cmux_socket: "native-socket".into(),
        workspace: "workspace".into(),
    }
}
fn snapshot(source: &str) -> Value {
    json!({"protocol":PROTOCOL,"kind":"snapshot","workspaceId":"workspace","surfaceId":source,"sessionId":source,"runtimeId":source,"pid":1234,"processStartedAt":1,"connectionId":source,"sourceGeneration":null,"revision":0,"snapshots":[]})
}
fn notify(source: &str, generation: u64, revision: u64) -> Value {
    let mut v = snapshot(source);
    v.as_object_mut().unwrap().remove("snapshots");
    v["kind"] = json!("notify");
    v["sourceGeneration"] = json!(generation);
    v["revision"] = json!(revision);
    v["notification"] = json!({"producer":"checks","title":format!("{source}-{revision}")});
    v
}
fn send(state: &mut RuntimeState, v: &Value, source: &str) -> Value {
    state
        .message(
            Protocol::Presentation,
            v,
            source,
            0.0,
            &|_, _| Probe::Match,
            &mut |_| Ok(()),
        )
        .unwrap()
}
fn complete(state: &mut RuntimeState, command: RuntimeCommand, ok: bool) {
    state.completed(
        command.complete(CommandResult {
            ok,
            outcome: if ok { "delivered" } else { "timed-out" },
            stdout: b"OK".to_vec(),
        }),
        0.0,
        &mut |_| Ok(()),
    );
}
fn command_title(c: &RuntimeCommand) -> String {
    assert_eq!(c.args[2], "rpc");
    assert_eq!(c.args[3], "notification.create");
    serde_json::from_str::<Value>(&c.args[4]).unwrap()["title"]
        .as_str()
        .unwrap()
        .into()
}
#[test]
fn workspace_capacity_is_1024_pending_plus_active_fifo_rejects_new_without_revision_mutation() {
    let mut s = RuntimeState::new(&args(), None, 0.0);
    send(&mut s, &snapshot("a"), "a");
    send(&mut s, &snapshot("b"), "b");
    assert_eq!(send(&mut s, &notify("a", 1, 1), "a")["kind"], "ack");
    let active = s.next_command().unwrap();
    assert_eq!(command_title(&active), "a-1");
    for i in 0..1024 {
        let source = if i % 2 == 0 { "a" } else { "b" };
        let generation = if source == "a" { 1 } else { 2 };
        assert_eq!(
            send(&mut s, &notify(source, generation, (i + 2) as u64), source)["kind"],
            "ack"
        );
    }
    assert_eq!(s.diagnostics()["pendingNotifications"], 1024);
    assert_eq!(
        send(&mut s, &notify("a", 1, 1026), "a")["reason"],
        "notification-capacity"
    );
    complete(&mut s, active, false);
    let first = s.next_command().unwrap();
    assert_eq!(command_title(&first), "a-2");
    // The same rejected revision remains usable, and appends behind admitted work.
    assert_eq!(send(&mut s, &notify("a", 1, 1026), "a")["kind"], "ack");
    complete(&mut s, first, false);
    for i in 1..1024 {
        let c = s.next_command().unwrap();
        let source = if i % 2 == 0 { "a" } else { "b" };
        assert_eq!(command_title(&c), format!("{source}-{}", i + 2));
        complete(&mut s, c, false);
    }
    let c = s.next_command().unwrap();
    assert_eq!(command_title(&c), "a-1026");
    complete(&mut s, c, false);
    assert!(s.next_command().is_none());
    assert_eq!(s.diagnostics()["pendingNotifications"], 0);
}
#[test]
fn a_full_queue_reclaims_expired_sources_before_the_capacity_decision() {
    let mut s = RuntimeState::new(&args(), None, 0.0);
    send(&mut s, &snapshot("a"), "a");
    for revision in 1..=1024 {
        send(&mut s, &notify("a", 1, revision), "a");
    }
    let fresh = snapshot("b");
    s.message(
        Protocol::Presentation,
        &fresh,
        "b",
        59_000.0,
        &|_, _| Probe::Match,
        &mut |_| Ok(()),
    )
    .unwrap();
    let result = s
        .message(
            Protocol::Presentation,
            &notify("b", 2, 1),
            "b",
            60_000.0,
            &|_, _| Probe::Match,
            &mut |_| Ok(()),
        )
        .unwrap();
    assert_eq!(result["kind"], "ack");
    assert_eq!(s.diagnostics()["pendingNotifications"], 1);
    assert_eq!(command_title(&s.next_command().unwrap()), "b-1");
}

#[test]
fn goodbye_replacement_disconnect_dead_pid_and_shutdown_discard_only_unsent_work() {
    for retirement in ["goodbye", "replace", "close", "dead", "expiry", "shutdown"] {
        let mut s = RuntimeState::new(&args(), None, 0.0);
        send(&mut s, &snapshot("a"), "a");
        send(&mut s, &snapshot("b"), "b");
        send(&mut s, &notify("a", 1, 1), "a");
        let active = s.next_command().unwrap();
        send(&mut s, &notify("a", 1, 2), "a");
        send(&mut s, &notify("b", 2, 1), "b");
        match retirement {
            "goodbye" => {
                let mut v = notify("a", 1, 3);
                v["kind"] = json!("goodbye");
                v.as_object_mut().unwrap().remove("notification");
                assert_eq!(send(&mut s, &v, "a")["kind"], "ack");
            }
            "replace" => {
                let mut v = snapshot("a");
                v["connectionId"] = json!("replacement");
                assert_eq!(send(&mut s, &v, "replacement")["acceptedGeneration"], 3);
            }
            "close" => {
                s.closed(
                    "a",
                    Some(Protocol::Presentation),
                    0.0,
                    &|_, _| Probe::Match,
                    &mut |_| Ok(()),
                );
                assert_eq!(
                    s.diagnostics()["pendingNotifications"],
                    2,
                    "admitted work survives temporary loss until source retirement"
                );
                s.tick(5_000.0, &|_, _| Probe::Match, &mut |_| Ok(()));
            }
            "dead" => {
                // Both fixture sources share a PID, so both are correctly purged.
                s.tick(1.0, &|_, _| Probe::Reused, &mut |_| Ok(()));
            }
            "expiry" => s.tick(60_000.0, &|_, _| Probe::Match, &mut |_| Ok(())),
            "shutdown" => s.shutdown(1.0, &mut |_| Ok(())),
            _ => unreachable!(),
        }
        complete(&mut s, active, false); // Active is consumed exactly once after retirement.
        if retirement == "dead" {
            s.tick(1.0, &|_, _| Probe::Reused, &mut |_| Ok(()));
        }
        if ["dead", "expiry", "shutdown"].contains(&retirement) {
            assert!(s.next_command().is_none());
        } else {
            let c = s.next_command().unwrap();
            assert_eq!(command_title(&c), "b-1");
            complete(&mut s, c, false);
            assert!(s.next_command().is_none());
        }
    }
}
#[test]
fn explicit_retirement_after_lost_ack_purges_atomically_but_cannot_retire_a_takeover() {
    for lost_generation in [false, true] {
        let mut s = RuntimeState::new(&args(), None, 0.0);
        send(&mut s, &snapshot("a"), "a");
        send(&mut s, &notify("a", 1, 1), "a");
        let active = s.next_command().unwrap();
        send(&mut s, &notify("a", 1, 2), "a"); // Its admission ACK may be lost.
        s.closed(
            "a",
            Some(Protocol::Presentation),
            0.0,
            &|_, _| Probe::Match,
            &mut |_| Ok(()),
        );
        let mut retire = notify("a", 1, 3);
        retire["kind"] = json!("retire");
        retire.as_object_mut().unwrap().remove("notification");
        if lost_generation {
            retire["sourceGeneration"] = Value::Null;
        }
        assert_eq!(send(&mut s, &retire, "fresh-unbound")["kind"], "ack");
        assert_eq!(s.diagnostics()["pendingNotifications"], 0);
        complete(&mut s, active, true);
        assert!(s.next_command().is_none());

        let mut takeover = snapshot("a");
        takeover["connectionId"] = json!("takeover");
        assert_eq!(send(&mut s, &takeover, "takeover")["kind"], "ack");
        assert_eq!(send(&mut s, &retire, "fresh-unbound")["reason"], "fenced");
        assert_eq!(s.presentation.diagnostics()["sourceCount"], 1);
    }
}

#[test]
fn temporary_disconnect_retains_admitted_work_and_coincident_maintenance_probes_once() {
    use std::cell::Cell;
    let mut s = RuntimeState::new(&args(), None, 0.0);
    send(&mut s, &snapshot("a"), "a");
    send(&mut s, &notify("a", 1, 1), "a");
    let active = s.next_command().unwrap();
    send(&mut s, &notify("a", 1, 2), "a");
    let probes = Cell::new(0);
    let probe = |_, _| {
        probes.set(probes.get() + 1);
        Probe::Match
    };
    s.tick(1.0, &probe, &mut |_| Ok(()));
    assert_eq!(
        probes.get(),
        0,
        "no queue-driven maintenance while an effect is active"
    );
    s.closed("a", Some(Protocol::Presentation), 2.0, &probe, &mut |_| {
        Ok(())
    });
    complete(&mut s, active, true);
    s.tick(3.0, &probe, &mut |_| Ok(()));
    assert_eq!(probes.get(), 1);
    let retained = s.next_command().unwrap();
    assert_eq!(command_title(&retained), "a-2");
    complete(&mut s, retained, true);
    send(&mut s, &snapshot("b"), "b");
    send(&mut s, &notify("b", 2, 1), "b");
    probes.set(0);
    // Queue dispatch, scheduled maintenance and disconnect expiry coincide.
    s.tick(30_000.0, &probe, &mut |_| Ok(()));
    assert_eq!(
        probes.get(),
        2,
        "one presentation pass across the two sources"
    );
    assert_eq!(s.presentation.diagnostics()["sourceCount"], 1);
}

#[tokio::test(flavor = "current_thread")]
async fn two_sources_share_one_coordinator_but_keep_their_automation_origin() {
    use junction_coordinator::notification::run_with_discovery;
    let path = SocketPath::new();
    let listener = UnixListener::bind(&path.0).unwrap();
    let peer = tokio::spawn(async move {
        for source in ["a", "b"] {
            let (stream, _) = listener.accept().await.unwrap();
            let mut stream = BufReader::new(stream);
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            assert!(line.starts_with("__cmux_automation_origin "));
            assert!(line.ends_with("auth fixture-password\n"));
            stream.get_mut().write_all(b"OK\n").await.unwrap();
            line.clear();
            stream.read_line(&mut line).await.unwrap();
            let command = line.splitn(3, ' ').nth(2).unwrap();
            let request: Value = serde_json::from_str(command).unwrap();
            assert_eq!(
                request["automation_origin"],
                json!({"rule_id":source,"chain":["parent",source]})
            );
            assert_eq!(request["params"]["surface_id"], source);
            assert!(request["params"].get("automation_origin").is_none());
            stream
                .get_mut()
                .write_all(
                    format!("{}\n", json!({"id":request["id"],"ok":true,"result":{}})).as_bytes(),
                )
                .await
                .unwrap();
        }
    });
    let mut s = RuntimeState::new(&args(), None, 0.0);
    for (i, source) in ["a", "b"].iter().enumerate() {
        send(&mut s, &snapshot(source), source);
        let mut message = notify(source, i as u64 + 1, 1);
        message["automationOrigin"] = json!({"rule_id":source,"chain":["parent",source]});
        assert_eq!(send(&mut s, &message, source)["kind"], "ack");
    }
    for _ in 0..2 {
        let command = s.next_command().unwrap();
        let origin: Value = serde_json::from_str(&command.args[5]).unwrap();
        let env = HashMap::from([
            ("CMUX_SOCKET_PASSWORD".into(), "fixture-password".into()),
            (
                "CMUX_AUTOMATION_RULE_ID".into(),
                "wrong-coordinator-origin".into(),
            ),
        ]);
        let result = run_with_discovery(&path.0, &command.args[4], env, Some(origin), || {
            panic!("inherited password wins")
        })
        .await;
        assert!(result.ok);
        complete(&mut s, command, true);
    }
    peer.await.unwrap();
}

#[test]
fn slow_discovery_is_bounded_off_executor_and_does_not_hold_runtime_shutdown_or_open_late_socket() {
    use junction_coordinator::notification::run_with_discovery;
    let path = SocketPath::new();
    let listener = std::os::unix::net::UnixListener::bind(&path.0).unwrap();
    listener.set_nonblocking(true).unwrap();
    let (release, blocked) = std::sync::mpsc::channel();
    let (finished, done) = std::sync::mpsc::channel();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let attempt = run_with_discovery(&path.0, "{}", HashMap::new(), None, move || {
            blocked.recv().unwrap();
            finished.send(()).unwrap();
            Some("late-synthetic-password".into())
        });
        let progress = async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            42
        };
        let (result, progressed) = tokio::join!(attempt, progress);
        assert_eq!(progressed, 42);
        assert_eq!(result.outcome, "timed-out");
        let busy = run_with_discovery(&path.0, "{}", HashMap::new(), None, || {
            panic!("no second blocked thread")
        })
        .await;
        assert_eq!(busy.outcome, "credential-lookup-busy");
    });
    let start = std::time::Instant::now();
    drop(runtime);
    assert!(start.elapsed() < Duration::from_millis(250));
    release.send(()).unwrap();
    done.recv_timeout(Duration::from_secs(1)).unwrap();
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn notification_intake_fences_generation_binding_revision_and_never_creates_statuses() {
    let mut s = RuntimeState::new(&args(), None, 0.0);
    assert_eq!(send(&mut s, &notify("a", 1, 1), "a")["reason"], "fenced");
    send(&mut s, &snapshot("a"), "a");
    assert_eq!(
        send(&mut s, &notify("a", 1, 1), "other-socket")["reason"],
        "fenced"
    );
    assert_eq!(send(&mut s, &notify("a", 2, 1), "a")["reason"], "fenced");
    assert_eq!(
        send(&mut s, &notify("a", 1, 0), "a")["reason"],
        "stale-revision"
    );
    assert_eq!(send(&mut s, &notify("a", 1, 1), "a")["kind"], "ack");
    assert_eq!(
        send(&mut s, &notify("a", 1, 1), "a")["reason"],
        "stale-revision"
    );
    assert!(s.presentation.blocks().as_array().unwrap().is_empty());
}
#[test]
fn public_precision_styles_effects_control_codes_and_bad_native_value_recovery() {
    let original = json!({"producer":" 生产者 ","statuses":[{"key":" Key ","value":"normal\\n"}]});
    assert_eq!(normalize_status_snapshot(&original).unwrap(), original);
    let mut bad = original.clone();
    bad["statuses"][0]["value"] = json!("--deploy");
    assert_eq!(
        normalize_status_snapshot(&bad).unwrap_err(),
        "unsupported-native-value"
    );
    let mut s = RuntimeState::new(&args(), None, 0.0);
    let mut message = snapshot("a");
    message["snapshots"] = json!([original]);
    send(&mut s, &message, "a");
    let before = s.presentation.blocks();
    message["snapshots"] = json!([bad]);
    message["revision"] = json!(1);
    assert_eq!(send(&mut s, &message, "a")["kind"], "rejection");
    assert_eq!(s.presentation.blocks(), before);
    message["snapshots"][0]["statuses"][0]["value"] = json!("recovered");
    assert_eq!(send(&mut s, &message, "a")["kind"], "ack");
    for value in [
        "\t", "\n", "\r\n", "\u{85}", "\u{2028}", "\u{2029}", "\u{1b}", "\0",
    ] {
        let v = json!({"producer":"p","statuses":[{"key":"k","value":format!("x{value}")}]});
        assert!(normalize_status_snapshot(&v).is_err());
    }
    for body in ["a\tb", "a\nb", "a\r\nb"] {
        assert!(
            normalize_notification_request(&json!({"producer":"p","title":"T","body":body}))
                .is_ok()
        );
    }
    for body in ["a\rb", "a\0b", "a\u{1b}b", "a\u{85}b", "a\u{2028}b"] {
        assert!(
            normalize_notification_request(&json!({"producer":"p","title":"T","body":body}))
                .is_err()
        );
    }
    for effects in [
        json!({"command":"run"}),
        json!({"unknown":false}),
        Value::Null,
    ] {
        assert!(normalize_notification_request(
            &json!({"producer":"p","title":"T","effects":effects})
        )
        .is_err());
    }
    for value in [json!(null), json!(1), json!(" ")] {
        assert!(normalize_notification_request(&json!({"producer":"p","title":value})).is_err());
    }
    let mut wrong = snapshot("a");
    wrong["protocol"] = json!("pi-junction.presentation.v1");
    assert_eq!(decode(&wrong).unwrap_err(), "protocol");
}

#[test]
fn normalized_byte_field_and_source_limits_are_exact_before_output_defaults() {
    let minimal = json!({"producer":"p","statuses":[{"key":"k","value":"🦀".repeat(256)}]});
    assert!(normalize_status_snapshot(&minimal).is_ok());
    let mut over = minimal.clone();
    over["statuses"][0]["value"] = json!("🦀".repeat(256) + "x");
    assert!(normalize_status_snapshot(&over).is_err());
    let mut event = json!({"producer":"p","statuses":(0..8).map(|i|json!({"key":i.to_string(),"value":"x".repeat(900)})).collect::<Vec<_>>()});
    let base = event.to_string().len();
    let extra = 8192 - base;
    let current = event["statuses"][0]["value"].as_str().unwrap().to_owned();
    // Spread remaining bytes without exceeding any value's 1024-byte cap.
    let mut remaining = extra;
    for entry in event["statuses"].as_array_mut().unwrap() {
        let n = remaining.min(124);
        entry["value"] = json!(current.clone() + &"y".repeat(n));
        remaining -= n;
    }
    assert_eq!(remaining, 0);
    assert_eq!(event.to_string().len(), 8192);
    assert!(normalize_status_snapshot(&event).is_ok());
    let last = event["statuses"][7]["value"].as_str().unwrap().to_owned();
    event["statuses"][7]["value"] = json!(last + "z");
    assert_eq!(
        normalize_status_snapshot(&event).unwrap_err(),
        "event-limit"
    );
    let mut notification =
        json!({"producer":"p","title":"é".repeat(128),"body":"🦀".repeat(1024),"effects":{}});
    assert!(normalize_notification_request(&notification).is_ok());
    notification["body"] = json!("🦀".repeat(1024) + "x");
    assert!(normalize_notification_request(&notification).is_err());
    let mut s = RuntimeState::new(&args(), None, 0.0);
    let mut message = snapshot("a");
    message["snapshots"]=json!((0..64).map(|i|json!({"producer":format!("p{i:02}"),"statuses":(0..8).map(|n|json!({"key":n.to_string(),"value":"V"})).collect::<Vec<_>>()})).collect::<Vec<_>>());
    assert_eq!(send(&mut s, &message, "a")["kind"], "ack");
    let before = s.presentation.blocks();
    message["revision"] = json!(1);
    message["snapshots"][0]["statuses"]
        .as_array_mut()
        .unwrap()
        .push(json!({"key":"ninth","value":"V"}));
    assert_eq!(send(&mut s, &message, "a")["kind"], "rejection");
    assert_eq!(s.presentation.blocks(), before);
    message["snapshots"] = json!([]);
    assert_eq!(send(&mut s, &message, "a")["kind"], "ack");
    assert_eq!(s.presentation.blocks(), json!([]));
}

#[test]
fn every_effect_boolean_and_omission_reaches_native_params_without_producer_or_focused_target() {
    use junction_coordinator::notification::{notification_args, PendingNotification};
    for effect in [
        "desktop",
        "sound",
        "record",
        "markUnread",
        "reorderWorkspace",
        "paneFlash",
        "command",
    ] {
        for value in [false, true] {
            let mut effects = json!({});
            effects[effect] = json!(value);
            let request = json!({"producer":"p","title":"T","effects":effects});
            let n = PendingNotification {
                source_id: "source".into(),
                generation: 1,
                surface: "origin".into(),
                request,
                automation_origin: None,
            };
            let args = notification_args(
                &json!({"socketPath":"socket","workspaceId":"workspace"}),
                &n,
            );
            let params: Value = serde_json::from_str(&args[4]).unwrap();
            assert_eq!(
                params,
                json!({"title":"T","effects":effects,"surface_id":"origin","workspace_id":"workspace"})
            );
        }
    }
    let n = PendingNotification {
        source_id: "source".into(),
        generation: 1,
        surface: "origin".into(),
        request: json!({"producer":"p","title":"T"}),
        automation_origin: None,
    };
    let args = notification_args(
        &json!({"socketPath":"socket","workspaceId":"workspace"}),
        &n,
    );
    let params: Value = serde_json::from_str(&args[4]).unwrap();
    assert!(params.get("effects").is_none());
}

static SOCKET: AtomicUsize = AtomicUsize::new(0);
struct SocketPath(String);
impl SocketPath {
    fn new() -> Self {
        Self(format!(
            "/tmp/jn-{}-{}",
            std::process::id(),
            SOCKET.fetch_add(1, Ordering::Relaxed)
        ))
    }
}
impl Drop for SocketPath {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn malformed_notification_dispatch_never_falls_through_to_the_retrying_cli() {
    for args in [
        vec![
            "--socket",
            "fake-socket",
            "rpc",
            "notification.create",
            "{}",
        ],
        vec![
            "--socket",
            "fake-socket",
            "--new-flag",
            "rpc",
            "notification.create",
            "{}",
            "null",
        ],
    ] {
        let args = args.into_iter().map(str::to_owned).collect::<Vec<_>>();
        let result = junction_coordinator::commands::run("/must-not-execute", &args).await;
        assert_eq!(result.outcome, "invalid-request");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn one_attempt_on_success_overloaded_denial_bad_frame_mismatched_id_eof_and_timeout() {
    for mode in [
        "success",
        "overloaded",
        "denied",
        "malformed",
        "mismatch",
        "eof",
        "timeout",
    ] {
        let path = SocketPath::new();
        let listener = UnixListener::bind(&path.0).unwrap();
        let peer = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut stream = BufReader::new(stream);
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], "notification.create");
            assert_eq!(request["params"]["surface_id"], "source-surface");
            assert_eq!(request["params"]["effects"]["desktop"], false);
            assert!(request["params"].get("producer").is_none());
            assert!(request["params"]["effects"].get("sound").is_none());
            let reply=match mode {
                "success"=>json!({"id":request["id"],"ok":true,"result":{"id":null}}).to_string(),
                "overloaded"=>json!({"id":request["id"],"ok":false,"error":{"code":"overloaded","data":{"retry_after_ms":1}}}).to_string(),
                "denied"=>"ERROR: Access denied".into(),
                "malformed"=>"{".into(),
                "mismatch"=>json!({"id":"other","ok":true,"result":{}}).to_string(),
                "eof"=>return,
                "timeout"=>{tokio::time::sleep(Duration::from_millis(2100)).await;return;},_=>unreachable!(),
            };
            stream
                .get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
            line.clear();
            assert_eq!(
                stream.read_line(&mut line).await.unwrap(),
                0,
                "must not send a second request"
            );
            assert!(
                tokio::time::timeout(Duration::from_millis(30), listener.accept())
                    .await
                    .is_err(),
                "must not reconnect"
            );
        });
        let params=json!({"workspace_id":"workspace","surface_id":"source-surface","title":"T","body":"a\t\r\nb","effects":{"desktop":false}}).to_string();
        let result = run_with_authorization(&path.0, &params, &Authorization::default()).await;
        assert_eq!(result.ok, mode == "success", "{mode}");
        peer.await.unwrap();
    }
}
#[tokio::test(flavor = "current_thread")]
async fn auth_capability_password_and_automation_controls_are_preserved() {
    let env = HashMap::from([
        ("CMUX_SOCKET_CAPABILITY".into(), "fixture-capability".into()),
        ("CMUX_SOCKET_PASSWORD".into(), "fixture-password\n".into()),
        ("CMUX_AUTOMATION_RULE_ID".into(), "rule".into()),
        (
            "CMUX_AUTOMATION_CHAIN".into(),
            "[\"parent\",\"rule\"]".into(),
        ),
    ]);
    let auth = Authorization::from_environment(&env, Some("not-used")).unwrap();
    assert_eq!(auth.password.as_deref(), Some("fixture-password"));
    let path = SocketPath::new();
    let listener = UnixListener::bind(&path.0).unwrap();
    let peer = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut stream = BufReader::new(stream);
        for stage in 0..2 {
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            let line = line
                .strip_prefix("_cmux_capability_v1 fixture-capability __cmux_automation_origin ")
                .unwrap();
            let (origin, command) = line.split_once(' ').unwrap();
            assert_eq!(
                origin,
                "eyJydWxlX2lkIjoicnVsZSIsImNoYWluIjpbInBhcmVudCIsInJ1bGUiXX0="
            );
            if stage == 0 {
                assert_eq!(command, "auth fixture-password\n");
                stream.get_mut().write_all(b"OK\n").await.unwrap();
            } else {
                let request: Value = serde_json::from_str(command).unwrap();
                assert_eq!(
                    request["automation_origin"],
                    json!({"rule_id":"rule","chain":["parent","rule"]})
                );
                stream
                    .get_mut()
                    .write_all(
                        format!(
                            "{}\n",
                            json!({"id":request["id"],"ok":true,"result":{"id":null}})
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            }
        }
    });
    assert!(run_with_authorization(&path.0, "{}", &auth).await.ok);
    peer.await.unwrap();
    let mut bad = env.clone();
    bad.insert("CMUX_SOCKET_CAPABILITY".into(), "bad\ncontrol".into());
    assert!(Authorization::from_environment(&bad, None).is_err());
    let mut bad = env;
    bad.insert("CMUX_SOCKET_PASSWORD".into(), "bad\ncontrol".into());
    assert!(Authorization::from_environment(&bad, None).is_err());

    let auth = Authorization {
        password: Some("fixture-password".into()),
        ..Authorization::default()
    };
    let path = SocketPath::new();
    let listener = UnixListener::bind(&path.0).unwrap();
    let peer = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut stream = BufReader::new(stream);
        let mut line = String::new();
        stream.read_line(&mut line).await.unwrap();
        assert_eq!(line, "auth fixture-password\n");
        stream
            .get_mut()
            .write_all(b"ERROR: Access denied\n")
            .await
            .unwrap();
        line.clear();
        assert_eq!(
            stream.read_line(&mut line).await.unwrap(),
            0,
            "denied auth must never send a notification"
        );
    });
    let result = run_with_authorization(&path.0, "{}", &auth).await;
    assert!(!result.ok);
    assert_eq!(result.outcome, "authorization-failed");
    peer.await.unwrap();
}
