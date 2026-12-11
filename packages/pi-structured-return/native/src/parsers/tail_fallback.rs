use crate::common::Context;
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

/// Read only the bytes needed for JS `split(/\r?\n/).slice(-200).join("\n")`.
/// A single very long line still needs to be returned completely, as before.
pub fn read_tail(path: &str) -> Result<String, String> {
    read_tail_bytes(path, u64::MAX)
}

/// Use a byte budget when adding a tail alongside already extracted findings.
pub(super) fn read_tail_bytes(path: &str, max_bytes: u64) -> Result<String, String> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
        Err(error) => return Err(format!("{path}: {error}")),
    };
    let mut offset = file
        .metadata()
        .map_err(|error| format!("{path}: {error}"))?
        .len();
    let earliest = offset.saturating_sub(max_bytes);
    let mut chunks = Vec::new();
    let mut newline_count = 0;
    while offset > earliest && newline_count < 200 {
        let size = (offset - earliest).min(64 * 1024) as usize;
        offset -= size as u64;
        file.seek(SeekFrom::Start(offset))
            .map_err(|error| format!("{path}: {error}"))?;
        let mut chunk = vec![0; size];
        file.read_exact(&mut chunk)
            .map_err(|error| format!("{path}: {error}"))?;
        newline_count += chunk.iter().filter(|&&byte| byte == b'\n').count();
        chunks.push(chunk);
    }
    let size = chunks.iter().map(Vec::len).sum();
    let mut bytes = Vec::with_capacity(size);
    for chunk in chunks.into_iter().rev() {
        bytes.extend(chunk);
    }
    let start = bytes
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, byte)| **byte == b'\n')
        .nth(199)
        .map(|(index, _)| index + 1)
        .unwrap_or(0);
    Ok(String::from_utf8_lossy(&bytes[start..]).replace("\r\n", "\n"))
}

pub fn parse(ctx: &Context) -> Result<Value, String> {
    Ok(json!({"tool":"unknown","status":"error",
        "summary":"no parser matched; returning tail + log path",
        "logPath":ctx.log_path,"rawTail":read_tail(&ctx.log_path)?}))
}
