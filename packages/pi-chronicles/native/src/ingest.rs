use crate::{
    Chronicles, commit_writer, locking,
    schema::{EntryMetadata, SCHEMA_VERSION, entry_document, raw_documents, string_at},
    warn_committed,
};
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque, hash_map::Entry},
    fs::{File, Metadata},
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tantivy::{
    IndexWriter, Term,
    merge_policy::{DefaultMergePolicy, MergePolicy, NoMergePolicy},
    schema::TantivyDocument,
};
use walkdir::{DirEntry, WalkDir};

const SAMPLE_BYTES: u64 = 4096;
const MAX_RECORD_BYTES: usize = 256 * 1024 * 1024;
const RECORD_TOO_LARGE: &str =
    "RECORD_TOO_LARGE: a session record exceeds 256 MiB; source checkpoint was not advanced";
const REWRITE_SETTLE_MS: u64 = 1000;

#[derive(Debug)]
struct RecordTooLarge;

impl std::fmt::Display for RecordTooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(RECORD_TOO_LARGE)
    }
}

impl std::error::Error for RecordTooLarge {}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Stamp {
    len: u64,
    modified_ns: u128,
    identity: String,
    changed: String,
}

impl Stamp {
    fn from_meta(meta: &Metadata) -> Self {
        let modified_ns = meta
            .modified()
            .ok()
            .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
            .map(|v| v.as_nanos())
            .unwrap_or(0);
        #[cfg(unix)]
        let (identity, changed) = {
            use std::os::unix::fs::MetadataExt;
            (
                format!("{}:{}", meta.dev(), meta.ino()),
                format!("{}:{}", meta.ctime(), meta.ctime_nsec()),
            )
        };
        #[cfg(not(unix))]
        let (identity, changed) = (format!("{:?}", meta.created().ok()), String::new());
        Self {
            len: meta.len(),
            modified_ns,
            identity,
            changed,
        }
    }
    fn of(path: &Path) -> Result<Self> {
        Ok(Self::from_meta(&std::fs::metadata(path)?))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Header {
    session_id: String,
    cwd: String,
    parent_session: Option<String>,
    version: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PendingRewrite {
    digest: String,
    bytes: u64,
    since_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stamp: Option<Stamp>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Checkpoint {
    pub version: u32,
    pub source_id: String,
    pub source_path: String,
    pub offset: u64,
    pub lines: u64,
    pub entries: u64,
    pub stamp: Stamp,
    pub head_hash: String,
    pub tail_hash: String,
    pub digest: String,
    pub header: Header,
    pub last_entry_id: Option<String>,
    pub pending: Option<PendingRewrite>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    rewrite_observed: bool,
}

impl Checkpoint {
    fn needs_full_prefix(&self) -> bool {
        // Older checkpoints may have a pending candidate without the flag.
        self.rewrite_observed || self.pending.is_some()
    }

    fn document(&self, engine: &Chronicles) -> Result<TantivyDocument> {
        let mut doc = TantivyDocument::default();
        doc.add_text(engine.fields.kind, "source");
        doc.add_text(engine.fields.key, format!("source:{}", self.source_id));
        doc.add_text(engine.fields.source_id, &self.source_id);
        doc.add_text(engine.fields.checkpoint, serde_json::to_string(self)?);
        Ok(doc)
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn hash_range(file: &mut File, offset: u64, len: u64) -> Result<String> {
    file.seek(SeekFrom::Start(offset))?;
    let mut buf = vec![0; len as usize];
    file.read_exact(&mut buf)?;
    Ok(blake3::hash(&buf).to_hex().to_string())
}

fn hash_chain_next(previous: &str, bytes: &[u8]) -> Result<String> {
    let mut hash = blake3::Hasher::new();
    let previous = blake3::Hash::from_hex(previous)
        .context("invalid source checkpoint digest; rebuild this source")?;
    hash.update(previous.as_bytes());
    hash.update(&(bytes.len() as u64).to_le_bytes());
    hash.update(bytes);
    Ok(hash.finalize().to_hex().to_string())
}

fn empty_digest() -> String {
    "0".repeat(64)
}

/// Unlike BufRead::read_until, this imposes an explicit per-record memory ceiling.
fn read_record(reader: &mut impl BufRead, line: &mut Vec<u8>) -> Result<usize> {
    line.clear();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(line.len());
        }
        let n = memchr::memchr(b'\n', available).map_or(available.len(), |n| n + 1);
        if line.len().saturating_add(n) > MAX_RECORD_BYTES {
            return Err(RecordTooLarge.into());
        }
        let complete = available[n - 1] == b'\n';
        line.extend_from_slice(&available[..n]);
        reader.consume(n);
        if complete {
            return Ok(line.len());
        }
    }
}

fn complete_digest(file: &mut File, bytes: u64) -> Result<String> {
    file.seek(SeekFrom::Start(0))?;
    let mut reader = BufReader::new(file.take(bytes));
    let mut line = Vec::new();
    let mut digest = empty_digest();
    let mut read = 0u64;
    while read_record(&mut reader, &mut line)? > 0 {
        read += line.len() as u64;
        digest = hash_chain_next(&digest, &line)?;
    }
    if read != bytes {
        bail!("SOURCE_CHANGED: source truncated during verification");
    }
    Ok(digest)
}

fn prefix_matches(file: &mut File, stamp: &Stamp, old: &Checkpoint, force: bool) -> Result<bool> {
    if stamp.identity != old.stamp.identity || stamp.len < old.offset {
        return Ok(false);
    }
    let sample = SAMPLE_BYTES.min(old.offset);
    if hash_range(file, 0, sample)? != old.head_hash
        || hash_range(file, old.offset - sample, sample)? != old.tail_hash
    {
        return Ok(false);
    }
    // Once a rewrite has been observed, matching samples no longer prove append.
    if force || old.needs_full_prefix() || stamp.len <= old.stamp.len {
        return Ok(complete_digest(file, old.offset)? == old.digest);
    }
    Ok(true)
}

/// Find the append boundary in this snapshot, not in any later growth.
fn append_end(file: &mut File, start: u64, mut end: u64) -> std::io::Result<u64> {
    let mut buf = [0; 64 * 1024];
    while end > start {
        let n = (end - start).min(buf.len() as u64) as usize;
        end -= n as u64;
        file.seek(SeekFrom::Start(end))?;
        file.read_exact(&mut buf[..n])?;
        if let Some(lf) = buf[..n].iter().rposition(|&byte| byte == b'\n') {
            return Ok(end + lf as u64 + 1);
        }
    }
    Ok(start)
}

fn header_from(value: &Value) -> Option<Header> {
    if value.get("type").and_then(Value::as_str) != Some("session") {
        return None;
    }
    Some(Header {
        session_id: value.get("id")?.as_str()?.to_string(),
        cwd: value
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        parent_session: string_at(value, "parentSession"),
        version: value.get("version").and_then(Value::as_u64).unwrap_or(1),
    })
}

fn source_id_for_path(physical_path: &str) -> String {
    blake3::hash(physical_path.as_bytes()).to_hex().to_string()
}

fn resolved_parent_source_id(parent_session: &str) -> Option<String> {
    let path = Path::new(parent_session);
    if !path.is_absolute() {
        return None;
    }
    let physical = path.canonicalize().ok()?;
    if !physical.is_file() {
        return None;
    }
    Some(source_id_for_path(physical.to_str()?))
}

fn extract_tools(value: &Value) -> Vec<String> {
    let mut tools = Vec::new();
    let message = value.get("message").unwrap_or(value);
    if let Some(name) = message.get("toolName").and_then(Value::as_str) {
        tools.push(name.to_string());
    }
    if let Some(content) = message.get("content").and_then(Value::as_array) {
        for block in content {
            if block.get("type").and_then(Value::as_str) == Some("toolCall")
                && let Some(name) = block.get("name").and_then(Value::as_str)
            {
                tools.push(name.to_string());
            }
        }
    }
    if let Some(calls) = message
        .pointer("/nestedCalls/calls")
        .and_then(Value::as_array)
    {
        for call in calls {
            if let Some(name) = call.get("name").and_then(Value::as_str) {
                tools.push(name.to_string());
            }
        }
    }
    tools.sort();
    tools.dedup();
    tools
}

fn record_type(value: &Value) -> Option<&str> {
    value.get("type").and_then(Value::as_str)
}

fn entry_meta(
    cp: &Checkpoint,
    value: Option<&Value>,
    line: u64,
    offset: u64,
    raw_line: &[u8],
) -> EntryMetadata {
    let null = Value::Null;
    let value = value.unwrap_or(&null);
    let kind = record_type(value);
    let entry_type = kind.unwrap_or("_malformed").to_string();
    let bytes = raw_line.len() as u64;
    let message = value.get("message").unwrap_or(value);
    let header = line == 1 && entry_type == "session";
    let original_id = string_at(value, "id");
    let entry_id = if header {
        "@header".to_string()
    } else {
        original_id
            .clone()
            .unwrap_or_else(|| format!("@line:{line}"))
    };
    let synthetic_id = header || original_id.is_none();
    let parent_id = if header {
        None
    } else if let Some(parent) = value.get("parentId") {
        parent.as_str().map(ToOwned::to_owned)
    } else if cp.header.version < 2 {
        cp.last_entry_id.clone()
    } else {
        None
    };
    let timestamp = string_at(value, "timestamp");
    let message_timestamp = message.get("timestamp").and_then(Value::as_i64);
    let timestamp_ms = timestamp
        .as_deref()
        .and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok())
        .map(|v| v.timestamp_millis())
        .or(message_timestamp);
    let role = string_at(message, "role");
    EntryMetadata {
        source_id: cp.source_id.clone(),
        source_path: cp.source_path.clone(),
        session_id: cp.header.session_id.clone(),
        entry_id,
        parent_id,
        entry_type,
        role,
        timestamp,
        timestamp_ms,
        message_timestamp,
        cwd: cp.header.cwd.clone(),
        parent_session: cp.header.parent_session.clone(),
        parent_source_id: None,
        session_version: cp.header.version,
        line,
        byte_offset: offset,
        byte_length: bytes,
        tools: extract_tools(value),
        raw_bytes: bytes.saturating_sub(1),
        raw_encoding: if std::str::from_utf8(raw_line).is_ok() {
            "utf8"
        } else {
            "base64"
        }
        .to_string(),
        provider: string_at(message, "provider"),
        model: string_at(message, "model").or_else(|| string_at(message, "modelId")),
        custom_type: string_at(message, "customType"),
        synthetic_id,
        malformed: kind.is_none(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct HistoryPolicy {
    agent_dir: PathBuf,
    cwd: PathBuf,
    project_trusted: bool,
}

#[derive(Default)]
struct Toggles {
    root: Option<bool>,
    history: Option<bool>,
}

fn exists(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e).with_context(|| format!("cannot inspect {}", path.display())),
    }
}

// A lookup through a dangling link also reports NotFound. Find the nearest
// existing entry without following its final link, then require a directory.
fn source_cwd_absent(dir: &Path) -> Result<bool> {
    // Strip trailing separators and `.` so lstat can see a link at the leaf.
    let path: PathBuf = dir.components().collect();
    // Fail closed if rebuilding the path changed any components.
    if path == dir {
        for ancestor in path.ancestors() {
            if exists(ancestor)? {
                if ancestor.is_dir() {
                    return Ok(ancestor != path);
                }
                break;
            } else if ancestor.ends_with("..") {
                // The filesystem could not resolve this parent traversal.
                break;
            }
        }
    }
    bail!("unknown settings directory: {}", dir.display())
}

enum SettingsScope {
    Profile,
    Project,
    BulkSource,
}

fn toggles(dir: &Path, scope: SettingsScope) -> Result<Toggles> {
    let unknown_dir = || format!("unknown settings directory: {}", dir.display());
    anyhow::ensure!(dir.is_absolute(), "{}", unknown_dir());
    match dir.metadata() {
        Ok(meta) if meta.is_dir() => {}
        Err(e)
            if matches!(scope, SettingsScope::BulkSource)
                && e.kind() == std::io::ErrorKind::NotFound =>
        {
            if source_cwd_absent(dir)? {
                return Ok(Toggles::default());
            }
            // The cwd appeared during the check. Read its settings normally.
        }
        _ => bail!("{}", unknown_dir()),
    }
    let project = !matches!(scope, SettingsScope::Profile);
    let folder = if project {
        dir.join(".pi")
    } else {
        dir.to_path_buf()
    };
    if project && !exists(&folder)? {
        return Ok(Toggles::default());
    }
    anyhow::ensure!(
        folder.is_dir(),
        "cannot read settings directory {}",
        folder.display()
    );
    let path = folder.join("settings.json");
    if !exists(&path)? {
        return Ok(Toggles::default());
    }
    anyhow::ensure!(
        path.is_file(),
        "cannot read settings file {}",
        path.display()
    );
    let content = std::fs::read_to_string(&path)
        .with_context(|| format!("cannot read {}", path.display()))?;
    let settings: Value =
        serde_json::from_str(content.strip_prefix('\u{feff}').unwrap_or(&content))
            .with_context(|| format!("invalid settings in {}", path.display()))?;
    let settings = settings
        .as_object()
        .with_context(|| format!("{} must contain an object", path.display()))?;
    let Some(root) = settings.get("pi-chronicles") else {
        return Ok(Toggles::default());
    };
    let enabled = |value: &Value, key: &str| -> Result<Option<bool>> {
        let value = value
            .as_object()
            .with_context(|| format!("{}: {key} must be an object", path.display()))?;
        anyhow::ensure!(
            !value.contains_key("disabled"),
            "{}: {key}.disabled is obsolete. Use {key}.enabled with the opposite boolean value.",
            path.display()
        );
        value
            .get("enabled")
            .map(|v| {
                v.as_bool().with_context(|| {
                    format!("{}: {key}.enabled must be true or false", path.display())
                })
            })
            .transpose()
    };
    if let Some(memory) = root.get("memory") {
        enabled(memory, "pi-chronicles.memory")?;
    }
    Ok(Toggles {
        root: enabled(root, "pi-chronicles")?,
        history: root
            .get("history")
            .map(|v| enabled(v, "pi-chronicles.history"))
            .transpose()?
            .flatten(),
    })
}

impl HistoryPolicy {
    pub(crate) fn parse(value: &Value) -> Result<Self> {
        let policy: Self = serde_json::from_value(value.clone())
            .context("INVALID_ARGUMENT: historyPolicy requires agentDir, cwd and projectTrusted")?;
        anyhow::ensure!(
            policy.cwd.is_absolute() && policy.agent_dir.is_absolute(),
            "INVALID_ARGUMENT: historyPolicy paths must be absolute"
        );
        Ok(policy)
    }

    fn allows(&self, source_cwd: &Path, bulk: bool) -> Result<bool> {
        anyhow::ensure!(
            source_cwd.is_absolute(),
            "missing or relative source project cwd"
        );
        // Only a current file from the actual live project can use Pi's trust decision.
        let historical = bulk
            || (source_cwd != self.cwd && source_cwd.canonicalize()? != self.cwd.canonicalize()?);
        anyhow::ensure!(
            self.cwd.is_dir(),
            "unknown live project directory: {}",
            self.cwd.display()
        );
        let global = toggles(&self.agent_dir, SettingsScope::Profile)?;
        let live = if self.project_trusted || historical {
            toggles(&self.cwd, SettingsScope::Project)?
        } else {
            Toggles::default()
        };
        if !global.root.unwrap_or(true)
            || !live.root.unwrap_or(true)
            || !live.history.or(global.history).unwrap_or(true)
        {
            return Ok(false);
        }
        // Headers identify a cwd, not historical Pi trust. Neither reading nor ignoring
        // its project settings may turn a disabled global/source into a bulk opt-in.
        if historical {
            let scope = if bulk {
                SettingsScope::BulkSource
            } else {
                SettingsScope::Project
            };
            let source = toggles(source_cwd, scope)?;
            return Ok(global.history.unwrap_or(true)
                && source.root.unwrap_or(true)
                && source.history.unwrap_or(true));
        }
        Ok(true)
    }
}

const SCAN_WINDOW_ATTEMPTS: usize = 4;
const BACKFILL_TURN_VISITS: usize = 64;
const BACKFILL_WALK_STEPS: usize = 80;
const BACKFILL_WRITER_BYTES: usize = 64_000_000;
const BACKFILL_STAGING: Duration = Duration::from_millis(100);
const BACKFILL_GROUP_BYTES: u64 = 6 * 1024 * 1024;
pub(super) const SCAN_WINDOW_ELAPSED: Duration = Duration::from_millis(500);
const GROUP_SOURCE_BYTES: u64 = 512 * 1024;

enum GroupOutcome {
    Report(Value),
    Retry(PathBuf, Stamp),
}

struct PendingSource {
    path: PathBuf,
    file: File,
    stamp: Stamp,
    cwd: PathBuf,
    report: Value,
}

impl PendingSource {
    fn veto(&self, policy: &HistoryPolicy) -> Option<Value> {
        let check = || -> Result<Option<Value>> {
            if !publication_stamp_matches(&self.path, &self.file, &self.stamp)? {
                return Ok(Some(json!({"sourcePath":self.report["sourcePath"],
                    "sourceId":self.report["sourceId"],"status":"deferred",
                    "reason":"source changed before publication","added":0})));
            }
            if !policy.allows(&self.cwd, true)? {
                return Ok(Some(json!({"sourcePath":self.report["sourcePath"],
                    "status":"excluded","added":0})));
            }
            Ok(None)
        };
        check().unwrap_or_else(|error| Some(source_result(&self.path, Err(error))))
    }
}

fn publication_stamp_matches(path: &Path, file: &File, stamp: &Stamp) -> Result<bool> {
    Ok(path.canonicalize().as_deref().ok() == Some(path)
        && Stamp::of(path)? == *stamp
        && Stamp::from_meta(&file.metadata()?) == *stamp)
}

fn compact_committed(
    engine: &Chronicles,
    mut writer: Option<IndexWriter<TantivyDocument>>,
    report: &mut Value,
    context: &'static str,
    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))] scheduled_backfill: bool,
) {
    // Keep the scope through the existing synchronous drain, never past the lease.
    #[cfg(target_os = "macos")]
    let mut _store_read_ahead = None;
    let merge = (|| -> Result<()> {
        let policy = DefaultMergePolicy::default();
        let segments = engine.index.searchable_segment_metas()?;
        if let Some(candidate) = policy
            .compute_merge_candidates(&segments)
            .into_iter()
            .next()
        {
            let writer = match writer.as_mut() {
                Some(writer) => writer,
                // A veto or unconfirmed commit discarded the previous writer.
                None => writer.insert(engine.writer()?),
            };
            // A successful merge triggers the default-policy cascade without another commit.
            writer.set_merge_policy(Box::new(policy));
            #[cfg(target_os = "macos")]
            {
                _store_read_ahead = scheduled_backfill.then(|| {
                    engine
                        .store_directory
                        .merging(&engine.dir, segments.iter().map(|segment| segment.id()))
                });
            }
            writer.merge(&candidate.0).wait()?;
        }
        Ok(())
    })();
    warn_committed(report, merge.context(context));
    if let Some(writer) = writer {
        warn_committed(
            report,
            writer.wait_merging_threads().context("waiting for merges"),
        );
    }
}

#[derive(Default)]
struct WriteWindow<'a> {
    // Drop the Tantivy writer before releasing writer.lock, even on unwinding.
    writer: Option<IndexWriter<TantivyDocument>>,
    lease: Option<(locking::LockGuard, Instant)>,
    attempts: usize,
    last_commit: Option<Value>,
    group_policy: Option<&'a HistoryPolicy>,
    scheduled_backfill: bool,
    can_group: bool,
    pending: Vec<PendingSource>,
    pending_bytes: u64,
    ready: Vec<Value>,
    retries: VecDeque<GroupOutcome>,
    end_turn: bool,
    park_source: bool,
}

impl WriteWindow<'_> {
    fn lock(&mut self, engine: &Chronicles) -> Result<()> {
        if self.lease.is_none() {
            let guard = locking::lock(&engine.dir, "writer.lock", Some(Duration::from_secs(20)))?
                .expect("blocking lock");
            self.lease = Some((guard, Instant::now()));
            self.attempts = 1;
        }
        Ok(())
    }

    fn expired(&self, max_elapsed: Duration) -> bool {
        self.attempts >= SCAN_WINDOW_ATTEMPTS
            || self
                .lease
                .as_ref()
                .is_some_and(|(_, started)| started.elapsed() >= max_elapsed)
    }

    fn take_writer(
        &mut self,
        engine: &Chronicles,
        defer_merges: bool,
    ) -> Result<IndexWriter<TantivyDocument>> {
        if let Some(writer) = self.writer.take() {
            return Ok(writer);
        }
        let writer = if self.scheduled_backfill {
            engine
                .index
                .writer_with_num_threads(1, BACKFILL_WRITER_BYTES)?
        } else {
            engine.writer()?
        };
        if defer_merges {
            // A failed commit can change the updater's in-memory committed segments
            // before saving meta.json. Do not let any merge publish that state.
            writer.set_merge_policy(Box::new(NoMergePolicy));
        }
        Ok(writer)
    }

    fn finish_source(
        &mut self,
        engine: &mut Chronicles,
        mut writer: IndexWriter<TantivyDocument>,
        mut report: Value,
        bulk: bool,
        veto: Option<impl FnOnce() -> Result<Option<Value>>>,
    ) -> Result<Value> {
        if let Some(veto) = veto {
            if let Some(report) = engine.commit_guarded(&mut writer, veto)? {
                return Ok(report);
            }
        } else if !bulk {
            return engine.finish_writer(writer, report);
        } else {
            commit_writer(&mut writer)?;
        }
        if bulk {
            self.committed(engine, writer, &mut report);
            self.can_group |= report["added"].as_u64().unwrap_or(0) > 0;
        } else {
            compact_committed(
                engine,
                Some(writer),
                &mut report,
                "merging guarded sync",
                false,
            );
            warn_committed(
                &mut report,
                engine
                    .reload_after_commit()
                    .context("refreshing the reader"),
            );
        }
        Ok(report)
    }

    fn committed(
        &mut self,
        engine: &Chronicles,
        writer: IndexWriter<TantivyDocument>,
        report: &mut Value,
    ) {
        self.writer = Some(writer);
        warn_committed(
            report,
            engine
                .reload_after_commit()
                .context("refreshing the reader"),
        );
        self.last_commit = Some(report.clone());
    }

    // None means this source was eligible but not published and can be staged again.
    fn publish_group(
        &mut self,
        engine: &mut Chronicles,
        pending: &[PendingSource],
    ) -> Vec<Option<Value>> {
        let Some(mut writer) = self.writer.take() else {
            // A later source failed while staging, dropping the unpublished writer.
            return vec![None; pending.len()];
        };
        let policy = self.group_policy.expect("only guarded sources are grouped");
        let publish = engine.commit_guarded(&mut writer, || {
            let vetoes: Vec<_> = pending.iter().map(|source| source.veto(policy)).collect();
            Ok(vetoes.iter().any(Option::is_some).then_some(vetoes))
        });
        match publish {
            Ok(None) => {
                let mut reports: Vec<_> =
                    pending.iter().map(|source| source.report.clone()).collect();
                self.committed(engine, writer, reports.last_mut().expect("nonempty group"));
                reports.into_iter().map(Some).collect()
            }
            // In both cases drop this writer. Never reuse it or merge its segments.
            Ok(Some(vetoes)) => vetoes,
            Err(error) => pending
                .iter()
                .map(|source| {
                    Some(source_result(
                        &source.path,
                        Err(anyhow::anyhow!("{error:#}")),
                    ))
                })
                .collect(),
        }
    }

    fn retry_source(&mut self, engine: &mut Chronicles, path: &Path, stamp: &Stamp) -> Value {
        source_result(
            path,
            engine
                .sync_resolved(path, false, self.group_policy, true, self, Some(stamp))
                .map(|report| report.expect("retries commit independently")),
        )
    }

    fn flush_group(&mut self, engine: &mut Chronicles) {
        let pending = std::mem::take(&mut self.pending);
        if pending.is_empty() {
            return;
        }
        self.pending_bytes = 0;
        self.end_turn = true;
        let outcomes = self.publish_group(engine, &pending);
        for (source, outcome) in pending.into_iter().zip(outcomes) {
            match outcome {
                Some(report) if self.retries.is_empty() => self.ready.push(report),
                Some(report) => self.retries.push_back(GroupOutcome::Report(report)),
                // Only re-stage when publication was never attempted. Scheduled
                // scans give each unaffected source its own turn and final veto.
                None if self.scheduled_backfill => self
                    .retries
                    .push_back(GroupOutcome::Retry(source.path, source.stamp)),
                None => {
                    let report = self.retry_source(engine, &source.path, &source.stamp);
                    self.ready.push(report);
                }
            }
        }
    }

    fn record(&mut self, report: &mut ScanReport, result: Value) {
        if self.retries.is_empty() {
            report.record(result);
        } else {
            self.retries.push_back(GroupOutcome::Report(result));
        }
    }

    fn record_ready(&mut self, report: &mut ScanReport) {
        for result in self.ready.drain(..) {
            report.record(result);
        }
    }

    fn close(&mut self, engine: &mut Chronicles, report: &mut ScanReport) {
        self.flush_group(engine);
        self.record_ready(report);
        let sources = &mut report.sources;
        if let Some(mut report) = self.last_commit.take() {
            compact_committed(
                engine,
                self.writer.take(),
                &mut report,
                "merging scan window",
                self.scheduled_backfill,
            );
            if report["warning"].is_string() {
                // Error reports have a path but no source ID.
                if let Some(source) = sources.iter_mut().find(|source| {
                    source["sourceId"] == report["sourceId"]
                        && source["sourcePath"] == report["sourcePath"]
                }) {
                    *source = report;
                } else {
                    record_scan_source(sources, report);
                }
            }
        }
        self.writer = None;
        self.lease = None;
        self.attempts = 0;
    }
}

fn record_scan_source(sources: &mut Vec<Value>, result: Value) {
    if sources.len() < 100 && !matches!(result["status"].as_str(), Some("unchanged" | "excluded")) {
        sources.push(result);
    } else if sources.len() == 100
        && result["warning"].is_string()
        && !sources.iter().any(|source| source["warning"].is_string())
    {
        // Keep one warning in the bounded details without hiding the first error.
        let evict = sources
            .iter()
            .rposition(|source| source["status"] != "error")
            .unwrap_or(sources.len() - 1);
        sources.remove(evict);
        sources.push(result);
    }
}

struct RootWalk {
    root: PathBuf,
    resolved: Option<PathBuf>,
    entries: walkdir::IntoIter,
    parked: Option<DirEntry>,
    dirs: Vec<PathBuf>,
    failed: bool,
}

pub(crate) struct Scan {
    _lease: locking::LockGuard,
    roots: std::vec::IntoIter<String>,
    overlapping_roots_possible: bool,
    walk: Option<RootWalk>,
    walked_dirs: HashSet<PathBuf>,
    // Lexical fallback keys still deduplicate, but only canonical visits admit sync.
    visits: HashMap<PathBuf, bool>,
    retries: VecDeque<GroupOutcome>,
    policy: Option<HistoryPolicy>,
    force: bool,
    report: ScanReport,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScanReport {
    scanned: u64,
    added: u64,
    indexed: u64,
    unchanged: u64,
    deferred: u64,
    errors: u64,
    malformed: u64,
    excluded: u64,
    missing_roots: Vec<String>,
    sources: Vec<Value>,
}

impl ScanReport {
    fn record(&mut self, result: Value) {
        self.added += result["added"].as_u64().unwrap_or(0);
        self.malformed += result["malformed"].as_u64().unwrap_or(0);
        match result["status"].as_str().unwrap_or("") {
            "indexed" => self.indexed += 1,
            "unchanged" => self.unchanged += 1,
            "error" => self.errors += 1,
            "deferred" | "rewrite_pending" | "missing" => self.deferred += 1,
            "excluded" => self.excluded += 1,
            _ => {}
        }
        if result["pendingBytes"].as_u64().unwrap_or(0) > 0 {
            self.deferred += 1;
        }
        record_scan_source(&mut self.sources, result);
    }
}

impl Scan {
    fn start(
        engine: &Chronicles,
        roots: Vec<String>,
        force: bool,
        policy: Option<HistoryPolicy>,
    ) -> Result<Option<Self>> {
        if roots.len() > 64 {
            bail!("INVALID_ARGUMENT: at most 64 scan roots");
        }
        Ok(
            locking::lock(&engine.dir, "scan.lock", None)?.map(|lease| Self {
                _lease: lease,
                overlapping_roots_possible: roots.len() > 1,
                roots: roots.into_iter(),
                walk: None,
                walked_dirs: HashSet::new(),
                visits: HashMap::new(),
                retries: VecDeque::new(),
                policy,
                force,
                report: ScanReport::default(),
            }),
        )
    }

    fn finish(self) -> Value {
        let mut report = json!(self.report);
        report["busy"] = json!(false);
        report["detailsLimitedTo"] = json!(100);
        report
    }

    // No writer or writer lease survives a turn. One source, prepare/commit and
    // merge waits are indivisible; the staging budget is not a reply deadline.
    fn advance(&mut self, engine: &mut Chronicles, sliced: bool) -> bool {
        if let Some(outcome) = self.retries.pop_front() {
            let GroupOutcome::Retry(path, stamp) = outcome else {
                unreachable!("reports are drained behind the preceding retry");
            };
            let mut writes = WriteWindow {
                group_policy: self.policy.as_ref(),
                scheduled_backfill: true,
                ..WriteWindow::default()
            };
            self.report
                .record(writes.retry_source(engine, &path, &stamp));
            writes.close(engine, &mut self.report);
            while matches!(self.retries.front(), Some(GroupOutcome::Report(_))) {
                if let Some(GroupOutcome::Report(result)) = self.retries.pop_front() {
                    self.report.record(result);
                }
            }
            return false;
        }
        let scheduled_backfill = sliced && self.policy.is_some() && !self.force;
        let visit_limit = if scheduled_backfill {
            BACKFILL_TURN_VISITS
        } else {
            SCAN_WINDOW_ATTEMPTS
        };
        let mut writes = WriteWindow {
            group_policy: self.policy.as_ref(),
            scheduled_backfill,
            can_group: self.report.added > 0,
            ..WriteWindow::default()
        };
        #[cfg(not(test))]
        let max_elapsed = SCAN_WINDOW_ELAPSED;
        #[cfg(test)]
        let max_elapsed = engine.scan_window_elapsed;
        let staging = if cfg!(test) {
            max_elapsed
        } else {
            BACKFILL_STAGING
        };
        let turn_start = scheduled_backfill.then(Instant::now);
        let report = &mut self.report;
        let start = report.scanned;
        let mut done = false;
        for _ in 0..if scheduled_backfill {
            BACKFILL_WALK_STEPS
        } else {
            32
        } {
            let visited = report.scanned - start;
            if visited >= visit_limit as u64
                || (scheduled_backfill && writes.end_turn)
                // Leave room for one whole source before walking further.
                || (scheduled_backfill && writes.pending_bytes > BACKFILL_GROUP_BYTES - GROUP_SOURCE_BYTES)
                || (visited > 0
                    && turn_start.is_some_and(|started| started.elapsed() >= staging))
            {
                break;
            }
            if !scheduled_backfill && writes.expired(max_elapsed) {
                writes.close(engine, report);
            }
            let Some(walk) = &mut self.walk else {
                let Some(root) = self.roots.next() else {
                    done = true;
                    break;
                };
                let path = Path::new(&root);
                if !path.exists() {
                    report.missing_roots.push(root);
                    continue;
                }
                self.walk = Some(RootWalk {
                    resolved: if self.overlapping_roots_possible {
                        path.canonicalize().ok()
                    } else {
                        None
                    },
                    entries: WalkDir::new(path).follow_links(false).into_iter(),
                    parked: None,
                    root: root.into(),
                    dirs: Vec::new(),
                    failed: false,
                });
                continue;
            };
            let item = if let Some(parked) = walk.parked.take() {
                // A traversed regular file might have become a symlink while the
                // cursor yielded. Don't use its stale type to follow a new link.
                if !parked.path_is_symlink()
                    && std::fs::symlink_metadata(parked.path()).is_ok_and(|meta| meta.is_symlink())
                {
                    continue;
                }
                Some(Ok(parked))
            } else {
                walk.entries.next()
            };
            let Some(item) = item else {
                // Retry an explicitly named child if its parent walk failed.
                if !walk.failed {
                    self.walked_dirs.extend(walk.dirs.drain(..));
                }
                self.walk = None;
                continue;
            };
            let item = match item {
                Ok(item) => item,
                Err(error) => {
                    walk.failed = true;
                    writes.flush_group(engine);
                    writes.record_ready(report);
                    writes.record(report, json!({"status":"error","error":error.to_string()}));
                    continue;
                }
            };
            if item.file_type().is_dir()
                && let Some(root) = &walk.resolved
                && let Ok(relative) = item.path().strip_prefix(&walk.root)
            {
                // WalkDir follows an explicitly named root, but no links below it.
                let physical = root.join(relative);
                if self.walked_dirs.contains(&physical) {
                    walk.entries.skip_current_dir();
                } else {
                    walk.dirs.push(physical);
                }
            }
            if !item.file_type().is_file()
                || item.path().extension().and_then(|v| v.to_str()) != Some("jsonl")
            {
                continue;
            }
            // Even a successful retry must deduplicate on the resolved identity.
            // A failed resolution is reportable, but is never a live-write witness.
            let path = item.path();
            let resolution = path.canonicalize().or_else(|_| path.canonicalize());
            let key = resolution.as_deref().unwrap_or(path);
            let Entry::Vacant(visit) = self.visits.entry(key.to_owned()) else {
                continue;
            };
            if !scheduled_backfill && writes.expired(max_elapsed) {
                writes.close(engine, report);
            }
            writes.attempts += 1;
            let result = match &resolution {
                Ok(canonical) => engine.sync_resolved(
                    canonical,
                    self.force,
                    self.policy.as_ref(),
                    true,
                    &mut writes,
                    None,
                ),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Some(
                    json!({"sourcePath":path.to_string_lossy(),"status":"missing","added":0}),
                )),
                Err(e) => Err(anyhow::anyhow!("cannot resolve session path: {e}")),
            };
            if writes.park_source {
                // Recheck this path on the next turn; the lookahead was not a visit.
                walk.parked = Some(item);
                break;
            }
            visit.insert(resolution.is_ok());
            report.scanned += 1;
            if !matches!(result, Ok(None)) {
                let result = source_result(key, result.map(|result| result.expect("unstaged")));
                if !scheduled_backfill || result["status"] != "unchanged" {
                    writes.flush_group(engine);
                    writes.record_ready(report);
                }
                let close_window = writes.writer.is_none()
                    || matches!(result["status"].as_str(), Some("error" | "excluded"));
                writes.record(report, result);
                if close_window {
                    writes.close(engine, report);
                }
            }
            if !scheduled_backfill && writes.expired(max_elapsed) {
                writes.close(engine, report);
            }
        }
        writes.close(engine, report);
        self.retries = writes.retries;
        done && self.retries.is_empty()
    }
}

fn source_result(path: &Path, result: Result<Value>) -> Value {
    let mut report =
        result.unwrap_or_else(|error| json!({"status":"error","error":format!("{error:#}")}));
    if report["status"] == "error" {
        report["sourcePath"] = json!(path.to_string_lossy());
    }
    report
}

impl Chronicles {
    // Callers drop the writer on a veto or error, never reusing unpublished work.
    fn commit_guarded<T>(
        &mut self,
        writer: &mut IndexWriter<TantivyDocument>,
        veto: impl FnOnce() -> Result<Option<T>>,
    ) -> Result<Option<T>> {
        let prepared = writer
            .prepare_commit()
            .context("preparing guarded commit")?;
        #[cfg(test)]
        if let Some(after) = self.after_guarded_prepare.as_mut() {
            after()?;
        }
        // Preparing drains the indexing workers. Recheck policy after that wait.
        if let Some(report) = veto()? {
            return Ok(Some(report));
        }
        prepared
            .commit()
            .context("write commit outcome not confirmed")?;
        Ok(None)
    }

    pub fn sync(&mut self, paths: Vec<String>, force: bool) -> Result<Value> {
        self.sync_with_policy(paths, force, None)
    }

    pub(crate) fn sync_with_policy(
        &mut self,
        paths: Vec<String>,
        force: bool,
        policy: Option<&HistoryPolicy>,
    ) -> Result<Value> {
        if paths.len() > 256 {
            bail!("INVALID_ARGUMENT: at most 256 paths per sync");
        }
        let mut sources = Vec::new();
        let mut added = 0;
        let mut seen = HashSet::new();
        for path in paths {
            if !seen.insert(path.clone()) {
                continue;
            }
            let path = Path::new(&path);
            let result = source_result(
                path,
                self.sync_one(path, force, policy, false, &mut WriteWindow::default()),
            );
            added += result.get("added").and_then(Value::as_u64).unwrap_or(0);
            sources.push(result);
        }
        Ok(json!({"sources":sources,"added":added}))
    }

    pub fn scan(&mut self, roots: Vec<String>, force: bool) -> Result<Value> {
        self.scan_with_policy(roots, force, None, false)
    }

    pub(crate) fn scan_with_policy(
        &mut self,
        roots: Vec<String>,
        force: bool,
        policy: Option<HistoryPolicy>,
        sliced: bool,
    ) -> Result<Value> {
        let report = match Scan::start(self, roots, force, policy)? {
            None => json!({"busy":true,"scanned":0,"added":0,"sources":[]}),
            Some(scan) if sliced => {
                self.scan_cursor = Some(scan);
                return Ok(json!({"done":false}));
            }
            Some(mut scan) => {
                while !scan.advance(self, false) {}
                scan.finish()
            }
        };
        Ok(if sliced {
            json!({"done":true,"result":report})
        } else {
            report
        })
    }

    pub(crate) fn scan_next(&mut self) -> Result<Value> {
        let mut scan = self
            .scan_cursor
            .take()
            .context("CURSOR_LOST: no active scan")?;
        if scan.advance(self, true) {
            Ok(json!({"done":true,"result":scan.finish()}))
        } else {
            self.scan_cursor = Some(scan);
            Ok(json!({"done":false}))
        }
    }

    pub(crate) fn sync_visited(&mut self, path: &Path, policy: &HistoryPolicy) -> Result<Value> {
        let scan = self
            .scan_cursor
            .as_ref()
            .context("CURSOR_LOST: no active scan")?;
        let Some(canonical) = path.canonicalize().ok().filter(|p| {
            scan.visits.get(p) == Some(&true)
                && !scan
                    .retries
                    .iter()
                    .any(|outcome| matches!(outcome, GroupOutcome::Retry(path, _) if path == p))
        }) else {
            return Ok(json!({"ready":false}));
        };
        let result = source_result(
            path,
            self.sync_resolved(
                &canonical,
                false,
                Some(policy),
                false,
                &mut WriteWindow::default(),
                None,
            )
            .map(|report| report.expect("live sync is not grouped")),
        );
        Ok(
            json!({"ready":true,"result":{"added":result["added"].as_u64().unwrap_or(0), "sources":[result]}}),
        )
    }

    fn sync_one(
        &mut self,
        path: &Path,
        force: bool,
        policy: Option<&HistoryPolicy>,
        bulk: bool,
        writes: &mut WriteWindow,
    ) -> Result<Value> {
        let canonical = match path.canonicalize() {
            Ok(v) => v,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(
                    json!({"sourcePath":path.to_string_lossy(),"status":"missing","added":0}),
                );
            }
            Err(e) => return Err(e).context("cannot resolve session path"),
        };
        self.sync_resolved(&canonical, force, policy, bulk, writes, None)
            .map(|report| report.expect("path sync is not grouped"))
    }

    // None leaves the result pending publication in the scan window.
    fn sync_resolved(
        &mut self,
        canonical: &Path,
        force: bool,
        policy: Option<&HistoryPolicy>,
        bulk: bool,
        writes: &mut WriteWindow,
        retry_stamp: Option<&Stamp>,
    ) -> Result<Option<Value>> {
        match std::fs::metadata(canonical) {
            Ok(metadata) if metadata.is_file() => {}
            Ok(_) => bail!("INVALID_ARGUMENT: session path is not a regular file"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Some(
                    json!({"sourcePath":canonical.to_string_lossy(),"status":"missing","added":0}),
                ));
            }
            Err(error) => return Err(error).context("cannot inspect session path"),
        }
        let source_path = canonical
            .to_str()
            .context("session path must be UTF-8")?
            .to_string();
        let source_id = source_id_for_path(&source_path);
        let old = if !force || policy.is_some() {
            self.reader.reload()?;
            self.checkpoint(&source_id)?
        } else {
            None
        };
        let mut source = File::open(canonical)?;
        let stamp = Stamp::from_meta(&source.metadata()?);
        let stable = |source: &File| -> Result<bool> {
            Ok(stamp == Stamp::of(canonical)? && stamp == Stamp::from_meta(&source.metadata()?))
        };
        let changed_during_snapshot = || json!({"sourcePath":source_path,"sourceId":source_id,"status":"deferred","reason":"source changed during snapshot","added":0});
        if retry_stamp.is_some_and(|expected| stamp != *expected) || stamp != Stamp::of(canonical)?
        {
            return Ok(Some(
                json!({"sourcePath":source_path,"sourceId":source_id,"status":"deferred","reason":"source changed while opening","added":0}),
            ));
        }
        if writes.scheduled_backfill
            && !writes.pending.is_empty()
            && match &old {
                None => stamp.len > GROUP_SOURCE_BYTES,
                Some(old) => old.needs_full_prefix() || stamp != old.stamp,
            }
        {
            writes.park_source = true;
            return Ok(None);
        }
        // Inspect the header on the same file descriptor that supplies the snapshot,
        // before spooling any session content or mutating an existing checkpoint.
        let mut guarded_header = Vec::new();
        let source_policy = if let Some(policy) = policy {
            let mut reader = BufReader::new((&mut source).take(1024 * 1024));
            read_record(&mut reader, &mut guarded_header)?;
            if guarded_header.last() != Some(&b'\n') {
                return Ok(Some(
                    json!({"status":"deferred","sourcePath":source_path,"reason":"incomplete or oversized session header"}),
                ));
            }
            let Some(header) = serde_json::from_slice(&guarded_header)
                .ok()
                .and_then(|v| header_from(&v))
            else {
                return Ok(Some(
                    json!({"status":if old.is_some() { "rewrite_pending" } else { "not_session" },"sourcePath":source_path}),
                ));
            };
            Some((policy, header))
        } else {
            None
        };
        let allowed = || {
            source_policy.as_ref().map_or(Ok(true), |(p, header)| {
                p.allows(Path::new(&header.cwd), bulk)
            })
        };
        let excluded = || json!({"status":"excluded","sourcePath":source_path,"added":0});
        let publication_veto = |require_stable: Option<&File>| -> Result<Option<Value>> {
            if let Some(file) = require_stable
                && !publication_stamp_matches(canonical, file, &stamp)?
            {
                return Ok(Some(json!({"sourcePath":source_path,"sourceId":source_id,
                    "status":"deferred","reason":"source changed before publication","added":0})));
            }
            if !allowed()? {
                return Ok(Some(excluded()));
            }
            Ok(None)
        };
        let defer_merges = bulk || policy.is_some();
        if !allowed()? {
            return Ok(Some(excluded()));
        }
        let unchanged = |old: &Checkpoint| json!({"sourcePath":source_path,"sourceId":source_id,"status":"unchanged","added":0,"entries":old.entries,"offset":old.offset,"pendingBytes":stamp.len.saturating_sub(old.offset)});
        if !force
            && let Some(old) = &old
            && !old.needs_full_prefix()
            && stamp == old.stamp
        {
            return if source_policy.is_none() || stable(&source)? {
                Ok(Some(unchanged(old)))
            } else {
                Ok(Some(changed_during_snapshot()))
            };
        }
        writes.lock(self)?;
        self.reader.reload()?;
        let old = self.checkpoint(&source_id)?;
        // New guarded sources may share a commit after the first visible work.
        // Flush before checking or staging a different kind of transaction.
        let grouped = writes.can_group
            && writes.group_policy.is_some()
            && old.is_none()
            && retry_stamp.is_none()
            && stamp.len <= GROUP_SOURCE_BYTES;
        if !grouped {
            if writes.scheduled_backfill && !writes.pending.is_empty() {
                writes.park_source = true;
                return Ok(None);
            }
            writes.flush_group(self);
            // Return after the first publication or an existing/large transaction.
            writes.end_turn = true;
        }
        if !stable(&source)? {
            return Ok(Some(changed_during_snapshot()));
        }
        if !allowed()? {
            return Ok(Some(excluded()));
        }
        let save_rewrite_observation = |engine: &mut Self,
                                        writes: &mut WriteWindow,
                                        source: &File,
                                        pending: Option<PendingRewrite>,
                                        report: Value| {
            let old = old.as_ref().expect("rewrite has a committed checkpoint");
            if pending.is_none() && old.rewrite_observed && old.pending.is_none() {
                return Ok(Some(report));
            }
            if !stable(source)? {
                return Ok(Some(changed_during_snapshot()));
            }
            let mut observed = old.clone();
            observed.rewrite_observed = true;
            observed.pending = pending;
            let writer = writes.take_writer(engine, defer_merges)?;
            writer.delete_term(Term::from_field_text(
                engine.fields.key,
                &format!("source:{source_id}"),
            ));
            writer.add_document(observed.document(engine)?)?;
            if policy.is_none() && !stable(source)? {
                return Ok(Some(changed_during_snapshot()));
            }
            writes
                .finish_source(
                    engine,
                    writer,
                    report,
                    bulk,
                    policy.map(|_| || publication_veto(Some(source))),
                )
                .map(Some)
        };
        let preflight_error =
            |engine: &mut Self, writes: &mut WriteWindow, source: &File, rewrite, error| {
                if rewrite {
                    save_rewrite_observation(
                        engine,
                        writes,
                        source,
                        None,
                        source_result(canonical, Err(error)),
                    )
                } else {
                    Err(error)
                }
            };
        let append = match &old {
            Some(old)
                if source_policy.as_ref().is_none_or(|(_, header)| {
                    Path::new(&header.cwd) == Path::new(&old.header.cwd)
                }) =>
            {
                match prefix_matches(&mut source, &stamp, old, force) {
                    Ok(append) => append,
                    Err(error) => {
                        // The committed prefix could not have contained an oversized record.
                        let rewrite = error.is::<RecordTooLarge>();
                        return preflight_error(self, writes, &source, rewrite, error);
                    }
                }
            }
            _ => false,
        };
        if append
            && old
                .as_ref()
                .is_some_and(|old| !old.needs_full_prefix() && old.stamp == stamp)
        {
            return Ok(Some(unchanged(old.as_ref().unwrap())));
        }
        let rewrite = old.is_some() && !append;
        let start = if append {
            old.as_ref().unwrap().offset
        } else {
            0
        };
        let direct_header = source_policy
            .as_ref()
            .filter(|_| bulk && old.is_none())
            .map(|(_, header)| header);
        let direct = direct_header.is_some();
        let mut cp = if append {
            old.as_ref().unwrap().clone()
        } else {
            let header = if let Some(header) = direct_header {
                header.clone()
            } else {
                // Raw candidates use the usual record limit, not the guarded 1 MiB header cap.
                let mut line = Vec::new();
                let header_read = (|| {
                    source.seek(SeekFrom::Start(0))?;
                    read_record(
                        &mut BufReader::new((&mut source).take(stamp.len)),
                        &mut line,
                    )
                })();
                if let Err(error) = header_read {
                    return preflight_error(self, writes, &source, rewrite, error);
                }
                if !stable(&source)? {
                    return Ok(Some(changed_during_snapshot()));
                }
                let invalid_header = |status, reason| json!({"sourcePath":source_path,"sourceId":source_id,"status":status,"reason":reason,"added":0});
                let status = if rewrite {
                    "rewrite_pending"
                } else {
                    "not_session"
                };
                let header = if line.last() != Some(&b'\n') {
                    Err(invalid_header(
                        "deferred",
                        "session header not yet complete",
                    ))
                } else {
                    match serde_json::from_slice(&line) {
                        Err(_) => Err(invalid_header(status, "invalid session header")),
                        Ok(value) => header_from(&value).ok_or_else(|| {
                            invalid_header(status, "first record is not a Pi session header")
                        }),
                    }
                };
                match header {
                    Ok(header) => header,
                    // Unlike raw ingest, guarded ingest cannot write without a valid header.
                    Err(report) if rewrite && source_policy.is_none() => {
                        return save_rewrite_observation(self, writes, &source, None, report);
                    }
                    Err(report) => return Ok(Some(report)),
                }
            };
            Checkpoint {
                version: SCHEMA_VERSION,
                source_id: source_id.clone(),
                source_path: source_path.clone(),
                offset: 0,
                lines: 0,
                entries: 0,
                stamp: stamp.clone(),
                head_hash: String::new(),
                tail_hash: String::new(),
                digest: empty_digest(),
                header,
                last_entry_id: None,
                pending: None,
                rewrite_observed: false,
            }
        };
        let mut spool = None;
        let mut line = Vec::new();
        // Only backfill of new guarded sources may stage before validating the
        // snapshot. Live sync keeps the earlier capture point for growing files.
        let (matching_pending, replacement_valid) = if direct {
            (None, false)
        } else {
            let end = if append {
                match append_end(&mut source, start, stamp.len) {
                    Ok(end) => end,
                    Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => {
                        return Ok(Some(changed_during_snapshot()));
                    }
                    Err(error) => return Err(error.into()),
                }
            } else {
                stamp.len
            };
            let snapshot = spool.insert(tempfile::tempfile_in(&self.dir)?);
            source.seek(SeekFrom::Start(start))?;
            let copied = std::io::copy(&mut (&mut source).take(end - start), snapshot)?;
            if copied != end - start || !stable(&source)? {
                return Ok(Some(changed_during_snapshot()));
            }
            // The skipped tail still counts for the per-record limit and the durable stamp.
            if append && stamp.len - end > MAX_RECORD_BYTES as u64 {
                return Err(RecordTooLarge.into());
            }
            let validation = (|| -> Result<_> {
                snapshot.seek(SeekFrom::Start(0))?;
                {
                    let mut reader = BufReader::new(&mut *snapshot);
                    while read_record(&mut reader, &mut line)? > 0 {
                        if line.last() != Some(&b'\n') {
                            break;
                        }
                        cp.digest = hash_chain_next(&cp.digest, &line)?;
                        cp.offset += line.len() as u64;
                    }
                }
                let matching_pending = old
                    .as_ref()
                    .and_then(|old| old.pending.as_ref())
                    .filter(|p| p.digest == cp.digest && p.bytes == cp.offset);
                let mut replacement_valid = cp.offset == stamp.len;
                // A matching pending digest and length already came from a complete, valid snapshot.
                if rewrite && replacement_valid && matching_pending.is_none() {
                    snapshot.seek(SeekFrom::Start(0))?;
                    let mut reader = BufReader::new(snapshot);
                    while read_record(&mut reader, &mut line)? > 0 {
                        if !serde_json::from_slice::<Value>(&line)
                            .is_ok_and(|value| record_type(&value).is_some())
                        {
                            replacement_valid = false;
                            break;
                        }
                    }
                }
                let sample = SAMPLE_BYTES.min(cp.offset);
                cp.head_hash = hash_range(&mut source, 0, sample)?;
                cp.tail_hash = hash_range(&mut source, cp.offset - sample, sample)?;
                Ok((matching_pending, replacement_valid))
            })();
            let (matching_pending, replacement_valid) = match validation {
                Ok(validated) => validated,
                Err(error) => return preflight_error(self, writes, &source, rewrite, error),
            };
            if !stable(&source)? {
                return Ok(Some(
                    json!({"sourcePath":source_path,"sourceId":source_id,"status":"deferred","reason":"source changed during validation","added":0}),
                ));
            }
            (matching_pending, replacement_valid)
        };
        // A different file at the same path can reuse the archive only after
        // validating every complete record, and without clearing a pending proof.
        if rewrite
            && replacement_valid
            && let Some(old) = &old
            && old.pending.is_none()
            && stamp.identity != old.stamp.identity
            && old.stamp.len == old.offset
            && cp.offset == old.offset
            && cp.digest == old.digest
        {
            if !stable(&source)? {
                return Ok(Some(changed_during_snapshot()));
            }
            let mut rebound = old.clone();
            rebound.stamp = stamp.clone();
            rebound.rewrite_observed = false;
            let writer = writes.take_writer(self, defer_merges)?;
            writer.delete_term(Term::from_field_text(
                self.fields.key,
                &format!("source:{source_id}"),
            ));
            writer.add_document(rebound.document(self)?)?;
            return writes.finish_source(
                self,
                writer,
                json!({"sourcePath":source_path,"sourceId":source_id,"status":"indexed","added":0,"entries":rebound.entries,"offset":rebound.offset,"pendingBytes":0,"rewritten":false,"malformed":0,"diagnostics":[]}),
                bulk,
                policy.map(|_| || publication_veto(Some(&source))),
            ).map(Some);
        }
        cp.stamp = stamp.clone();
        cp.pending = None;
        cp.rewrite_observed = false;
        let invalid_replacement = || json!({"sourcePath":source_path,"sourceId":source_id,"status":"rewrite_pending","reason":"replacement snapshot is incomplete or malformed","added":0});
        if rewrite {
            // Pi rewrites a migrated file using truncate/write. Never erase the
            // existing archive on a partial, invalid, or newly observed snapshot.
            if !replacement_valid {
                return save_rewrite_observation(
                    self,
                    writes,
                    &source,
                    None,
                    invalid_replacement(),
                );
            }
            // Matching bytes can reuse validation, but a timer belongs to one observed stamp.
            let continuous = matching_pending.filter(|p| p.stamp.as_ref() == Some(&stamp));
            let observed_at = now_ms();
            let since_ms = continuous.map_or(observed_at, |p| p.since_ms);
            if observed_at.saturating_sub(since_ms) < REWRITE_SETTLE_MS {
                return save_rewrite_observation(
                    self,
                    writes,
                    &source,
                    Some(PendingRewrite {
                        digest: cp.digest.clone(),
                        bytes: cp.offset,
                        since_ms,
                        stamp: Some(stamp.clone()),
                    }),
                    json!({"sourcePath":source_path,"sourceId":source_id,"status":"rewrite_pending","reason":"waiting for a second stable complete snapshot","retryAfterMs":REWRITE_SETTLE_MS,"added":0}),
                );
            }
        }
        let writer = writes.take_writer(self, defer_merges)?;
        // Appends start at the committed offset; rewrites clear all old source documents.
        if rewrite {
            writer.delete_term(Term::from_field_text(self.fields.source_id, &source_id));
        } else {
            writer.delete_term(Term::from_field_text(
                self.fields.key,
                &format!("source:{source_id}"),
            ));
        }
        let mut reader = if let Some(spool) = &mut spool {
            spool.seek(SeekFrom::Start(0))?;
            BufReader::new(spool.take(cp.offset - start))
        } else {
            source.seek(SeekFrom::Start(0))?;
            BufReader::new((&mut source).take(stamp.len))
        };
        let mut byte_offset = start;
        let base_entries = cp.entries;
        let mut diagnostics = Vec::new();
        let mut malformed = 0u64;
        while read_record(&mut reader, &mut line)? > 0 {
            if direct {
                // Bind the staged header to the bytes used for policy preflight.
                if byte_offset == 0 && line != guarded_header {
                    return Ok(Some(changed_during_snapshot()));
                }
                if line.last() != Some(&b'\n') {
                    break;
                }
                cp.digest = hash_chain_next(&cp.digest, &line)?;
            }
            let value = serde_json::from_slice::<Value>(&line)
                .ok()
                .filter(Value::is_object);
            let mut meta = entry_meta(&cp, value.as_ref(), cp.lines + 1, byte_offset, &line);
            if meta.malformed {
                if rewrite {
                    // Dropping the writer leaves the old archive committed.
                    return Ok(Some(invalid_replacement()));
                }
                malformed += 1;
                if diagnostics.len() < 20 {
                    diagnostics.push(json!({"line":meta.line,"message":"Malformed JSON record retained as raw bytes"}));
                }
            }
            if meta.line == 1 {
                meta.parent_source_id = meta
                    .parent_session
                    .as_deref()
                    .and_then(resolved_parent_source_id);
            }
            let raw = &line[..line.len() - 1];
            writer.add_document(entry_document(&self.fields, &meta, raw, value.as_ref())?)?;
            for raw_doc in raw_documents(&self.fields, &meta, raw) {
                writer.add_document(raw_doc)?;
            }
            byte_offset += meta.byte_length;
            cp.lines = meta.line;
            cp.entries += 1;
            if meta.entry_type != "session" {
                cp.last_entry_id = Some(meta.entry_id);
            }
        }
        let unread = reader.into_inner().limit();
        if direct {
            if unread != 0 {
                return Ok(Some(changed_during_snapshot()));
            }
            cp.offset = byte_offset;
            let sample = SAMPLE_BYTES.min(cp.offset);
            cp.head_hash = hash_range(&mut source, 0, sample)?;
            cp.tail_hash = hash_range(&mut source, cp.offset - sample, sample)?;
            #[cfg(test)]
            if let Some(before) = self.before_direct_snapshot_check.as_mut() {
                before(canonical)?;
            }
            // On failure the unpublished writer is dropped, including older staged
            // group members. The scan window retries those members from disk.
            if !publication_stamp_matches(canonical, &source, &stamp)? {
                return Ok(Some(changed_during_snapshot()));
            }
        }
        let added = cp.entries - base_entries;
        writer.add_document(cp.document(self)?)?;
        #[cfg(test)]
        if bulk && let Some(before) = self.before_scan_commit.as_mut() {
            before(canonical, &writer)?;
        }
        let report = json!({"sourcePath":source_path,"sourceId":source_id,"status":"indexed","added":added,"entries":cp.entries,"offset":cp.offset,"pendingBytes":stamp.len.saturating_sub(cp.offset),"rewritten":rewrite,"malformed":malformed,"diagnostics":diagnostics});
        if grouped {
            let (_, header) =
                source_policy.expect("a grouped source must have passed the guarded header check");
            writes.pending_bytes += stamp.len;
            writes.pending.push(PendingSource {
                path: canonical.to_owned(),
                file: source,
                stamp,
                cwd: PathBuf::from(header.cwd),
                report,
            });
            writes.writer = Some(writer);
            return Ok(None);
        }
        // New sources and appends commit the captured prefix, even if the file has grown.
        writes
            .finish_source(
                self,
                writer,
                report,
                bulk,
                policy.map(|_| {
                    || publication_veto((rewrite || retry_stamp.is_some()).then_some(&source))
                }),
            )
            .map(Some)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tantivy::Directory;

    #[test]
    fn sliced_backfill_yields_after_first_publication_and_after_expensive_work() {
        let temp = tempfile::tempdir().unwrap();
        let index = temp.path().join("index");
        let paths = ["first", "slow", "tail"].map(|name| temp.path().join(format!("{name}.jsonl")));
        for path in &paths {
            write_header(path, temp.path());
        }
        let mut engine = Chronicles::open(&index).unwrap();
        let mut observer = Chronicles::open(&index).unwrap();
        engine.scan_window_elapsed = Duration::MAX;
        let scan = json!({"op":"_scan_start","request":{"op":"scan_history","roots":paths,
            "historyPolicy":{"agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true}}});
        let next = json!({"op":"_scan_next"});
        assert_eq!(engine.handle(scan).unwrap(), json!({"done":false}));
        assert_eq!(observer.status().unwrap()["sourceCount"], 0);
        assert_eq!(engine.handle(next.clone()).unwrap(), json!({"done":false}));
        assert_eq!(observer.status().unwrap()["sourceCount"], 1);

        // An exceeded clock does not preempt the current source or leak its staging.
        // It must still stop the turn before the next file gets a natural visit.
        engine.scan_window_elapsed = Duration::ZERO;
        let mut during_prepare = Chronicles::open(&index).unwrap();
        engine.after_guarded_prepare = Some(Box::new(move || {
            assert_eq!(during_prepare.status()?["sourceCount"], 1);
            Ok(())
        }));
        assert_eq!(engine.handle(next.clone()).unwrap(), json!({"done":false}));
        assert_eq!(observer.status().unwrap()["sourceCount"], 2);
        let cursor = engine.scan_cursor.as_ref().unwrap();
        assert_eq!(cursor.report.scanned, 2);
        assert!(
            !cursor
                .visits
                .contains_key(&paths[2].canonicalize().unwrap())
        );
        engine.after_guarded_prepare = None;
        engine.scan_window_elapsed = Duration::MAX;
        let result = engine.handle(next).unwrap();
        assert_eq!(result["done"], true);
        assert_eq!(result["result"]["added"], 3);
        assert_eq!(observer.status().unwrap()["sourceCount"], 3);
    }

    #[test]
    fn sliced_backfill_only_expands_guarded_nonforced_visits_and_keeps_walk_cap() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sources");
        std::fs::create_dir(&root).unwrap();
        let file_count = BACKFILL_TURN_VISITS + 12;
        for i in 0..file_count {
            write_header(&root.join(format!("{i}.jsonl")), temp.path());
        }
        let policy = json!({"agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true});
        let next = json!({"op":"_scan_next"});
        for (op, force, expected) in [
            ("scan", false, 4),
            ("scan_history", true, 4),
            ("scan_history", false, BACKFILL_TURN_VISITS as u64),
        ] {
            let mut engine = Chronicles::open(temp.path().join(format!("{op}-{force}"))).unwrap();
            engine.scan_window_elapsed = Duration::MAX;
            let mut request = json!({"op":op,"roots":[root],"force":force});
            if op == "scan_history" {
                request["historyPolicy"] = policy.clone();
            }
            engine
                .handle(json!({"op":"_scan_start","request":request}))
                .unwrap();
            engine.handle(next.clone()).unwrap();
            let first = engine.scan_cursor.as_ref().unwrap().report.scanned;
            assert_eq!(
                first,
                if expected == BACKFILL_TURN_VISITS as u64 {
                    1
                } else {
                    4
                }
            );
            engine.handle(next.clone()).unwrap();
            let second = engine.scan_cursor.as_ref().unwrap().report.scanned;
            assert_eq!(second - first, expected);
            let report = loop {
                let reply = engine.handle(next.clone()).unwrap();
                if reply["done"] == true {
                    break reply["result"].clone();
                }
            };
            assert_eq!(report["scanned"], file_count);
            assert_eq!(report["added"], file_count);
        }
        let mut engine = Chronicles::open(temp.path().join("walk")).unwrap();
        let missing: Vec<_> = (0..40)
            .map(|i| temp.path().join(format!("missing-{i}")))
            .collect();
        engine
            .handle(json!({"op":"_scan_start","request":{"op":"scan","roots":missing}}))
            .unwrap();
        assert_eq!(engine.handle(next.clone()).unwrap(), json!({"done":false}));
        assert_eq!(
            engine
                .scan_cursor
                .as_ref()
                .unwrap()
                .report
                .missing_roots
                .len(),
            32
        );
        assert_eq!(
            engine.handle(next).unwrap()["result"]["missingRoots"]
                .as_array()
                .unwrap()
                .len(),
            40
        );
    }

    #[test]
    fn sliced_backfill_retries_vetoed_group_across_turns_in_order() {
        let temp = tempfile::tempdir().unwrap();
        let index = temp.path().join("index");
        let paths = ["first", "retry-a", "changed", "retry-b", "large"]
            .map(|name| temp.path().join(format!("{name}.jsonl")));
        for path in &paths {
            write_header(path, temp.path());
        }
        writeln!(
            File::options().append(true).open(&paths[4]).unwrap(),
            "{}",
            json!({"type":"custom","data":"x".repeat(GROUP_SOURCE_BYTES as usize)})
        )
        .unwrap();
        let policy = json!({"agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true});
        let next = json!({"op":"_scan_next"});
        let mut engine = Chronicles::open(&index).unwrap();
        let mut observer = Chronicles::open(&index).unwrap();
        engine.scan_window_elapsed = Duration::MAX;
        let mut prepares = 0;
        let changed = paths[2].clone();
        engine.after_guarded_prepare = Some(Box::new(move || {
            prepares += 1;
            if prepares == 2 {
                writeln!(File::options().append(true).open(&changed)?, "{{}}")?;
            }
            Ok(())
        }));
        engine
            .handle(json!({"op":"_scan_start","request":{"op":"scan_history",
            "roots":paths,"historyPolicy":policy}}))
            .unwrap();
        for (turn, count) in [1, 1, 2, 3, 4].into_iter().enumerate() {
            assert_eq!(engine.handle(next.clone()).unwrap(), json!({"done":false}));
            assert_eq!(observer.status().unwrap()["sourceCount"], count);
            if turn == 1 {
                // The unpublished retry and parked large file are not live-ready.
                for path in [&paths[1], &paths[4]] {
                    let sync = json!({"op":"_scan_sync","paths":[path],"historyPolicy":policy});
                    assert_eq!(engine.handle(sync).unwrap(), json!({"ready":false}));
                }
            }
        }
        let result = engine.handle(next).unwrap();
        assert_eq!(result["done"], true);
        let report = &result["result"];
        assert_eq!(report["scanned"], 5);
        assert_eq!(report["indexed"], 4);
        assert_eq!(report["deferred"], 1);
        let reports = report["sources"].as_array().unwrap();
        assert_eq!(reports.len(), paths.len());
        for (source, path) in reports.iter().zip(paths) {
            assert_eq!(
                source["sourcePath"],
                path.canonicalize().unwrap().to_str().unwrap()
            );
        }
    }

    #[test]
    fn full_backfill_group_veto_retries_one_original_stamp_per_turn() {
        let temp = tempfile::tempdir().unwrap();
        let index = temp.path().join("index");
        let width = (BACKFILL_GROUP_BYTES / GROUP_SOURCE_BYTES) as usize;
        let paths: Vec<_> = (0..width + 2)
            .map(|i| temp.path().join(format!("source{i}.jsonl")))
            .collect();
        for (i, path) in paths.iter().enumerate() {
            write_header(path, temp.path());
            if (1..=width).contains(&i) {
                let head = std::fs::read_to_string(path).unwrap();
                let padding = " ".repeat(GROUP_SOURCE_BYTES as usize - head.len());
                std::fs::write(path, format!("{}{padding}\n", head.trim_end())).unwrap();
                assert_eq!(path.metadata().unwrap().len(), GROUP_SOURCE_BYTES);
            }
        }
        let policy = json!({"agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true});
        let mut engine = Chronicles::open(&index).unwrap();
        let mut observer = Chronicles::open(&index).unwrap();
        engine.scan_window_elapsed = Duration::MAX;
        let (changed_in_group, changed_in_retry) = (paths[2].clone(), paths[3].clone());
        let mut prepares = 0;
        engine.after_guarded_prepare = Some(Box::new(move || {
            prepares += 1;
            match prepares {
                2 => append_row(&changed_in_group, r#"{"type":"custom"}"#),
                3 => append_row(&changed_in_retry, r#"{"type":"custom"}"#),
                _ => {}
            }
            Ok(())
        }));
        engine
            .handle(json!({"op":"_scan_start","request":{"op":"scan_history",
            "roots":paths,"historyPolicy":policy}}))
            .unwrap();
        let next = json!({"op":"_scan_next"});
        assert_eq!(engine.handle(next.clone()).unwrap(), json!({"done":false}));
        assert_eq!(observer.status().unwrap()["sourceCount"], 1);
        assert_eq!(engine.handle(next.clone()).unwrap(), json!({"done":false}));
        let cursor = engine.scan_cursor.as_ref().unwrap();
        assert_eq!(cursor.report.scanned, (width + 1) as u64);
        assert_eq!(
            observer.status().unwrap()["sourceCount"],
            1,
            "no synchronous retries"
        );
        assert!(
            locking::lock(&index, "writer.lock", None)
                .unwrap()
                .is_some()
        );
        assert!(
            engine
                .index
                .directory()
                .acquire_lock(&tantivy::directory::INDEX_WRITER_LOCK)
                .is_ok()
        );
        for path in [&paths[1], &paths[width + 1]] {
            assert_eq!(
                engine
                    .handle(json!({"op":"_scan_sync","paths":[path],"historyPolicy":policy}))
                    .unwrap(),
                json!({"ready":false})
            );
        }
        // Reject the original stamp first at opening, then also after prepare.
        append_row(&paths[1], r#"{"type":"custom"}"#);
        for retry in 0..width - 1 {
            assert_eq!(engine.handle(next.clone()).unwrap(), json!({"done":false}));
            assert_eq!(
                observer.status().unwrap()["sourceCount"],
                1 + retry.saturating_sub(1)
            );
            assert_eq!(
                engine.scan_cursor.as_ref().unwrap().report.scanned,
                (width + 1) as u64
            );
        }
        let report = loop {
            let step = engine.handle(next.clone()).unwrap();
            if step["done"] == true {
                break step["result"].clone();
            }
        };
        assert_eq!(report["scanned"], paths.len());
        assert_eq!(report["indexed"], paths.len() - 3);
        assert_eq!(report["added"], paths.len() - 3);
        assert_eq!(report["deferred"], 3);
        assert_eq!(report["errors"], 0);
        assert_eq!(observer.status().unwrap()["entryCount"], paths.len() - 3);
        let reports = report["sources"].as_array().unwrap();
        assert_eq!(reports.len(), paths.len());
        for (source, path) in reports.iter().zip(paths) {
            assert_eq!(source["sourcePath"], json!(path.canonicalize().unwrap()));
        }
    }

    #[cfg(unix)]
    #[test]
    fn parked_backfill_entry_does_not_follow_a_new_symlink() {
        let temp = tempfile::tempdir().unwrap();
        let paths =
            ["first", "small", "parked"].map(|name| temp.path().join(format!("{name}.jsonl")));
        for path in &paths {
            write_header(path, temp.path());
        }
        File::options()
            .write(true)
            .open(&paths[2])
            .unwrap()
            .set_len(GROUP_SOURCE_BYTES + 1)
            .unwrap();
        let outside = temp.path().join("outside.jsonl");
        write_header(&outside, temp.path());
        let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
        engine.scan_window_elapsed = Duration::MAX;
        engine
            .handle(
                json!({"op":"_scan_start","request":{"op":"scan_history","roots":paths,
            "historyPolicy":{"agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true}}}),
            )
            .unwrap();
        let next = json!({"op":"_scan_next"});
        for _ in 0..2 {
            assert_eq!(engine.handle(next.clone()).unwrap(), json!({"done":false}));
        }
        assert_eq!(engine.status().unwrap()["sourceCount"], 2);
        std::fs::remove_file(&paths[2]).unwrap();
        std::os::unix::fs::symlink(outside, &paths[2]).unwrap();
        let reply = engine.handle(next).unwrap();
        assert_eq!(reply["done"], true);
        assert_eq!(reply["result"]["scanned"], 2);
        assert_eq!(engine.status().unwrap()["sourceCount"], 2);
    }

    #[test]
    fn append_boundary_is_the_exact_copy_length_within_the_snapshot() {
        let mut source = tempfile::tempfile().unwrap();
        let old = b"already archived\n";
        let complete = b"{malformed \xff}\r\n";
        let partial = vec![b'x'; 150_000];
        source.write_all(old).unwrap();
        let start = old.len() as u64;
        source.write_all(&partial).unwrap();
        let len = source.stream_position().unwrap();
        source.write_all(b"\n").unwrap();
        assert_eq!(append_end(&mut source, start, len).unwrap() - start, 0);

        source.seek(SeekFrom::Start(start)).unwrap();
        source.write_all(complete).unwrap();
        source.write_all(&partial).unwrap();
        let len = source.stream_position().unwrap();
        assert_eq!(
            append_end(&mut source, start, len).unwrap() - start,
            complete.len() as u64
        );
        source.set_len(len - 1).unwrap();
        assert_eq!(
            append_end(&mut source, start, len).unwrap_err().kind(),
            std::io::ErrorKind::UnexpectedEof
        );
    }

    #[test]
    fn reports_committed_ingest_and_forget_after_reader_reload_fails() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        let index = temp.path().join("index");
        write_header(&path, temp.path());
        let mut engine = Chronicles::open(&index).unwrap();
        engine.fail_post_commit_reload = true;
        let result = engine.handle(json!({"op":"sync","paths":[path]})).unwrap();
        let source = &result["sources"][0];
        assert_eq!(source["status"], "indexed");
        assert_eq!(result["added"], 1);
        assert!(
            source["warning"]
                .as_str()
                .unwrap()
                .contains("synthetic reload failure")
        );
        let source_id = source["sourceId"].as_str().unwrap();
        let mut reader = Chronicles::open(&index).unwrap();
        assert_eq!(
            reader.handle(json!({"op":"status"})).unwrap()["entryCount"],
            1
        );
        assert_eq!(reader.checkpoint(source_id).unwrap().unwrap().entries, 1);
        let result = engine
            .handle(json!({"op":"forget","sourceId":source_id}))
            .unwrap();
        assert_eq!(result["forgotten"], true);
        assert!(
            result["warning"]
                .as_str()
                .unwrap()
                .starts_with("Write committed")
        );
        assert_eq!(
            reader.handle(json!({"op":"status"})).unwrap()["entryCount"],
            0
        );
        assert!(reader.checkpoint(source_id).unwrap().is_none());
    }

    #[test]
    fn scan_keeps_one_committed_warning_beyond_the_detail_limit_and_the_first_error() {
        let temp = tempfile::tempdir().unwrap();
        let padding = temp.path().join("padding");
        std::fs::create_dir(&padding).unwrap();
        for i in 0..99 {
            std::fs::write(padding.join(format!("{i}.jsonl")), "{}\n").unwrap();
        }
        let bad = temp.path().join("bad.jsonl");
        write_header(&bad, Path::new("."));
        let committed = temp.path().join("committed.jsonl");
        let also_committed = temp.path().join("also-committed.jsonl");
        write_header(&committed, temp.path());
        write_header(&also_committed, temp.path());
        let index = temp.path().join("index");
        let mut engine = Chronicles::open(&index).unwrap();
        engine.fail_post_commit_reload = true;
        let result = engine
            .handle(
                json!({"op":"scan_history","roots":[padding,bad,committed,also_committed],
                "historyPolicy":{"agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true}}),
            )
            .unwrap();
        assert_eq!(result["detailsLimitedTo"], 100);
        assert_eq!(result["scanned"], 102);
        assert_eq!(result["indexed"], 2);
        assert_eq!(result["added"], 2);
        assert_eq!(result["errors"], 1);
        let sources = result["sources"].as_array().unwrap();
        assert_eq!(sources.len(), 100);
        assert!(sources.iter().any(|source| source["status"] == "error"));
        let warnings: Vec<_> = sources
            .iter()
            .filter(|source| source["warning"].is_string())
            .collect();
        assert_eq!(warnings.len(), 1);
        assert_eq!(
            warnings[0]["sourcePath"],
            json!(committed.canonicalize().unwrap())
        );
        assert_eq!(warnings[0]["status"], "indexed");
        assert_eq!(warnings[0]["added"], 1);
        assert!(
            warnings[0]["warning"]
                .as_str()
                .unwrap()
                .contains("synthetic reload failure")
        );
        let mut reader = Chronicles::open(&index).unwrap();
        assert_eq!(
            reader.handle(json!({"op":"status"})).unwrap()["entryCount"],
            2
        );
    }

    #[test]
    fn scan_discards_reused_writer_after_staging_error_or_policy_veto() {
        use std::sync::Arc;

        for outcome in ["error", "excluded"] {
            let temp = tempfile::tempdir().unwrap();
            let project = temp.path().join("project");
            std::fs::create_dir_all(project.join(".pi")).unwrap();
            let settings = project.join(".pi/settings.json");
            let index = temp.path().join("index");
            let first = temp.path().join("first.jsonl");
            let rejected = temp.path().join("rejected.jsonl");
            let last = temp.path().join("last.jsonl");
            for (path, cwd) in [
                (&first, temp.path()),
                (&rejected, &project),
                (&last, temp.path()),
            ] {
                write_header(path, cwd);
            }
            let source_id =
                |path: &Path| source_id_for_path(path.canonicalize().unwrap().to_str().unwrap());
            let first_id = source_id(&first);
            let rejected_id = source_id(&rejected);
            let last_id = source_id(&last);
            let scan = json!({"op":"scan_history","roots":[first,rejected,last],
                "historyPolicy":{"agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true}});
            let mut engine = Chronicles::open(&index).unwrap();
            engine.scan_window_elapsed = Duration::MAX;
            engine
                .sync(vec![rejected.to_str().unwrap().into()], false)
                .unwrap();
            let before =
                serde_json::to_value(engine.checkpoint(&rejected_id).unwrap().unwrap()).unwrap();
            let appended = r#"{"type":"message","id":"new","message":{"role":"user","content":"stageduniquetext"}}"#;
            writeln!(
                File::options().append(true).open(&rejected).unwrap(),
                "{appended}"
            )
            .unwrap();

            let mut first_writer = None;
            let index_at_stage = index.clone();
            let first_at_stage = first.canonicalize().unwrap();
            let rejected_at_stage = rejected.canonicalize().unwrap();
            let first_id_at_stage = first_id.clone();
            let settings_at_stage = settings.clone();
            engine.before_scan_commit = Some(Box::new(move |path, writer| {
                let identity = writer.get_merge_policy();
                if path == first_at_stage {
                    first_writer = Some(identity);
                } else if path == rejected_at_stage {
                    assert!(Arc::ptr_eq(first_writer.as_ref().unwrap(), &identity));
                    assert!(locking::lock(&index_at_stage, "writer.lock", None)?.is_none());
                    let mut observer = Chronicles::open(&index_at_stage)?;
                    assert_eq!(observer.status()?["entryCount"], 2);
                    assert_eq!(observer.checkpoint(&first_id_at_stage)?.unwrap().entries, 1);
                    if outcome == "error" {
                        bail!("synthetic staged failure");
                    }
                    std::fs::write(
                        &settings_at_stage,
                        r#"{"pi-chronicles":{"history":{"enabled":false}}}"#,
                    )?;
                } else {
                    assert!(!Arc::ptr_eq(first_writer.as_ref().unwrap(), &identity));
                }
                Ok(())
            }));

            let result = engine.handle(scan.clone()).unwrap();
            assert_eq!(result["scanned"], 3);
            assert_eq!(result["indexed"], 2);
            assert_eq!(result["added"], 2);
            assert_eq!(result["errors"], u64::from(outcome == "error"));
            assert_eq!(result["excluded"], u64::from(outcome == "excluded"));
            if outcome == "error" {
                assert_eq!(result["sources"][1]["status"], "error");
                assert_eq!(result["sources"][1]["error"], "synthetic staged failure");
            } else {
                std::fs::remove_file(settings).unwrap();
            }
            assert!(
                locking::lock(&index, "writer.lock", None)
                    .unwrap()
                    .is_some()
            );
            let mut observer = Chronicles::open(&index).unwrap();
            assert_eq!(observer.status().unwrap()["entryCount"], 3);
            assert_eq!(observer.checkpoint(&first_id).unwrap().unwrap().entries, 1);
            assert_eq!(observer.checkpoint(&last_id).unwrap().unwrap().entries, 1);
            assert_eq!(
                serde_json::to_value(observer.checkpoint(&rejected_id).unwrap().unwrap()).unwrap(),
                before
            );
            let search = json!({"op":"search","query":"stageduniquetext"});
            assert_eq!(observer.handle(search.clone()).unwrap()["total"], 0);

            engine.before_scan_commit = None;
            let replay = engine.handle(scan.clone()).unwrap();
            assert_eq!(replay["indexed"], 1);
            assert_eq!(replay["unchanged"], 2);
            assert_eq!(replay["added"], 1);
            let replay = engine.handle(scan).unwrap();
            assert_eq!(replay["unchanged"], 3);
            assert_eq!(replay["added"], 0);
            assert_eq!(observer.status().unwrap()["entryCount"], 4);
            let after = observer.checkpoint(&rejected_id).unwrap().unwrap();
            assert_eq!(after.entries, 2);
            assert_eq!(after.offset, std::fs::metadata(&rejected).unwrap().len());
            assert_eq!(observer.handle(search).unwrap()["total"], 1);
            let entry = observer
                .handle(json!({"op":"read","sourceId":rejected_id,"entryId":"new"}))
                .unwrap();
            assert_eq!(entry["raw"], appended);
        }
    }

    #[test]
    fn scan_window_discards_writer_when_commit_metadata_cannot_be_published() {
        let temp = tempfile::tempdir().unwrap();
        let index = temp.path().join("index");
        let first = temp.path().join("first.jsonl");
        let second = temp.path().join("second.jsonl");
        for path in [&first, &second] {
            write_header(path, temp.path());
        }
        let mut engine = Chronicles::open(&index).unwrap();
        let mut writes = WriteWindow::default();
        let committed = engine
            .sync_one(&first, false, None, true, &mut writes)
            .unwrap();
        let mut report = ScanReport {
            sources: vec![committed],
            ..ScanReport::default()
        };
        let meta = index.join("meta.json");
        let saved = index.join("saved-meta.json");
        let (meta_at_stage, saved_at_stage) = (meta.clone(), saved.clone());
        engine.before_scan_commit = Some(Box::new(move |_, _| {
            std::fs::rename(&meta_at_stage, &saved_at_stage)?;
            std::fs::create_dir(&meta_at_stage)?;
            Ok(())
        }));
        let error = engine
            .sync_one(&second, false, None, true, &mut writes)
            .unwrap_err();
        assert!(format!("{error:#}").contains("write commit outcome not confirmed"));
        assert!(writes.writer.is_none());
        writes.close(&mut engine, &mut report);
        let details = report.sources;
        assert_eq!(details[0]["status"], "indexed");
        assert!(
            details[0]["warning"]
                .as_str()
                .unwrap()
                .contains("merging scan window")
        );
        std::fs::remove_dir(&meta).unwrap();
        std::fs::rename(&saved, &meta).unwrap();

        let mut observer = Chronicles::open(&index).unwrap();
        assert_eq!(observer.status().unwrap()["entryCount"], 1);
        assert_eq!(
            observer
                .checkpoint(details[0]["sourceId"].as_str().unwrap())
                .unwrap()
                .unwrap()
                .entries,
            1
        );
        engine.before_scan_commit = None;
        let replay = engine
            .handle(json!({"op":"scan","roots":[first,second]}))
            .unwrap();
        assert_eq!(replay["added"], 1);
        assert_eq!(replay["unchanged"], 1);
        assert_eq!(observer.status().unwrap()["entryCount"], 2);
    }

    #[test]
    fn scan_windows_limit_reuse_to_four_attempts_and_run_default_compaction() {
        use std::sync::Arc;
        let temp = tempfile::tempdir().unwrap();
        let roots: Vec<_> = (0..8)
            .map(|i| {
                let path = temp.path().join(format!("{i}.jsonl"));
                write_header(&path, temp.path());
                path
            })
            .collect();
        let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
        engine.scan_window_elapsed = Duration::MAX;
        let mut previous = None;
        let mut attempt = 0usize;
        engine.before_scan_commit = Some(Box::new(move |_, writer| {
            let identity = writer.get_merge_policy();
            if let Some(previous) = &previous {
                assert_eq!(Arc::ptr_eq(previous, &identity), !attempt.is_multiple_of(4));
            }
            previous = Some(identity);
            attempt += 1;
            Ok(())
        }));
        let result = engine.handle(json!({"op":"scan","roots":roots})).unwrap();
        assert_eq!(result["added"], 8);
        assert_eq!(result["indexed"], 8);
        assert_eq!(engine.index.searchable_segment_metas().unwrap().len(), 1);
    }

    #[test]
    fn guarded_group_publication_is_atomic_and_restarts_from_committed_sources() {
        for (fault, sliced) in [
            ("none", false),
            ("none", true),
            ("opt_out", false),
            ("settings_error", false),
            ("replace", false),
            ("stage", false),
            ("publish", false),
            ("stage", true),
            ("publish", true),
        ] {
            let temp = tempfile::tempdir().unwrap();
            let index = temp.path().join("index");
            let project = temp.path().join("removed-project");
            let settings = project.join(".pi/settings.json");
            let meta = index.join("meta.json");
            let saved_meta = index.join("saved-meta.json");
            let paths: Vec<_> = (0..4)
                .map(|i| temp.path().join(format!("source{i}.jsonl")))
                .collect();
            let row = |i| {
                json!({"type":"message","id":"message","message":{"role":"user",
                    "content":format!("groupmark{i} {}", "x".repeat(70_000))}})
                .to_string()
            };
            for (i, path) in paths.iter().enumerate() {
                write_header(path, if i == 2 { &project } else { temp.path() });
                writeln!(
                    File::options().append(true).open(path).unwrap(),
                    "{}",
                    row(i)
                )
                .unwrap();
            }
            let request = json!({"op":"scan_history","roots":paths,
                "historyPolicy":{"agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true}});
            let mut engine = Chronicles::open(&index).unwrap();
            let mut reader = Chronicles::open(&index).unwrap();
            engine.scan_window_elapsed = Duration::MAX;
            if fault == "stage" {
                let path = paths[3].canonicalize().unwrap();
                engine.before_scan_commit = Some(Box::new(move |source, _| {
                    anyhow::ensure!(source != path, "synthetic staging failure");
                    Ok(())
                }));
            }
            let (mut before, settings_at_publish, meta_at_publish, saved_at_publish, replaced) = (
                0,
                settings.clone(),
                meta.clone(),
                saved_meta.clone(),
                paths[2].clone(),
            );
            engine.after_guarded_prepare = Some(Box::new(move || {
                before += 1;
                if before != 2 {
                    return Ok(());
                }
                let visible = reader.status()?;
                assert_eq!(
                    visible["sourceCount"], 1,
                    "first source publishes before the group"
                );
                assert_eq!(visible["entryCount"], 2);
                assert_eq!(
                    reader.handle(json!({"op":"search","query":"groupmark1"}))?["total"],
                    0
                );
                match fault {
                    "opt_out" | "settings_error" => {
                        std::fs::create_dir_all(settings_at_publish.parent().unwrap())?;
                        std::fs::write(
                            &settings_at_publish,
                            if fault == "opt_out" {
                                r#"{"pi-chronicles":{"history":{"enabled":false}}}"#
                            } else {
                                "not JSON"
                            },
                        )?;
                    }
                    "replace" => {
                        let replacement = replaced.with_extension("tmp");
                        write_header(&replacement, replaced.parent().unwrap());
                        std::fs::rename(&replacement, &replaced)?;
                        writeln!(
                            File::options().append(true).open(&replaced)?,
                            r#"{{"type":"message","id":"message","message":{{"role":"user","content":"newidentity"}}}}"#
                        )?;
                    }
                    "publish" => {
                        std::fs::rename(&meta_at_publish, &saved_at_publish)?;
                        std::fs::create_dir(&meta_at_publish)?;
                    }
                    _ => {}
                }
                Ok(())
            }));
            let mut reader = Chronicles::open(&index).unwrap();
            let report = if sliced {
                let next = json!({"op":"_scan_next"});
                engine
                    .handle(json!({"op":"_scan_start","request":request}))
                    .unwrap();
                assert_eq!(engine.handle(next.clone()).unwrap(), json!({"done":false}));
                let mut step = engine.handle(next.clone()).unwrap();
                if fault == "stage" {
                    assert_eq!(step["done"], false);
                    assert_eq!(reader.status().unwrap()["sourceCount"], 1);
                    for count in [2, 3] {
                        step = engine.handle(next.clone()).unwrap();
                        assert_eq!(step["done"], false);
                        assert_eq!(reader.status().unwrap()["sourceCount"], count);
                    }
                    step = engine.handle(next).unwrap();
                }
                // A failed metadata commit has a final error for every member,
                // never a retry, even though the scan has yielded before.
                assert_eq!(step["done"], true, "{fault}: {step}");
                step["result"].clone()
            } else {
                engine.handle(request.clone()).unwrap()
            };
            drop(engine);
            if fault == "publish" {
                std::fs::remove_dir(&meta).unwrap();
                std::fs::rename(&saved_meta, &meta).unwrap();
                assert!(
                    report["sources"][1]["error"]
                        .as_str()
                        .unwrap()
                        .contains("write commit outcome not confirmed")
                );
            }
            let committed = match fault {
                "none" => 4,
                "publish" => 1,
                _ => 3,
            };
            assert_eq!(report["scanned"], 4, "{fault}");
            assert_eq!(report["indexed"], committed, "{fault}");
            assert_eq!(report["added"], committed * 2, "{fault}");
            assert_eq!(report["excluded"], u64::from(fault == "opt_out"));
            assert_eq!(report["deferred"], u64::from(fault == "replace"));
            assert_eq!(
                report["errors"],
                match fault {
                    "settings_error" | "stage" => 1,
                    "publish" => 3,
                    _ => 0,
                }
            );
            let visible = reader.status().unwrap();
            assert_eq!(visible["sourceCount"], committed);
            assert_eq!(visible["entryCount"], committed * 2);
            if fault == "none" {
                assert_eq!(
                    visible["segments"], 2,
                    "three small sources share one segment/commit"
                );
            } else {
                let absent = if fault == "stage" {
                    "groupmark3"
                } else {
                    "groupmark2"
                };
                assert_eq!(
                    reader
                        .handle(json!({"op":"search","query":absent}))
                        .unwrap()["total"],
                    0
                );
            }
            if matches!(fault, "opt_out" | "settings_error") {
                std::fs::remove_file(&settings).unwrap();
            }
            let mut restarted = Chronicles::open(&index).unwrap();
            let retry = restarted.handle(request.clone()).unwrap();
            assert_eq!(retry["added"], (4 - committed) * 2);
            assert_eq!(retry["unchanged"], committed);
            assert_eq!(restarted.handle(request).unwrap()["unchanged"], 4);
            assert_eq!(reader.status().unwrap()["entryCount"], 8);
            let hit = reader
                .handle(json!({"op":"search","query":"groupmark1"}))
                .unwrap();
            assert_eq!(hit["total"], 1);
            let read = |reader: &mut Chronicles, offset| {
                reader.handle(json!({"op":"read",
                "sourceId":hit["hits"][0]["sourceId"],"entryId":"message","rawOffset":offset,"rawLimit":65536})).unwrap()
            };
            let page = read(&mut reader, json!(0));
            let tail = read(&mut reader, page["nextRawOffset"].clone());
            assert_eq!(
                format!(
                    "{}{}",
                    page["raw"].as_str().unwrap(),
                    tail["raw"].as_str().unwrap()
                ),
                row(1)
            );
        }
    }

    #[test]
    fn guarded_new_snapshot_matches_spooled_raw_and_checkpoint() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        write_header(&path, temp.path());
        let valid = test_message("valid", &"large record ".repeat(6000));
        let partial = test_message("partial", "visible after newline");
        let mut file = File::options().append(true).open(&path).unwrap();
        write!(file, "{valid}\r\n").unwrap();
        file.write_all(b"{malformed \xff}\r\n").unwrap();
        let complete = file.metadata().unwrap().len();
        file.write_all(partial.as_bytes()).unwrap();

        let guarded_index = temp.path().join("guarded");
        let spooled_index = temp.path().join("spooled");
        let scan = json!({"op":"scan_history","roots":[path],"historyPolicy":{
            "agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true}});
        let sync = json!({"op":"sync","paths":[path]});
        for first in [true, false] {
            let mut guarded = Chronicles::open(&guarded_index).unwrap();
            let mut spooled = Chronicles::open(&spooled_index).unwrap();
            let report = guarded.handle(scan.clone()).unwrap();
            let source = &report["sources"][0];
            assert_eq!(*source, spooled.handle(sync.clone()).unwrap()["sources"][0]);
            let source_id = source["sourceId"].as_str().unwrap();
            let checkpoint = |engine: &Chronicles| {
                serde_json::to_value(engine.checkpoint(source_id).unwrap().unwrap()).unwrap()
            };
            assert_eq!(checkpoint(&guarded), checkpoint(&spooled));
            assert_eq!(source["status"], "indexed");
            if first {
                assert_eq!(source["added"], 3);
                assert_eq!(source["offset"], complete);
                assert_eq!(source["pendingBytes"], partial.len());
                assert_eq!(source["malformed"], 1);
                let page = guarded
                    .handle(json!({"op":"read","sourceId":source_id,
                    "entryId":"valid","rawOffset":65536,"rawLimit":65536}))
                    .unwrap();
                assert_eq!(page["raw"], format!("{}\r", &valid[65536..]));
                let malformed = guarded
                    .handle(json!({"op":"read","sourceId":source_id,
                    "entryId":"@line:3"}))
                    .unwrap();
                assert_eq!(malformed["rawEncoding"], "base64");
                assert_eq!(malformed["raw"], "e21hbGZvcm1lZCD/fQ0=");
                file.write_all(b"\n").unwrap();
            } else {
                assert_eq!(source["added"], 1);
                assert_eq!(source["pendingBytes"], 0);
                let resumed = guarded
                    .handle(json!({"op":"read","sourceId":source_id,
                    "entryId":"partial"}))
                    .unwrap();
                assert_eq!(resumed["raw"], partial);
            }
        }
    }

    #[test]
    fn guarded_new_overlong_record_does_not_publish_complete_prefix() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        write_header(&path, temp.path());
        append_row(&path, &test_message("valid", "unpublishedprefix"));
        let file = File::options().write(true).open(&path).unwrap();
        file.set_len(file.metadata().unwrap().len() + MAX_RECORD_BYTES as u64 + 1)
            .unwrap();
        let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
        let report = engine
            .handle(json!({"op":"scan_history","roots":[path],"historyPolicy":{
            "agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true}}))
            .unwrap();
        assert_eq!(report["sources"][0]["status"], "error");
        assert_eq!(report["sources"][0]["error"], RECORD_TOO_LARGE);
        assert_eq!(engine.status().unwrap()["sourceCount"], 0);
        assert_eq!(engine.status().unwrap()["entryCount"], 0);
    }

    #[test]
    fn guarded_new_snapshot_change_discards_staging_and_retries_other_group_members() {
        for change in ["append", "replace"] {
            let temp = tempfile::tempdir().unwrap();
            let paths = ["first", "pending", "unstable"]
                .map(|name| temp.path().join(format!("{name}.jsonl")));
            for path in &paths {
                write_header(path, temp.path());
            }
            let unstable = paths[2].canonicalize().unwrap();
            append_row(&unstable, &test_message("old", "unpublishedold"));
            let index = temp.path().join("index");
            let mut engine = Chronicles::open(&index).unwrap();
            engine.scan_window_elapsed = Duration::MAX;
            engine.before_direct_snapshot_check = Some(Box::new(move |path| {
                if path == unstable {
                    if change == "replace" {
                        let replacement = path.with_extension("replacement");
                        write_header(&replacement, path.parent().unwrap());
                        std::fs::rename(replacement, path)?;
                    }
                    append_row(path, &test_message("new", "publishedretry"));
                }
                Ok(())
            }));
            let scan = json!({"op":"scan_history","roots":paths,"historyPolicy":{
                "agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true}});
            let report = engine.handle(scan.clone()).unwrap();
            assert_eq!(report["indexed"], 2, "{change}: {report}");
            assert_eq!(report["deferred"], 1, "{change}: {report}");
            assert_eq!(report["errors"], 0);
            assert_eq!(
                report["sources"][2]["reason"],
                "source changed during snapshot"
            );
            let mut reader = Chronicles::open(&index).unwrap();
            assert_eq!(reader.status().unwrap()["sourceCount"], 2);
            assert_eq!(reader.status().unwrap()["entryCount"], 2);
            assert_eq!(
                reader
                    .handle(json!({"op":"search","query":"unpublishedold"}))
                    .unwrap()["total"],
                0
            );
            engine.before_direct_snapshot_check = None;
            let retry = engine.handle(scan).unwrap();
            assert_eq!(retry["indexed"], 1);
            assert_eq!(retry["unchanged"], 2);
            assert_eq!(retry["added"], if change == "append" { 3 } else { 2 });
            assert_eq!(
                reader
                    .handle(json!({"op":"search","query":"publishedretry"}))
                    .unwrap()["total"],
                1
            );
        }
    }

    #[test]
    fn guarded_first_large_source_rechecks_recreated_project_after_prepare() {
        check_single_publication("first", "opt_out");
    }

    #[test]
    fn guarded_existing_sources_recheck_settings_after_prepare() {
        for (kind, fault) in [
            ("append", "opt_out"),
            ("live_append", "opt_out"),
            ("live_append", "settings_error"),
            ("live_append", "publish_error"),
            ("rebind", "opt_out"),
            ("observe", "opt_out"),
        ] {
            check_single_publication(kind, fault);
        }
    }

    fn check_single_publication(kind: &'static str, fault: &'static str) {
        let temp = tempfile::tempdir().unwrap();
        let index = temp.path().join("index");
        let project = temp.path().join("project");
        let settings = project.join(".pi/settings.json");
        if kind != "first" {
            std::fs::create_dir_all(settings.parent().unwrap()).unwrap();
        }
        let path = temp.path().join("session.jsonl");
        let meta = index.join("meta.json");
        let saved_meta = index.join("saved-meta.json");
        let mut engine = Chronicles::open(&index).unwrap();
        write_header(&path, &project);
        let original = test_message("original", "originalmark");
        let staged = test_message("staged", "stagedmark");
        let source_id = source_id_for_path(path.canonicalize().unwrap().to_str().unwrap());
        if kind != "first" {
            append_row(&path, &original);
            engine.handle(json!({"op":"sync","paths":[path]})).unwrap();
        }
        let committed_meta = std::fs::read(&meta).unwrap();
        let mut observer = Chronicles::open(&index).unwrap();
        let checkpoint = |reader: &Chronicles| {
            serde_json::to_value(reader.checkpoint(&source_id).unwrap()).unwrap()
        };
        let before = checkpoint(&observer);
        let read = |id| json!({"op":"read","sourceId":source_id,"entryId":id});
        match kind {
            "first" => {
                append_row(&path, &staged);
                for i in 0..8 {
                    append_row(
                        &path,
                        &test_message(&format!("large{i}"), &"x".repeat(70_000)),
                    );
                }
                assert!(Stamp::of(&path).unwrap().len > GROUP_SOURCE_BYTES);
            }
            "observe" | "rebind" => {
                let replacement = path.with_extension("replacement");
                write_header(&replacement, &project);
                append_row(
                    &replacement,
                    if kind == "rebind" { &original } else { &staged },
                );
                std::fs::rename(&replacement, &path).unwrap();
            }
            _ => append_row(&path, &staged),
        }
        let live = if kind == "first" {
            temp.path()
        } else {
            &project
        };
        let policy = json!({"agentDir":temp.path(),"cwd":live,"projectTrusted":true});
        let request = if kind == "live_append" {
            json!({"op":"sync","paths":[path],"historyPolicy":policy})
        } else {
            json!({"op":"scan_history","roots":[path],"historyPolicy":policy})
        };
        let (at_settings, at_meta, at_saved) = (settings.clone(), meta.clone(), saved_meta.clone());
        engine.after_guarded_prepare = Some(Box::new(move || {
            match fault {
                "opt_out" => {
                    std::fs::create_dir_all(at_settings.parent().unwrap())?;
                    std::fs::write(
                        &at_settings,
                        r#"{"pi-chronicles":{"history":{"enabled":false}}}"#,
                    )?;
                }
                "settings_error" => std::fs::create_dir(&at_settings)?,
                "publish_error" => {
                    std::fs::rename(&at_meta, &at_saved)?;
                    std::fs::create_dir(&at_meta)?;
                }
                _ => unreachable!(),
            }
            Ok(())
        }));
        let report = engine.handle(request.clone()).unwrap();
        let result = &report["sources"][0];
        assert_eq!(report["added"], 0, "{kind}/{fault}: {report}");
        if fault == "opt_out" {
            if kind == "live_append" {
                assert_eq!(result["status"], "excluded", "{result}");
            } else {
                assert_eq!(report["excluded"], 1, "{kind}: {report}");
            }
            std::fs::remove_file(&settings).unwrap();
        } else {
            assert_eq!(result["status"], "error", "{result}");
            let pattern = if fault == "publish_error" {
                std::fs::remove_dir(&meta).unwrap();
                std::fs::rename(&saved_meta, &meta).unwrap();
                "write commit outcome not confirmed"
            } else {
                std::fs::remove_dir(&settings).unwrap();
                "cannot read settings file"
            };
            assert!(
                result["error"].as_str().unwrap().contains(pattern),
                "{result}"
            );
            assert!(result["warning"].is_null());
        }
        assert_eq!(
            std::fs::read(&meta).unwrap(),
            committed_meta,
            "{kind}/{fault}"
        );
        assert_eq!(
            observer.status().unwrap()["entryCount"],
            if kind == "first" { 0 } else { 2 }
        );
        assert_eq!(checkpoint(&observer), before, "{kind}/{fault}");
        if kind != "first" {
            assert_eq!(observer.handle(read("original")).unwrap()["raw"], original);
        }
        let search = json!({"op":"search","query":"stagedmark"});
        assert_eq!(observer.handle(search).unwrap()["total"], 0);
        if fault == "publish_error" {
            // An unconfirmed commit is not automatically retryable.
            return;
        }

        engine.after_guarded_prepare = None;
        if kind == "live_append" {
            engine.fail_post_commit_reload = true;
        }
        let retry = engine.handle(request).unwrap();
        let result = &retry["sources"][0];
        assert_eq!(
            result["status"],
            if kind == "observe" {
                "rewrite_pending"
            } else {
                "indexed"
            },
            "{kind}/{fault}: {retry}"
        );
        assert_eq!(
            retry["added"],
            match kind {
                "first" => 10,
                "rebind" | "observe" => 0,
                _ => 1,
            }
        );
        observer.status().unwrap();
        let after = observer.checkpoint(&source_id).unwrap().unwrap();
        if kind == "observe" {
            assert_eq!(
                after.pending.unwrap().stamp.unwrap(),
                Stamp::of(&path).unwrap()
            );
            assert_eq!(observer.handle(read("original")).unwrap()["raw"], original);
        } else {
            assert_eq!(after.stamp, Stamp::of(&path).unwrap());
            assert_eq!(after.offset, after.stamp.len);
            if kind != "rebind" {
                assert_eq!(observer.handle(read("staged")).unwrap()["raw"], staged);
            }
        }
        if kind == "live_append" {
            assert!(
                result["warning"]
                    .as_str()
                    .unwrap()
                    .contains("synthetic reload failure")
            );
        }
    }

    #[test]
    fn guarded_single_publication_checks_rewrite_stamp_but_allows_snapshot_growth() {
        for kind in ["first", "append", "rebind", "observe"] {
            let temp = tempfile::tempdir().unwrap();
            let path = temp.path().join("session.jsonl");
            let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
            write_header(&path, temp.path());
            let original = test_message("original", "originalmark");
            if kind != "first" {
                append_row(&path, &original);
                engine.handle(json!({"op":"sync","paths":[path]})).unwrap();
            }
            let source_id = source_id_for_path(path.canonicalize().unwrap().to_str().unwrap());
            let before = serde_json::to_value(engine.checkpoint(&source_id).unwrap()).unwrap();
            let rewrite = matches!(kind, "rebind" | "observe");
            let new = test_message("new", "newmark");
            let replacement = path.with_extension("replacement");
            if rewrite {
                write_header(&replacement, temp.path());
                append_row(
                    &replacement,
                    if kind == "rebind" { &original } else { &new },
                );
                std::fs::rename(&replacement, &path).unwrap();
            } else {
                append_row(&path, &new);
            }
            let snap = Stamp::of(&path).unwrap();
            let growth = test_message("growth", "growthmark");
            let hook_path = path.clone();
            let hook_growth = growth.clone();
            engine.before_direct_snapshot_check =
                Some(Box::new(|_| panic!("guarded live sync must use the spool")));
            engine.after_guarded_prepare = Some(Box::new(move || {
                if kind == "rebind" {
                    std::fs::copy(&hook_path, &replacement)?;
                    std::fs::rename(&replacement, &hook_path)?;
                } else {
                    append_row(&hook_path, &hook_growth);
                }
                Ok(())
            }));
            let request = json!({"op":"sync","paths":[path],"historyPolicy":{
                "agentDir":temp.path(),"cwd":temp.path(),"projectTrusted":true}});
            let result = engine.handle(request.clone()).unwrap();
            if rewrite {
                assert_eq!(
                    result["sources"][0]["status"], "deferred",
                    "{kind}: {result}"
                );
                assert_eq!(
                    serde_json::to_value(engine.checkpoint(&source_id).unwrap()).unwrap(),
                    before
                );
            } else {
                assert_eq!(
                    result["sources"][0]["status"], "indexed",
                    "{kind}: {result}"
                );
                let captured = engine.checkpoint(&source_id).unwrap().unwrap();
                assert_eq!(captured.stamp, snap);
                assert_eq!(captured.offset, snap.len);
            }
            engine.after_guarded_prepare = None;
            let retry = engine.handle(request).unwrap();
            let after = engine.checkpoint(&source_id).unwrap().unwrap();
            if kind == "observe" {
                assert_eq!(retry["sources"][0]["status"], "rewrite_pending");
                assert_eq!(
                    after.pending.unwrap().stamp.unwrap(),
                    Stamp::of(&path).unwrap()
                );
            } else {
                assert_eq!(retry["added"], if kind == "rebind" { 0 } else { 1 });
                assert_eq!(after.stamp, Stamp::of(&path).unwrap());
                if kind != "rebind" {
                    let read = json!({"op":"read","sourceId":source_id,"entryId":"growth"});
                    assert_eq!(engine.handle(read).unwrap()["raw"], growth);
                }
            }
        }
    }

    fn test_message(id: &str, content: &str) -> String {
        json!({"type":"message","id":id,"message":{"role":"user","content":content}}).to_string()
    }

    fn append_row(path: &Path, row: &str) {
        writeln!(File::options().append(true).open(path).unwrap(), "{row}").unwrap();
    }

    fn write_header(path: &Path, project: &Path) {
        let header = json!({"type":"session","id":"synthetic","cwd":project});
        std::fs::write(path, format!("{header}\n")).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn overlapping_roots_keep_explicit_symlink_and_missing_root_coverage() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        let nested = root.join("nested");
        let external = temp.path().join("external");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir(&external).unwrap();
        write_header(&root.join("a.jsonl"), temp.path());
        write_header(&nested.join("b.jsonl"), temp.path());
        write_header(&external.join("c.jsonl"), temp.path());
        let link = root.join("link");
        std::os::unix::fs::symlink(&external, &link).unwrap();
        let missing = root.join("missing");
        let index = temp.path().join("index");
        let mut engine = Chronicles::open(&index).unwrap();
        for (roots, count, added) in [
            (vec![&root, &nested, &missing], 2, 2),
            (vec![&nested, &root, &link, &missing], 3, 1),
            (vec![&root, &nested, &link, &missing], 3, 0),
        ] {
            let scan = engine.handle(json!({"op":"scan","roots":roots})).unwrap();
            assert_eq!(scan["scanned"], count);
            assert_eq!(scan["added"], added);
            assert_eq!(scan["missingRoots"], json!([missing]));
            assert_eq!(scan["errors"], 0);
        }
    }

    #[test]
    #[cfg(unix)]
    fn raw_non_session_does_not_need_space_to_create_a_spool() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("other.jsonl");
        let mut file = File::create(&path).unwrap();
        writeln!(file, r#"{{"type":"not-a-session"}}"#).unwrap();
        file.set_len(50_380_800).unwrap();
        let index = temp.path().join("index");
        let mut engine = Chronicles::open(&index).unwrap();
        // Existing leases remain writable, while creating files in the index is denied.
        drop(locking::lock(&index, "scan.lock", None).unwrap());
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o500)).unwrap();
        let result = engine.handle(json!({"op":"scan","roots":[path]}));
        std::fs::set_permissions(&index, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(result.unwrap()["sources"][0]["status"], "not_session");
    }

    #[test]
    fn raw_preflight_does_not_apply_the_guarded_header_limit() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        let header = json!({"type":"session","id":"synthetic","cwd":temp.path()});
        let mut file = File::create(&path).unwrap();
        file.write_all(&vec![b' '; 1024 * 1024]).unwrap();
        writeln!(file, "{header}").unwrap();
        let mut engine = Chronicles::open(temp.path().join("index")).unwrap();
        let result = engine.handle(json!({"op":"scan","roots":[path]})).unwrap();
        assert_eq!(result["added"], 1);
        assert_eq!(result["sources"][0]["status"], "indexed");
    }

    #[test]
    fn partial_append_changes_only_the_persisted_stamp() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("session.jsonl");
        let index = temp.path().join("index");
        let mut file = File::create(&path).unwrap();
        writeln!(
            file,
            r#"{{"type":"session","id":"synthetic","cwd":"/synthetic/project"}}"#
        )
        .unwrap();
        let sync = json!({"op":"sync","paths":[path]});
        let mut engine = Chronicles::open(&index).unwrap();
        let first = engine.handle(sync.clone()).unwrap();
        let source = first["sources"][0]["sourceId"].as_str().unwrap();
        let mut before = engine.checkpoint(source).unwrap().unwrap();
        file.write_all(b"partial").unwrap();
        let partial = engine.handle(sync).unwrap();
        assert_eq!(partial["sources"][0]["added"], 0);
        drop(engine);

        let engine = Chronicles::open(&index).unwrap();
        let after = engine.checkpoint(source).unwrap().unwrap();
        assert_ne!(before.stamp, after.stamp);
        assert_eq!(after.stamp, Stamp::of(&path).unwrap());
        before.stamp = after.stamp.clone();
        assert_eq!(
            serde_json::to_value(before).unwrap(),
            serde_json::to_value(after).unwrap()
        );
    }
}
