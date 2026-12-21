#![cfg(unix)]

use fs2::FileExt;
use pi_chronicles::{Chronicles, schema::RAW_CHUNK_BYTES};
use serde_json::{Value, json};
use std::{fs, os::unix::fs::MetadataExt, path::Path, thread, time::Duration};
use tantivy::{
    Directory, Index, Term,
    collector::TopDocs,
    directory::INDEX_WRITER_LOCK,
    query::TermQuery,
    schema::{IndexRecordOption, TantivyDocument, Value as TantivyValue},
};

fn sync(engine: &mut Chronicles, source: &Path, project: Option<&Path>) -> Value {
    let mut request = json!({"op":"sync","paths":[source]});
    if let Some(project) = project {
        request["historyPolicy"] = json!({"agentDir":project,"cwd":project,"projectTrusted":true});
    }
    engine.handle(request).unwrap()["sources"][0].clone()
}

fn replace(path: &Path, bytes: &[u8]) -> String {
    let old = fs::metadata(path).unwrap();
    let staged = path.with_extension("tmp");
    fs::write(&staged, bytes).unwrap();
    fs::rename(staged, path).unwrap();
    assert_eq!(fs::read(path).unwrap(), bytes);
    let new = fs::metadata(path).unwrap();
    assert_ne!(new.ino(), old.ino());
    format!("{}:{}", new.dev(), new.ino())
}

// Physical segment+doc IDs distinguish reusing documents from rebuilding equivalent ones.
fn durable(index: &Path) -> (Value, Vec<(String, u32)>, Vec<(String, u32)>) {
    let index = Index::open_in_dir(index).unwrap();
    let schema = index.schema();
    let field = schema.get_field("record_kind").unwrap();
    let reader = index.reader().unwrap();
    let searcher = reader.searcher();
    let docs = |kind| {
        let query = TermQuery::new(Term::from_field_text(field, kind), IndexRecordOption::Basic);
        searcher
            .search(&query, &TopDocs::with_limit(32).order_by_score())
            .unwrap()
    };
    let positions = |kind| {
        let mut found: Vec<_> = docs(kind)
            .into_iter()
            .map(|(_, doc)| {
                (
                    searcher
                        .segment_reader(doc.segment_ord)
                        .segment_id()
                        .uuid_string(),
                    doc.doc_id,
                )
            })
            .collect();
        found.sort_unstable();
        found
    };
    let sources = docs("source");
    assert_eq!(sources.len(), 1);
    let source: TantivyDocument = searcher.doc(sources[0].1).unwrap();
    let checkpoint = source
        .get_first(schema.get_field("checkpoint_v1").unwrap())
        .unwrap()
        .as_str()
        .unwrap();
    (
        serde_json::from_str(checkpoint).unwrap(),
        positions("entry"),
        positions("raw"),
    )
}

fn read_message(engine: &mut Chronicles, id: &str) -> (Value, Vec<u8>) {
    let mut raw = Vec::new();
    loop {
        let page = engine.handle(json!({"op":"read","sourceId":id,"entryId":"b","ancestors":5,"rawOffset":raw.len(),"rawLimit":39000})).unwrap();
        assert_eq!(page["rawEncoding"], "utf8");
        raw.extend_from_slice(page["raw"].as_str().unwrap().as_bytes());
        if page["nextRawOffset"].is_null() {
            return (json!([page["entry"], page["ancestors"]]), raw);
        }
        assert_eq!(page["nextRawOffset"], raw.len());
    }
}

fn read_header(engine: &mut Chronicles, id: &str) -> Value {
    engine
        .handle(json!({"op":"read","sourceId":id,"entryId":"@header","rawLimit":1}))
        .unwrap()["entry"]
        .clone()
}

#[test]
fn same_path_identical_complete_replacement_only_updates_the_stamp() {
    let temp = tempfile::tempdir().unwrap();
    let project = temp.path().canonicalize().unwrap();
    let index = project.join("index");
    let path = project.join("session.jsonl");
    let parent = project.join("parent.jsonl");
    fs::write(&parent, b"").unwrap();
    let header =
        json!({"type":"session","version":1,"id":"archive","cwd":project,"parentSession":parent});
    let entry = json!({"type":"message","id":"b","message":{"role":"user","content":[
        {"type":"image","data":"X".repeat(RAW_CHUNK_BYTES)},
        {"type":"text","text":"goldenword 東京🦀"},
        {"type":"image","data":"Y".repeat(RAW_CHUNK_BYTES)}
    ]}});
    let raw = format!(" {entry}\r");
    let original = format!("{header}\n{{\"type\":\"message\",\"id\":\"a\"}}\n{raw}\n");
    let mut engine = Chronicles::open(&index).unwrap();
    fs::write(&path, &original).unwrap();
    let initial = sync(&mut engine, &path, Some(&project));
    assert_eq!(initial["added"], 3, "{initial}");
    let id = initial["sourceId"].as_str().unwrap();
    let mut warm = Chronicles::open(&index).unwrap();
    let before_stamp = warm.status().unwrap()["opstamp"].as_u64().unwrap();
    let (before, entries, chunks) = durable(&index);
    assert_eq!((entries.len(), chunks.len()), (3, 5));
    let mut digest = [0; 32];
    for record in original.as_bytes().split_inclusive(|&b| b == b'\n') {
        assert_eq!(record.last(), Some(&b'\n'));
        let mut hash = blake3::Hasher::new();
        hash.update(&digest)
            .update(&(record.len() as u64).to_le_bytes())
            .update(record);
        digest = *hash.finalize().as_bytes();
    }
    assert_eq!(before["offset"], original.len());
    assert_eq!(
        before["digest"],
        blake3::Hash::from_bytes(digest).to_hex().as_str()
    );
    let (metadata, stored) = read_message(&mut warm, id);
    assert_eq!(stored, raw.as_bytes());
    assert_eq!(metadata[0]["parentId"], "a");
    assert_eq!(metadata[1][0]["entryId"], "a");
    let archived_header = read_header(&mut warm, id);
    assert!(archived_header["parentSourceId"].is_string());
    fs::rename(&parent, project.join("relocated-parent.jsonl")).unwrap();

    let identity = replace(&path, original.as_bytes());
    fs::create_dir(project.join(".pi")).unwrap();
    let settings = project.join(".pi/settings.json");
    fs::write(
        &settings,
        br#"{"pi-chronicles":{"history":{"enabled":false}}}"#,
    )
    .unwrap();
    assert_eq!(
        sync(&mut engine, &path, Some(&project))["status"],
        "excluded"
    );
    assert_eq!(warm.status().unwrap()["opstamp"], before_stamp);
    fs::remove_file(settings).unwrap();
    let rebound = sync(&mut engine, &path, Some(&project));
    assert_eq!(rebound["status"], "indexed", "{rebound}");
    assert_eq!(rebound["added"], 0);
    assert_eq!(rebound["rewritten"], false);
    assert_eq!(rebound["sourceId"], id);
    let (mut after, after_entries, after_chunks) = durable(&index);
    assert_eq!(after["stamp"]["identity"], identity);
    assert_ne!(before["stamp"]["identity"], identity);
    after["stamp"] = before["stamp"].clone();
    assert_eq!(after, before);
    assert_eq!(after_entries, entries);
    assert_eq!(after_chunks, chunks);
    assert_eq!(warm.status().unwrap()["opstamp"], before_stamp + 3);
    let mut fresh = Chronicles::open(&index).unwrap();
    assert_eq!(fresh.status().unwrap()["opstamp"], before_stamp + 3);
    assert_eq!(read_message(&mut fresh, id), (metadata, stored));
    assert_eq!(read_header(&mut fresh, id), archived_header);
    assert_eq!(sync(&mut fresh, &path, None)["status"], "unchanged");
    assert_eq!(fresh.status().unwrap()["opstamp"], before_stamp + 3);

    // Keep size and both 4 KiB samples unchanged; the full digest must decide.
    let changed = original.replace("goldenword", "silverword");
    assert_eq!(original.len(), changed.len());
    assert_eq!(original[..4096], changed[..4096]);
    assert_eq!(
        original[original.len() - 4096..],
        changed[changed.len() - 4096..]
    );
    replace(&path, changed.as_bytes());
    assert_eq!(
        sync(&mut engine, &path, Some(&project))["status"],
        "rewrite_pending"
    );
    let search = |reader: &mut Chronicles, query| {
        reader.handle(json!({"op":"search","query":query})).unwrap()["total"].clone()
    };
    assert_eq!(search(&mut warm, "goldenword"), 1);
    assert_eq!(search(&mut warm, "silverword"), 0);
    thread::sleep(Duration::from_millis(1050));
    let rewritten = sync(&mut engine, &path, Some(&project));
    assert_eq!(rewritten["rewritten"], true, "{rewritten}");
    assert_eq!(rewritten["added"], 3);
    let (checkpoint, new_entries, new_chunks) = durable(&index);
    assert_ne!(checkpoint["digest"], before["digest"]);
    assert_ne!(new_entries, entries);
    assert_ne!(new_chunks, chunks);
    assert_eq!(warm.status().unwrap()["opstamp"], before_stamp + 3 + 3 + 11);
    assert_eq!(search(&mut warm, "goldenword"), 0);
    assert_eq!(search(&mut warm, "silverword"), 1);

    // A different physical path is still a new source, even with identical bytes.
    let relocated = project.join("relocated.jsonl");
    fs::rename(&path, &relocated).unwrap();
    let moved = sync(&mut engine, &relocated, Some(&project));
    assert_ne!(moved["sourceId"], id);
    assert_eq!(moved["added"], 3);
    assert_eq!(engine.status().unwrap()["sourceCount"], 2);
    println!(
        "F06 replacement opstamp {before_stamp} -> {}; entry/chunk doc IDs unchanged; changed bytes rewrote all documents",
        before_stamp + 3
    );
}

#[test]
fn scan_rebinds_identical_replacement_after_peer_commit() {
    let temp = tempfile::tempdir().unwrap();
    let project = temp.path().canonicalize().unwrap();
    let index = project.join("index");
    let peer_root = project.join("peer");
    let replacement_root = project.join("replacement");
    fs::create_dir(&peer_root).unwrap();
    fs::create_dir(&replacement_root).unwrap();
    let peer = peer_root.join("new.jsonl");
    let path = replacement_root.join("existing.jsonl");
    let header = json!({"type":"session","id":"archive","cwd":project});
    let peer_header = json!({"type":"session","id":"peer","cwd":project});
    let message = json!({"type":"message","id":"b","message":{"role":"user","content":"raw data"}});
    let raw = format!(" {message}\r");
    let original = format!("{header}\n{raw}\n");
    fs::write(&path, &original).unwrap();
    fs::write(&peer, format!("{peer_header}\n{raw}\n")).unwrap();
    let mut engine = Chronicles::open(&index).unwrap();
    let seed = sync(&mut engine, &path, Some(&project));
    assert_eq!(seed["added"], 2, "{seed}");
    let id = seed["sourceId"].as_str().unwrap();
    let stamp = engine.status().unwrap()["opstamp"].as_u64().unwrap();
    let seed_segments = Index::open_in_dir(&index)
        .unwrap()
        .searchable_segment_metas()
        .unwrap();
    let [seed_segment] = seed_segments.as_slice() else {
        panic!("expected one seed segment");
    };
    let archived_header = read_header(&mut engine, id);
    let archived_message = read_message(&mut engine, id);
    assert_eq!(archived_message.1, raw.as_bytes());
    replace(&path, original.as_bytes());

    // One file per root makes visit order independent of directory enumeration.
    let request = json!({"op":"scan_history","roots":[peer_root,replacement_root],
        "historyPolicy":{"agentDir":project,"cwd":project,"projectTrusted":true}});
    // Nonforced sliced backfill now yields before an existing-source transaction.
    // Force selects the unchanged short window so the peer commit and rebind
    // still exercise writer reuse in the same turn.
    let mut same_window = request.clone();
    same_window["force"] = json!(true);
    let start = engine
        .handle(json!({"op":"_scan_start","request":same_window}))
        .unwrap();
    assert_eq!(start, json!({"done":false}));
    let scan_lock = fs::File::open(index.join("scan.lock")).unwrap();
    assert_eq!(
        FileExt::try_lock_exclusive(&scan_lock).unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
    let step = engine.handle(json!({"op":"_scan_next"})).unwrap();
    assert_eq!(
        step["done"], true,
        "both roots should finish in one step: {step}"
    );
    let report = &step["result"];
    assert_eq!(report["errors"], 0, "{report}");
    assert_eq!(report["scanned"], 2, "{report}");
    assert_eq!(report["indexed"], 2, "{report}");
    assert_eq!(report["added"], 2, "{report}");
    let first = &report["sources"][0];
    assert_eq!(first["sourcePath"], json!(peer));
    assert_eq!(first["status"], "indexed");
    assert_eq!(first["added"], 2);
    let rebound = &report["sources"][1];
    assert_eq!(rebound["sourcePath"], json!(path));
    assert_eq!(rebound["sourceId"], id);
    assert_eq!(rebound["status"], "indexed");
    assert_eq!(rebound["added"], 0);
    assert_eq!(rebound["rewritten"], false);

    // Neither the scan lease nor either writer lock survives completion.
    for name in ["scan.lock", "writer.lock"] {
        let lock = fs::File::open(index.join(name)).unwrap();
        FileExt::try_lock_exclusive(&lock).unwrap();
    }
    let committed = Index::open_in_dir(&index).unwrap();
    assert!(
        committed
            .directory()
            .acquire_lock(&INDEX_WRITER_LOCK)
            .is_ok()
    );
    // Only the old checkpoint was deleted from the seed segment. Its two
    // entries and two raw documents remain, and a cold reader sees the peer.
    let original_segment = committed
        .searchable_segment_metas()
        .unwrap()
        .into_iter()
        .find(|segment| segment.id() == seed_segment.id())
        .expect("rebind must preserve the original segment");
    assert_eq!(
        (
            original_segment.num_deleted_docs(),
            original_segment.num_docs()
        ),
        (1, 4)
    );
    let mut cold = Chronicles::open(&index).unwrap();
    let status = cold.status().unwrap();
    assert_eq!(status["sourceCount"], 2);
    assert_eq!(status["entryCount"], 4);
    assert_eq!(read_header(&mut cold, id), archived_header);
    assert_eq!(read_message(&mut cold, id), archived_message);
    let replay = cold.handle(request).unwrap();
    assert_eq!(replay["busy"], false, "{replay}");
    assert_eq!(replay["errors"], 0, "{replay}");
    assert_eq!(replay["scanned"], 2, "{replay}");
    assert_eq!(replay["unchanged"], 2, "{replay}");
    assert_eq!(replay["added"], 0, "{replay}");
    assert_eq!(cold.status().unwrap()["opstamp"], status["opstamp"]);
    println!(
        "scan opstamp {stamp} -> {}; both leases released; replay unchanged",
        status["opstamp"]
    );
}

#[test]
fn replacing_a_file_with_its_committed_prefix_is_not_byte_identical() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("source.jsonl");
    let index = temp.path().join("index");
    let original =
        "{\"type\":\"session\",\"id\":\"archive\"}\n{\"type\":\"custom\",\"id\":\"a\"}\n";
    fs::write(&path, original).unwrap();
    let mut engine = Chronicles::open(&index).unwrap();
    assert_eq!(sync(&mut engine, &path, None)["added"], 2);
    let (clean, entries, chunks) = durable(&index);
    let incomplete = format!("{original}{{\"type\":");
    fs::write(&path, &incomplete).unwrap();
    let observed = sync(&mut engine, &path, None);
    assert_eq!(observed["pendingBytes"], incomplete.len() - original.len());
    let (before, ..) = durable(&index);
    assert_eq!(before["offset"], original.len());
    assert_eq!(before["digest"], clean["digest"]);
    assert_eq!(before["stamp"]["len"], incomplete.len());

    let identity = replace(&path, original.as_bytes());
    let result = sync(&mut engine, &path, None);
    assert_eq!(result["status"], "rewrite_pending", "{result}");
    let (after, after_entries, after_chunks) = durable(&index);
    assert_eq!(after["stamp"], before["stamp"]);
    assert_ne!(after["stamp"]["identity"], identity);
    assert_eq!(after["digest"], before["digest"]);
    assert_eq!(after_entries, entries);
    assert_eq!(after_chunks, chunks);
}

#[test]
fn rebind_does_not_skip_incomplete_malformed_or_pending_replacement_validation() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("source.jsonl");
    let header = "{\"type\":\"session\",\"id\":\"archive\"}\n";
    let original = format!("{header}{{\"type\":\"custom\",\"id\":\"a\"}}\n");
    let bad = format!("{header}broken\n");
    for (index_name, bytes) in [("complete", &original), ("malformed", &bad)] {
        let index = temp.path().join(index_name);
        fs::write(&path, bytes).unwrap();
        // Keep the committed inode alive so a later replacement cannot reuse it.
        let _original_file = fs::File::open(&path).unwrap();
        let mut engine = Chronicles::open(&index).unwrap();
        let first = sync(&mut engine, &path, None);
        assert_eq!(first["added"], 2, "{first}");
        let (checkpoint, entries, chunks) = durable(&index);
        let replacement = if index_name == "complete" {
            format!("{bytes}unfinished")
        } else {
            bytes.to_string()
        };
        replace(&path, replacement.as_bytes());
        let result = sync(&mut engine, &path, None);
        assert_eq!(result["status"], "rewrite_pending", "{result}");
        assert_eq!(
            result["reason"],
            "replacement snapshot is incomplete or malformed"
        );
        let (after, after_entries, after_chunks) = durable(&index);
        assert_eq!(after["stamp"], checkpoint["stamp"]);
        assert_eq!(after["digest"], checkpoint["digest"]);
        assert_eq!(after_entries, entries);
        assert_eq!(after_chunks, chunks);
        if index_name == "complete" {
            replace(&path, original.replace("\"a\"", "\"b\"").as_bytes());
            assert_eq!(sync(&mut engine, &path, None)["status"], "rewrite_pending");
            let pending = durable(&index).0;
            assert_ne!(pending["pending"]["digest"], checkpoint["digest"]);
            replace(&path, original.as_bytes());
            assert_eq!(sync(&mut engine, &path, None)["status"], "rewrite_pending");
            let restored = durable(&index).0;
            assert_eq!(restored["stamp"], checkpoint["stamp"]);
        }
    }
}
