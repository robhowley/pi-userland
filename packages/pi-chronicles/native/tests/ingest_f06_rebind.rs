#![cfg(unix)]

use pi_chronicles::{Chronicles, schema::RAW_CHUNK_BYTES};
use serde_json::{Value, json};
use std::{fs, os::unix::fs::MetadataExt, path::Path, thread, time::Duration};
use tantivy::{
    Index, Term,
    collector::TopDocs,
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
