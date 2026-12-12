use crate::{
    Chronicles, locking,
    schema::{EntryMetadata, SCHEMA_VERSION, entry_document, raw_documents, string_at},
};
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs::{File, Metadata},
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tantivy::{Term, schema::TantivyDocument};
use walkdir::WalkDir;

const SAMPLE_BYTES: u64 = 4096;
const MAX_RECORD_BYTES: usize = 256 * 1024 * 1024;
const RECORD_TOO_LARGE: &str =
    "RECORD_TOO_LARGE: a session record exceeds 256 MiB; source checkpoint was not advanced";
const REWRITE_SETTLE_MS: u64 = 1000;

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
}

impl Checkpoint {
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
        let n = available
            .iter()
            .position(|b| *b == b'\n')
            .map_or(available.len(), |n| n + 1);
        if line.len().saturating_add(n) > MAX_RECORD_BYTES {
            bail!(RECORD_TOO_LARGE);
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
    // A complete validation is available for externally edited logs. Pi's own
    // appends do not change the prefix; migrations change its header/IDs or inode.
    if force || stamp.len <= old.stamp.len {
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

fn toggles(dir: &Path, project: bool) -> Result<Toggles> {
    anyhow::ensure!(
        dir.is_absolute() && dir.is_dir(),
        "unknown settings directory: {}",
        dir.display()
    );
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
        let global = toggles(&self.agent_dir, false)?;
        let live = if self.project_trusted || historical {
            toggles(&self.cwd, true)?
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
            let source = toggles(source_cwd, true)?;
            return Ok(global.history.unwrap_or(true)
                && source.root.unwrap_or(true)
                && source.history.unwrap_or(true));
        }
        Ok(true)
    }
}

impl Chronicles {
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
            let result = match self.sync_one(Path::new(&path), force, policy, false) {
                Ok(result) => result,
                Err(error) => {
                    json!({"sourcePath":path,"status":"error","error":format!("{error:#}")})
                }
            };
            added += result.get("added").and_then(Value::as_u64).unwrap_or(0);
            sources.push(result);
        }
        Ok(json!({"sources":sources,"added":added}))
    }

    pub fn scan(&mut self, roots: Vec<String>, force: bool) -> Result<Value> {
        self.scan_with_policy(roots, force, None)
    }

    pub(crate) fn scan_with_policy(
        &mut self,
        roots: Vec<String>,
        force: bool,
        policy: Option<&HistoryPolicy>,
    ) -> Result<Value> {
        if roots.len() > 64 {
            bail!("INVALID_ARGUMENT: at most 64 scan roots");
        }
        let Some(_scan_lock) = locking::lock(&self.dir, "scan.lock", None)? else {
            return Ok(json!({"busy":true,"scanned":0,"added":0,"sources":[]}));
        };
        let mut seen = HashSet::new();
        let mut sources = Vec::new();
        let mut scanned = 0u64;
        let mut added = 0u64;
        let mut indexed = 0u64;
        let mut unchanged = 0u64;
        let mut deferred = 0u64;
        let mut errors = 0u64;
        let mut malformed = 0u64;
        let mut excluded = 0u64;
        let mut missing_roots = Vec::new();
        for root in roots {
            if !Path::new(&root).exists() {
                missing_roots.push(root);
                continue;
            }
            for item in WalkDir::new(&root).follow_links(false) {
                let item = match item {
                    Ok(item) => item,
                    Err(error) => {
                        errors += 1;
                        if sources.len() < 100 {
                            sources.push(json!({"status":"error","error":error.to_string()}));
                        }
                        continue;
                    }
                };
                if !item.file_type().is_file()
                    || item.path().extension().and_then(|v| v.to_str()) != Some("jsonl")
                {
                    continue;
                }
                let path = match item.path().canonicalize() {
                    Ok(path) => path,
                    Err(_) => item.path().to_path_buf(),
                };
                if !seen.insert(path.clone()) {
                    continue;
                }
                scanned += 1;
                let result = match self.sync_one(&path, force, policy, true) {
                    Ok(v) => v,
                    Err(error) => {
                        json!({"sourcePath":path.to_string_lossy(),"status":"error","error":format!("{error:#}")})
                    }
                };
                added += result.get("added").and_then(Value::as_u64).unwrap_or(0);
                malformed += result.get("malformed").and_then(Value::as_u64).unwrap_or(0);
                match result.get("status").and_then(Value::as_str).unwrap_or("") {
                    "indexed" => indexed += 1,
                    "unchanged" => unchanged += 1,
                    "error" => errors += 1,
                    "deferred" | "rewrite_pending" | "missing" => deferred += 1,
                    "excluded" => excluded += 1,
                    _ => {}
                }
                if result
                    .get("pendingBytes")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    > 0
                {
                    deferred += 1;
                }
                if sources.len() < 100
                    && !matches!(
                        result.get("status").and_then(Value::as_str),
                        Some("unchanged" | "excluded")
                    )
                {
                    sources.push(result);
                }
            }
        }
        Ok(
            json!({"busy":false,"scanned":scanned,"indexed":indexed,"unchanged":unchanged,"added":added,"deferred":deferred,"excluded":excluded,"errors":errors,"malformed":malformed,"missingRoots":missing_roots,"sources":sources,"detailsLimitedTo":100}),
        )
    }

    fn sync_one(
        &mut self,
        path: &Path,
        force: bool,
        policy: Option<&HistoryPolicy>,
        bulk: bool,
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
        if !canonical.is_file() {
            bail!("INVALID_ARGUMENT: session path is not a regular file");
        }
        let source_path = canonical
            .to_str()
            .context("session path must be UTF-8")?
            .to_string();
        let source_id = source_id_for_path(&source_path);
        // Raw callers can skip the writer lock. Guarded callers must check the
        // current settings against the source header even when bytes are unchanged.
        self.reader.reload()?;
        if policy.is_none()
            && !force
            && let Some(old) = self.checkpoint(&source_id)?
            && old.pending.is_none()
            && Stamp::of(&canonical)? == old.stamp
        {
            return Ok(
                json!({"sourcePath":source_path,"sourceId":source_id,"status":"unchanged","added":0,"entries":old.entries,"offset":old.offset,"pendingBytes":old.stamp.len.saturating_sub(old.offset)}),
            );
        }
        let _write_lock = locking::lock(&self.dir, "writer.lock", Some(Duration::from_secs(20)))?
            .expect("blocking lock");
        self.reader.reload()?;
        let old = self.checkpoint(&source_id)?;
        let mut source = File::open(&canonical)?;
        let stamp = Stamp::from_meta(&source.metadata()?);
        if stamp != Stamp::of(&canonical)? {
            return Ok(
                json!({"sourcePath":source_path,"sourceId":source_id,"status":"deferred","reason":"source changed while opening","added":0}),
            );
        }
        // Inspect the header on the same file descriptor that supplies the snapshot,
        // before spooling any session content or mutating an existing checkpoint.
        let source_policy = if let Some(policy) = policy {
            let mut reader = BufReader::new((&mut source).take(1024 * 1024));
            let mut line = Vec::new();
            read_record(&mut reader, &mut line)?;
            if line.last() != Some(&b'\n') {
                return Ok(
                    json!({"status":"deferred","sourcePath":source_path,"reason":"incomplete or oversized session header"}),
                );
            }
            let Some(header) = serde_json::from_slice(&line)
                .ok()
                .and_then(|v| header_from(&v))
            else {
                return Ok(
                    json!({"status":if old.is_some() { "rewrite_pending" } else { "not_session" },"sourcePath":source_path}),
                );
            };
            Some((policy, PathBuf::from(header.cwd)))
        } else {
            None
        };
        let allowed = || {
            source_policy
                .as_ref()
                .map_or(Ok(true), |(p, cwd)| p.allows(cwd, bulk))
        };
        let excluded = || json!({"status":"excluded","sourcePath":source_path,"added":0});
        if !allowed()? {
            return Ok(excluded());
        }
        if !force
            && let Some(old) = &old
            && old.pending.is_none()
            && stamp == old.stamp
        {
            return Ok(
                json!({"sourcePath":source_path,"sourceId":source_id,"status":"unchanged","added":0,"entries":old.entries,"offset":old.offset,"pendingBytes":stamp.len.saturating_sub(old.offset)}),
            );
        }
        let append = match &old {
            Some(old)
                if source_policy
                    .as_ref()
                    .is_none_or(|(_, cwd)| cwd == Path::new(&old.header.cwd)) =>
            {
                prefix_matches(&mut source, &stamp, old, force)?
            }
            _ => false,
        };
        if append
            && old
                .as_ref()
                .is_some_and(|old| old.pending.is_none() && old.stamp == stamp)
        {
            let old = old.as_ref().unwrap();
            return Ok(
                json!({"sourcePath":source_path,"sourceId":source_id,"status":"unchanged","added":0,"entries":old.entries,"offset":old.offset,"pendingBytes":stamp.len.saturating_sub(old.offset)}),
            );
        }
        let rewrite = old.is_some() && !append;
        let start = if append {
            old.as_ref().unwrap().offset
        } else {
            0
        };
        let changed_during_snapshot = || json!({"sourcePath":source_path,"sourceId":source_id,"status":"deferred","reason":"source changed during snapshot","added":0});
        let end = if append {
            match append_end(&mut source, start, stamp.len) {
                Ok(end) => end,
                Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => {
                    return Ok(changed_during_snapshot());
                }
                Err(error) => return Err(error.into()),
            }
        } else {
            stamp.len
        };
        let mut spool = tempfile::tempfile_in(&self.dir)?;
        source.seek(SeekFrom::Start(start))?;
        let copied = std::io::copy(&mut (&mut source).take(end - start), &mut spool)?;
        if copied != end - start
            || stamp != Stamp::of(&canonical)?
            || stamp != Stamp::from_meta(&source.metadata()?)
        {
            return Ok(changed_during_snapshot());
        }
        // The skipped tail still counts for the per-record limit and the durable stamp.
        if append && stamp.len - end > MAX_RECORD_BYTES as u64 {
            bail!(RECORD_TOO_LARGE);
        }
        spool.seek(SeekFrom::Start(0))?;
        let mut cp = if append {
            old.as_ref().unwrap().clone()
        } else {
            let mut line = Vec::new();
            let mut reader = BufReader::new(&mut spool);
            if read_record(&mut reader, &mut line)? == 0 || line.last() != Some(&b'\n') {
                return Ok(
                    json!({"sourcePath":source_path,"sourceId":source_id,"status":"deferred","reason":"session header not yet complete","added":0}),
                );
            }
            let value: Value = match serde_json::from_slice(&line) {
                Ok(v) => v,
                Err(_) => {
                    return Ok(
                        json!({"sourcePath":source_path,"sourceId":source_id,"status":if rewrite {"rewrite_pending"} else {"not_session"},"reason":"invalid session header","added":0}),
                    );
                }
            };
            let Some(header) = header_from(&value) else {
                return Ok(
                    json!({"sourcePath":source_path,"sourceId":source_id,"status":if rewrite {"rewrite_pending"} else {"not_session"},"reason":"first record is not a Pi session header","added":0}),
                );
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
            }
        };
        spool.seek(SeekFrom::Start(0))?;
        let mut line = Vec::new();
        {
            let mut reader = BufReader::new(&mut spool);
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
            spool.seek(SeekFrom::Start(0))?;
            let mut reader = BufReader::new(&mut spool);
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
        if stamp != Stamp::of(&canonical)? || stamp != Stamp::from_meta(&source.metadata()?) {
            return Ok(
                json!({"sourcePath":source_path,"sourceId":source_id,"status":"deferred","reason":"source changed during validation","added":0}),
            );
        }
        cp.stamp = stamp.clone();
        cp.pending = None;
        let invalid_replacement = || json!({"sourcePath":source_path,"sourceId":source_id,"status":"rewrite_pending","reason":"replacement snapshot is incomplete or malformed","added":0});
        if rewrite {
            // Pi rewrites a migrated file using truncate/write. Never erase the
            // existing archive on a partial, invalid, or newly observed snapshot.
            if !replacement_valid {
                return Ok(invalid_replacement());
            }
            let settled = matching_pending
                .is_some_and(|p| now_ms().saturating_sub(p.since_ms) >= REWRITE_SETTLE_MS);
            if !settled {
                let mut pending_cp = old.as_ref().unwrap().clone();
                let since = matching_pending.map_or_else(now_ms, |p| p.since_ms);
                pending_cp.pending = Some(PendingRewrite {
                    digest: cp.digest.clone(),
                    bytes: cp.offset,
                    since_ms: since,
                });
                if !allowed()? {
                    return Ok(excluded());
                }
                let writer = self.writer()?;
                writer.delete_term(Term::from_field_text(
                    self.fields.key,
                    &format!("source:{source_id}"),
                ));
                writer.add_document(pending_cp.document(self)?)?;
                self.finish_writer(writer)?;
                return Ok(
                    json!({"sourcePath":source_path,"sourceId":source_id,"status":"rewrite_pending","reason":"waiting for a second stable complete snapshot","retryAfterMs":REWRITE_SETTLE_MS,"added":0}),
                );
            }
        }
        let writer = self.writer()?;
        // Appends start at the committed offset; rewrites clear all old source documents.
        if rewrite {
            writer.delete_term(Term::from_field_text(self.fields.source_id, &source_id));
        } else {
            writer.delete_term(Term::from_field_text(
                self.fields.key,
                &format!("source:{source_id}"),
            ));
        }
        spool.seek(SeekFrom::Start(0))?;
        let mut reader = BufReader::new((&mut spool).take(cp.offset - start));
        let mut byte_offset = start;
        let base_entries = cp.entries;
        let mut diagnostics = Vec::new();
        let mut malformed = 0u64;
        while read_record(&mut reader, &mut line)? > 0 {
            let value = serde_json::from_slice::<Value>(&line)
                .ok()
                .filter(Value::is_object);
            let mut meta = entry_meta(&cp, value.as_ref(), cp.lines + 1, byte_offset, &line);
            if meta.malformed {
                if rewrite {
                    // Dropping the writer leaves the old archive committed.
                    return Ok(invalid_replacement());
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
        let added = cp.entries - base_entries;
        writer.add_document(cp.document(self)?)?;
        if !allowed()? {
            return Ok(excluded());
        }
        self.finish_writer(writer)?;
        Ok(
            json!({"sourcePath":source_path,"sourceId":source_id,"status":"indexed","added":added,"entries":cp.entries,"offset":cp.offset,"pendingBytes":stamp.len.saturating_sub(cp.offset),"rewritten":rewrite,"malformed":malformed,"diagnostics":diagnostics}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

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
