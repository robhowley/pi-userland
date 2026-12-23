use pi_chronicles::{Chronicles, schema::RAW_CHUNK_BYTES};
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
    process::{Command, Stdio},
    thread,
    time::Duration,
};
use tempfile::TempDir;

fn header() -> Value {
    json!({"type":"session","version":3,"id":"test-session","cwd":"/test/project","timestamp":"2026-12-04T00:00:00Z"})
}
fn message(id: &str, parent: Option<&str>, text: &str) -> Value {
    json!({"type":"message","id":id,"parentId":parent,"timestamp":"2026-12-04T00:00:01Z","message":{"role":"user","content":text,"timestamp":1796342401000i64}})
}
fn write_records(path: &Path, values: &[Value]) {
    let mut file = fs::File::create(path).unwrap();
    for value in values {
        writeln!(file, "{}", value).unwrap();
    }
}
fn append(path: &Path, bytes: &[u8]) {
    OpenOptions::new()
        .append(true)
        .open(path)
        .unwrap()
        .write_all(bytes)
        .unwrap();
}
fn sync(engine: &mut Chronicles, path: &Path) -> Value {
    engine.handle(json!({"op":"sync","paths":[path]})).unwrap()
}
fn search(engine: &mut Chronicles, text: &str) -> Value {
    engine
        .handle(json!({"op":"search","query":text,"limit":50}))
        .unwrap()
}
fn source_id(result: &Value) -> &str {
    result["sources"][0]["sourceId"].as_str().unwrap()
}
fn read_all(engine: &mut Chronicles, source: &str, id: &str, limit: usize) -> Vec<u8> {
    use base64::Engine;
    let mut output = Vec::new();
    let mut offset = 0;
    loop {
        let page=engine.handle(json!({"op":"read","sourceId":source,"entryId":id,"rawOffset":offset,"rawLimit":limit})).unwrap();
        let raw = page["raw"].as_str().unwrap();
        if page["rawEncoding"] == "base64" {
            output.extend(
                base64::engine::general_purpose::STANDARD
                    .decode(raw)
                    .unwrap(),
            );
        } else {
            output.extend_from_slice(raw.as_bytes());
        }
        match page["nextRawOffset"].as_u64() {
            Some(next) => {
                assert!(next > offset);
                offset = next;
            }
            None => break,
        }
    }
    output
}

#[test]
fn complete_current_and_legacy_schema_is_searchable_and_lossless() {
    let temp = TempDir::new().unwrap();
    let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../__tests__/fixtures");
    let expected: Value =
        serde_json::from_slice(&fs::read(fixtures.join("expected.json")).unwrap()).unwrap();
    let mut paths = Vec::new();
    let mut total_lines = 0;
    for (name, info) in expected["fixtures"].as_object().unwrap() {
        let path = temp.path().join(name);
        fs::copy(fixtures.join(name), &path).unwrap();
        total_lines += info["lineCount"].as_u64().unwrap();
        paths.push(path);
    }
    let result = engine.handle(json!({"op":"sync","paths":paths})).unwrap();
    for report in result["sources"].as_array().unwrap() {
        assert_eq!(report["status"], "indexed", "{report}");
    }
    assert_eq!(engine.status().unwrap()["entryCount"], total_lines);
    assert_eq!(engine.status().unwrap()["sourceCount"], paths.len());
    for marker in expected["searchMarkers"].as_array().unwrap() {
        let token = marker["searchText"].as_str().unwrap();
        let result = search(&mut engine, token);
        if marker["searchable"] == true {
            assert!(
                result["total"].as_u64().unwrap() > 0,
                "missing marker {token} ({})",
                marker["category"]
            );
        } else {
            assert_eq!(result["total"], 0, "opaque marker leaked: {token}");
        }
    }
    for report in result["sources"].as_array().unwrap() {
        let path = report["sourcePath"].as_str().unwrap();
        let source = report["sourceId"].as_str().unwrap();
        for (i, line) in fs::read_to_string(path).unwrap().lines().enumerate() {
            let value: Value = serde_json::from_str(line).unwrap();
            let id = if i == 0 {
                "@header".to_string()
            } else {
                value["id"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("@line:{}", i + 1))
            };
            assert_eq!(
                read_all(&mut engine, source, &id, 127),
                line.as_bytes(),
                "{path}:{i}"
            );
        }
    }
}

#[test]
fn only_pi_content_blocks_lose_opaque_fields_in_search() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("session.jsonl");
    write_records(
        &path,
        &[
            header(),
            json!({"type":"custom_message","id":"custom","content":[{"type":"image","data":"opaquecustomimage"}]}),
            json!({"type":"context_edit","id":"edit","replacement":{"content":[{"type":"image","data":"opaqueeditimage"}]}}),
            json!({"type":"compaction","id":"compact","systemMessage":{"content":[{"type":"text","text":"prompt","textSignature":"opaquecheckpointsignature"}]}}),
            json!({"type":"custom","id":"other","message":{"content":[{"type":"image","data":"customlookalike"}]}}),
        ],
    );
    let assistant = json!({"type":"message","id":"assistant","message":{"role":"assistant","content":[{
        "type":"toolCall","id":"call","name":"tool","thoughtSignature":"opaquethoughtsignature",
        "arguments":{"value":{"type":"image","data":"ordinarytypedimage"}}
    }]}});
    let raw = format!(" \t{assistant}  \r");
    append(&path, format!("{raw}\n").as_bytes());
    let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
    let indexed = sync(&mut engine, &path);
    for (query, count) in [
        ("ordinarytypedimage", 1),
        (
            "data.message.content.arguments.value.data:ordinarytypedimage",
            1,
        ),
        ("customlookalike", 1),
        ("opaquecustomimage", 0),
        ("opaqueeditimage", 0),
        ("opaquecheckpointsignature", 0),
        ("opaquethoughtsignature", 0),
        (
            "data.message.content.thoughtSignature:opaquethoughtsignature",
            0,
        ),
    ] {
        assert_eq!(search(&mut engine, query)["total"], count, "{query}");
    }
    assert_eq!(
        read_all(&mut engine, source_id(&indexed), "assistant", 127),
        raw.as_bytes()
    );
}

#[test]
fn automatic_scans_use_source_policy_before_ingest_or_rewrite() {
    let tmp = TempDir::new().unwrap();
    let agent = tmp.path().join("agent");
    let logs = agent.join("sessions");
    let live = tmp.path().join("live");
    let project = tmp.path().join("project");
    let settings = project.join(".pi/settings.json");
    fs::create_dir_all(&logs).unwrap();
    fs::create_dir_all(live.join(".pi")).unwrap();
    fs::create_dir_all(settings.parent().unwrap()).unwrap();
    let archive = logs.join("source.jsonl");
    let record = |cwd: Value, word| {
        write_records(
            &archive,
            &[
                json!({"type":"session","id":"archive","cwd":cwd}),
                message("a", None, word),
            ],
        )
    };
    let mut engine = Chronicles::open(tmp.path().join("index")).unwrap();
    let policy = json!({"agentDir":agent,"cwd":live,"projectTrusted":true});
    let scan = json!({"op":"scan_history","roots":[logs],"historyPolicy":policy,"force":true});
    for invalid in [
        Value::Null,
        json!({}),
        json!({"agentDir":"relative","cwd":live,"projectTrusted":true}),
        json!({"agentDir":agent,"cwd":"relative","projectTrusted":true}),
    ] {
        let mut request = scan.clone();
        request["historyPolicy"] = invalid;
        assert!(
            engine
                .handle(request)
                .unwrap_err()
                .to_string()
                .contains("INVALID_ARGUMENT")
        );
    }
    fs::write(
        &settings,
        r#"{"pi-chronicles":{"history":{"enabled":false}}}"#,
    )
    .unwrap();
    record(json!(project), "neverarchived");
    let mut background = scan.clone();
    background["force"] = json!(false);
    assert_eq!(engine.handle(background).unwrap()["excluded"], 1);
    assert_eq!(engine.status().unwrap()["sourceCount"], 0);
    fs::remove_file(&settings).unwrap();
    record(json!(project), "oldallowed");
    assert_eq!(engine.handle(scan.clone()).unwrap()["added"], 2);
    record(json!(project), "rejected");
    for disabled in [
        json!({"enabled": false, "history":{"enabled":true}}),
        json!({"history":{"enabled":false}}),
    ] {
        fs::write(&settings, json!({"pi-chronicles":disabled}).to_string()).unwrap();
        assert_eq!(engine.handle(scan.clone()).unwrap()["excluded"], 1);
    }
    for invalid in [
        "{",
        "[]",
        "",
        r#"{"pi-chronicles":{"history":{"enabled":"true"}}}"#,
        r#"{"pi-chronicles":{"disabled":false}}"#,
    ] {
        fs::write(&settings, invalid).unwrap();
        assert_eq!(engine.handle(scan.clone()).unwrap()["errors"], 1);
    }
    fs::remove_file(&settings).unwrap();
    fs::create_dir(&settings).unwrap();
    assert_eq!(engine.handle(scan.clone()).unwrap()["errors"], 1);
    fs::remove_dir(&settings).unwrap();
    write_records(
        &archive,
        &[
            json!({"type":"session","id":"archive"}),
            message("a", None, "rejected"),
        ],
    );
    assert_eq!(engine.handle(scan.clone()).unwrap()["errors"], 1);
    for unknown in [Value::Null, json!(42), json!(""), json!("relative")] {
        record(unknown, "rejected");
        assert_eq!(engine.handle(scan.clone()).unwrap()["errors"], 1);
    }
    let file = tmp.path().join("not-a-project");
    fs::write(&file, "").unwrap();
    for invalid in [&file, &file.join("child")] {
        record(json!(invalid), "rejected");
        assert_eq!(engine.handle(scan.clone()).unwrap()["errors"], 1);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let dangling = tmp.path().join("dangling-project");
        symlink(tmp.path().join("gone"), &dangling).unwrap();
        for invalid in [
            json!(dangling),
            json!(dangling.join("child")),
            json!(format!("{}/", dangling.display())),
        ] {
            record(invalid, "rejected");
            assert_eq!(engine.handle(scan.clone()).unwrap()["errors"], 1);
        }
        symlink(tmp.path().join("missing-settings"), &settings).unwrap();
        record(json!(project), "rejected");
        assert_eq!(engine.handle(scan.clone()).unwrap()["errors"], 1);
        fs::remove_file(&settings).unwrap();
    }
    assert_eq!(search(&mut engine, "rejected")["total"], 0);
    assert_eq!(search(&mut engine, "oldallowed")["total"], 1);

    fs::remove_file(&archive).unwrap();
    let current = logs.join("current.jsonl");
    write_records(
        &current,
        &[
            json!({"type":"session","id":"new","cwd":live}),
            message("a", None, "onlylive"),
        ],
    );
    fs::write(
        agent.join("settings.json"),
        r#"{"pi-chronicles":{"history":{"enabled":false}}}"#,
    )
    .unwrap();
    fs::write(
        live.join(".pi/settings.json"),
        r#"{"pi-chronicles":{"history":{"enabled":true}}}"#,
    )
    .unwrap();
    // Historical trust is unknown, even for a matching cwd. Only the live session can opt back in.
    assert_eq!(engine.handle(scan).unwrap()["excluded"], 1);
    let mut sync = json!({"op":"sync","paths":[current],"historyPolicy":policy});
    sync["historyPolicy"]["projectTrusted"] = json!(false);
    assert_eq!(
        engine.handle(sync.clone()).unwrap()["sources"][0]["status"],
        "excluded"
    );
    sync["historyPolicy"]["projectTrusted"] = json!(true);
    fs::write(agent.join("settings.json"), "{").unwrap();
    assert_eq!(
        engine.handle(sync.clone()).unwrap()["sources"][0]["status"],
        "error"
    );
    fs::write(
        agent.join("settings.json"),
        r#"{"pi-chronicles":{"enabled":false}}"#,
    )
    .unwrap();
    assert_eq!(
        engine.handle(sync.clone()).unwrap()["sources"][0]["status"],
        "excluded"
    );
    fs::write(
        agent.join("settings.json"),
        r#"{"pi-chronicles":{"history":{"enabled":false}}}"#,
    )
    .unwrap();
    assert_eq!(engine.handle(sync).unwrap()["added"], 2);
    assert_eq!(search(&mut engine, "onlylive")["total"], 1);
}

#[test]
fn automatic_scans_index_saved_logs_from_absent_projects() {
    let temp = TempDir::new().unwrap();
    let agent = temp.path().join("agent");
    let live = temp.path().join("live");
    let former_workspace = temp.path().join("former-workspace");
    let project = former_workspace.join("project");
    let archive = temp.path().join("saved.jsonl");
    fs::create_dir(&agent).unwrap();
    fs::create_dir_all(live.join(".pi")).unwrap();
    fs::create_dir_all(&project).unwrap();
    let entries = [
        json!({"type":"session","id":"saved","cwd":project}),
        message("saved-message", None, "savedworktree"),
    ];
    write_records(&archive, &entries);
    fs::remove_dir_all(&former_workspace).unwrap();

    let policy = json!({"agentDir":agent,"cwd":live,"projectTrusted":true});
    let scan = json!({"op":"scan_history","roots":[archive],"historyPolicy":policy});
    let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
    for key in ["agentDir", "cwd"] {
        for invalid in [&project, &archive] {
            let mut request = scan.clone();
            request["historyPolicy"][key] = json!(invalid);
            let report = engine.handle(request).unwrap();
            assert_eq!(report["errors"], 1, "{key}: {report}");
        }
    }
    let sync = engine
        .handle(json!({"op":"sync","paths":[archive],"historyPolicy":policy}))
        .unwrap();
    assert_eq!(sync["sources"][0]["status"], "error", "{sync}");
    assert_eq!(engine.status().unwrap()["sourceCount"], 0);

    for settings in [agent.join("settings.json"), live.join(".pi/settings.json")] {
        fs::write(&settings, "not JSON").unwrap();
        let report = engine.handle(scan.clone()).unwrap();
        assert_eq!(report["errors"], 1, "{report}");
        fs::write(
            &settings,
            r#"{"pi-chronicles":{"history":{"enabled":false}}}"#,
        )
        .unwrap();
        let report = engine.handle(scan.clone()).unwrap();
        assert_eq!(report["excluded"], 1, "{report}");
        assert_eq!(report["errors"], 0, "{report}");
        fs::remove_file(settings).unwrap();
    }

    let forced_index = temp.path().join("forced-index");
    let mut forced = Chronicles::open(&forced_index).unwrap();
    let mut request = scan.clone();
    request["force"] = json!(true);
    let forced_report = forced.handle(request).unwrap();

    assert_eq!(
        engine
            .handle(json!({"op":"_scan_start","request":scan}))
            .unwrap(),
        json!({"done":false})
    );
    let sliced_report = loop {
        let step = engine.handle(json!({"op":"_scan_next"})).unwrap();
        if step["done"] == true {
            break step["result"].clone();
        }
    };
    for (report, index) in [
        (sliced_report, temp.path().join("index")),
        (forced_report, forced_index),
    ] {
        assert_eq!(report["errors"], 0, "{report}");
        assert_eq!(report["scanned"], 1, "{report}");
        assert_eq!(report["indexed"], 1, "{report}");
        assert_eq!(report["added"], 2, "{report}");
        assert!(report["sources"][0].get("warning").is_none(), "{report}");
        let mut reader = Chronicles::open(index).unwrap();
        assert_eq!(search(&mut reader, "savedworktree")["total"], 1);
        for (id, entry) in ["@header", "saved-message"].into_iter().zip(&entries) {
            assert_eq!(
                read_all(&mut reader, source_id(&report), id, 127),
                entry.to_string().as_bytes()
            );
        }
    }
}

#[cfg(unix)]
#[test]
fn automatic_scan_defaults_only_after_resolved_parent_traversal() {
    let temp = TempDir::new().unwrap();
    let root = temp.path();
    let archive = root.join("saved.jsonl");
    fs::create_dir(root.join("real")).unwrap();
    fs::create_dir_all(root.join("project/.pi")).unwrap();
    fs::write(
        root.join("project/.pi/settings.json"),
        r#"{"pi-chronicles":{"history":{"enabled":false}}}"#,
    )
    .unwrap();
    let scan = json!({"op":"scan_history","roots":[archive],"historyPolicy":{
        "agentDir":root,"cwd":root,"projectTrusted":true}});
    let mut engine = Chronicles::open(root.join("index")).unwrap();
    for (cwd, errors, excluded, added) in [
        ("gone/../project", 1, 0, 0),
        ("real/../project", 0, 1, 0),
        ("real/../gone", 0, 0, 2),
    ] {
        write_records(
            &archive,
            &[
                json!({"type":"session","id":"saved","cwd":root.join(cwd)}),
                message("saved-message", None, "savedworktree"),
            ],
        );
        let report = engine.handle(scan.clone()).unwrap();
        assert_eq!(report["errors"], errors, "{cwd}: {report}");
        assert_eq!(report["excluded"], excluded, "{cwd}: {report}");
        assert_eq!(report["added"], added, "{cwd}: {report}");
    }
}

#[cfg(unix)]
#[test]
fn archived_fork_header_keeps_only_a_resolved_parent_source_id() {
    let tmp = TempDir::new().unwrap();
    let index = tmp.path().join("index");
    let logs = tmp.path().join("logs");
    let real = logs.join("physical");
    let alias = logs.join("alias");
    fs::create_dir_all(&real).unwrap();
    std::os::unix::fs::symlink(&real, &alias).unwrap();
    let parent = real.join("parent.jsonl");
    let parent_alias = alias.join("parent.jsonl");
    let fork = logs.join("fork.jsonl");
    let mut fork_header = header();
    fork_header["id"] = json!("fork");
    fork_header["parentSession"] = json!(parent_alias);
    write_records(&parent, &[header(), message("p", None, "original")]);
    write_records(
        &fork,
        &[fork_header.clone(), message("p", None, "original")],
    );
    let mut engine = Chronicles::open(&index).unwrap();
    let parent_id = source_id(&sync(&mut engine, &parent)).to_owned();
    let fork_id = source_id(&sync(&mut engine, &fork)).to_owned();
    fs::remove_file(alias).unwrap();
    fs::remove_dir_all(real).unwrap();
    append(
        &fork,
        format!("{}\n", message("new", Some("p"), "continuation")).as_bytes(),
    );
    assert_eq!(sync(&mut engine, &fork)["added"], 1);

    // Even a matching basename, copied entry IDs and an asserted ID in the raw
    // header are not evidence for a fork first seen after its alias disappeared.
    let unknown = logs.join("unknown.jsonl");
    fork_header["id"] = json!("unknown");
    fork_header["parentSourceId"] = json!(parent_id);
    write_records(&unknown, &[fork_header, message("p", None, "original")]);
    let unknown_id = source_id(&sync(&mut engine, &unknown)).to_owned();
    drop(engine);
    fs::remove_dir_all(logs).unwrap();
    let mut reader = Chronicles::open(index).unwrap();
    let mut archived_header = |id: &str| {
        reader
            .handle(json!({"op":"read","sourceId":id,"entryId":"@header","rawLimit":1}))
            .unwrap()["entry"]
            .clone()
    };
    let known = archived_header(&fork_id);
    assert_eq!(known["parentSourceId"], parent_id);
    assert_eq!(known["parentSession"], json!(parent_alias));
    assert!(archived_header(&unknown_id).get("parentSourceId").is_none());
}

#[test]
fn append_partial_records_preserves_legacy_parents_and_malformed_bytes() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("session.jsonl");
    let legacy = |id: &str, text: &str| json!({"type":"message","id":id,"message":{"role":"user","content":text}});
    let mut header = header();
    header["version"] = json!(1);
    write_records(&path, &[header, legacy("a", "firstunique")]);
    let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
    let first = sync(&mut engine, &path);
    assert_eq!(first["added"], 2);
    let source = source_id(&first).to_string();
    let opstamp = engine.status().unwrap()["opstamp"].clone();
    assert_eq!(
        sync(&mut engine, &path)["sources"][0]["status"],
        "unchanged"
    );
    assert_eq!(engine.status().unwrap()["opstamp"], opstamp);
    assert_eq!(
        engine
            .handle(json!({"op":"scan","roots":[path],"force":true}))
            .unwrap()["unchanged"],
        1
    );
    assert_eq!(
        engine.status().unwrap()["opstamp"],
        opstamp,
        "force audit should not rewrite identical checkpoint"
    );
    let next = format!("{}\n", legacy("b", "partialuniqueword"));
    append(&path, &next.as_bytes()[..next.len() - 3]);
    let partial = sync(&mut engine, &path);
    assert_eq!(partial["added"], 0);
    assert_eq!(
        partial["sources"][0]["offset"],
        first["sources"][0]["offset"]
    );
    assert_eq!(search(&mut engine, "partialuniqueword")["total"], 0);
    append(&path, &next.as_bytes()[next.len() - 3..]);
    assert_eq!(sync(&mut engine, &path)["added"], 1);
    assert_eq!(search(&mut engine, "partialuniqueword")["total"], 1);
    append(
        &path,
        b"{\"type\":\"custom\"}\n{malformed\n{\"type\":\"session\",\"id\":\"ignored\"}\n",
    );
    let report = sync(&mut engine, &path);
    assert_eq!(report["added"], 3);
    assert_eq!(report["sources"][0]["malformed"], 1);
    assert_eq!(
        report["sources"][0]["diagnostics"],
        json!([{"line":5,"message":"Malformed JSON record retained as raw bytes"}])
    );
    assert_eq!(read_all(&mut engine, &source, "@line:5", 16), b"{malformed");
    assert_eq!(
        sync(&mut engine, &path)["sources"][0]["status"],
        "unchanged"
    );

    append(
        &path,
        format!("{}\n", legacy("c", "aftercorruption")).as_bytes(),
    );
    assert_eq!(sync(&mut engine, &path)["added"], 1);
    let read = engine
        .handle(json!({"op":"read","sourceId":source,"entryId":"c","ancestors":50}))
        .unwrap();
    let ids: Vec<_> = read["ancestors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["entryId"].as_str().unwrap())
        .collect();
    assert_eq!(read["entry"]["line"], 7);
    assert_eq!(ids, ["a", "b", "@line:4", "@line:5"]);
    assert_eq!(read["ancestors"][3]["rawEncoding"], "utf8");
}

#[test]
fn stable_rewrite_replaces_same_key_and_removes_excess_raw_chunks() {
    use tantivy::{Index, Term, collector::Count, query::TermQuery, schema::IndexRecordOption};

    let temp = TempDir::new().unwrap();
    let path = temp.path().join("session.jsonl");
    let index_dir = temp.path().join("index");
    let header = header();
    let original = json!({"type":"message","id":"a","message":{"role":"user","content":[
        {"type":"text","text":"originaluniqueword"},
        {"type":"image","mimeType":"image/png","data":"A".repeat(2 * RAW_CHUNK_BYTES)}
    ]}});
    let original_raw = serde_json::to_vec(&original).unwrap();
    write_records(
        &path,
        &[
            header.clone(),
            original,
            message("b", Some("a"), "retaineduntilstable"),
        ],
    );
    let mut engine = Chronicles::open(&index_dir).unwrap();
    let first = sync(&mut engine, &path);
    assert_eq!(first["added"], 3);
    let source = source_id(&first);
    let count_raw = || {
        let index = Index::open_in_dir(&index_dir).unwrap();
        let kind = index.schema().get_field("record_kind").unwrap();
        let query = TermQuery::new(Term::from_field_text(kind, "raw"), IndexRecordOption::Basic);
        index
            .reader()
            .unwrap()
            .searcher()
            .search(&query, &Count)
            .unwrap()
    };
    assert_eq!(count_raw(), 5);
    fs::write(&path, b"").unwrap();
    assert_eq!(sync(&mut engine, &path)["sources"][0]["status"], "deferred");
    assert_eq!(search(&mut engine, "originaluniqueword")["total"], 1);

    // Keep the header bytes and first entry ID unchanged, so the entry and first raw key recur.
    let replacement = message("a", None, "replacementuniqueword 東京🦀");
    let candidate = format!("{header}\n{replacement}\n");
    let malformed = candidate.replace("\"type\":\"message\"", "\"typo\":\"message\"");
    for invalid in [&candidate[..candidate.len() - 1], &malformed] {
        fs::write(&path, invalid).unwrap();
        let result = sync(&mut engine, &path);
        assert_eq!(result["sources"][0]["status"], "rewrite_pending");
        assert_eq!(
            result["sources"][0]["reason"],
            "replacement snapshot is incomplete or malformed"
        );
        assert_eq!(read_all(&mut engine, source, "a", 65_536), original_raw);
        assert_eq!(search(&mut engine, "retaineduntilstable")["total"], 1);
        assert_eq!(count_raw(), 5);
    }
    fs::write(&path, candidate).unwrap();
    let pending = sync(&mut engine, &path);
    assert_eq!(pending["sources"][0]["status"], "rewrite_pending");
    assert_eq!(
        pending["sources"][0]["reason"],
        "waiting for a second stable complete snapshot"
    );
    assert_eq!(search(&mut engine, "originaluniqueword")["total"], 1);
    thread::sleep(Duration::from_millis(1100));
    let result = sync(&mut engine, &path);
    assert_eq!(result["sources"][0]["status"], "indexed");
    assert_eq!(result["sources"][0]["rewritten"], true);
    assert_eq!(search(&mut engine, "originaluniqueword")["total"], 0);
    assert_eq!(search(&mut engine, "retaineduntilstable")["total"], 0);
    assert_eq!(search(&mut engine, "replacementuniqueword")["total"], 1);
    assert_eq!(
        read_all(&mut engine, source, "a", 17),
        serde_json::to_vec(&replacement).unwrap()
    );
    assert_eq!(count_raw(), 2);

    drop(engine);
    let mut engine = Chronicles::open(&index_dir).unwrap();
    assert_eq!(
        sync(&mut engine, &path)["sources"][0]["status"],
        "unchanged"
    );
    assert_eq!(engine.status().unwrap()["entryCount"], 2);
    assert_eq!(count_raw(), 2);
}

#[test]
fn timestamp_filters_numeric_json_unknown_fields_and_default_and() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("session.jsonl");
    let assistant = json!({"type":"message","id":"a","parentId":null,"timestamp":"2026-12-03T20:00:00-05:00","message":{"role":"assistant","content":[{"type":"text","text":"both words"}],"provider":"openai","model":"model-x","usage":{"input":1234,"cost":{"total":0.25}}}});
    let custom = json!({"type":"future_entry","id":"c","parentId":"a","timestamp":"2026-12-04T02:00:00Z","data":{"nested":{"textSignature":"ordinarycustomsignaturekey"},"whatever":"futureuniquedata"}});
    write_records(&path, &[header(), assistant, custom]);
    let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
    sync(&mut engine, &path);
    assert_eq!(
        search(&mut engine, "data.message.usage.input:[1000 TO 1500]")["total"],
        1
    );
    assert_eq!(
        search(&mut engine, "data.message.usage.cost.total:[0.2 TO 0.3]")["total"],
        1
    );
    assert_eq!(search(&mut engine, "futureuniquedata")["total"], 1);
    assert_eq!(
        search(&mut engine, "ordinarycustomsignaturekey")["total"],
        1
    );
    assert_eq!(search(&mut engine, "both words")["total"], 1);
    assert_eq!(search(&mut engine, "both unmatchedword")["total"], 0);
    let filtered=engine.handle(json!({"op":"search","query":"","filters":{"role":"assistant","after":"2026-12-04T01:00:00Z","before":"2026-12-04T02:00:00Z"}})).unwrap();
    assert_eq!(filtered["total"], 1);
    assert!(
        engine
            .handle(json!({"op":"search","query":"","filters":{"rol":"user"}}))
            .unwrap_err()
            .to_string()
            .contains("unknown filter")
    );
    assert!(
        engine
            .handle(json!({"op":"read","sourceId":"a","entryId":"b","rawOfset":5}))
            .unwrap_err()
            .to_string()
            .contains("unknown read argument")
    );
}

#[test]
fn full_hashes_and_long_identifiers_use_the_same_text_and_json_tokenizer() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("session.jsonl");
    let sha1 = "0123456789abcdef0123456789abcdef01234567";
    let sha256 = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    assert_eq!(sha1.len(), 40);
    assert_eq!(sha256.len(), 64);
    let identifier = "x".repeat(51);
    let max_token = "y".repeat(256);
    write_records(
        &path,
        &[
            header(),
            message(
                "hashes",
                None,
                &format!("{sha1} {sha256} {identifier} {max_token}"),
            ),
            json!({"type":"custom","id":"json-hash","parentId":"hashes","customType":"hashfixture","data":{"commitSha":sha1,"objectSha":sha256,"identifier":identifier}}),
        ],
    );
    let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
    sync(&mut engine, &path);
    for token in [sha1, sha256, identifier.as_str()] {
        assert_eq!(
            search(&mut engine, token)["total"],
            2,
            "token missing from default text search: {token}"
        );
        assert_eq!(
            search(&mut engine, &token.to_uppercase())["total"],
            2,
            "query analyzer did not lowercase long token"
        );
    }
    assert_eq!(
        search(&mut engine, &max_token)["total"],
        1,
        "256-byte tokens must remain searchable"
    );
    for (field, token) in [
        ("commitSha", sha1),
        ("objectSha", sha256),
        ("identifier", identifier.as_str()),
    ] {
        assert_eq!(
            search(&mut engine, &format!("data.data.{field}:{token}"))["total"],
            1,
            "JSON path query dropped long token for {field}"
        );
    }
    // Reopening must restore the analyzer for query parsing and future writes.
    drop(engine);
    let mut reopened = Chronicles::open(temp.path().join("index")).unwrap();
    assert_eq!(search(&mut reopened, sha256)["total"], 2);
    append(
        &path,
        format!("{}\n", message("later", Some("json-hash"), sha256)).as_bytes(),
    );
    sync(&mut reopened, &path);
    assert_eq!(search(&mut reopened, sha256)["total"], 3);
}

#[test]
fn chunked_opaque_payloads_and_unicode_pages_are_lossless() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("session.jsonl");
    let content = "🦀你好é".repeat(10_000);
    let value = json!({"type":"message","id":"a","parentId":null,"message":{"role":"user","content":[{"type":"text","text":format!("imagecaption {content}")},{"type":"image","mimeType":"image/png","data":"opaqueblobneedle".repeat(40_000)}]}});
    write_records(&path, &[header(), value.clone()]);
    let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
    let result = sync(&mut engine, &path);
    let source = source_id(&result);
    assert_eq!(search(&mut engine, "opaqueblobneedle")["total"], 0);
    assert_eq!(search(&mut engine, "imagecaption")["total"], 1);
    let raw = serde_json::to_vec(&value).unwrap();
    assert_eq!(read_all(&mut engine, source, "a", 65_536), raw);
    let crab = std::str::from_utf8(&raw).unwrap().find('🦀').unwrap();
    let tiny = engine
        .handle(json!({"op":"read","sourceId":source,"entryId":"a","rawOffset":crab,"rawLimit":1}))
        .unwrap();
    assert_eq!(tiny["raw"], "🦀");
    assert_eq!(tiny["nextRawOffset"], crab + 4);
    assert!(
        engine
            .handle(json!({"op":"read","sourceId":source,"entryId":"a","rawOffset":crab+1}))
            .unwrap_err()
            .to_string()
            .contains("boundary")
    );
}

#[test]
fn ancestry_follows_recorded_branch_and_not_file_neighbors() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("session.jsonl");
    write_records(
        &path,
        &[
            header(),
            message("root", None, "rootword"),
            message("branch-a", Some("root"), "leftword"),
            message("branch-b", Some("root"), "rightword"),
            message("leaf", Some("branch-a"), "leafword"),
        ],
    );
    let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
    let result = sync(&mut engine, &path);
    let read = engine
        .handle(json!({"op":"read","sourceId":source_id(&result),"entryId":"leaf","ancestors":50}))
        .unwrap();
    let ids: Vec<_> = read["ancestors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["entryId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["root", "branch-a"]);
    assert_eq!(read["ancestorsTruncated"], false);
}

#[test]
fn separate_readers_see_commits_and_concurrent_writers_serialize() {
    let temp = TempDir::new().unwrap();
    let index = temp.path().join("index");
    let mut observer = Chronicles::open(&index).unwrap();
    let mut workers = Vec::new();
    for n in 0..4 {
        let path = temp.path().join(format!("s{n}.jsonl"));
        write_records(
            &path,
            &[
                header(),
                message("same-id", None, &format!("parallelmarker{n}")),
            ],
        );
        let index = index.clone();
        workers.push(thread::spawn(move || {
            let mut engine = Chronicles::open(index).unwrap();
            sync(&mut engine, &path)
        }));
    }
    for worker in workers {
        assert_eq!(worker.join().unwrap()["added"], 2);
    }
    assert_eq!(observer.status().unwrap()["entryCount"], 8);
    assert_eq!(observer.status().unwrap()["sourceCount"], 4);
    for n in 0..4 {
        assert_eq!(
            search(&mut observer, &format!("parallelmarker{n}"))["total"],
            1
        );
    }
}

#[test]
fn missing_sources_stay_archived_and_forget_never_deletes_log() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("session.jsonl");
    write_records(&path, &[header(), message("a", None, "retentionword")]);
    let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
    let first = sync(&mut engine, &path);
    let source = source_id(&first).to_string();
    let old = temp.path().join("moved.jsonl");
    fs::rename(&path, &old).unwrap();
    assert_eq!(sync(&mut engine, &path)["sources"][0]["status"], "missing");
    assert_eq!(search(&mut engine, "retentionword")["total"], 1);
    fs::rename(&old, &path).unwrap();
    let forgotten = engine
        .handle(json!({"op":"forget","sourceId":source}))
        .unwrap();
    assert_eq!(forgotten["forgotten"], true);
    assert!(path.exists());
    assert_eq!(engine.status().unwrap()["entryCount"], 0);
    assert_eq!(sync(&mut engine, &path)["added"], 2);
}

#[test]
fn protocol_rejects_oversized_frames_and_recovers_at_next_line() {
    let temp = TempDir::new().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_pi-chronicles"))
        .arg("--index-dir")
        .arg(temp.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let writer = thread::spawn(move || {
        stdin.write_all(&vec![b'x'; 1024 * 1024 + 10]).unwrap();
        stdin
            .write_all(b"\n{\"id\":2,\"op\":\"status\"}\n")
            .unwrap();
    });
    let output = child.wait_with_output().unwrap();
    writer.join().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let lines: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["error"]["code"], "INVALID_ARGUMENT");
    assert_eq!(lines[1]["id"], 2);
    assert_eq!(lines[1]["ok"], true);
}

#[test]
fn protocol_error_codes_do_not_read_categories_from_caller_text() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("session.jsonl");
    write_records(
        &path,
        &[
            header(),
            json!({"type":"custom","id":"flag","data":{"flag":true}}),
        ],
    );
    let index = temp.path().join("index");
    sync(&mut Chronicles::open(&index).unwrap(), &path);
    let mut child = Command::new(env!("CARGO_BIN_EXE_pi-chronicles"))
        .arg("--index-dir")
        .arg(index)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(
            br#"{"id":1,"op":"search","query":"ordinary_INVALID_ARGUMENT:value"}
{"id":2,"op":"search","query":"data.data.flag:[false TO true]"}
{"id":3,"op":"search","query":"data.data.flag:true","limit":-1}
{"id":4,"op":"ordinary_INVALID_ARGUMENT"}
"#,
        )
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let replies: Vec<Value> = std::str::from_utf8(&output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let codes: Vec<_> = replies
        .iter()
        .map(|reply| reply["error"]["code"].as_str().unwrap())
        .collect();
    assert_eq!(
        codes,
        [
            "INVALID_QUERY",
            "INVALID_QUERY",
            "INVALID_ARGUMENT",
            "UNKNOWN_OPERATION"
        ]
    );
}

#[test]
fn incompatible_schema_is_rejected_without_erasing_index() {
    let temp = TempDir::new().unwrap();
    drop(Chronicles::open(temp.path()).unwrap());
    let meta_path = temp.path().join("meta.json");
    let before = fs::read(&meta_path).unwrap();
    fs::write(
        temp.path().join("chronicles.json"),
        r#"{"schemaVersion":999,"tantivyVersion":"0.26.1"}"#,
    )
    .unwrap();
    let error = Chronicles::open(temp.path()).err().unwrap();
    assert!(error.to_string().contains("SCHEMA_MISMATCH"));
    assert_eq!(fs::read(meta_path).unwrap(), before);
}

#[cfg(unix)]
#[test]
fn cold_readers_and_scan_lease_do_not_wait_for_writer_lock() {
    use fs2::FileExt;
    let temp = TempDir::new().unwrap();
    let mut engine = Chronicles::open(temp.path()).unwrap();
    let writer_lock = OpenOptions::new()
        .read(true)
        .write(true)
        .open(temp.path().join("writer.lock"))
        .unwrap();
    writer_lock.lock_exclusive().unwrap();
    let started = std::time::Instant::now();
    let mut second = Chronicles::open(temp.path()).unwrap();
    assert_eq!(second.status().unwrap()["entryCount"], 0);
    assert!(started.elapsed() < Duration::from_secs(2));
    FileExt::unlock(&writer_lock).unwrap();
    let scan_lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(temp.path().join("scan.lock"))
        .unwrap();
    scan_lock.lock_exclusive().unwrap();
    assert_eq!(
        engine
            .handle(json!({"op":"scan","roots":[temp.path()]}))
            .unwrap()["busy"],
        true
    );
    FileExt::unlock(&scan_lock).unwrap();
}
