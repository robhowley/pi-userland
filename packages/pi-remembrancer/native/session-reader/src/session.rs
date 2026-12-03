//! Compact-tree projection, with validation order and accounting matching
//! readSession in evidence.ts. Only final object properties are projected.
use crate::{
    error::{self, Failure, Result},
    filesystem,
    js_string::{self, JsString},
    json::{Scanner, Span},
    request::Request,
};
use std::collections::HashMap;

#[derive(Debug)]
pub struct Message {
    role: JsString,
    content: JsString,
}
#[derive(Debug)]
pub struct Entry {
    id: JsString,
    parent_id: Option<JsString>,
    kind: JsString,
    timestamp: JsString,
    message: Option<Message>,
    target_id: Option<JsString>,
    replacement: Option<Option<JsString>>,
    depth: usize,
    has_child: bool,
}

#[derive(Debug)]
pub struct Tree {
    session_id: JsString,
    cwd: JsString,
    file: JsString,
    entries: Vec<Entry>,
    bytes: usize,
    text_bytes: usize,
    branch_entries: usize,
}

struct Builder<'a> {
    request: &'a Request,
    session_id: Option<JsString>,
    cwd: Option<JsString>,
    entries: Vec<Entry>,
    ids: HashMap<JsString, usize>,
    bytes: usize,
    text_bytes: usize,
}

fn fields(source: &str, span: Option<Span>, keys: &[&str]) -> Vec<Option<Span>> {
    match span {
        Some(span) => Scanner::within(source, span)
            .fields(keys)
            .expect("validated JSON span"),
        None => vec![None; keys.len()],
    }
}

fn string_span(source: &str, span: Option<Span>) -> Option<Span> {
    span.filter(|span| span.is_string(source))
}

fn bounded(source: &str, span: Span, max: usize) -> Result<JsString> {
    js_string::decode(span.text(source), max as f64).map_err(|_| error::metadata_limit())
}

fn text_equals(source: &str, span: Option<Span>, expected: &str) -> bool {
    string_span(source, span)
        .is_some_and(|s| js_string::token_equals_ascii(s.text(source), expected))
}

fn visible_text(source: &str, span: Option<Span>, max_bytes: f64) -> Result<JsString> {
    let Some(span) = span else {
        return Ok(JsString::default());
    };
    if span.is_string(source) {
        return js_string::decode(span.text(source), max_bytes).map_err(|_| error::retained_text());
    }
    if source.as_bytes()[span.start] != b'[' {
        return Ok(JsString::default());
    }
    let mut result = JsString::default();
    let mut bytes = 0;
    let mut count = 0;
    let mut failure = None;
    Scanner::within(source, span)
        .array_items(|block| {
            if failure.is_some() {
                return Ok(());
            }
            let parts = fields(source, Some(block), &["type", "text"]);
            if !text_equals(source, parts[0], "text") {
                return Ok(());
            }
            let Some(text) = string_span(source, parts[1]) else {
                return Ok(());
            };
            let separator = usize::from(count > 0);
            match js_string::decode(text.text(source), max_bytes - (bytes + separator) as f64) {
                Ok(text) => {
                    bytes += separator + text.byte_len();
                    if count > 0 {
                        result.0.push(u16::from(b'\n'));
                    }
                    result.append(&text);
                    count += 1;
                }
                Err(()) => failure = Some(error::retained_text()),
            }
            Ok(())
        })
        .expect("validated content array");
    failure.map_or(Ok(result), Err)
}

impl<'a> Builder<'a> {
    fn new(request: &'a Request) -> Self {
        Self {
            request,
            session_id: None,
            cwd: None,
            entries: Vec::new(),
            ids: HashMap::new(),
            bytes: 0,
            text_bytes: 0,
        }
    }

    fn invalid_header(&self) -> Failure {
        Failure::at(
            "invalid-identity",
            "Invalid session header in ",
            &self.request.file,
            "",
        )
    }

    fn consume(&mut self, raw: &[u8], line_number: usize) -> Result<()> {
        // Buffer.toString('utf8') replaces malformed UTF-8 before JSON.parse.
        // Valid records borrow the bytes and allocate no intermediate raw String.
        let line = String::from_utf8_lossy(raw);
        let source = if line_number == 1 && line.is_empty() {
            "{}"
        } else {
            &line
        };
        if line_number != 1
            && source.chars().all(|ch| {
                let value = u32::from(ch);
                value <= 0xffff && js_string::is_js_whitespace(value as u16)
            })
        {
            return Ok(());
        }
        if line_number == 1 {
            let parts = Scanner::new(source)
                .fields(&["type", "id", "cwd"])
                .map_err(|_| Failure::invalid("invalid-json", "Invalid session header JSON"))?;
            let Some(id) = string_span(source, parts[1]) else {
                return Err(self.invalid_header());
            };
            if !text_equals(source, parts[0], "session")
                || js_string::token_trim_is_empty(id.text(source))
            {
                return Err(self.invalid_header());
            }
            let id = bounded(source, id, 256)?;
            let cwd = string_span(source, parts[2])
                .map(|span| bounded(source, span, 16 * 1024))
                .transpose()?;
            self.bytes = 32 + id.byte_len() + cwd.as_ref().map_or(0, JsString::byte_len);
            if self.bytes as f64 > self.request.limits.source_bytes {
                return Err(error::retained_text());
            }
            self.session_id = Some(id);
            self.cwd = cwd;
            return Ok(());
        }
        let parts = Scanner::new(source)
            .fields(&[
                "id",
                "parentId",
                "type",
                "timestamp",
                "message",
                "targetId",
                "replacement",
            ])
            .map_err(|_| {
                Failure::at(
                    "invalid-json",
                    "Invalid JSON at ",
                    &self.request.file,
                    &format!(":{line_number}"),
                )
            })?;
        let invalid_tree = || {
            Failure::at(
                "invalid-tree",
                "Invalid session tree at ",
                &self.request.file,
                &format!(":{line_number}"),
            )
        };
        let Some(id_span) = string_span(source, parts[0]) else {
            return Err(invalid_tree());
        };
        let Some(kind_span) = string_span(source, parts[2]) else {
            return Err(invalid_tree());
        };
        if js_string::Units::new(id_span.text(source)).next().is_none() {
            return Err(invalid_tree());
        }
        // Oversized IDs cannot equal any previously accepted (bounded) ID. Keep
        // tree-error precedence for an invalid parent before metadata validation.
        let decoded_id = js_string::decode(id_span.text(source), 256.0);
        if decoded_id
            .as_ref()
            .is_ok_and(|id| self.ids.contains_key(id))
        {
            return Err(invalid_tree());
        }
        let (parent_id, parent_index) = match parts[1] {
            Some(span) if span.is_null(source) => (None, None),
            Some(span) if span.is_string(source) => {
                let parent =
                    js_string::decode(span.text(source), 256.0).map_err(|_| invalid_tree())?;
                let index = self.ids.get(&parent).copied().ok_or_else(invalid_tree)?;
                (Some(parent), Some(index))
            }
            _ => return Err(invalid_tree()),
        };
        if self.entries.len() as f64 >= self.request.limits.source_entries {
            return Err(Failure::invalid(
                "retained-limit",
                "Session entry limit exceeded",
            ));
        }
        let id = decoded_id.map_err(|_| error::metadata_limit())?;
        let kind = bounded(source, kind_span, 256)?;
        let timestamp = string_span(source, parts[3])
            .map(|span| bounded(source, span, 256))
            .transpose()?
            .unwrap_or_default();
        let mut entry = Entry {
            id,
            parent_id,
            kind,
            timestamp,
            message: None,
            target_id: None,
            replacement: None,
            depth: parent_index.map_or(1, |i| self.entries[i].depth + 1),
            has_child: false,
        };
        if entry.kind.equals_ascii("message") {
            let message = fields(source, parts[4], &["role", "content"]);
            if text_equals(source, message[0], "user")
                || text_equals(source, message[0], "assistant")
            {
                let role = bounded(source, message[0].expect("string role"), 256)?;
                let content = visible_text(
                    source,
                    message[1],
                    self.request.limits.source_text_bytes - self.text_bytes as f64,
                )?;
                self.text_bytes += content.byte_len();
                entry.message = Some(Message { role, content });
            }
        }
        if entry.kind.equals_ascii("context_edit") {
            entry.target_id = string_span(source, parts[5])
                .map(|span| bounded(source, span, 256))
                .transpose()?;
            entry.replacement = Some(match parts[6] {
                None => None,
                Some(span) if span.is_null(source) => None,
                Some(span) => {
                    let replacement = fields(source, Some(span), &["content"]);
                    let content = visible_text(
                        source,
                        replacement[0],
                        self.request.limits.source_text_bytes - self.text_bytes as f64,
                    )?;
                    self.text_bytes += content.byte_len();
                    Some(content)
                }
            });
        }
        let mut bytes = 64
            + entry.id.byte_len()
            + entry.parent_id.as_ref().map_or(0, JsString::byte_len)
            + entry.kind.byte_len()
            + entry.timestamp.byte_len();
        if let Some(message) = &entry.message {
            bytes += 64 + message.role.byte_len() + message.content.byte_len();
        }
        if let Some(target) = &entry.target_id {
            if !target.is_empty() {
                bytes += 64 + target.byte_len();
            }
        }
        if let Some(Some(content)) = &entry.replacement {
            bytes += 64 + content.byte_len();
        }
        self.bytes += bytes;
        if self.bytes as f64 > self.request.limits.source_bytes {
            return Err(error::retained_text());
        }
        if let Some(index) = parent_index {
            self.entries[index].has_child = true;
        }
        self.ids.insert(entry.id.clone(), self.entries.len());
        self.entries.push(entry);
        Ok(())
    }

    fn finish(self) -> Result<Tree> {
        let Some(session_id) = self.session_id else {
            return Err(self.invalid_header());
        };
        let tips = self.entries.iter().filter(|entry| !entry.has_child).count();
        let branch_entries: usize = self
            .entries
            .iter()
            .filter(|entry| !entry.has_child)
            .map(|entry| entry.depth)
            .sum();
        if tips as f64 > self.request.limits.source_branches
            || (branch_entries as f64) * 3.0 > self.request.limits.source_branch_entries
        {
            return Err(Failure::invalid(
                "retained-limit",
                "Session branch/evidence limit exceeded",
            ));
        }
        let cwd = self
            .cwd
            .filter(|cwd| !cwd.trim_is_empty())
            .unwrap_or_else(|| JsString::ascii("(unknown)"));
        Ok(Tree {
            session_id,
            cwd,
            file: self.request.resolved_file.clone(),
            entries: self.entries,
            bytes: self.bytes,
            text_bytes: self.text_bytes,
            branch_entries,
        })
    }
}

pub fn read(request: &Request) -> Result<Tree> {
    let mut builder = Builder::new(request);
    filesystem::read_records(
        &request.file,
        request.prefix.as_ref(),
        request.limits.record_bytes,
        |line, number| builder.consume(line, number),
    )?;
    builder.finish()
}

impl Tree {
    pub fn write_json(&self, out: &mut String) {
        out.push_str("{\"ok\":true,\"tree\":{\"sessionId\":");
        self.session_id.write_json(out);
        out.push_str(",\"cwd\":");
        self.cwd.write_json(out);
        out.push_str(",\"entries\":[");
        for (index, entry) in self.entries.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            out.push('[');
            entry.id.write_json(out);
            out.push(',');
            entry.write_json(out);
            out.push(']');
        }
        out.push_str("],\"tips\":[");
        let mut first = true;
        for entry in self.entries.iter().filter(|entry| !entry.has_child) {
            if !first {
                out.push(',');
            }
            first = false;
            out.push_str("{\"file\":");
            self.file.write_json(out);
            out.push_str(",\"sessionId\":");
            self.session_id.write_json(out);
            out.push_str(",\"entryId\":");
            entry.id.write_json(out);
            out.push('}');
        }
        out.push_str(&format!(
            "],\"bytes\":{},\"textBytes\":{},\"branchEntries\":{}}}}}",
            self.bytes, self.text_bytes, self.branch_entries
        ));
    }
}

impl Entry {
    fn write_json(&self, out: &mut String) {
        out.push_str("{\"id\":");
        self.id.write_json(out);
        out.push_str(",\"parentId\":");
        match &self.parent_id {
            Some(id) => id.write_json(out),
            None => out.push_str("null"),
        }
        out.push_str(",\"type\":");
        self.kind.write_json(out);
        out.push_str(",\"timestamp\":");
        self.timestamp.write_json(out);
        if let Some(message) = &self.message {
            out.push_str(",\"message\":{\"role\":");
            message.role.write_json(out);
            out.push_str(",\"content\":");
            message.content.write_json(out);
            out.push('}');
        }
        if let Some(target) = &self.target_id {
            out.push_str(",\"targetId\":");
            target.write_json(out);
        }
        if let Some(replacement) = &self.replacement {
            out.push_str(",\"replacement\":");
            match replacement {
                None => out.push_str("null"),
                Some(content) => {
                    out.push_str("{\"content\":");
                    content.write_json(out);
                    out.push('}');
                }
            }
        }
        out.push('}');
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::request::Limits;
    fn request() -> Request {
        Request {
            file: JsString::ascii("relative.jsonl"),
            resolved_file: JsString::ascii("/relative.jsonl"),
            prefix: None,
            limits: Limits {
                record_bytes: 32.0 * 1024.0 * 1024.0,
                source_entries: 20_000.0,
                source_bytes: 8.0 * 1024.0 * 1024.0,
                source_text_bytes: 4.0 * 1024.0 * 1024.0,
                source_branches: 512.0,
                source_branch_entries: 100_000.0,
            },
        }
    }

    #[test]
    fn duplicate_final_values_win_before_limits_and_projection() {
        let request = request();
        let mut builder = Builder::new(&request);
        builder
            .consume(br#"{"type":"session","id":"s"}"#, 1)
            .unwrap();
        let row = format!(
            r#"{{"id":"{}","id":"ok","type":"message","parentId":null,"message":{{"role":"user","content":"{}","role":"toolResult"}}}}"#,
            "x".repeat(1000),
            "y".repeat(5 * 1024 * 1024)
        );
        builder.consume(row.as_bytes(), 2).unwrap();
        let tree = builder.finish().unwrap();
        assert_eq!(tree.text_bytes, 0);
        assert!(tree.entries[0].message.is_none());
    }

    #[test]
    fn invalid_parent_has_precedence_over_oversized_metadata() {
        let request = request();
        let mut builder = Builder::new(&request);
        builder
            .consume(br#"{"type":"session","id":"s"}"#, 1)
            .unwrap();
        let row = format!(
            r#"{{"id":"{}","type":"message","parentId":"missing"}}"#,
            "x".repeat(300)
        );
        assert_eq!(
            builder.consume(row.as_bytes(), 2).unwrap_err().category,
            Some("invalid-tree")
        );
    }

    #[test]
    fn context_edits_null_and_nonobject_replacements() {
        let request = request();
        let mut builder = Builder::new(&request);
        for (i, line) in [
            r#"{"type":"session","id":"s"}"#,
            r#"{"id":"a","type":"context_edit","parentId":null,"targetId":"","replacement":false}"#,
            r#"{"id":"b","type":"context_edit","parentId":"a","replacement":null}"#,
        ]
        .iter()
        .enumerate()
        {
            builder.consume(line.as_bytes(), i + 1).unwrap();
        }
        let tree = builder.finish().unwrap();
        assert_eq!(tree.entries[0].replacement, Some(Some(JsString::default())));
        assert_eq!(tree.entries[1].replacement, Some(None));
    }

    #[test]
    fn empty_text_array_matches_js_negative_budget_semantics() {
        assert!(visible_text("\"\"", Some(Span { start: 0, end: 2 }), -1.0).is_err());
        assert_eq!(
            visible_text("[]", Some(Span { start: 0, end: 2 }), -1.0).unwrap(),
            JsString::default()
        );
    }

    #[test]
    fn malformed_utf8_is_replaced_before_parsing() {
        let request = request();
        let mut builder = Builder::new(&request);
        builder
            .consume(b"{\"type\":\"session\",\"id\":\"s\xff\"}", 1)
            .unwrap();
        let tree = builder.finish().unwrap();
        assert_eq!(tree.session_id, JsString::ascii("s\u{fffd}"));
    }
}
