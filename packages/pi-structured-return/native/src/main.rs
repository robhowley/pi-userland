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

fn response(value: Value) -> Value {
    let mut response = message(json!({"result": value}));
    let display = ["goDisplay", "rspecDisplay"]
        .into_iter()
        .find(|key| response["result"].get(key).is_some());
    if let Some(key) = display {
        if serde_json::to_writer(ResponseBudget(MAX_RESPONSE_LINE_BYTES - 1), &response).is_err() {
            // Only remove optional metadata. The reader must still reject an
            // oversized base diagnosis, not receive a fabricated success.
            response["result"].as_object_mut().unwrap().remove(key);
        }
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rspec_frame_includes_envelope_escaping_and_lf() {
        let mut base = json!({"tool":"rspec", "status":"fail", "failures":[{"message":"é\n\""}], "rspecMessages":["outside error\n✓"]});
        let mut with_display = base.clone();
        with_display["rspecDisplay"] = json!({"entries":[{"reason":""}]});
        let wire_len = |frame: &Value| serde_json::to_vec(frame).unwrap().len() + 1;
        let padding = MAX_RESPONSE_LINE_BYTES - wire_len(&response(with_display.clone()));
        for over in [0, 1] {
            with_display["rspecDisplay"]["entries"][0]["reason"] =
                json!("x".repeat(padding + over));
            let frame = response(with_display.clone());
            if over == 0 {
                assert_eq!(wire_len(&frame), MAX_RESPONSE_LINE_BYTES);
                assert!(frame["result"].get("rspecDisplay").is_some());
            } else {
                assert_eq!(frame["result"], base);
            }
        }
        // Required outside diagnostics are never shortened to fit.
        base["rspecMessages"] = json!(["x".repeat(MAX_RESPONSE_LINE_BYTES)]);
        let mut with_display = base.clone();
        with_display["rspecDisplay"] = json!({});
        let frame = response(with_display);
        assert_eq!(frame["result"], base);
        assert!(wire_len(&frame) > MAX_RESPONSE_LINE_BYTES);
    }
}

fn main() {
    match execute() {
        Ok(value) => {
            if std::env::args().nth(1).as_deref() == Some("--version") {
                println!("{value}");
            } else {
                println!("{}", response(value));
            }
        }
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    }
}
