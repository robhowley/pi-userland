use crate::{
    Chronicles, DOCSTORE_CACHE_BLOCKS_PER_SEGMENT, TANTIVY_VERSION, optional_u64, required_string,
    schema::{EntryMetadata, RAW_CHUNK_BYTES, SCHEMA_VERSION},
};
use anyhow::{Context, Result, bail};
use base64::Engine;
use serde_json::{Value, json};
use std::{collections::HashSet, ops::Bound, path::Path, time::Instant};
use tantivy::{
    DocAddress, DocId, Order, Score, Searcher, SegmentOrdinal, SegmentReader, TantivyError, Term,
    collector::{Collector, Count, SegmentCollector, TopDocs},
    columnar::Column,
    directory::Directory,
    error::DataCorruption,
    query::{AllQuery, BooleanQuery, Occur, Query, QueryParser, RangeQuery, TermQuery},
    schema::{
        Field, IndexRecordOption, OwnedValue, TantivyDocument, Value as TantivyValue,
        document::{DeserializeError, DocumentDeserialize, DocumentDeserializer},
    },
    snippet::SnippetGenerator,
};

#[cfg(test)]
mod tests;

const MAX_CHILD_CANDIDATES: usize = 4096;
const MAX_ROOT_SCAN_ENTRIES: usize = 1050;

fn exact(field: Field, value: &str) -> Box<dyn Query> {
    Box::new(TermQuery::new(
        Term::from_field_text(field, value),
        IndexRecordOption::Basic,
    ))
}

fn metadata(value: Option<&str>) -> Result<EntryMetadata> {
    serde_json::from_str(value.context("corrupt stored entry metadata")?)
        .context("corrupt stored entry metadata")
}

struct FirstStoredValue(Option<(Field, OwnedValue)>);

impl DocumentDeserialize for FirstStoredValue {
    fn deserialize<'de, D: DocumentDeserializer<'de>>(
        mut doc: D,
    ) -> Result<Self, DeserializeError> {
        Ok(Self(doc.next_field()?))
    }
}

fn stored_metadata(
    searcher: &Searcher,
    address: DocAddress,
    field: Field,
) -> tantivy::Result<Option<String>> {
    // Chronicles writes metadata before the potentially large stored text.
    // Accept any other field order through the usual full lookup.
    let FirstStoredValue(first) = searcher.doc(address)?;
    if let Some((first_field, OwnedValue::Str(value))) = first
        && first_field == field
    {
        return Ok(Some(value));
    }
    let doc = searcher.doc::<TantivyDocument>(address)?;
    Ok(doc
        .get_first(field)
        .and_then(|v| v.as_str())
        .map(str::to_owned))
}

type Timestamp = (i64, u32);

fn parse_timestamp(value: &str) -> Result<Timestamp, chrono::ParseError> {
    let date = chrono::DateTime::parse_from_rfc3339(value)?;
    // Keep the indexed POSIX millisecond projection, including for leap seconds.
    Ok((
        date.timestamp_millis(),
        date.timestamp_subsec_nanos() % 1_000_000,
    ))
}

#[derive(Clone)]
struct FractionalDates {
    searcher: Searcher,
    metadata_field: Field,
    after: Option<Timestamp>,
    before: Option<Timestamp>,
}

// Pass only exact date matches to both TopDocs and Count.
struct DateCollector<C> {
    inner: C,
    dates: FractionalDates,
}

struct DateSegmentCollector<C> {
    inner: C,
    dates: FractionalDates,
    segment: SegmentOrdinal,
    timestamps: Option<Column<i64>>,
    error: Option<TantivyError>,
}

impl<C: Collector> Collector for DateCollector<C> {
    type Fruit = C::Fruit;
    type Child = DateSegmentCollector<C::Child>;

    fn check_schema(&self, schema: &tantivy::schema::Schema) -> tantivy::Result<()> {
        self.inner.check_schema(schema)
    }

    fn for_segment(
        &self,
        segment: SegmentOrdinal,
        reader: &SegmentReader,
    ) -> tantivy::Result<Self::Child> {
        Ok(DateSegmentCollector {
            inner: self.inner.for_segment(segment, reader)?,
            dates: self.dates.clone(),
            segment,
            timestamps: reader.fast_fields().column_opt("timestampMs")?,
            error: None,
        })
    }

    fn requires_scoring(&self) -> bool {
        self.inner.requires_scoring()
    }

    fn merge_fruits(
        &self,
        fruits: Vec<<Self::Child as SegmentCollector>::Fruit>,
    ) -> tantivy::Result<Self::Fruit> {
        self.inner
            .merge_fruits(fruits.into_iter().collect::<tantivy::Result<_>>()?)
    }
}

impl<C> DateSegmentCollector<C> {
    fn accepts(&self, doc: DocId) -> tantivy::Result<bool> {
        let millis = self
            .timestamps
            .as_ref()
            .and_then(|column| column.first(doc))
            .ok_or_else(|| DataCorruption::comment_only("date match missing timestampMs"))?;
        let after = self.dates.after.filter(|&(bound, _)| bound == millis);
        let before = self.dates.before.filter(|&(bound, _)| bound == millis);
        if after.is_none() && before.is_none() {
            return Ok(true);
        }

        let address = DocAddress::new(self.segment, doc);
        let stored = stored_metadata(&self.dates.searcher, address, self.dates.metadata_field)?;
        let entry = metadata(stored.as_deref())
            .map_err(|error| DataCorruption::comment_only(format!("{error:#}")))?;
        let date = entry
            .timestamp
            .as_deref()
            .and_then(|value| parse_timestamp(value).ok())
            .or_else(|| entry.timestamp_ms.map(|millis| (millis, 0)))
            .filter(|date| date.0 == millis)
            .ok_or_else(|| {
                DataCorruption::comment_only("stored entry timestamp disagrees with timestampMs")
            })?;
        Ok(after.is_none_or(|bound| date >= bound) && before.is_none_or(|bound| date < bound))
    }
}

impl<C: SegmentCollector> SegmentCollector for DateSegmentCollector<C> {
    type Fruit = tantivy::Result<C::Fruit>;

    fn collect(&mut self, doc: DocId, score: Score) {
        if self.error.is_none() {
            match self.accepts(doc) {
                Ok(true) => self.inner.collect(doc, score),
                Ok(false) => (),
                Err(error) => self.error = Some(error),
            }
        }
    }

    fn harvest(self) -> Self::Fruit {
        self.error.map_or_else(|| Ok(self.inner.harvest()), Err)
    }
}

impl Chronicles {
    fn query_searcher(&mut self) -> Result<Searcher> {
        // Compare the entire atomically published metadata, including changes
        // from segment merges. The snapshot must precede the reload: a racing
        // commit may cause one extra reload, but cannot be missed.
        let meta = self.index.directory().atomic_read(Path::new("meta.json"))?;
        if meta != self.reader_meta {
            self.reader.reload()?;
            self.reader_meta = meta;
        }
        Ok(self.reader.searcher())
    }

    fn entry_query(&self, source: &str, entry: &str) -> BooleanQuery {
        BooleanQuery::intersection(vec![
            exact(self.fields.kind, "entry"),
            exact(self.fields.source_id, source),
            exact(self.fields.entry_id, entry),
        ])
    }

    fn find_entry(
        &self,
        searcher: &Searcher,
        source_id: &str,
        entry_id: &str,
    ) -> Result<Option<DocAddress>> {
        let matches = searcher.search(
            &self.entry_query(source_id, entry_id),
            &TopDocs::with_limit(1).order_by_fast_field::<u64>("line", Order::Asc),
        )?;
        Ok(matches.first().map(|(_, address)| *address))
    }

    fn source_entries(&self, source_id: &str) -> BooleanQuery {
        BooleanQuery::intersection(vec![
            exact(self.fields.kind, "entry"),
            exact(self.fields.source_id, source_id),
        ])
    }

    fn after_line(&self, line: u64) -> RangeQuery {
        RangeQuery::new(
            Bound::Excluded(Term::from_field_u64(self.fields.line, line)),
            Bound::Unbounded,
        )
    }

    fn entry_metadata(&self, searcher: &Searcher, address: DocAddress) -> Result<EntryMetadata> {
        metadata(stored_metadata(searcher, address, self.fields.metadata)?.as_deref())
    }

    fn read_children(
        &self,
        searcher: &Searcher,
        source_id: &str,
        parent_id: &str,
        limit: usize,
    ) -> Result<Value> {
        let parents = searcher.search(
            &self.entry_query(source_id, parent_id),
            &TopDocs::with_limit(2).order_by_fast_field::<u64>("line", Order::Asc),
        )?;
        let &(_, address) = parents
            .first()
            .context("NOT_FOUND: archive parent entry not found")?;
        let parent = self.entry_metadata(searcher, address)?;
        let source_entries = self.source_entries(source_id);
        // String equality uses the original fast-column value, not postings.
        let mut term = Term::from_field_json_path(self.fields.data, "parentId", false);
        term.append_type_and_str(parent_id);
        let mut links: Vec<Box<dyn Query>> = vec![Box::new(RangeQuery::new(
            Bound::Included(term.clone()),
            Bound::Included(term),
        ))];
        if parent.session_version < 2 {
            let following = TermQuery::new(
                Term::from_field_u64(self.fields.line, parent.line + 1),
                IndexRecordOption::Basic,
            );
            let embedded_session = BooleanQuery::intersection(vec![
                Box::new(source_entries.clone()),
                Box::new(following.clone()),
                exact(self.fields.entry_type, "session"),
            ]);
            // A repeated ID or a session row that did not advance the last ID
            // can leave implicit children beyond the physical neighbor.
            if parents.len() > 1 || searcher.search(&embedded_session, &Count)? > 0 {
                links.push(Box::new(self.after_line(parent.line)));
            } else {
                links.push(Box::new(following));
            }
        }
        // Take a single ordered prefix across both link types. A later exact
        // hit cannot precede unseen candidates from the legacy fallback.
        let query = BooleanQuery::intersection(vec![
            Box::new(source_entries),
            Box::new(BooleanQuery::union(links)),
        ]);
        let candidates = searcher.search(
            &query,
            &TopDocs::with_limit(MAX_CHILD_CANDIDATES + 1)
                .order_by_fast_field::<u64>("line", Order::Asc),
        )?;
        let mut children = Vec::new();
        for &(_, address) in candidates.iter().take(MAX_CHILD_CANDIDATES) {
            let child = self.entry_metadata(searcher, address)?;
            // Arrays can match the string column; only stored links count.
            if child.parent_id.as_deref() == Some(parent_id) {
                if children.len() == limit {
                    return Ok(json!({"children": children, "childrenTruncated": true}));
                }
                children.push(child);
            }
        }
        Ok(
            json!({"children": children, "childrenTruncated": candidates.len() > MAX_CHILD_CANDIDATES}),
        )
    }

    fn read_roots(&self, searcher: &Searcher, source_id: &str, limit: usize) -> Result<Value> {
        let query = BooleanQuery::intersection(vec![
            Box::new(self.source_entries(source_id)),
            Box::new(self.after_line(1)),
        ]);
        let candidates = searcher.search(
            &query,
            &TopDocs::with_limit(MAX_ROOT_SCAN_ENTRIES + 1)
                .order_by_fast_field::<u64>("line", Order::Asc),
        )?;
        let mut children = Vec::new();
        for &(_, address) in candidates.iter().take(MAX_ROOT_SCAN_ENTRIES) {
            let entry = self.entry_metadata(searcher, address)?;
            if entry.entry_id != "@header"
                && matches!(entry.parent_id.as_deref(), None | Some("@header"))
            {
                if children.len() == limit {
                    return Ok(json!({"children": children, "childrenTruncated": true}));
                }
                children.push(entry);
            }
        }
        Ok(
            json!({"children": children, "childrenTruncated": candidates.len() > MAX_ROOT_SCAN_ENTRIES}),
        )
    }

    pub fn search(&mut self, request: &Value) -> Result<Value> {
        let started = Instant::now();
        let query_text = required_string(request, "query")?;
        if query_text.len() > 8192 {
            bail!("INVALID_ARGUMENT: query exceeds 8192 bytes");
        }
        let limit = optional_u64(request, "limit", 10, 50)? as usize;
        if limit == 0 {
            bail!("INVALID_ARGUMENT: limit must be at least 1");
        }
        let offset = optional_u64(request, "offset", 0, 1000)? as usize;
        let searcher = self.query_searcher()?;
        let text_query: Box<dyn Query> = if query_text.trim().is_empty() {
            Box::new(AllQuery)
        } else {
            let mut parser = QueryParser::for_index(&self.index, vec![self.fields.text]);
            parser.set_conjunction_by_default();
            parser.parse_query(query_text).map_err(|error|anyhow::anyhow!("INVALID_QUERY: {error}; quote literal punctuation or use documented Tantivy query syntax"))?
        };
        let mut clauses: Vec<(Occur, Box<dyn Query>)> = vec![
            (Occur::Must, exact(self.fields.kind, "entry")),
            (Occur::Must, text_query),
        ];
        let mut after = None;
        let mut before = None;
        if let Some(filters) = request.get("filters") {
            let filters = filters
                .as_object()
                .context("INVALID_ARGUMENT: filters must be an object")?;
            for (key, value) in filters {
                let value = value
                    .as_str()
                    .with_context(|| format!("INVALID_ARGUMENT: filter {key} must be a string"))?;
                if let Some(field) = self.fields.exact(key) {
                    clauses.push((Occur::Must, exact(field, value)));
                } else if key == "after" || key == "before" {
                    let date = parse_timestamp(value).with_context(|| {
                        format!("INVALID_ARGUMENT: filter {key} must be an ISO 8601 timestamp including timezone")
                    })?;
                    if key == "after" {
                        after = Some(date);
                    } else {
                        before = Some(date);
                    }
                } else {
                    bail!("INVALID_ARGUMENT: unknown filter {key:?}");
                }
            }
        }
        if after.zip(before).is_some_and(|(a, b)| a >= b) {
            bail!("INVALID_ARGUMENT: after must be earlier than before");
        }
        if after.is_some() || before.is_some() {
            clauses.push((
                Occur::Must,
                Box::new(RangeQuery::new(
                    after.map_or(Bound::Unbounded, |(millis, _)| {
                        Bound::Included(Term::from_field_i64(self.fields.timestamp, millis))
                    }),
                    before.map_or(Bound::Unbounded, |(millis, nanos)| {
                        let term = Term::from_field_i64(self.fields.timestamp, millis);
                        if nanos == 0 {
                            Bound::Excluded(term)
                        } else {
                            Bound::Included(term)
                        }
                    }),
                )),
            ));
        }
        let query = BooleanQuery::new(clauses);
        let collector = (
            TopDocs::with_limit(limit)
                .and_offset(offset)
                .order_by_score(),
            Count,
        );
        let after = after.filter(|&(_, nanos)| nanos != 0);
        let before = before.filter(|&(_, nanos)| nanos != 0);
        let (matches, total) = if after.is_some() || before.is_some() {
            searcher.search(
                &query,
                &DateCollector {
                    inner: collector,
                    dates: FractionalDates {
                        searcher: searcher.clone(),
                        metadata_field: self.fields.metadata,
                        after,
                        before,
                    },
                },
            )?
        } else {
            searcher.search(&query, &collector)?
        };
        let mut has_text_terms = false;
        query.query_terms(&mut |term, _| has_text_terms |= term.field() == self.fields.text);
        let snippets = if has_text_terms {
            let mut generator = SnippetGenerator::create(&searcher, &query, self.fields.text)?;
            generator.set_max_num_chars(360);
            Some(generator)
        } else {
            None
        };
        let mut hits = Vec::with_capacity(matches.len());
        for (score, address) in matches {
            let doc = searcher.doc::<TantivyDocument>(address)?;
            let value = doc.get_first(self.fields.metadata).and_then(|v| v.as_str());
            let mut hit = serde_json::to_value(metadata(value)?)?;
            let text = doc
                .get_first(self.fields.text)
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let snippet = snippets.as_ref().map(|generator| generator.snippet(text));
            let fragment = snippet.as_ref().map_or("", |snippet| snippet.fragment());
            let preview: String = if fragment.is_empty() {
                text.chars().take(360).collect()
            } else {
                fragment.chars().take(360).collect()
            };
            hit["snippet"] = Value::String(preview);
            hit["score"] = json!(score);
            hits.push(hit);
        }
        Ok(
            json!({"hits":hits,"total":total,"limit":limit,"offset":offset,"tookMs":started.elapsed().as_secs_f64()*1000.0}),
        )
    }

    pub fn read(&mut self, request: &Value) -> Result<Value> {
        let source_id = required_string(request, "sourceId")?;
        let selector = &request["entryId"];
        if let Some(fields) = selector.as_object() {
            let limit = optional_u64(selector, "limit", 10, 50)? as usize;
            if limit == 0 {
                bail!("INVALID_ARGUMENT: children limit must be at least 1");
            }
            let roots = selector.get("roots").and_then(Value::as_bool) == Some(true);
            let mode = if roots { "roots" } else { "childrenOf" };
            if fields.keys().any(|key| key != mode && key != "limit")
                || ["ancestors", "rawOffset", "rawLimit"]
                    .iter()
                    .any(|key| request.get(key).is_some())
            {
                bail!(
                    "INVALID_ARGUMENT: expected a roots or childrenOf selector and optional limit, without raw or ancestors options"
                );
            }
            let parent_id = if roots {
                None
            } else {
                Some(required_string(selector, "childrenOf")?)
            };
            let searcher = self.query_searcher()?;
            return match parent_id {
                Some(id) => self.read_children(&searcher, source_id, id, limit),
                None => self.read_roots(&searcher, source_id, limit),
            };
        }
        let entry_id = required_string(request, "entryId")?;
        let ancestor_limit = optional_u64(request, "ancestors", 0, 50)? as usize;
        let raw_offset = optional_u64(request, "rawOffset", 0, u64::MAX)? as usize;
        let raw_limit = optional_u64(request, "rawLimit", 16384, 65536)? as usize;
        if raw_limit == 0 {
            bail!("INVALID_ARGUMENT: rawLimit must be at least 1");
        }
        let searcher = self.query_searcher()?;
        let address = self
            .find_entry(&searcher, source_id, entry_id)?
            .context("NOT_FOUND: archive entry not found")?;
        let entry = self.entry_metadata(&searcher, address)?;
        let total_raw = entry.raw_bytes as usize;
        if raw_offset > total_raw {
            bail!("INVALID_ARGUMENT: rawOffset exceeds totalRawBytes");
        }
        let intended_end = raw_offset.saturating_add(raw_limit).min(total_raw);
        let range_end = intended_end.saturating_add(3).min(total_raw);
        let raw = self.raw_range(&searcher, &entry, raw_offset, range_end)?;
        let mut page_bytes = intended_end - raw_offset;
        let encoding = entry.raw_encoding.as_str();
        let raw_page = if encoding == "utf8" {
            if raw.first().is_some_and(|b| b & 0xc0 == 0x80) {
                bail!(
                    "INVALID_ARGUMENT: rawOffset is not a UTF-8 character boundary; use nextRawOffset from the previous page"
                );
            }
            while page_bytes > 0 && raw.get(page_bytes).is_some_and(|b| b & 0xc0 == 0x80) {
                page_bytes -= 1;
            }
            if page_bytes == 0 && !raw.is_empty() {
                page_bytes = 1;
                while raw.get(page_bytes).is_some_and(|b| b & 0xc0 == 0x80) {
                    page_bytes += 1;
                }
            }
            std::str::from_utf8(&raw[..page_bytes])
                .context("corrupt raw UTF-8 chunk")?
                .to_string()
        } else {
            base64::engine::general_purpose::STANDARD.encode(&raw[..page_bytes])
        };
        let end = raw_offset + page_bytes;
        let mut ancestors = Vec::new();
        let mut seen = HashSet::new();
        seen.insert(entry.entry_id.clone());
        let mut parent = entry.parent_id.clone();
        let mut ancestor_error = None;
        while ancestors.len() < ancestor_limit {
            let Some(id) = parent.clone() else {
                break;
            };
            if !seen.insert(id.clone()) {
                ancestor_error = Some("cycle in recorded parent links");
                break;
            }
            let Some(address) = self.find_entry(&searcher, source_id, &id)? else {
                ancestor_error = Some("parent entry is missing from this source");
                break;
            };
            let meta = self.entry_metadata(&searcher, address)?;
            parent = meta.parent_id.clone();
            ancestors.push(meta);
        }
        ancestors.reverse();
        let mut result = json!({"entry":entry,"raw":raw_page,"rawEncoding":encoding,"rawOffset":raw_offset,"totalRawBytes":total_raw,
            "ancestors":ancestors,"ancestorOrder":"root-to-parent","ancestorsTruncated":parent.is_some() && ancestor_limit>0});
        if end < total_raw {
            result["nextRawOffset"] = json!(end);
        }
        if let Some(error) = ancestor_error {
            result["ancestorWarning"] = json!(error);
        }
        Ok(result)
    }

    fn raw_range(
        &self,
        searcher: &Searcher,
        entry: &EntryMetadata,
        start: usize,
        end: usize,
    ) -> Result<Vec<u8>> {
        let mut output = Vec::with_capacity(end.saturating_sub(start));
        if start == end {
            return Ok(output);
        }
        let first = start / RAW_CHUNK_BYTES;
        let last = (end - 1) / RAW_CHUNK_BYTES;
        for chunk in first..=last {
            let key = format!("raw:{}:{}:{}", entry.source_id, entry.byte_offset, chunk);
            let matches = searcher.search(
                &*exact(self.fields.key, &key),
                &TopDocs::with_limit(1).order_by_score(),
            )?;
            let address = matches
                .first()
                .context("corrupt archive: raw chunk missing")?
                .1;
            let doc = searcher.doc::<TantivyDocument>(address)?;
            let raw = doc
                .get_first(self.fields.raw)
                .and_then(|v| v.as_bytes())
                .context("corrupt archive: raw bytes missing")?;
            let chunk_start = chunk * RAW_CHUNK_BYTES;
            let lo = start.saturating_sub(chunk_start);
            let hi = end.saturating_sub(chunk_start).min(raw.len());
            if lo > hi {
                bail!("corrupt archive: raw chunk length mismatch");
            }
            output.extend_from_slice(&raw[lo..hi]);
        }
        if output.len() != end - start {
            bail!("corrupt archive: incomplete raw byte range");
        }
        Ok(output)
    }

    pub fn status(&mut self) -> Result<Value> {
        let searcher = self.query_searcher()?;
        let entry_count = searcher.search(&*exact(self.fields.kind, "entry"), &Count)?;
        let source_count = searcher.search(&*exact(self.fields.kind, "source"), &Count)?;
        let size_bytes: u64 = walkdir::WalkDir::new(&self.dir)
            .follow_links(false)
            .into_iter()
            .filter_entry(|entry| {
                !(entry.depth() == 1 && entry.file_type().is_dir() && entry.file_name() == "okf")
            })
            .filter_map(|v| v.ok())
            .filter(|v| v.file_type().is_file())
            .filter_map(|v| v.metadata().ok())
            .map(|v| v.len())
            .sum();
        Ok(
            json!({"schemaVersion":SCHEMA_VERSION,"tantivyVersion":TANTIVY_VERSION,"indexDir":self.dir.to_string_lossy(),
            "entryCount":entry_count,"sourceCount":source_count,"sizeBytes":size_bytes,"pid":std::process::id(),
            "reader":"mmap","writer":"transaction-scoped","docstoreCacheBlocksPerSegment":DOCSTORE_CACHE_BLOCKS_PER_SEGMENT,"segments":searcher.segment_readers().len(),"opstamp":self.index.load_metas()?.opstamp}),
        )
    }
}
