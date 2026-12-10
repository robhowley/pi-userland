mod common;
mod parsers;
mod runner;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

pub fn message(value: Value) -> Value {
    let mut value = value;
    value["protocol"] = json!(1);
    value["version"] = json!(env!("CARGO_PKG_VERSION"));
    value
}

fn execute() -> Result<Value, String> {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        return Ok(
            json!({"name":"structured-return-native","version":env!("CARGO_PKG_VERSION"),"protocol":1}),
        );
    }
    println!("{}", message(json!({"event":"ready"})));
    io::stdout().flush().map_err(|e| e.to_string())?;
    let mut input = String::new();
    io::stdin()
        .lock()
        .read_line(&mut input)
        .map_err(|e| e.to_string())?;
    let request: Value = serde_json::from_str(&input).map_err(|e| e.to_string())?;
    if request.get("protocol").and_then(Value::as_u64) != Some(1)
        || request.get("version").and_then(Value::as_str) != Some(env!("CARGO_PKG_VERSION"))
    {
        return Err("native protocol/version mismatch".into());
    }
    if request.get("op").and_then(Value::as_str) == Some("run") {
        runner::run(serde_json::from_value(request).map_err(|e| e.to_string())?)
    } else {
        let request: common::Request =
            serde_json::from_value(request).map_err(|e| e.to_string())?;
        parsers::parse(&request.parser, &request.context)
    }
}
// Match the reader's 16 MiB frame limit in native.ts, including the trailing LF.
const MAX_RESPONSE_LINE_BYTES: usize = 16 * 1024 * 1024;

// Measure with the wire serializer without allocating a second large response.
struct ResponseBudget(usize);

impl Write for ResponseBudget {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(bytes.len())
            .ok_or(io::ErrorKind::WriteZero)?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn print_result(value: Value) {
    let mut response = message(json!({"result": value}));
    if response["result"].get("goDisplay").is_some()
        && serde_json::to_writer(ResponseBudget(MAX_RESPONSE_LINE_BYTES - 1), &response).is_err()
    {
        // The optional proof must not displace an otherwise deliverable diagnosis.
        response["result"]
            .as_object_mut()
            .unwrap()
            .remove("goDisplay");
    }
    println!("{response}");
}

fn main() {
    match execute() {
        Ok(value) => {
            if std::env::args().nth(1).as_deref() == Some("--version") {
                println!("{value}");
            } else {
                print_result(value);
            }
        }
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    }
}
