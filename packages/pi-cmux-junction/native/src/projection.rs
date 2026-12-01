//! Exact J2 sidebar projection (the JavaScript API historically calls it J1).
use crate::presentation_protocol::{exact_fields, normalize_view, MAX_HREF_BYTES};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub const MAX_BYTES: usize = 262_144;
const LIMITS: [usize; 7] = [16, 64, 512, 4096, 4689, 43378, MAX_BYTES];

pub fn sha256(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}

pub fn lowercase_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn metrics(values: [usize; 7]) -> Value {
    let values: Vec<usize> = values
        .into_iter()
        .zip(LIMITS)
        .map(|(v, m)| v.min(m + 1))
        .collect();
    json!({"sourceCount":values[0], "blockCount":values[1], "itemCount":values[2], "rowCount":values[3], "recordCount":values[4], "fieldCount":values[5], "byteCount":values[6]})
}

fn reject(
    code: &str,
    path: &str,
    limit: &str,
    max: usize,
    actual: usize,
    measured: Value,
) -> Value {
    json!({"kind":"reject", "code":code, "path":path, "limit":limit, "maximum":max, "saturatedActual":actual.min(max + 1), "metrics":measured})
}

fn cap(limit: &str, max: usize, actual: usize, measured: Value) -> Value {
    reject("capacity", "$", limit, max, actual, measured)
}

fn field(value: Option<&Value>) -> String {
    match value {
        None => "\u{1d}".into(),
        Some(Value::String(s)) => s.clone(),
        Some(v) => v.to_string(),
    }
}

fn href(v: Option<&Value>) -> String {
    let Some(s) = v.and_then(Value::as_str) else {
        return "\u{1d}".into();
    };
    let normalized = url::Url::parse(s)
        .map(|u| u.to_string())
        .unwrap_or_else(|_| s.into());
    if normalized.len() <= MAX_HREF_BYTES {
        normalized
    } else {
        s.into()
    }
}

pub fn project(input: &Value) -> Value {
    let empty = metrics([0; 7]);
    let Some(input) = input.as_array() else {
        return reject("invalid-input", "$", "input", 0, 1, empty);
    };
    if input.len() > 64 {
        return cap(
            "blocks",
            64,
            input.len(),
            metrics([0, input.len(), 0, 0, 0, 0, 0]),
        );
    }
    if input.is_empty() {
        return json!({"kind":"clear", "metrics":empty});
    }
    let mut blocks = Vec::with_capacity(input.len());
    let mut sources = BTreeSet::new();
    let (mut items, mut rows) = (0, 0);
    for (index, block) in input.iter().enumerate() {
        let path = format!("blocks[{index}]");
        if !exact_fields(block, &["sourceId", "producer", "items"]) {
            return reject("invalid-input", &path, "input", 0, 1, empty);
        }
        let Some(source) = block["sourceId"].as_str().filter(|s| lowercase_hash(s)) else {
            return reject(
                "invalid-input",
                &format!("{path}.sourceId"),
                "input",
                0,
                1,
                empty,
            );
        };
        let view =
            match normalize_view(&json!({"producer":block["producer"], "items":block["items"]})) {
                Ok(v) => v,
                Err(_) => return reject("invalid-input", &path, "input", 0, 1, empty),
            };
        sources.insert(source.to_owned());
        items += view["items"].as_array().unwrap().len();
        rows += view["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["rows"].as_array().unwrap().len())
            .sum::<usize>();
        blocks.push(json!({"sourceId":source, "producer":view["producer"], "items":view["items"]}));
    }
    blocks.sort_by(|a, b| {
        a["producer"]["key"]
            .as_str()
            .cmp(&b["producer"]["key"].as_str())
            .then(a["sourceId"].as_str().cmp(&b["sourceId"].as_str()))
    });
    for index in 1..blocks.len() {
        if blocks[index - 1]["sourceId"] == blocks[index]["sourceId"]
            && blocks[index - 1]["producer"]["key"] == blocks[index]["producer"]["key"]
        {
            return reject(
                "duplicate-block",
                &format!("blocks[{index}]"),
                "duplicates",
                0,
                1,
                metrics([sources.len(), blocks.len(), items, rows, 0, 0, 0]),
            );
        }
    }
    let records_count = 1 + sources.len() + blocks.len() + items + rows;
    let fields_count = 2 + sources.len() * 3 + blocks.len() * 5 + items * 12 + rows * 9;
    let mut values = [
        sources.len(),
        blocks.len(),
        items,
        rows,
        records_count,
        fields_count,
        0,
    ];
    let names = ["sources", "blocks", "items", "rows", "records", "fields"];
    for index in 0..6 {
        if values[index] > LIMITS[index] {
            return cap(names[index], LIMITS[index], values[index], metrics(values));
        }
    }
    let source_refs: BTreeMap<&str, usize> = sources
        .iter()
        .enumerate()
        .map(|(i, s)| (s.as_str(), i))
        .collect();
    let mut records = Vec::with_capacity(records_count - 1);
    for (index, source) in sources.iter().enumerate() {
        records.push(format!("S\u{1f}{index}\u{1f}{source}"));
    }
    for (producer_ref, block) in blocks.iter().enumerate() {
        let source_ref = source_refs[block["sourceId"].as_str().unwrap()];
        records.push(
            [
                "P".into(),
                source_ref.to_string(),
                producer_ref.to_string(),
                field(block["producer"].get("key")),
                field(block["producer"].get("label")),
            ]
            .join("\u{1f}"),
        );
        for (item_ref, item) in block["items"].as_array().unwrap().iter().enumerate() {
            records.push(
                [
                    "C".into(),
                    source_ref.to_string(),
                    producer_ref.to_string(),
                    item_ref.to_string(),
                    field(item.get("key")),
                    field(item.get("title")),
                    field(item.get("status")),
                    field(item.get("summary")),
                    field(item.get("progress").and_then(|p| p.get("value"))),
                    field(item.get("progress").and_then(|p| p.get("max"))),
                    field(item.get("progress").and_then(|p| p.get("label"))),
                    href(item.get("href")),
                ]
                .join("\u{1f}"),
            );
            for (row_ref, row) in item["rows"].as_array().unwrap().iter().enumerate() {
                records.push(
                    [
                        "R".into(),
                        source_ref.to_string(),
                        producer_ref.to_string(),
                        item_ref.to_string(),
                        row_ref.to_string(),
                        field(row.get("label")),
                        field(row.get("value")),
                        field(row.get("detail")),
                        href(row.get("href")),
                    ]
                    .join("\u{1f}"),
                );
            }
        }
    }
    let body = records.join("\u{1e}");
    let j1 = format!("J2\u{1f}{}\u{1e}{body}", sha256(&body));
    values[6] = j1.len();
    if j1.len() > MAX_BYTES {
        return cap("bytes", MAX_BYTES, j1.len(), metrics(values));
    }
    json!({"kind":"set", "digest":sha256(&j1), "j1":j1, "metrics":metrics(values)})
}

/// Node's POSIX path.normalize without filesystem access.
pub fn normalize_path(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for component in path.split('/') {
        match component {
            "" | "." => {}
            ".." if parts.last().is_some_and(|p| *p != "..") => {
                parts.pop();
            }
            ".." if !absolute => parts.push(".."),
            ".." => {}
            p => parts.push(p),
        }
    }
    let mut result = format!("{}{}", if absolute { "/" } else { "" }, parts.join("/"));
    if result.is_empty() {
        result.push('.');
    }
    if trailing && !result.ends_with('/') {
        result.push('/');
    }
    result
}

/// Canonicalize numeric values that JSON.stringify represents as integers.
pub fn json_number(value: &Value) -> Value {
    match value.as_f64() {
        Some(n) if n >= 0.0 && n <= 9_007_199_254_740_991.0 && n.fract() == 0.0 => json!(n as u64),
        _ => value.clone(),
    }
}

/// Compact JSON with ECMAScript number formatting, used for stable identities.
pub fn js_json(value: &Value) -> String {
    match value {
        Value::Number(n) => ryu_js::Buffer::new().format(n.as_f64().unwrap()).to_owned(),
        Value::Array(values) => format!(
            "[{}]",
            values.iter().map(js_json).collect::<Vec<_>>().join(",")
        ),
        Value::Object(values) => format!(
            "{{{}}}",
            values
                .iter()
                .map(|(key, value)| format!(
                    "{}:{}",
                    serde_json::to_string(key).unwrap(),
                    js_json(value)
                ))
                .collect::<Vec<_>>()
                .join(",")
        ),
        _ => value.to_string(),
    }
}
