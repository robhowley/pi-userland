use pi_chronicles::Chronicles;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    path::PathBuf,
};

const MAX_REQUEST_BYTES: usize = 1024 * 1024;

fn error_code(error: &anyhow::Error, is_search: bool) -> &'static str {
    let message = error.to_string();
    let category = message.split_once(": ").map(|(category, _)| category);
    if let Some(code) = [
        "INVALID_ARGUMENT",
        "INVALID_QUERY",
        "UNKNOWN_OPERATION",
        "CURSOR_LOST",
        "NOT_FOUND",
        "LOCK_TIMEOUT",
        "SCHEMA_MISMATCH",
        "RECORD_TOO_LARGE",
    ]
    .into_iter()
    .find(|&code| category == Some(code))
    {
        return code;
    }
    if is_search
        && matches!(
            error.downcast_ref::<tantivy::TantivyError>(),
            Some(tantivy::TantivyError::InvalidArgument(_))
        )
    {
        return "INVALID_QUERY";
    }
    "INDEX_ERROR"
}

fn main() {
    #[cfg(unix)]
    unsafe {
        libc::umask(0o077);
    }
    if let Err(error) = run() {
        eprintln!("pi-chronicles: {error:#}");
        std::process::exit(1);
    }
}

fn run() -> anyhow::Result<()> {
    let mut args = std::env::args_os().skip(1);
    let mut directory = None;
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--index-dir") => {
                directory =
                    Some(PathBuf::from(args.next().ok_or_else(|| {
                        anyhow::anyhow!("--index-dir requires a path")
                    })?))
            }
            Some("--version") => {
                println!(
                    "pi-chronicles {} (Tantivy {})",
                    env!("CARGO_PKG_VERSION"),
                    pi_chronicles::TANTIVY_VERSION
                );
                return Ok(());
            }
            Some("--help") | Some("-h") => {
                println!(
                    "pi-chronicles --index-dir PATH\n\nJSONL requests on stdin; JSONL responses on stdout. Operations: sync, scan, search, read, status, forget.\nSee docs/protocol.md for the complete protocol."
                );
                return Ok(());
            }
            _ => anyhow::bail!("unknown argument {:?}; see --help", arg),
        }
    }
    let directory = directory
        .or_else(|| std::env::var_os("PI_CHRONICLES_DIR").map(PathBuf::from))
        .ok_or_else(|| {
            anyhow::anyhow!("--index-dir PATH is required (or set PI_CHRONICLES_DIR)")
        })?;
    let mut engine = Chronicles::open(directory)?;
    let stdin = io::stdin();
    let mut reader = stdin.lock();
    let stdout = io::stdout();
    let mut writer = stdout.lock();
    loop {
        let mut buffer = Vec::new();
        let mut oversized = false;
        let mut eof = false;
        loop {
            let available = reader.fill_buf()?;
            if available.is_empty() {
                eof = true;
                break;
            }
            let count = available
                .iter()
                .position(|b| *b == b'\n')
                .map_or(available.len(), |n| n + 1);
            let complete = available[count - 1] == b'\n';
            if buffer.len().saturating_add(count) > MAX_REQUEST_BYTES {
                oversized = true;
            }
            if !oversized {
                buffer.extend_from_slice(&available[..count]);
            }
            reader.consume(count);
            if complete {
                break;
            }
        }
        if eof && buffer.is_empty() && !oversized {
            break;
        }
        if !oversized && buffer.iter().all(u8::is_ascii_whitespace) {
            if eof {
                break;
            } else {
                continue;
            }
        }
        let response = if oversized {
            json!({"id":null,"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"request exceeds 1 MiB"}})
        } else {
            match serde_json::from_slice::<Value>(&buffer) {
                Err(error) => {
                    json!({"id":null,"ok":false,"error":{"code":"INVALID_ARGUMENT","message":format!("invalid JSON request: {error}")}})
                }
                Ok(request) => {
                    let id = request.get("id").cloned().unwrap_or(Value::Null);
                    if !id.is_string() && !id.is_number() {
                        json!({"id":id,"ok":false,"error":{"code":"INVALID_ARGUMENT","message":"id must be a string or number"}})
                    } else {
                        let is_search = request.get("op").and_then(Value::as_str) == Some("search");
                        match engine.handle(request) {
                            Ok(result) => json!({"id":id,"ok":true,"result":result}),
                            Err(error) => {
                                let code = error_code(&error, is_search);
                                let message = format!("{error:#}");
                                json!({"id":id,"ok":false,"error":{"code":code,"message":message}})
                            }
                        }
                    }
                }
            }
        };
        serde_json::to_writer(&mut writer, &response)?;
        writer.write_all(b"\n")?;
        writer.flush()?;
        if eof {
            break;
        }
    }
    Ok(())
}
