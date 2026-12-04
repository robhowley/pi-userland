//! Incremental newline framing shared by real sockets and transport-free tests.
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Protocol {
    Lifecycle,
    Presentation,
}
#[derive(Debug)]
pub struct Frame {
    pub protocol: Protocol,
    pub message: Value,
}

pub struct Decoder {
    buffer: Vec<u8>,
    target: Value,
    protocol: Option<Protocol>,
    malformed: usize,
    presentation_in_flight: bool,
    closed: bool,
}
impl Decoder {
    pub fn new(target: Value) -> Self {
        Self {
            buffer: Vec::new(),
            target,
            protocol: None,
            malformed: 0,
            presentation_in_flight: false,
            closed: false,
        }
    }
    pub fn protocol(&self) -> Option<Protocol> {
        self.protocol
    }
    pub fn closed(&self) -> bool {
        self.closed
    }
    pub fn acknowledged(&mut self) {
        self.presentation_in_flight = false;
    }
    fn malformed(&mut self) {
        self.malformed += 1;
        if self.malformed >= 3 {
            self.closed = true;
        }
    }
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Frame> {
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
            let line = String::from_utf8_lossy(&self.buffer[consumed..end]).into_owned();
            consumed = end + 1;
            let detected = self.protocol.or_else(|| {
                let value: Value = serde_json::from_str(&line).ok()?;
                match value["protocol"].as_str()? {
                    "pi-junction.lifecycle.v1" => Some(Protocol::Lifecycle),
                    crate::presentation_protocol::PROTOCOL => Some(Protocol::Presentation),
                    _ => None,
                }
            });
            let Some(protocol) = detected else {
                self.malformed();
                continue;
            };
            self.protocol = Some(protocol);
            let decoded = match protocol {
                Protocol::Lifecycle => crate::lifecycle_protocol::decode_line(&line, &self.target),
                Protocol::Presentation => crate::presentation_protocol::decode_line(&line),
            };
            let Ok(message) = decoded else {
                self.malformed();
                continue;
            };
            if protocol == Protocol::Presentation {
                if self.presentation_in_flight {
                    self.closed = true;
                    break;
                }
                self.presentation_in_flight = true;
            }
            frames.push(Frame { protocol, message });
        }
        self.buffer.drain(..consumed);
        let maximum = match self.protocol {
            Some(Protocol::Lifecycle) => crate::lifecycle_protocol::MAX_LIFECYCLE_FRAME_BYTES,
            None if !self.buffer.starts_with(b"{") => {
                crate::lifecycle_protocol::MAX_LIFECYCLE_FRAME_BYTES
            }
            _ => crate::presentation_protocol::MAX_REQUEST_BYTES,
        };
        if decoded_buffer_length(&self.buffer) > maximum {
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
