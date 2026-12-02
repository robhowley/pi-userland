//! Test-only NDJSON adapter. Not shipped as the coordinator executable.
use junction_coordinator::{
    description, lifecycle, presentation, presentation_protocol, projection,
};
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
        Some("presentation") => presentation::replay(input),
        Some("projection") => projection::project(&input["blocks"]),
        Some("description") => description::replay(input),
        Some("presentation-protocol") => {
            let result = match input["line"].as_str() {
                Some(line) => presentation_protocol::decode_line(line),
                None => presentation_protocol::decode(&input["message"]),
            };
            match result {
                Ok(value) => json!({"ok":true,"value":value}),
                Err(reason) => json!({"ok":false,"reason":reason}),
            }
        }
        _ => json!({"error":"unknown domain"}),
    }
}
