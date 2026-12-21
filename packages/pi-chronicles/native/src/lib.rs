pub mod ingest;
mod locking;
mod query;
pub mod schema;
#[cfg(target_os = "macos")]
mod store_directory;

use anyhow::{Context, Result, bail};
use ingest::Checkpoint;
use schema::{Fields, MAX_TOKEN_BYTES, SCHEMA_VERSION, TEXT_TOKENIZER};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::Write,
    path::{Path, PathBuf},
    time::Duration,
};
use tantivy::{
    Index, IndexReader, IndexWriter, ReloadPolicy, Term,
    collector::TopDocs,
    directory::{Directory, MmapDirectory},
    query::{BooleanQuery, Occur, TermQuery},
    schema::{IndexRecordOption, TantivyDocument, Value as TantivyValue},
    tokenizer::{LowerCaser, RemoveLongFilter, SimpleTokenizer, TextAnalyzer},
};

pub const TANTIVY_VERSION: &str = "0.26.1";
pub const DOCSTORE_CACHE_BLOCKS_PER_SEGMENT: usize = 8;

#[cfg(test)]
type BeforeScanCommit = dyn FnMut(&Path, &IndexWriter<TantivyDocument>) -> Result<()>;
#[cfg(test)]
type BeforeDirectSnapshotCheck = dyn FnMut(&Path) -> Result<()>;

pub struct Chronicles {
    pub(crate) dir: PathBuf,
    pub(crate) index: Index,
    #[cfg(target_os = "macos")]
    store_directory: store_directory::StoreDirectory,
    pub(crate) reader: IndexReader,
    reader_meta: Vec<u8>,
    pub(crate) fields: Fields,
    scan_cursor: Option<ingest::Scan>,
    #[cfg(test)]
    fail_post_commit_reload: bool,
    #[cfg(test)]
    before_scan_commit: Option<Box<BeforeScanCommit>>,
    #[cfg(test)]
    before_direct_snapshot_check: Option<Box<BeforeDirectSnapshotCheck>>,
    #[cfg(test)]
    after_guarded_prepare: Option<Box<dyn FnMut() -> Result<()>>>,
    #[cfg(test)]
    scan_window_elapsed: Duration,
}

impl Chronicles {
    pub fn open(dir: impl AsRef<Path>) -> Result<Self> {
        locking::private_dir(dir.as_ref())?;
        let dir = dir.as_ref().canonicalize()?;
        let (schema, fields) = Fields::schema();
        let manifest_path = dir.join("chronicles.json");
        // Existing compatible readers need no writer lease, including cold ones.
        // Only initialization/recovery of a missing manifest must be serialized.
        let _lock = if !manifest_path.exists() || !dir.join("meta.json").exists() {
            locking::lock(&dir, "writer.lock", Some(Duration::from_secs(20)))?
        } else {
            None
        };
        if manifest_path.exists() {
            let manifest: Value = serde_json::from_reader(File::open(&manifest_path)?).context("incompatible or corrupt chronicles.json; preserve this index and build a new index directory")?;
            if manifest.get("schemaVersion").and_then(Value::as_u64) != Some(SCHEMA_VERSION as u64)
                || manifest.get("tantivyVersion").and_then(Value::as_str) != Some(TANTIVY_VERSION)
            {
                bail!(
                    "SCHEMA_MISMATCH: index format differs from this pi-chronicles build; use a new index directory and rescan original logs"
                );
            }
        }
        let directory = MmapDirectory::open(&dir)?;
        #[cfg(target_os = "macos")]
        let store_directory = store_directory::StoreDirectory::new(directory);
        #[cfg(target_os = "macos")]
        let directory = store_directory.clone();
        let index = if dir.join("meta.json").exists() { Index::open(directory) } else { Index::open_or_create(directory,schema.clone()) }.context("cannot open Tantivy index; preserve it and inspect permissions/format before rebuilding")?;
        if index.schema() != schema {
            bail!("SCHEMA_MISMATCH: incompatible Tantivy schema; use a new index directory");
        }
        // Coding history contains full Git/object hashes and long identifiers.
        // Tantivy's default analyzer drops tokens at 40 bytes. Register this
        // named analyzer for text and JSON postings on every open; query parsing
        // and snippets obtain it from the same schema/registry. JSON fast string
        // columns retain original values rather than duplicate these tokens.
        let tokenizer = TextAnalyzer::builder(SimpleTokenizer::default())
            .filter(RemoveLongFilter::limit(MAX_TOKEN_BYTES + 1))
            .filter(LowerCaser)
            .build();
        index
            .tokenizers()
            .register(TEXT_TOKENIZER, tokenizer.clone());
        index
            .fast_field_tokenizer()
            .register(TEXT_TOKENIZER, tokenizer);
        if !manifest_path.exists() {
            let mut temp = tempfile::NamedTempFile::new_in(&dir)?;
            serde_json::to_writer_pretty(
                temp.as_file_mut(),
                &json!({"schemaVersion":SCHEMA_VERSION,"tantivyVersion":TANTIVY_VERSION}),
            )?;
            temp.write_all(b"\n")?;
            temp.as_file().sync_all()?;
            temp.persist(&manifest_path).map_err(|e| e.error)?;
            #[cfg(unix)]
            File::open(&dir)?.sync_all()?;
        }
        let reader_meta = index.directory().atomic_read(Path::new("meta.json"))?;
        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::Manual)
            .doc_store_cache_num_blocks(DOCSTORE_CACHE_BLOCKS_PER_SEGMENT)
            .try_into()?;
        Ok(Self {
            dir,
            index,
            #[cfg(target_os = "macos")]
            store_directory,
            reader,
            reader_meta,
            fields,
            scan_cursor: None,
            #[cfg(test)]
            fail_post_commit_reload: false,
            #[cfg(test)]
            before_scan_commit: None,
            #[cfg(test)]
            before_direct_snapshot_check: None,
            #[cfg(test)]
            after_guarded_prepare: None,
            #[cfg(test)]
            scan_window_elapsed: ingest::SCAN_WINDOW_ELAPSED,
        })
    }

    pub(crate) fn writer(&self) -> Result<IndexWriter<TantivyDocument>> {
        Ok(self.index.writer_with_num_threads(1, 16_000_000)?)
    }

    pub(crate) fn finish_writer(
        &mut self,
        mut writer: IndexWriter<TantivyDocument>,
        mut report: Value,
    ) -> Result<Value> {
        commit_writer(&mut writer)?;
        warn_committed(
            &mut report,
            writer.wait_merging_threads().context("waiting for merges"),
        );
        warn_committed(
            &mut report,
            self.reload_after_commit().context("refreshing the reader"),
        );
        Ok(report)
    }

    fn reload_after_commit(&self) -> Result<()> {
        // A reload failure does not undo the commit. Reads and subsequent writes
        // already reload before using checkpoints or entries.
        #[cfg(test)]
        if self.fail_post_commit_reload {
            bail!("synthetic reload failure");
        }
        self.reader.reload()?;
        Ok(())
    }

    pub(crate) fn checkpoint(&self, source_id: &str) -> Result<Option<Checkpoint>> {
        let query = BooleanQuery::new(vec![
            (
                Occur::Must,
                Box::new(TermQuery::new(
                    Term::from_field_text(self.fields.kind, "source"),
                    IndexRecordOption::Basic,
                )),
            ),
            (
                Occur::Must,
                Box::new(TermQuery::new(
                    Term::from_field_text(self.fields.source_id, source_id),
                    IndexRecordOption::Basic,
                )),
            ),
        ]);
        let searcher = self.reader.searcher();
        let matches = searcher.search(&query, &TopDocs::with_limit(1).order_by_score())?;
        let Some((_, address)) = matches.first() else {
            return Ok(None);
        };
        let doc = searcher.doc::<TantivyDocument>(*address)?;
        let stored = doc
            .get_first(self.fields.checkpoint)
            .and_then(|v| v.as_str())
            .context("missing source checkpoint")?;
        let cp: Checkpoint = serde_json::from_str(stored)
            .context("corrupt source checkpoint; rebuild this source")?;
        if cp.version != SCHEMA_VERSION {
            bail!("SCHEMA_MISMATCH: source checkpoint version differs");
        }
        Ok(Some(cp))
    }

    pub fn handle(&mut self, request: Value) -> Result<Value> {
        // Start validates the original request through the same path as a direct scan.
        let sliced = request["op"] == "_scan_start";
        let request = if sliced {
            &request["request"]
        } else {
            &request
        };
        let object = request
            .as_object()
            .context("INVALID_ARGUMENT: request must be an object")?;
        let op = object
            .get("op")
            .and_then(Value::as_str)
            .context("INVALID_ARGUMENT: op must be a string")?;
        if sliced && !matches!(op, "scan" | "scan_history") {
            bail!("INVALID_ARGUMENT: expected a scan request");
        }
        let visited_only = op == "_scan_sync";
        let op = if visited_only { "sync" } else { op };
        let allowed: &[&str] = match op {
            "_scan_next" => &[],
            "sync" => &["paths", "force", "historyPolicy"],
            "scan" => &["roots", "force"],
            "scan_history" => &["roots", "force", "historyPolicy"],
            "search" => &["query", "filters", "limit", "offset"],
            "read" => &["sourceId", "entryId", "ancestors", "rawOffset", "rawLimit"],
            "status" => &[],
            "forget" => &["sourceId"],
            _ => bail!("UNKNOWN_OPERATION: unsupported operation {op:?}"),
        };
        if let Some(key) = object.keys().find(|key| {
            let key: &str = key;
            key != "id" && key != "op" && !allowed.contains(&key)
        }) {
            bail!("INVALID_ARGUMENT: unknown {op} argument {key:?}");
        }
        match op {
            "_scan_next" => self.scan_next(),
            "sync" => {
                let paths = required_strings(request, "paths")?;
                let force = optional_bool(request, "force", false)?;
                let policy = request
                    .get("historyPolicy")
                    .map(ingest::HistoryPolicy::parse)
                    .transpose()?;
                if visited_only {
                    let ([path], false, Some(policy)) = (paths.as_slice(), force, policy.as_ref())
                    else {
                        bail!("INVALID_ARGUMENT: expected one guarded nonforced sync path");
                    };
                    self.sync_visited(Path::new(path), policy)
                } else {
                    self.sync_with_policy(paths, force, policy.as_ref())
                }
            }
            "scan" | "scan_history" => self.scan_with_policy(
                required_strings(request, "roots")?,
                optional_bool(request, "force", false)?,
                if op == "scan_history" {
                    Some(ingest::HistoryPolicy::parse(&request["historyPolicy"])?)
                } else {
                    None
                },
                sliced,
            ),
            "search" => self.search(request),
            "read" => self.read(request),
            "status" => self.status(),
            "forget" => self.forget(required_string(request, "sourceId")?),
            _ => bail!("UNKNOWN_OPERATION: unsupported operation {op:?}"),
        }
    }

    fn forget(&mut self, source_id: &str) -> Result<Value> {
        let _lock = locking::lock(&self.dir, "writer.lock", Some(Duration::from_secs(20)))?
            .expect("blocking lock");
        self.reader.reload()?;
        if self.checkpoint(source_id)?.is_none() {
            return Ok(json!({"sourceId":source_id,"forgotten":false}));
        }
        let writer = self.writer()?;
        writer.delete_term(Term::from_field_text(self.fields.source_id, source_id));
        self.finish_writer(writer, json!({"sourceId":source_id,"forgotten":true}))
    }
}

fn commit_writer(writer: &mut IndexWriter<TantivyDocument>) -> Result<()> {
    writer
        .commit()
        .context("write commit outcome not confirmed")?;
    Ok(())
}

fn warn_committed(report: &mut Value, result: Result<()>) {
    if let Err(error) = result {
        let previous = report["warning"].as_str().unwrap_or("Write committed");
        report["warning"] = json!(format!("{previous}; {error:#}"));
    }
}

fn required_strings(request: &Value, key: &str) -> Result<Vec<String>> {
    let values = request
        .get(key)
        .and_then(Value::as_array)
        .with_context(|| format!("INVALID_ARGUMENT: {key} must be a string array"))?;
    values
        .iter()
        .map(|v| {
            v.as_str()
                .map(ToOwned::to_owned)
                .with_context(|| format!("INVALID_ARGUMENT: {key} must contain strings"))
        })
        .collect()
}

pub(crate) fn required_string<'a>(request: &'a Value, key: &str) -> Result<&'a str> {
    request
        .get(key)
        .and_then(Value::as_str)
        .with_context(|| format!("INVALID_ARGUMENT: {key} must be a string"))
}

pub(crate) fn optional_u64(request: &Value, key: &str, default: u64, max: u64) -> Result<u64> {
    match request.get(key) {
        None => Ok(default),
        Some(value) => {
            let n = value.as_u64().with_context(|| {
                format!("INVALID_ARGUMENT: {key} must be a nonnegative integer")
            })?;
            if n > max {
                bail!("INVALID_ARGUMENT: {key} must not exceed {max}");
            }
            Ok(n)
        }
    }
}

fn optional_bool(request: &Value, key: &str, default: bool) -> Result<bool> {
    match request.get(key) {
        None => Ok(default),
        Some(value) => value
            .as_bool()
            .with_context(|| format!("INVALID_ARGUMENT: {key} must be boolean")),
    }
}
