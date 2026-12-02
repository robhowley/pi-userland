//! Incremental newline framing shared by real sockets and transport-free tests.
use crate::lifecycle_protocol::{decode_line, MAX_LIFECYCLE_FRAME_BYTES};
use serde_json::Value;

pub struct Decoder {
    buffer: Vec<u8>,
    target: Value,
    malformed: usize,
    closed: bool,
}
impl Decoder {
    pub fn new(target: Value) -> Self {
        Self {
            buffer: Vec::new(),
            target,
            malformed: 0,
            closed: false,
        }
    }
    pub fn closed(&self) -> bool {
        self.closed
    }
    fn malformed(&mut self) {
        self.malformed += 1;
        if self.malformed >= 3 {
            self.closed = true;
        }
    }
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Value> {
        let mut frames = Vec::new();
        if self.closed {
            return frames;
        }
        self.buffer.extend_from_slice(bytes);
        let mut consumed = 0;
        // The malformed-frame limit also fences later frames in this chunk.
        while !self.closed {
            let Some(length) = self.buffer[consumed..].iter().position(|b| *b == b'\n') else {
                break;
            };
            let end = consumed + length;
            let line = String::from_utf8_lossy(&self.buffer[consumed..end]);
            consumed = end + 1;
            match decode_line(&line, &self.target) {
                Ok(message) => frames.push(message),
                Err(_) => self.malformed(),
            }
        }
        self.buffer.drain(..consumed);
        if decoded_buffer_length(&self.buffer) > MAX_LIFECYCLE_FRAME_BYTES {
            self.closed = true;
        }
        frames
    }
}

// Node's socket StringDecoder retains an unfinished trailing UTF-8 sequence
// until more bytes arrive. Do not count it as a replacement character yet.
fn decoded_buffer_length(mut bytes: &[u8]) -> usize {
    let mut length = 0;
    loop {
        match std::str::from_utf8(bytes) {
            Ok(text) => return length + text.len(),
            Err(error) => {
                length += error.valid_up_to();
                match error.error_len() {
                    Some(invalid) => {
                        length += '\u{fffd}'.len_utf8();
                        bytes = &bytes[error.valid_up_to() + invalid..];
                    }
                    None => return length,
                }
            }
        }
    }
}
