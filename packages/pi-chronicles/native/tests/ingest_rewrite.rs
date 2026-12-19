use pi_chronicles::{
    Chronicles,
    schema::{Fields, TEXT_TOKENIZER},
};
use serde_json::{Value, json};
use std::{
    fs::{self, File, FileTimes},
    path::PathBuf,
    time::{Duration, UNIX_EPOCH},
};
use tantivy::{
    Index, Term,
    collector::TopDocs,
    query::TermQuery,
    schema::{IndexRecordOption, TantivyDocument, Value as TantivyValue},
    tokenizer::SimpleTokenizer,
};

struct Session {
    _temp: tempfile::TempDir,
    path: PathBuf,
    project: PathBuf,
    agent: PathBuf,
    index: PathBuf,
    original: String,
    source_id: String,
}

impl Session {
    fn new() -> (Self, Chronicles) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let mut session = Self {
            _temp: temp,
            path: root.join("source.jsonl"),
            project: root.join("project"),
            agent: root.join("agent"),
            index: root.join("index"),
            original: String::new(),
            source_id: String::new(),
        };
        fs::create_dir(&session.project).unwrap();
        fs::create_dir(&session.agent).unwrap();
        let header = json!({"type":"session","id":"fixture","cwd":session.project});
        session.original = format!(
            "{header}\n{}{}{}",
            message("first", &"x".repeat(4200)),
            message("middle", "zzarchiveold"),
            message("last", &"y".repeat(4200)),
        );
        fs::write(&session.path, &session.original).unwrap();
        let mut engine = Chronicles::open(&session.index).unwrap();
        let seed = session.sync(&mut engine, false);
        assert_eq!(seed["added"], 4, "{seed}");
        session.source_id = seed["sourceId"].as_str().unwrap().to_string();
        (session, engine)
    }

    fn sync(&self, engine: &mut Chronicles, force: bool) -> Value {
        engine
            .handle(json!({"op":"sync","paths":[self.path],"force":force,
            "historyPolicy":{"agentDir":self.agent,"cwd":self.project,"projectTrusted":true}}))
            .unwrap()["sources"][0]
            .clone()
    }

    fn hidden_edit(&self) -> String {
        let changed = self.original.replace("zzarchiveold", "zzarchivenew");
        let len = self.original.len();
        assert_ne!(changed, self.original);
        assert_eq!(changed.len(), len);
        assert_eq!(changed[..4096], self.original[..4096]);
        assert_eq!(changed[len - 4096..], self.original[len - 4096..]);
        changed
    }

    fn checkpoint(&self) -> Value {
        let index = Index::open_in_dir(&self.index).unwrap();
        let (_, fields) = Fields::schema();
        let searcher = index.reader().unwrap().searcher();
        let query = TermQuery::new(
            Term::from_field_text(fields.key, &format!("source:{}", self.source_id)),
            IndexRecordOption::Basic,
        );
        let docs = searcher
            .search(&query, &TopDocs::with_limit(2).order_by_score())
            .unwrap();
        assert_eq!(docs.len(), 1);
        let doc: TantivyDocument = searcher.doc(docs[0].1).unwrap();
        serde_json::from_str(doc.get_first(fields.checkpoint).unwrap().as_str().unwrap()).unwrap()
    }

    fn write_checkpoint(&self, cp: Value) {
        let index = Index::open_in_dir(&self.index).unwrap();
        // The test-only writer does not index any text records.
        index
            .tokenizers()
            .register(TEXT_TOKENIZER, SimpleTokenizer::default());
        let (_, fields) = Fields::schema();
        let key = format!("source:{}", self.source_id);
        let mut writer = index.writer_with_num_threads(1, 16_000_000).unwrap();
        let mut doc = TantivyDocument::default();
        doc.add_text(fields.kind, "source");
        doc.add_text(fields.key, &key);
        doc.add_text(fields.source_id, &self.source_id);
        doc.add_text(fields.checkpoint, cp.to_string());
        writer.delete_term(Term::from_field_text(fields.key, &key));
        writer.add_document(doc).unwrap();
        writer.commit().unwrap();
        writer.wait_merging_threads().unwrap();
    }

    fn assert_old_archive(&self, engine: &mut Chronicles, before: &Value) {
        let after = self.checkpoint();
        for key in [
            "offset",
            "digest",
            "stamp",
            "lines",
            "entries",
            "head_hash",
            "tail_hash",
        ] {
            assert_eq!(after[key], before[key], "committed {key} changed");
        }
        assert_eq!(engine.status().unwrap()["entryCount"], 4);
        for (query, total) in [
            ("zzarchiveold", 1),
            ("zzarchivenew", 0),
            ("zzarchivetail", 0),
        ] {
            assert_eq!(
                engine.handle(json!({"op":"search","query":query})).unwrap()["total"],
                total
            );
        }
        let read = engine
            .handle(json!({"op":"read","sourceId":self.source_id,"entryId":"middle"}))
            .unwrap();
        assert_eq!(
            read["raw"],
            message("middle", "zzarchiveold").trim_end_matches('\n')
        );
    }
}

fn message(id: &str, text: &str) -> String {
    let record = json!({"type":"message","id":id,"message":{"role":"user","content":text}});
    format!(" {record}\r\n")
}

fn digest(bytes: &str) -> String {
    let mut chain = blake3::Hash::from_bytes([0; 32]);
    for record in bytes.as_bytes().split_inclusive(|&b| b == b'\n') {
        chain = blake3::Hasher::new()
            .update(chain.as_bytes())
            .update(&(record.len() as u64).to_le_bytes())
            .update(record)
            .finalize();
    }
    chain.to_hex().to_string()
}

fn check_growth(invalid_first: bool) {
    let (s, mut engine) = Session::new();
    let before = s.checkpoint();
    assert_eq!(before["digest"], digest(&s.original));
    let changed = s.hidden_edit();
    let first = if invalid_first {
        format!("{changed}{{")
    } else {
        changed.clone()
    };
    fs::write(&s.path, first).unwrap();
    let observation = s.sync(&mut engine, true);
    assert_eq!(observation["status"], "rewrite_pending", "{observation}");
    s.assert_old_archive(&mut engine, &before);
    drop(engine);

    let tail = message("tail", "zzarchivetail");
    fs::write(&s.path, format!("{changed}{tail}")).unwrap();
    let mut engine = Chronicles::open(&s.index).unwrap();
    s.sync(&mut engine, false);
    s.assert_old_archive(&mut engine, &before);

    let restored = format!("{}{tail}", s.original);
    fs::write(&s.path, &restored).unwrap();
    let append = s.sync(&mut engine, false);
    assert_eq!(append["rewritten"], false, "{append}");
    assert_eq!(append["added"], 1);
    let after = s.checkpoint();
    assert_eq!(after["offset"], restored.len());
    assert_eq!(after["digest"], digest(&restored));
    assert_ne!(after["stamp"], before["stamp"]);
    assert_eq!(engine.status().unwrap()["entryCount"], 5);
    for (id, raw) in [
        ("middle", message("middle", "zzarchiveold")),
        ("tail", tail),
    ] {
        let read = engine
            .handle(json!({"op":"read","sourceId":s.source_id,"entryId":id}))
            .unwrap();
        assert_eq!(read["raw"], raw.trim_end_matches('\n'));
    }
}

#[test]
fn known_middle_rewrite_blocks_sampled_growth_until_original_prefix_returns() {
    check_growth(false);
}

#[test]
fn invalid_first_rewrite_still_blocks_sampled_growth() {
    check_growth(true);
}

#[test]
fn invalid_observation_durably_clears_pending_but_keeps_rewrite_evidence() {
    for bad_tail in ["{", "{\n"] {
        let (s, mut engine) = Session::new();
        let before = s.checkpoint();
        let changed = s.hidden_edit();
        fs::write(&s.path, &changed).unwrap();
        s.sync(&mut engine, true);
        let pending = s.checkpoint()["pending"].clone();
        assert_eq!(pending["digest"], digest(&changed));
        assert_eq!(pending["bytes"], changed.len());

        fs::write(&s.path, format!("{changed}{bad_tail}")).unwrap();
        s.sync(&mut engine, false);
        drop(engine);

        // Verify the invalidation itself, before a new stamp can reset the timer.
        let mut expected = before.clone();
        expected["rewrite_observed"] = json!(true);
        assert_eq!(s.checkpoint(), expected, "tail: {bad_tail:?}");
        s.assert_old_archive(&mut Chronicles::open(&s.index).unwrap(), &before);
    }
}

fn strip_new_observation_fields(cp: &mut Value) {
    cp.as_object_mut().unwrap().remove("rewrite_observed");
    cp["pending"].as_object_mut().unwrap().remove("stamp");
}

#[test]
fn legacy_pending_alone_blocks_sampled_growth() {
    let (s, mut engine) = Session::new();
    let before = s.checkpoint();
    let changed = s.hidden_edit();
    fs::write(&s.path, &changed).unwrap();
    s.sync(&mut engine, true);
    let mut legacy = s.checkpoint();
    strip_new_observation_fields(&mut legacy);
    drop(engine);
    s.write_checkpoint(legacy);

    let tail = message("tail", "zzarchivetail");
    fs::write(&s.path, format!("{changed}{tail}")).unwrap();
    let mut engine = Chronicles::open(&s.index).unwrap();
    s.sync(&mut engine, false);
    s.assert_old_archive(&mut engine, &before);
}

fn check_timer(legacy: bool) {
    let (s, mut engine) = Session::new();
    let before = s.checkpoint();
    let changed = s.hidden_edit();
    fs::write(&s.path, &changed).unwrap();
    s.sync(&mut engine, true);
    let mut old_pending = s.checkpoint();
    // Make the first timer expired without a wall-clock wait.
    old_pending["pending"]["since_ms"] = json!(0);
    if legacy {
        strip_new_observation_fields(&mut old_pending);
    } else {
        File::options()
            .write(true)
            .open(&s.path)
            .unwrap()
            .set_times(FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1_234_567)))
            .unwrap();
        assert_eq!(fs::read(&s.path).unwrap(), changed.as_bytes());
    }
    drop(engine);
    s.write_checkpoint(old_pending.clone());
    let mut engine = Chronicles::open(&s.index).unwrap();
    s.sync(&mut engine, false);
    s.assert_old_archive(&mut engine, &before);
    let pending = s.checkpoint()["pending"].clone();
    assert_eq!(pending["digest"], digest(&changed));
    assert_eq!(pending["bytes"], changed.len());
    assert!(pending["since_ms"].as_u64().unwrap() > 0);
    assert!(pending["stamp"].is_object());
    assert_ne!(pending["stamp"], old_pending["pending"]["stamp"]);
    assert_ne!(pending["stamp"], before["stamp"]);
}

#[test]
fn legacy_pending_is_readable_but_cannot_supply_a_timer() {
    check_timer(true);
}

#[test]
fn same_candidate_bytes_at_a_new_stamp_restart_the_timer() {
    check_timer(false);
}

#[test]
fn guarded_refusals_do_not_publish_rewrite_observations() {
    let (s, mut engine) = Session::new();
    fs::write(&s.path, s.hidden_edit()).unwrap();
    s.sync(&mut engine, true);
    let before = s.checkpoint();
    let opstamp = engine.status().unwrap()["opstamp"].clone();
    let refused = s.project.join("refused");
    fs::create_dir_all(refused.join(".pi")).unwrap();
    fs::write(
        refused.join(".pi/settings.json"),
        r#"{"pi-chronicles":{"history":{"enabled":false}}}"#,
    )
    .unwrap();
    let header = json!({"type":"session","id":"fixture","cwd":refused});
    for (bytes, status) in [
        (Some(format!("{header}\n{{")), "excluded"),
        (Some("not json\n{".to_string()), "rewrite_pending"),
        (Some("{\"type\":\"session\"".to_string()), "deferred"),
        (None, "missing"),
    ] {
        if let Some(bytes) = bytes {
            fs::write(&s.path, bytes).unwrap();
        } else {
            fs::remove_file(&s.path).unwrap();
        }
        assert_eq!(s.sync(&mut engine, false)["status"], status);
        assert_eq!(s.checkpoint(), before);
        assert_eq!(engine.status().unwrap()["opstamp"], opstamp);
        s.assert_old_archive(&mut engine, &before);
    }
}
