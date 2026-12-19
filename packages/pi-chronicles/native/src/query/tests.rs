use super::*;
use std::{
    fs,
    io::Write,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};
use tantivy::{
    doc,
    tokenizer::{LowerCaser, RemoveLongFilter, SimpleTokenizer, Tokenizer},
};

type TestResult = anyhow::Result<()>;

fn archive(content: &str) -> Result<(tempfile::TempDir, Chronicles, String)> {
    let temp = tempfile::tempdir()?;
    let file = temp.path().join("session.jsonl");
    let header = json!({ "type": "session", "id": "session", "version": 3, "cwd": temp.path(), "timestamp": "2026-12-01T00:00:00Z" });
    let message = json!({ "type": "message", "id": "entry", "parentId": null, "message": { "role": "user", "content": content } });
    fs::write(&file, format!("{header}\n{message}\n"))?;
    let mut writer = Chronicles::open(temp.path().join("index"))?;
    let outcome = writer.sync(vec![file.to_string_lossy().into_owned()], false)?;
    let source = outcome["sources"][0]["sourceId"]
        .as_str()
        .unwrap()
        .to_owned();
    Ok((temp, writer, source))
}

#[test]
fn query_reader_keeps_warm_store_until_another_handle_commits() -> TestResult {
    let (temp, mut writer, source) = archive("firstcommitted")?;
    let mut reader = Chronicles::open(&writer.dir)?;
    let read = json!({ "sourceId": source, "entryId": "entry", "rawLimit": 1 });
    assert_eq!(reader.read(&read)?["raw"], "{");
    let first = reader.reader.searcher();
    let cold = first.doc_store_cache_stats();
    assert_eq!(reader.status()?["entryCount"], 2);
    assert_eq!(reader.read(&read)?["raw"], "{");
    let second = reader.reader.searcher();
    let warm = second.doc_store_cache_stats();
    eprintln!("cold {cold:?}; warm {warm:?}");
    assert_eq!(
        second.generation().generation_id(),
        first.generation().generation_id()
    );
    assert_eq!(warm.cache_hits, cold.cache_hits + 2);
    assert_eq!(warm.cache_misses, cold.cache_misses);

    let file = temp.path().join("session.jsonl");
    writeln!(
        fs::OpenOptions::new().append(true).open(&file)?,
        "{}",
        json!({
            "type": "message", "id": "second", "parentId": "entry", "message": { "role": "user", "content": "newlycommitted" }
        })
    )?;
    writer.sync(vec![file.to_string_lossy().into_owned()], false)?;
    assert_eq!(
        reader.search(&json!({ "query": "newlycommitted" }))?["total"],
        1
    );
    let committed = reader.status()?;
    assert_eq!(committed["segments"], 2);
    let segments = writer.index.searchable_segment_ids()?;
    let mut merger = writer.writer()?;
    merger.merge(&segments).wait()?;
    merger.wait_merging_threads()?;
    let merged = reader.status()?;
    assert_eq!(merged["opstamp"], committed["opstamp"]);
    assert_eq!(merged["segments"], 1);
    assert_eq!(merged["entryCount"], 3);

    writer.handle(json!({ "op": "forget", "sourceId": source }))?;
    assert_eq!(reader.status()?["entryCount"], 0);
    assert_eq!(
        reader.search(&json!({ "query": "firstcommitted" }))?["total"],
        0
    );
    assert!(
        reader
            .read(&read)
            .unwrap_err()
            .to_string()
            .contains("NOT_FOUND")
    );
    Ok(())
}

#[test]
fn metadata_projection_accepts_text_before_metadata() -> TestResult {
    let (_temp, mut writer, source) = archive("original")?;
    let entry = writer.read(&json!({ "sourceId": source, "entryId": "entry", "rawLimit": 1 }))?;
    let mut alternate = entry["entry"].clone();
    alternate["entryId"] = json!("alternate");
    let fields = &writer.fields;
    let index_writer = writer.writer()?;
    index_writer.add_document(doc!(
        fields.text => "text before metadata",
        fields.metadata => alternate.to_string(),
        fields.kind => "entry",
        fields.source_id => source.clone(),
        fields.entry_id => "alternate",
        fields.line => 3u64,
    ))?;
    writer.finish_writer(index_writer, json!({}))?;
    let result =
        writer.read(&json!({ "sourceId": source, "entryId": "alternate", "rawLimit": 1 }))?;
    assert_eq!(result["entry"], alternate);
    assert_eq!(result["raw"], "{");
    Ok(())
}

#[derive(Clone)]
struct CountWideText {
    inner: SimpleTokenizer,
    bytes: Arc<AtomicUsize>,
}

impl Tokenizer for CountWideText {
    type TokenStream<'a> = <SimpleTokenizer as Tokenizer>::TokenStream<'a>;

    fn token_stream<'a>(&'a mut self, text: &'a str) -> Self::TokenStream<'a> {
        if text.len() > 10_000 {
            self.bytes.fetch_add(text.len(), Ordering::Relaxed);
        }
        self.inner.token_stream(text)
    }
}

#[test]
fn filter_only_snippets_skip_wide_text_analysis_but_keep_exact_preview() -> TestResult {
    let (_temp, mut archive, source) = archive(&format!("{} farawayneedle", "日 ".repeat(30_000)))?;
    let bytes = Arc::new(AtomicUsize::new(0));
    let analyzer = tantivy::tokenizer::TextAnalyzer::builder(CountWideText {
        inner: SimpleTokenizer::default(),
        bytes: bytes.clone(),
    })
    .filter(RemoveLongFilter::limit(crate::MAX_TOKEN_BYTES + 1))
    .filter(LowerCaser)
    .build();
    archive
        .index
        .tokenizers()
        .register(crate::TEXT_TOKENIZER, analyzer);
    let metadata_only = archive.search(&json!({
        "query": "entryId:entry", "filters": { "sourceId": source }
    }))?;
    let stored = archive.reader.searcher();
    let address = archive.find_entry(&stored, &source, "entry")?.unwrap();
    let doc = stored.doc::<TantivyDocument>(address)?;
    let text = doc
        .get_first(archive.fields.text)
        .unwrap()
        .as_str()
        .unwrap();
    assert_eq!(
        metadata_only["hits"][0]["snippet"],
        text.chars().take(360).collect::<String>()
    );
    let filter_bytes = bytes.swap(0, Ordering::Relaxed);
    let real_text = archive.search(&json!({ "query": "farawayneedle" }))?;
    assert!(
        real_text["hits"][0]["snippet"]
            .as_str()
            .unwrap()
            .contains("farawayneedle")
    );
    let text_bytes = bytes.load(Ordering::Relaxed);
    eprintln!("wide text passed to tokenizer: filter={filter_bytes}, text={text_bytes}");
    assert_eq!(text_bytes, text.len());
    assert_eq!(filter_bytes, 0);
    Ok(())
}
