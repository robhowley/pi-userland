//! Transport, OS-resource, and command-runner coverage. Real Unix socket cases
//! skip only when the host explicitly denies socket creation.
use junction_coordinator::{
    args::Args,
    commands,
    framing::{Decoder, Protocol},
    lifecycle_protocol,
    process::process_start_ms,
    runtime::now_ms,
    storage::{LedgerStore, WorkspaceLock},
};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io::{self, Read},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    process::{Child, Command},
};

struct TestDirectory(PathBuf);
impl TestDirectory {
    fn new() -> Self {
        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let path = Path::new("target").join(format!(
            "junction-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn join(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}
impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixtures() -> Value {
    serde_json::from_str(include_str!(
        "../../extensions/cmux-junction/wire-fixtures/v1.json"
    ))
    .unwrap()
}
fn target() -> Value {
    fixtures()["target"].clone()
}
fn lifecycle_snapshot() -> Value {
    fixtures()["valid"][0]["message"].clone()
}
fn presentation_snapshot() -> Value {
    json!({
        "protocol":"pi-junction.presentation.v2","kind":"snapshot",
        "workspaceId":target()["workspaceId"],"surfaceId":"surface-a",
        "sessionId":"session-a","runtimeId":"runtime-a","pid":1234,
        "processStartedAt":1_700_000_000_000_u64,"connectionId":"connection-a",
        "sourceGeneration":null,"revision":0,"snapshots":[]
    })
}
fn line(value: &Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(value).unwrap();
    bytes.push(b'\n');
    bytes
}

#[test]
fn framing_handles_split_utf8_and_multiple_lifecycle_frames() {
    let mut message = lifecycle_snapshot();
    message["surfaceId"] = json!("surface-é");
    let bytes = line(&message);
    let split = bytes.iter().position(|byte| *byte == 0xc3).unwrap() + 1;
    let mut decoder = Decoder::new(target());
    assert!(decoder.feed(&bytes[..split]).is_empty());
    let frames = decoder.feed(&bytes[split..]);
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].message, message);
    assert_eq!(frames[0].protocol, Protocol::Lifecycle);
    let doubled = [bytes.as_slice(), bytes.as_slice()].concat();
    assert_eq!(decoder.feed(&doubled).len(), 2);
    assert!(!decoder.closed());
}

#[test]
fn framing_preserves_a_burst_of_twenty_four_lifecycle_revisions() {
    let mut bytes = Vec::new();
    for revision in 0..24 {
        let mut message = lifecycle_snapshot();
        message["revision"] = json!(revision);
        if revision > 0 {
            message["ownerGeneration"] = json!(1);
        }
        bytes.extend(line(&message));
    }
    let mut decoder = Decoder::new(target());
    let frames = decoder.feed(&bytes);
    assert_eq!(frames.len(), 24);
    for (revision, frame) in frames.iter().enumerate() {
        assert_eq!(frame.message["revision"], revision);
    }
    assert!(!decoder.closed());
}

#[test]
fn framing_pins_protocol_and_counts_malformed_messages() {
    let mut decoder = Decoder::new(target());
    assert_eq!(decoder.feed(&line(&lifecycle_snapshot())).len(), 1);
    for index in 0..3 {
        assert!(decoder.feed(&line(&presentation_snapshot())).is_empty());
        assert_eq!(decoder.closed(), index == 2);
    }
    assert_eq!(decoder.protocol(), Some(Protocol::Lifecycle));
}

#[test]
fn presentation_allows_one_unacknowledged_message_per_socket() {
    let bytes = line(&presentation_snapshot());
    let mut decoder = Decoder::new(target());
    assert_eq!(decoder.feed(&bytes).len(), 1);
    decoder.acknowledged();
    assert_eq!(decoder.feed(&bytes).len(), 1);
    assert!(!decoder.closed());
    assert!(decoder.feed(&bytes).is_empty());
    assert!(decoder.closed());
}

#[test]
fn incomplete_frame_limits_match_the_selected_protocol() {
    let mut lifecycle = Decoder::new(target());
    assert_eq!(lifecycle.feed(&line(&lifecycle_snapshot())).len(), 1);
    assert!(lifecycle.feed(&vec![b' '; 16 * 1024]).is_empty());
    assert!(!lifecycle.closed());
    lifecycle.feed(b" ");
    assert!(lifecycle.closed());

    let mut producer = Decoder::new(target());
    assert_eq!(producer.feed(&line(&presentation_snapshot())).len(), 1);
    producer.feed(&vec![b' '; 528 * 1024]);
    assert!(!producer.closed());
    producer.feed(b" ");
    assert!(producer.closed());

    let mut unknown = Decoder::new(target());
    unknown.feed(b"{");
    unknown.feed(&vec![b' '; 528 * 1024 - 1]);
    assert!(!unknown.closed());
    unknown.feed(b" ");
    assert!(unknown.closed());

    let mut garbage = Decoder::new(target());
    garbage.feed(&vec![b'x'; 16 * 1024 + 1]);
    assert!(garbage.closed());
}

#[test]
fn complete_frames_use_their_protocols_byte_limit() {
    let mut producer = line(&presentation_snapshot());
    producer.pop();
    producer.resize(
        junction_coordinator::presentation_protocol::MAX_REQUEST_BYTES,
        b' ',
    );
    producer.push(b'\n');
    let mut decoder = Decoder::new(target());
    assert_eq!(decoder.feed(&producer).len(), 1);
    assert!(!decoder.closed());
    decoder.acknowledged();
    producer.insert(producer.len() - 1, b' ');
    assert!(decoder.feed(&producer).is_empty());

    let mut lifecycle = line(&lifecycle_snapshot());
    lifecycle.pop();
    lifecycle.resize(lifecycle_protocol::MAX_LIFECYCLE_FRAME_BYTES, b' ');
    lifecycle.push(b'\n');
    let mut decoder = Decoder::new(target());
    assert_eq!(decoder.feed(&lifecycle).len(), 1);
    lifecycle.insert(lifecycle.len() - 1, b' ');
    assert!(decoder.feed(&lifecycle).is_empty());
}

#[test]
fn frame_limit_holds_incomplete_utf8_until_the_codepoint_finishes() {
    for (spaces, closes_when_complete) in [(16_383, true), (16_382, false)] {
        let mut decoder = Decoder::new(target());
        assert_eq!(decoder.feed(&line(&lifecycle_snapshot())).len(), 1);
        decoder.feed(&vec![b' '; spaces]);
        decoder.feed(&[0xc3]);
        assert!(!decoder.closed(), "unfinished UTF-8 must remain buffered");
        decoder.feed(&[0xa9]);
        assert_eq!(decoder.closed(), closes_when_complete);
    }
}

#[test]
fn rejects_later_frames_after_third_malformed_line_in_the_same_chunk() {
    let mut decoder = Decoder::new(target());
    let bytes = [
        b"not-json\nnot-json\nnot-json\n".as_slice(),
        &line(&lifecycle_snapshot()),
    ]
    .concat();
    let frames = decoder.feed(&bytes);
    assert!(frames.is_empty());
    assert!(decoder.closed());
    assert!(decoder.feed(&line(&lifecycle_snapshot())).is_empty());
}

#[test]
fn workspace_lock_is_exclusive_released_and_private() {
    let directory = TestDirectory::new();
    let lock_path = directory.join("private/target.lock");
    let first = WorkspaceLock::acquire(&lock_path).unwrap().unwrap();
    assert!(WorkspaceLock::acquire(&lock_path).unwrap().is_none());
    assert_eq!(
        fs::metadata(&lock_path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        fs::metadata(lock_path.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    drop(first);
    assert!(WorkspaceLock::acquire(&lock_path).unwrap().is_some());
}

#[test]
fn ledger_replaces_atomically_and_keeps_private_permissions() {
    let directory = TestDirectory::new();
    let path = directory.join("private/ledger.json");
    let mut store = LedgerStore::new(&path);
    assert!(store.read().is_none());
    store.write(&json!({"revision":1})).unwrap();
    let mut original_handle = File::open(&path).unwrap();
    store.write(&json!({"revision":2,"label":"é"})).unwrap();
    assert_eq!(store.read(), Some(json!({"revision":2,"label":"é"})));
    let mut old = String::new();
    original_handle.read_to_string(&mut old).unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&old).unwrap(),
        json!({"revision":1})
    );
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        fs::metadata(path.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
}

#[test]
fn failed_ledger_replacement_retains_the_previous_committed_value() {
    let directory = TestDirectory::new();
    let path = directory.join("ledger.json");
    let mut store = LedgerStore::new(&path);
    store.write(&json!({"committed":1})).unwrap();
    fs::create_dir(format!("{}.tmp-{}", path.display(), std::process::id())).unwrap();
    assert!(store.write(&json!({"committed":2})).is_err());
    assert_eq!(store.read(), Some(json!({"committed":1})));
    fs::write(&path, b"interrupted foreign write").unwrap();
    assert!(store.read().is_none());
}

#[test]
fn arguments_preserve_paths_and_reject_duplicate_unknown_or_missing_keys() {
    let values: Vec<String> = [
        "--lock",
        "/tmp/with space/lock",
        "--listen",
        "/tmp/with space/socket",
        "--ledger",
        "/tmp/with space/ledger",
        "--cmux-socket",
        "/tmp/cmux socket",
        "--workspace",
        "workspace-a",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    let args = Args::parse(&values).unwrap();
    assert_eq!(args.lock, Path::new("/tmp/with space/lock"));
    assert_eq!(args.cmux_socket, "/tmp/cmux socket");
    assert_eq!(
        args.target(),
        json!({"socketPath":"/tmp/cmux socket","workspaceId":"workspace-a"})
    );
    assert!(Args::parse(&values[..8]).is_err());
    let mut duplicate = values.clone();
    duplicate[8] = "--lock".into();
    assert!(Args::parse(&duplicate).is_err());
    let mut unknown = values.clone();
    unknown[8] = "--unknown".into();
    assert!(Args::parse(&unknown).is_err());
    let mut malformed_reservation = values;
    malformed_reservation.extend(["--description-reservation".into(), "not-json".into()]);
    assert!(Args::parse(&malformed_reservation).is_err());
}

#[test]
fn command_arguments_keep_status_labels_and_paths_as_single_values() {
    let target = json!({"socketPath":"/tmp/socket; touch nope","workspaceId":"workspace $(nope)"});
    for (state, label, icon, color, priority) in [
        ("idle", "Idle", "pause.circle.fill", "#8E8E93", "0"),
        ("thinking", "Thinking", "brain", "#4C8DFF", "0"),
        (
            "tool-running",
            "Tool running: bash",
            "wrench.fill",
            "#4C8DFF",
            "0",
        ),
        (
            "awaiting-input",
            "Needs input",
            "bell.fill",
            "#FF9F0A",
            "100",
        ),
        ("compacting", "Compacting", "trash.fill", "#4C8DFF", "0"),
        (
            "error",
            "Error",
            "exclamationmark.triangle.fill",
            "#FF453A",
            "100",
        ),
        ("unknown", "Unknown", "questionmark.circle", "#8E8E93", "50"),
    ] {
        assert_eq!(
            commands::status_args(&target, &json!({"state":state,"label":label})),
            vec![
                "--socket",
                "/tmp/socket; touch nope",
                "set-status",
                "pi-junction",
                label,
                "--workspace",
                "workspace $(nope)",
                "--icon",
                icon,
                "--color",
                color,
                "--priority",
                priority
            ],
            "{state}"
        );
    }
    assert_eq!(
        commands::status_args(
            &target,
            &json!({"state":"awaiting-input","label":"Needs input; $(false)"})
        ),
        vec![
            "--socket",
            "/tmp/socket; touch nope",
            "set-status",
            "pi-junction",
            "Needs input; $(false)",
            "--workspace",
            "workspace $(nope)",
            "--icon",
            "bell.fill",
            "--color",
            "#FF9F0A",
            "--priority",
            "100"
        ]
    );
    assert_eq!(
        commands::status_args(&target, &json!({"state":null,"label":null})),
        vec![
            "--socket",
            "/tmp/socket; touch nope",
            "clear-status",
            "pi-junction",
            "--workspace",
            "workspace $(nope)"
        ]
    );
}

#[tokio::test(flavor = "current_thread")]
async fn runner_preserves_arguments_and_reports_real_exit_outcomes() {
    let payload = "spaces; literal $(false) 'quotes'";
    let delivered = commands::run("/bin/echo", &[payload.into()]).await;
    assert!(delivered.ok);
    assert_eq!(delivered.outcome, "delivered");
    assert_eq!(delivered.stdout, format!("{payload}\n").as_bytes());
    let failed = commands::run("/bin/sh", &["-c".into(), "exit 23".into()]).await;
    assert_eq!(failed.outcome, "exit-failed");
    assert!(!failed.ok);
    let signaled = commands::run("/bin/sh", &["-c".into(), "kill -TERM $$".into()]).await;
    assert_eq!(signaled.outcome, "signaled");
    let missing = commands::run("/no/such/junction-test-binary", &[]).await;
    assert_eq!(missing.outcome, "spawn-failed");
}

#[tokio::test(flavor = "current_thread")]
async fn runner_enforces_status_output_limit() {
    let args = [
        "-c".into(),
        "i=0; while [ \"$i\" -lt 17 ]; do printf '%04096d' 0; i=$((i+1)); done".into(),
    ];
    let status = commands::run("/bin/sh", &args).await;
    assert!(!status.ok);
    assert_eq!(status.outcome, "spawn-failed");
}

#[tokio::test(flavor = "current_thread")]
async fn runner_timeouts_kill_a_process_that_ignores_sigterm() {
    let args = ["-c".into(), "trap '' TERM; exec /bin/sleep 30".into()];
    let result = tokio::time::timeout(Duration::from_secs(4), commands::run("/bin/sh", &args))
        .await
        .expect("timeout must be bounded even when SIGTERM is ignored");
    assert_eq!(result.outcome, "timed-out");
    assert!(!result.ok);
}

fn unix_socket_permission(directory: &TestDirectory) -> bool {
    let path = directory.join("permission.sock");
    match std::os::unix::net::UnixListener::bind(&path) {
        Ok(listener) => {
            drop(listener);
            fs::remove_file(path).unwrap();
            true
        }
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            eprintln!(
                "SKIP real Unix runtime integration: host denied Unix socket creation: {error}"
            );
            false
        }
        Err(error) => panic!("Unix socket preflight failed: {error}"),
    }
}

fn spawn_runtime(directory: &TestDirectory, delay: bool) -> Child {
    spawn_runtime_with_script(directory, if delay { "/bin/sleep 0.2" } else { ":" })
}

fn spawn_runtime_with_script(directory: &TestDirectory, script: &str) -> Child {
    let cmux = directory.join("cmux");
    fs::write(
        &cmux,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" >> \"$JUNCTION_TEST_COMMAND_LOG\"\n{}\nprintf 'OK\\n'\nexit 0\n",
            script
        ),
    )
    .unwrap();
    fs::set_permissions(&cmux, fs::Permissions::from_mode(0o700)).unwrap();
    Command::new(env!("CARGO_BIN_EXE_pi-junction-coordinator"))
        .args([
            "--lock".into(),
            directory.join("coordinator.lock"),
            "--listen".into(),
            directory.join("coordinator.sock"),
            "--ledger".into(),
            directory.join("ledger.json"),
            "--cmux-socket".into(),
            PathBuf::from(target()["socketPath"].as_str().unwrap()),
            "--workspace".into(),
            PathBuf::from(target()["workspaceId"].as_str().unwrap()),
        ])
        .env("CMUX_BUNDLED_CLI_PATH", cmux)
        .env("CMUX_SOCKET_PASSWORD", "junction-fixture-password")
        .env("CMUX_SOCKET_CAPABILITY", "")
        .env("CMUX_AUTOMATION_RULE_ID", "")
        .env("CMUX_AUTOMATION_CHAIN", "")
        .env("JUNCTION_TEST_COMMAND_LOG", directory.join("commands.log"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap()
}

async fn connect_runtime(directory: &TestDirectory, child: &mut Child) -> UnixStream {
    let started = Instant::now();
    loop {
        match UnixStream::connect(directory.join("coordinator.sock")).await {
            Ok(stream) => return stream,
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) => {}
            Err(error) => panic!("runtime connection failed: {error}"),
        }
        assert!(
            child.try_wait().unwrap().is_none(),
            "coordinator exited before listening"
        );
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "coordinator did not listen"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn current_snapshot() -> Value {
    let mut message = lifecycle_snapshot();
    let pid = std::process::id() as i32;
    let now = now_ms();
    message["pid"] = json!(pid);
    message["processStartedAt"] = json!(process_start_ms(pid).unwrap());
    message["sentAt"] = json!(now);
    message["transitionAt"] = json!(now);
    message
}

fn current_producer_snapshot() -> Value {
    let mut message = presentation_snapshot();
    let pid = std::process::id() as i32;
    message["pid"] = json!(pid);
    message["processStartedAt"] = json!(process_start_ms(pid).unwrap());
    message["snapshots"] =
        json!([{"producer":"check","statuses":[{"key":"test","value":"Passed"}]}]);
    message
}

#[tokio::test(flavor = "current_thread")]
async fn real_runtime_producer_reconnect_and_disconnect_clear_only_its_output() {
    let directory = TestDirectory::new();
    if !unix_socket_permission(&directory) {
        return;
    }
    let mut child = spawn_runtime(&directory, false);
    let mut first = BufReader::new(connect_runtime(&directory, &mut child).await);
    let mut message = current_producer_snapshot();
    assert_eq!(
        response(&mut first, &message).await,
        junction_coordinator::presentation_protocol::ack(&message, 1)
    );

    let mut second = BufReader::new(connect_runtime(&directory, &mut child).await);
    message["sourceGeneration"] = json!(1);
    message["revision"] = json!(1);
    assert_eq!(
        response(&mut second, &message).await["acceptedGeneration"],
        1
    );
    message["revision"] = json!(2);
    let rejected = response(&mut first, &message).await;
    assert_eq!(rejected["kind"], "rejection");
    assert_eq!(rejected["reason"], "fenced");
    drop(first);
    assert_eq!(response(&mut second, &message).await["acceptedRevision"], 2);
    assert!(child.try_wait().unwrap().is_none());
    drop(second);
    let status = tokio::time::timeout(Duration::from_secs(9), child.wait())
        .await
        .expect("producer disconnect must retire after grace")
        .unwrap();
    assert!(status.success());
    let commands = fs::read_to_string(directory.join("commands.log")).unwrap();
    assert!(commands.contains("Passed"));
    assert_eq!(commands.matches("set-status\n").count(), 1);
    assert_eq!(commands.matches("clear-status\n").count(), 1);
    assert!(commands.contains("pi-junction-producer-v1-"));
    assert!(!commands.contains("\npi-junction\n"));
    assert!(!directory.join("ledger.json").exists());
    assert!(!directory.join("coordinator.sock").exists());
    assert!(WorkspaceLock::acquire(&directory.join("coordinator.lock"))
        .unwrap()
        .is_some());
}

#[tokio::test(flavor = "current_thread")]
async fn real_runtime_producer_withdrawal_keeps_owner_until_goodbye_ack_is_written() {
    let directory = TestDirectory::new();
    if !unix_socket_permission(&directory) {
        return;
    }
    let mut child = spawn_runtime(&directory, false);
    let mut stream = BufReader::new(connect_runtime(&directory, &mut child).await);
    let mut message = current_producer_snapshot();
    assert_eq!(
        response(&mut stream, &message).await["acceptedGeneration"],
        1
    );
    wait_for_command(&directory, "Passed").await;
    message["sourceGeneration"] = json!(1);
    message["revision"] = json!(1);
    message["snapshots"] = json!([]);
    assert_eq!(response(&mut stream, &message).await["acceptedRevision"], 1);
    assert!(child.try_wait().unwrap().is_none());
    message["kind"] = json!("goodbye");
    message["revision"] = json!(2);
    message.as_object_mut().unwrap().remove("snapshots");
    assert_eq!(
        response(&mut stream, &message).await["acceptedKind"],
        "goodbye"
    );
    let status = tokio::time::timeout(Duration::from_secs(3), child.wait())
        .await
        .expect("producer goodbye must flush its ack before exit")
        .unwrap();
    assert!(status.success());
    let commands = fs::read_to_string(directory.join("commands.log")).unwrap();
    assert_eq!(commands.matches("set-status\n").count(), 1);
    assert_eq!(commands.matches("clear-status\n").count(), 1);
    assert!(!directory.join("ledger.json").exists());
    assert!(!directory.join("coordinator.sock").exists());
}

#[tokio::test(flavor = "current_thread")]
async fn real_runtime_shutdown_joins_active_producer_set_before_clearing_its_key() {
    let directory = TestDirectory::new();
    if !unix_socket_permission(&directory) {
        return;
    }
    let mut child = spawn_runtime(&directory, true);
    let mut stream = BufReader::new(connect_runtime(&directory, &mut child).await);
    let message = current_producer_snapshot();
    assert_eq!(response(&mut stream, &message).await["kind"], "ack");
    wait_for_command(&directory, "set-status").await;
    assert_eq!(
        unsafe { libc::kill(child.id().unwrap() as i32, libc::SIGTERM) },
        0
    );
    let status = tokio::time::timeout(Duration::from_secs(4), child.wait())
        .await
        .expect("active set and cleanup are bounded")
        .unwrap();
    assert!(status.success());
    let commands = fs::read_to_string(directory.join("commands.log")).unwrap();
    assert_eq!(commands.matches("set-status\n").count(), 1);
    assert_eq!(commands.matches("clear-status\n").count(), 1);
    let keys: Vec<_> = commands
        .lines()
        .filter(|line| line.starts_with("pi-junction-producer-v1-"))
        .collect();
    assert_eq!(keys.len(), 2);
    assert_eq!(keys[0], keys[1]);
    assert!(!directory.join("ledger.json").exists());
}

#[tokio::test(flavor = "current_thread")]
async fn real_runtime_shutdown_cleanup_has_a_total_budget_even_when_clears_timeout() {
    let directory = TestDirectory::new();
    if !unix_socket_permission(&directory) {
        return;
    }
    let mut child = spawn_runtime_with_script(
        &directory,
        "if [ \"$3\" = clear-status ]; then exec /bin/sleep 30; fi",
    );
    let mut stream = BufReader::new(connect_runtime(&directory, &mut child).await);
    let mut message = current_producer_snapshot();
    for i in 0..3 {
        message["snapshots"][0]["statuses"]
            .as_array_mut()
            .unwrap()
            .push(json!({"key":format!("item-{i}"),"value":format!("Item {i}")}));
    }
    assert_eq!(response(&mut stream, &message).await["kind"], "ack");
    let started = Instant::now();
    loop {
        let log = fs::read_to_string(directory.join("commands.log")).unwrap_or_default();
        if log.matches("set-status\n").count() == 4 {
            break;
        }
        assert!(started.elapsed() < Duration::from_secs(3));
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let started = Instant::now();
    assert_eq!(
        unsafe { libc::kill(child.id().unwrap() as i32, libc::SIGTERM) },
        0
    );
    let status = tokio::time::timeout(Duration::from_secs(6), child.wait())
        .await
        .expect("shutdown must not spend two seconds per tracked key")
        .unwrap();
    assert!(status.success());
    assert!(started.elapsed() < Duration::from_secs(6));
    let commands = fs::read_to_string(directory.join("commands.log")).unwrap();
    assert_eq!(commands.matches("set-status\n").count(), 4);
    assert_eq!(commands.matches("clear-status\n").count(), 2);
    assert!(!commands.contains("\npi-junction\n"));
}

#[tokio::test(flavor = "current_thread")]
async fn real_runtime_automatic_cleanup_is_bounded_when_producer_clears_fail_or_timeout() {
    for script in [
        "if [ \"$3\" = clear-status ]; then exit 1; fi",
        "if [ \"$3\" = clear-status ]; then exec /bin/sleep 30; fi",
    ] {
        let directory = TestDirectory::new();
        if !unix_socket_permission(&directory) {
            return;
        }
        let mut child = spawn_runtime_with_script(&directory, script);
        let mut stream = BufReader::new(connect_runtime(&directory, &mut child).await);
        let mut message = current_producer_snapshot();
        for i in 0..3 {
            message["snapshots"][0]["statuses"]
                .as_array_mut()
                .unwrap()
                .push(json!({"key":format!("item-{i}"),"value":format!("Item {i}")}));
        }
        assert_eq!(response(&mut stream, &message).await["kind"], "ack");
        let started = Instant::now();
        loop {
            let log = fs::read_to_string(directory.join("commands.log")).unwrap_or_default();
            if log.matches("set-status\n").count() == 4 {
                break;
            }
            assert!(started.elapsed() < Duration::from_secs(3));
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        message["kind"] = json!("goodbye");
        message["sourceGeneration"] = json!(1);
        message["revision"] = json!(1);
        message.as_object_mut().unwrap().remove("snapshots");
        assert_eq!(response(&mut stream, &message).await["kind"], "ack");
        drop(stream);
        let status = tokio::time::timeout(Duration::from_secs(7), child.wait())
            .await
            .expect("automatic cleanup must exit without successful producer clears")
            .unwrap();
        assert!(status.success());
        let commands = fs::read_to_string(directory.join("commands.log")).unwrap();
        assert_eq!(commands.matches("set-status\n").count(), 4);
        let clears = commands.matches("clear-status\n").count();
        // One live clear may start before the goodbye ACK notification arrives,
        // followed by at most one bounded cleanup attempt per tracked key.
        assert!((1..=5).contains(&clears), "{clears} clears");
        assert!(!commands.contains("\npi-junction\n"));
        assert!(!directory.join("ledger.json").exists());
        assert!(!directory.join("coordinator.sock").exists());
        assert!(WorkspaceLock::acquire(&directory.join("coordinator.lock"))
            .unwrap()
            .is_some());
    }
}

async fn response(stream: &mut BufReader<UnixStream>, message: &Value) -> Value {
    stream.get_mut().write_all(&line(message)).await.unwrap();
    let mut text = String::new();
    let count = tokio::time::timeout(Duration::from_secs(3), stream.read_line(&mut text))
        .await
        .expect("coordinator response deadline")
        .unwrap();
    assert!(count > 0, "coordinator closed without acknowledging");
    serde_json::from_str(&text).unwrap()
}

async fn wait_for_command(directory: &TestDirectory, expected: &str) {
    let started = Instant::now();
    loop {
        if fs::read_to_string(directory.join("commands.log"))
            .unwrap_or_default()
            .contains(expected)
        {
            return;
        }
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "expected cmux command {expected}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test(flavor = "current_thread")]
async fn real_runtime_acknowledges_reconnects_and_clears_before_exiting() {
    let directory = TestDirectory::new();
    if !unix_socket_permission(&directory) {
        return;
    }
    let mut child = spawn_runtime(&directory, false);
    let mut first = BufReader::new(connect_runtime(&directory, &mut child).await);
    assert_eq!(
        fs::metadata(directory.join("coordinator.sock"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    let mut message = current_snapshot();
    let acknowledgement = response(&mut first, &message).await;
    assert_eq!(
        acknowledgement,
        lifecycle_protocol::create_ack(&message, &json!(1), &json!(0))
    );
    wait_for_command(&directory, "set-status").await;
    let ledger = LedgerStore::new(directory.join("ledger.json"))
        .read()
        .unwrap();
    assert_eq!(ledger["owners"].as_array().unwrap().len(), 1);

    let mut second = BufReader::new(connect_runtime(&directory, &mut child).await);
    message["ownerGeneration"] = json!(1);
    message["revision"] = json!(1);
    assert_eq!(
        response(&mut second, &message).await["acceptedGeneration"],
        1
    );
    drop(first);
    message["revision"] = json!(2);
    assert_eq!(response(&mut second, &message).await["acceptedRevision"], 2);
    let ledger = LedgerStore::new(directory.join("ledger.json"))
        .read()
        .unwrap();
    assert_eq!(ledger["owners"][0]["connected"], true);

    let mut goodbye = fixtures()["valid"][1]["message"].clone();
    for field in ["pid", "processStartedAt", "sentAt"] {
        goodbye[field] = message[field].clone();
    }
    goodbye["ownerGeneration"] = json!(1);
    goodbye["revision"] = json!(3);
    assert_eq!(
        response(&mut second, &goodbye).await["acceptedKind"],
        "goodbye"
    );
    let status = tokio::time::timeout(Duration::from_secs(9), child.wait())
        .await
        .expect("coordinator must clear and exit after disconnect grace")
        .unwrap();
    assert!(status.success());
    wait_for_command(&directory, "clear-status").await;
    let ledger = LedgerStore::new(directory.join("ledger.json"))
        .read()
        .unwrap();
    assert!(ledger["owners"].as_array().unwrap().is_empty());
    assert!(ledger["applied"]["state"].is_null());
    assert!(!directory.join("coordinator.sock").exists());
    assert!(WorkspaceLock::acquire(&directory.join("coordinator.lock"))
        .unwrap()
        .is_some());
}

#[tokio::test(flavor = "current_thread")]
async fn real_runtime_shutdown_commits_the_inflight_status_result() {
    let directory = TestDirectory::new();
    if !unix_socket_permission(&directory) {
        return;
    }
    let mut child = spawn_runtime(&directory, true);
    let mut stream = BufReader::new(connect_runtime(&directory, &mut child).await);
    assert_eq!(
        response(&mut stream, &current_snapshot()).await["acceptedGeneration"],
        1
    );
    wait_for_command(&directory, "set-status").await;
    assert_eq!(
        unsafe { libc::kill(child.id().unwrap() as i32, libc::SIGTERM) },
        0
    );
    let status = tokio::time::timeout(Duration::from_secs(4), child.wait())
        .await
        .expect("shutdown should finish after the active command")
        .unwrap();
    assert!(status.success());
    let ledger = LedgerStore::new(directory.join("ledger.json"))
        .read()
        .unwrap();
    assert_eq!(ledger["applied"]["state"], "idle");
    assert!(!directory.join("coordinator.sock").exists());
}

#[tokio::test(flavor = "current_thread")]
async fn real_runtime_acknowledges_every_pipelined_lifecycle_revision() {
    let directory = TestDirectory::new();
    if !unix_socket_permission(&directory) {
        return;
    }
    let mut child = spawn_runtime(&directory, false);
    let mut stream = BufReader::new(connect_runtime(&directory, &mut child).await);
    let mut bytes = Vec::new();
    for revision in 0..24 {
        let mut message = current_snapshot();
        message["revision"] = json!(revision);
        if revision > 0 {
            message["ownerGeneration"] = json!(1);
        }
        bytes.extend(line(&message));
    }
    stream.get_mut().write_all(&bytes).await.unwrap();
    for revision in 0..24 {
        let mut text = String::new();
        let count = tokio::time::timeout(Duration::from_secs(3), stream.read_line(&mut text))
            .await
            .expect("every pipelined revision must be acknowledged")
            .unwrap();
        assert!(
            count > 0,
            "coordinator closed while acknowledging revision {revision}"
        );
        let acknowledgement: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(acknowledgement["acceptedRevision"], revision);
        assert_eq!(acknowledgement["acceptedGeneration"], 1);
    }
    let ledger = LedgerStore::new(directory.join("ledger.json"))
        .read()
        .unwrap();
    assert_eq!(ledger["owners"][0]["acceptedRevision"], 23);
    assert_eq!(
        unsafe { libc::kill(child.id().unwrap() as i32, libc::SIGTERM) },
        0
    );
    let status = tokio::time::timeout(Duration::from_secs(4), child.wait())
        .await
        .expect("coordinator shutdown deadline")
        .unwrap();
    assert!(status.success());
}
