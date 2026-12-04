use junction_coordinator::{
    commands::{self, CommandResult},
    producer_status::{status_args, status_key, ProducerStatus},
};
use serde_json::{json, Value};

fn target() -> Value {
    json!({"socketPath":"socket; not a shell", "workspaceId":"workspace"})
}
fn blocks(title: &str) -> Value {
    json!([{"sourceId":"source-a","producer":"checks", "statuses":[{"key":"test","value":title}]}])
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
    let text = "🦀".repeat(256);
    assert_eq!(text.len(), 1024);
    let key = status_key("source", "producer", "item");
    assert_eq!(key.len(), "pi-junction-producer-v1-".len() + 64);
    assert!(key["pi-junction-producer-v1-".len()..]
        .chars()
        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
    assert_ne!(status_key("a", "b:c", "d"), status_key("a:b", "c", "d"));
    assert_ne!(key, status_key("other", "producer", "item"));
    let args = status_args(&target(), &key, Some(&json!({"value":text})));
    assert_eq!(
        args,
        [
            "--socket",
            "socket; not a shell",
            "set-status",
            &key,
            &text,
            "--workspace",
            "workspace",
            "--priority",
            "0",
            "--format",
            "plain"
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
    views[0]["statuses"]
        .as_array_mut()
        .unwrap()
        .push(json!({"key":"lint","value":"Lint"}));
    let mut second = views[0].clone();
    second["sourceId"] = json!("source-b");
    views.as_array_mut().unwrap().push(second);
    p.reconcile(&views, 0.0);
    let mut keys = Vec::new();
    for _ in 0..4 {
        let args = next(&mut p, 0.0, "set-status");
        assert!(args[4] == "Tests" || args[4] == "Lint");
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
                        "key":format!("item-{item}"), "value":format!("Item {item}")
                    })
                })
                .collect();
            blocks.push(json!({"sourceId":format!("source-{source}"),
                "producer":format!("producer-{producer}"),
                "statuses":items}));
        }
    }
    let mut p = ProducerStatus::default();
    p.reconcile(&json!(blocks), 0.0);
    let mut keys = std::collections::HashSet::new();
    for _ in 0..192 {
        let args = next(&mut p, 0.0, "set-status");
        assert!(keys.insert(args[3].clone()));
        assert!(args[4].starts_with("Item "));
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
    assert_eq!(next(&mut p, 3.0, "set-status")[4], "Latest");
    p.completed(&result(true, b"OK"), 3.0);
    p.reconcile(&json!([]), 4.0);
    next(&mut p, 4.0, "clear-status");
    p.reconcile(&blocks("Returned"), 5.0);
    p.completed(&result(true, b"OK"), 6.0);
    assert_eq!(next(&mut p, 6.0, "set-status")[4], "Returned");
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
    assert_eq!(next(&mut p, 2.0, "set-status")[4], "Old");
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
        views[0]["statuses"]
            .as_array_mut()
            .unwrap()
            .push(json!({"key":format!("item-{i}"),"value":"Tests"}));
    }
    let mut seen = Vec::new();
    for now in 0..8 {
        // Every completion fails and all keys change, making every key due.
        for item in views[0]["statuses"].as_array_mut().unwrap() {
            item["value"] = json!(format!("Tests {now}"));
        }
        p.reconcile(&views, now as f64);
        let args = next(&mut p, now as f64, "set-status");
        assert!(!seen.contains(&args[3]));
        seen.push(args[3].clone());
        p.completed(&result(false, b""), now as f64);
    }
    assert_eq!(seen.len(), 8);
}

#[test]
fn styling_only_changes_reset_and_old_completions_do_not_ack_new_styles() {
    let mut p = ProducerStatus::default();
    let mut rich = blocks("final text");
    for (k, v) in [
        ("icon", json!("emoji:🦀")),
        ("color", json!("#Aa00FF")),
        ("priority", json!(-7)),
        ("format", json!("markdown")),
        ("url", json!("http://example.com")),
    ] {
        rich[0]["statuses"][0][k] = v;
    }
    p.reconcile(&rich, 0.0);
    let first = next(&mut p, 0.0, "set-status");
    for flag in ["--icon", "--color", "--priority", "--format", "--url"] {
        assert!(first.iter().any(|s| s == flag));
    }
    let mut newer = rich.clone();
    newer[0]["statuses"][0]["color"] = json!("#000000");
    p.reconcile(&newer, 1.0);
    p.completed(&result(true, b"OK"), 2.0);
    let second = next(&mut p, 2.0, "set-status");
    assert!(second.windows(2).any(|w| w == ["--color", "#000000"]));
    p.completed(&result(true, b"OK"), 2.0);
    p.reconcile(&blocks("final text"), 3.0);
    let plain = next(&mut p, 3.0, "set-status");
    assert_eq!(plain[4], "final text");
    assert_eq!(plain[3], first[3]);
    assert!(plain.windows(2).any(|w| w == ["--priority", "0"]));
    assert!(plain.windows(2).any(|w| w == ["--format", "plain"]));
    for flag in ["--icon", "--color", "--url"] {
        assert!(!plain.iter().any(|s| s == flag));
    }
    p.completed(&result(true, b"OK"), 3.0);
    assert!(p.next_command(&target(), 4.0).is_none());
}

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "current_thread")]
async fn installed_cli_round_trips_native_parser_backslashes_quotes_unicode_and_full_value() {
    use std::time::{Duration, SystemTime, UNIX_EPOCH};
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::UnixListener,
        process::Command,
        time::timeout,
    };
    let cli = "/Applications/cmux.app/Contents/Resources/bin/cmux";
    if !std::path::Path::new(cli).exists() {
        return;
    }
    // Tokenization and option scanning mirror cmux 12023d89f's
    // SidebarMetadataArgumentParser, not POSIX shell parsing.
    fn parse(raw: &str) -> (Vec<String>, std::collections::HashMap<String, String>) {
        let mut tokens = Vec::new();
        let mut current = String::new();
        let mut quote = None;
        let mut chars = raw.trim().chars().peekable();
        while let Some(c) = chars.next() {
            if let Some(q) = quote {
                if c == q {
                    quote = None;
                    continue;
                }
                if c == '\\' {
                    if let Some(&next) = chars.peek() {
                        if matches!(next, 'n' | 'r' | 't' | '\"' | '\'' | '\\') {
                            current.push(match chars.next().unwrap() {
                                'n' => '\n',
                                'r' => '\r',
                                't' => '\t',
                                n => n,
                            });
                            continue;
                        }
                    }
                }
                current.push(c);
                continue;
            }
            if c == '\'' || c == '\"' {
                quote = Some(c);
                continue;
            }
            if c.is_whitespace() {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            } else {
                current.push(c);
            }
        }
        if !current.is_empty() {
            tokens.push(current);
        }
        let mut positional = Vec::new();
        let mut options = std::collections::HashMap::new();
        let mut i = 0;
        while i < tokens.len() {
            let token = &tokens[i];
            if token == "--" {
                i += 1;
                continue;
            }
            if let Some(t) = token.strip_prefix("--") {
                if let Some((k, v)) = t.split_once('=') {
                    options.insert(k.into(), v.into());
                } else {
                    let value = if i + 1 < tokens.len() && !tokens[i + 1].starts_with("--") {
                        i += 1;
                        tokens[i].clone()
                    } else {
                        String::new()
                    };
                    options.insert(t.into(), value);
                }
            } else {
                positional.push(token.clone());
            }
            i += 1;
        }
        (positional, options)
    }
    struct SocketPath(String);
    impl Drop for SocketPath {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    let socket = SocketPath(format!(
        "/tmp/j-status-{}-{:x}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let listener = UnixListener::bind(&socket.0).unwrap();
    let values = vec![
        "ordinary".into(),
        r"literal\n\t\r\\end".into(),
        r#"quotes '\" and slash\"#.into(),
        " padded 界🦀 ".into(),
        "🦀".repeat(256),
    ];
    let case_count = values.len();
    let peer = tokio::spawn(async move {
        timeout(Duration::from_secs(30), async move {
            let mut frames = Vec::new();
            for _ in 0..case_count {
                let (c, _) = listener.accept().await.unwrap();
                let mut c = BufReader::new(c);
                let mut line = String::new();
                c.read_line(&mut line).await.unwrap();
                assert_eq!(line, "auth junction-fixture-password\n");
                c.get_mut().write_all(b"OK\n").await.unwrap();
                line.clear();
                c.read_line(&mut line).await.unwrap();
                c.get_mut().write_all(b"OK\n").await.unwrap();
                frames.push(line);
            }
            frames
        })
        .await
        .expect("installed CLI peer deadline")
    });
    let target =
        json!({"socketPath":socket.0,"workspaceId":"11111111-1111-4111-8111-111111111111"});
    for value in &values {
        let entry = json!({"value":value,"icon":"text:go\\next","priority":-7,"format":"markdown","color":"#abcdef","url":"http://example.com"});
        let mut command = Command::new(cli);
        command
            .args(status_args(&target, "junction-fixture", Some(&entry)))
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("CMUX_SOCKET_PASSWORD", "junction-fixture-password")
            .kill_on_drop(true);
        let output = timeout(Duration::from_secs(5), command.output())
            .await
            .expect("installed CLI subprocess deadline")
            .unwrap();
        assert!(output.status.success(), "{:?}", output.stderr);
    }
    let frames = peer.await.unwrap();
    assert_eq!(frames.len(), values.len());
    for (value, frame) in values.iter().zip(frames) {
        let (positional, options) = parse(&frame);
        assert_eq!(
            positional,
            vec![
                "set_status".to_string(),
                "junction-fixture".to_string(),
                value.clone()
            ]
        );
        assert_eq!(options["icon"], r"text:go\next");
        assert_eq!(options["format"], "markdown");
        assert_eq!(options["priority"], "-7");
        assert_eq!(options["color"], "#abcdef");
        assert_eq!(options["url"], "http://example.com");
    }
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
