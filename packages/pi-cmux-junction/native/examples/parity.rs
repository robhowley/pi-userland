//! Test-only NDJSON adapter. Not shipped as the coordinator executable.
use junction_coordinator::lifecycle;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

fn main() {
    let stdin = io::stdin();
    let mut output = io::BufWriter::new(io::stdout().lock());
    for line in stdin.lock().lines() {
        let result = match line {
            Ok(line) => match serde_json::from_str::<Value>(&line) {
                Ok(input) => dispatch(&input),
                Err(error) => json!({"error":error.to_string()}),
            },
            Err(error) => json!({"error":error.to_string()}),
        };
        serde_json::to_writer(&mut output, &result).expect("write response");
        writeln!(output).expect("write newline");
        output.flush().expect("flush response");
    }
}

fn dispatch(input: &Value) -> Value {
    match input["domain"].as_str() {
        Some("lifecycle") => lifecycle::replay(input),
        _ => json!({"error":"unknown domain"}),
    }
}
