use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use std::collections::BTreeMap;
use tantivy::schema::{
    FAST, Field, INDEXED, IndexRecordOption, JsonObjectOptions, OwnedValue, STORED, STRING, Schema,
    TantivyDocument, TextFieldIndexing, TextOptions,
};

pub const SCHEMA_VERSION: u32 = 1;
pub const RAW_CHUNK_BYTES: usize = 65_536;
pub const TEXT_TOKENIZER: &str = "chronicles_code_v1";
pub const MAX_TOKEN_BYTES: usize = 256;

#[derive(Clone)]
pub struct Fields {
    pub kind: Field,
    pub key: Field,
    pub source_id: Field,
    pub source_path: Field,
    pub session_id: Field,
    pub entry_id: Field,
    pub cwd: Field,
    pub entry_type: Field,
    pub role: Field,
    pub tool: Field,
    pub provider: Field,
    pub model: Field,
    pub custom_type: Field,
    pub timestamp: Field,
    pub line: Field,
    pub text: Field,
    pub data: Field,
    pub raw: Field,
    pub metadata: Field,
    pub checkpoint: Field,
}

impl Fields {
    pub fn schema() -> (Schema, Self) {
        let mut b = Schema::builder();
        // Exact metadata fields are not tokenized; users can also query these names.
        let kind = b.add_text_field("record_kind", STRING);
        let key = b.add_text_field("record_key", STRING);
        let source_id = b.add_text_field("sourceId", STRING);
        let source_path = b.add_text_field("sourcePath", STRING);
        let session_id = b.add_text_field("sessionId", STRING);
        let entry_id = b.add_text_field("entryId", STRING);
        let cwd = b.add_text_field("cwd", STRING);
        let entry_type = b.add_text_field("type", STRING);
        let role = b.add_text_field("role", STRING);
        let tool = b.add_text_field("tool", STRING);
        let provider = b.add_text_field("provider", STRING);
        let model = b.add_text_field("model", STRING);
        let custom_type = b.add_text_field("customType", STRING);
        let timestamp = b.add_i64_field("timestampMs", INDEXED | FAST);
        let line = b.add_u64_field("line", INDEXED | FAST);
        let indexing = TextFieldIndexing::default()
            .set_tokenizer(TEXT_TOKENIZER)
            .set_index_option(IndexRecordOption::WithFreqsAndPositions);
        let text = b.add_text_field(
            "text",
            TextOptions::default()
                .set_indexing_options(indexing.clone())
                .set_stored(),
        );
        let data = b.add_json_field(
            "data",
            JsonObjectOptions::default()
                .set_indexing_options(indexing)
                // Numeric JSON ranges need fast columns. Keep each string as
                // one original value here: tokenizing again creates redundant
                // per-word column values; text queries use the postings above.
                .set_fast(None),
        );
        let raw = b.add_bytes_field("raw", STORED);
        let metadata = b.add_text_field("metadata_v1", STORED);
        let checkpoint = b.add_text_field("checkpoint_v1", STORED);
        (
            b.build(),
            Self {
                kind,
                key,
                source_id,
                source_path,
                session_id,
                entry_id,
                cwd,
                entry_type,
                role,
                tool,
                provider,
                model,
                custom_type,
                timestamp,
                line,
                text,
                data,
                raw,
                metadata,
                checkpoint,
            },
        )
    }

    pub fn exact(&self, name: &str) -> Option<Field> {
        match name {
            "sourceId" => Some(self.source_id),
            "sessionId" => Some(self.session_id),
            "cwd" => Some(self.cwd),
            "type" => Some(self.entry_type),
            "role" => Some(self.role),
            "tool" => Some(self.tool),
            "provider" => Some(self.provider),
            "model" => Some(self.model),
            "customType" => Some(self.custom_type),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryMetadata {
    pub source_id: String,
    pub source_path: String,
    pub session_id: String,
    pub entry_id: String,
    pub parent_id: Option<String>,
    #[serde(rename = "type")]
    pub entry_type: String,
    pub role: Option<String>,
    pub timestamp: Option<String>,
    pub timestamp_ms: Option<i64>,
    pub message_timestamp: Option<i64>,
    pub cwd: String,
    pub parent_session: Option<String>,
    /// Only stored on fork headers whose absolute parentSession resolved at ingestion.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_source_id: Option<String>,
    pub session_version: u64,
    pub line: u64,
    pub byte_offset: u64,
    pub byte_length: u64,
    pub raw_bytes: u64,
    pub raw_encoding: String,
    pub tools: Vec<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub custom_type: Option<String>,
    pub synthetic_id: bool,
    pub malformed: bool,
}

pub fn string_at(value: &JsonValue, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(JsonValue::as_str)
        .map(ToOwned::to_owned)
}

/// Strip opaque fields only from Pi content blocks, not lookalikes in arbitrary JSON.
/// The original, unsanitized bytes are stored separately and remain retrievable.
pub fn searchable_json(value: &JsonValue) -> JsonValue {
    let path: &[&str] = match value.get("type").and_then(JsonValue::as_str) {
        Some("message") => &["message", "content"],
        Some("custom_message") => &["content"],
        Some("context_edit") => &["replacement", "content"],
        Some("compaction") => &["systemMessage", "content"],
        _ => return value.clone(),
    };
    copy_to_content(value, path)
}

fn copy_to_content(value: &JsonValue, path: &[&str]) -> JsonValue {
    // Follow only the documented path, and skip opaque payloads before cloning.
    match (path, value) {
        ([key, rest @ ..], JsonValue::Object(map)) => JsonValue::Object(
            map.iter()
                .map(|(k, v)| {
                    let field = if k == key {
                        copy_to_content(v, rest)
                    } else {
                        v.clone()
                    };
                    (k.clone(), field)
                })
                .collect(),
        ),
        ([], JsonValue::Array(blocks)) => {
            JsonValue::Array(blocks.iter().map(searchable_content_block).collect())
        }
        _ => value.clone(),
    }
}

fn searchable_content_block(block: &JsonValue) -> JsonValue {
    let Some(map) = block.as_object() else {
        return block.clone();
    };
    let opaque_field = match map.get("type").and_then(JsonValue::as_str) {
        Some("image") => "data",
        Some("text") => "textSignature",
        Some("thinking") => "thinkingSignature",
        Some("toolCall") => "thoughtSignature",
        _ => return block.clone(),
    };
    JsonValue::Object(
        map.iter()
            .filter(|(key, _)| *key != opaque_field)
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect(),
    )
}

pub fn collect_text(value: &JsonValue, out: &mut String) {
    match value {
        JsonValue::Object(map) => {
            for (key, v) in map {
                out.push_str(key);
                out.push(' ');
                collect_text(v, out);
            }
        }
        JsonValue::Array(values) => {
            for v in values {
                collect_text(v, out);
            }
        }
        JsonValue::String(s) => {
            out.push_str(s);
            out.push('\n');
        }
        JsonValue::Number(n) => {
            out.push_str(&n.to_string());
            out.push(' ');
        }
        JsonValue::Bool(b) => {
            out.push_str(if *b { "true " } else { "false " });
        }
        JsonValue::Null => {}
    }
}

fn owned(value: JsonValue) -> OwnedValue {
    match value {
        JsonValue::Null => OwnedValue::Null,
        JsonValue::Bool(v) => OwnedValue::Bool(v),
        JsonValue::String(v) => OwnedValue::Str(v),
        JsonValue::Number(v) => {
            if let Some(n) = v.as_u64() {
                OwnedValue::U64(n)
            } else if let Some(n) = v.as_i64() {
                OwnedValue::I64(n)
            } else {
                OwnedValue::F64(v.as_f64().unwrap_or(0.0))
            }
        }
        JsonValue::Array(v) => OwnedValue::Array(v.into_iter().map(owned).collect()),
        JsonValue::Object(v) => {
            OwnedValue::Object(v.into_iter().map(|(k, v)| (k, owned(v))).collect())
        }
    }
}

pub fn entry_document(
    fields: &Fields,
    meta: &EntryMetadata,
    raw: &[u8],
    value: Option<&JsonValue>,
) -> anyhow::Result<TantivyDocument> {
    let mut doc = TantivyDocument::default();
    doc.add_text(fields.kind, "entry");
    doc.add_text(
        fields.key,
        format!("{}:{}", meta.source_id, meta.byte_offset),
    );
    doc.add_text(fields.source_id, &meta.source_id);
    doc.add_text(fields.source_path, &meta.source_path);
    doc.add_text(fields.session_id, &meta.session_id);
    doc.add_text(fields.entry_id, &meta.entry_id);
    doc.add_text(fields.cwd, &meta.cwd);
    doc.add_text(fields.entry_type, &meta.entry_type);
    if let Some(v) = &meta.role {
        doc.add_text(fields.role, v);
    }
    if let Some(v) = &meta.provider {
        doc.add_text(fields.provider, v);
    }
    if let Some(v) = &meta.model {
        doc.add_text(fields.model, v);
    }
    if let Some(v) = &meta.custom_type {
        doc.add_text(fields.custom_type, v);
    }
    for v in &meta.tools {
        doc.add_text(fields.tool, v);
    }
    if let Some(v) = meta.timestamp_ms {
        doc.add_i64(fields.timestamp, v);
    }
    doc.add_u64(fields.line, meta.line);
    doc.add_text(fields.metadata, serde_json::to_string(meta)?);
    let mut text = String::new();
    if let Some(value) = value {
        let sanitized = searchable_json(value);
        collect_text(&sanitized, &mut text);
        if let JsonValue::Object(map) = sanitized {
            let object: BTreeMap<String, OwnedValue> =
                map.into_iter().map(|(k, v)| (k, owned(v))).collect();
            doc.add_object(fields.data, object);
        }
    } else {
        text.push_str(&String::from_utf8_lossy(raw));
    }
    text.push('\n');
    text.push_str(&meta.source_path);
    doc.add_text(fields.text, text);
    Ok(doc)
}

pub fn raw_documents<'a>(
    fields: &'a Fields,
    meta: &'a EntryMetadata,
    raw: &'a [u8],
) -> impl Iterator<Item = TantivyDocument> + 'a {
    raw.chunks(RAW_CHUNK_BYTES)
        .enumerate()
        .map(|(chunk, bytes)| {
            let mut doc = TantivyDocument::default();
            doc.add_text(fields.kind, "raw");
            doc.add_text(fields.source_id, &meta.source_id);
            doc.add_text(
                fields.key,
                format!("raw:{}:{}:{}", meta.source_id, meta.byte_offset, chunk),
            );
            doc.add_bytes(fields.raw, bytes);
            doc
        })
}
