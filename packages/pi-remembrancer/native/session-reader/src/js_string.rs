//! JavaScript strings are UTF-16, including isolated surrogate code units.
//! Rust's String cannot represent every JSON.parse result, so retained values
//! use this small type. Discarded JSON strings never become JsString values.

#[derive(Clone, Debug, Default, Eq, PartialEq, Hash)]
pub struct JsString(pub Vec<u16>);

impl JsString {
    pub fn ascii(value: &str) -> Self {
        if value.is_ascii() {
            Self(value.bytes().map(u16::from).collect())
        } else {
            Self(value.encode_utf16().collect())
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn equals_ascii(&self, value: &str) -> bool {
        self.0.len() == value.len()
            && self
                .0
                .iter()
                .zip(value.bytes())
                .all(|(&a, b)| a == u16::from(b))
    }

    pub fn trim_is_empty(&self) -> bool {
        self.0.iter().all(|&unit| is_js_whitespace(unit))
    }

    /// Buffer.byteLength(value, 'utf8'): an isolated surrogate encodes U+FFFD.
    pub fn byte_len(&self) -> usize {
        // A branch-free reduction is vectorized for ordinary ASCII transcripts.
        if self.0.iter().fold(0, |bits, &unit| bits | unit) < 0x80 {
            return self.0.len();
        }
        let mut total = 0;
        let mut previous_high = false;
        for &unit in &self.0 {
            total += unit_bytes(unit, previous_high);
            previous_high = (0xd800..=0xdbff).contains(&unit);
        }
        total
    }

    pub fn push_ascii(&mut self, text: &str) {
        self.0.extend(text.encode_utf16());
    }

    pub fn append(&mut self, other: &Self) {
        self.0.extend_from_slice(&other.0);
    }

    /// Node's filesystem API converts JS path strings to replacement UTF-8.
    pub fn to_utf8_lossy(&self) -> String {
        String::from_utf16_lossy(&self.0)
    }

    pub fn write_json(&self, output: &mut String) {
        let needs_encoding = self.0.iter().fold(0u16, |flags, &unit| {
            flags | u16::from(!(0x20..=0x7f).contains(&unit) || unit == 0x22 || unit == 0x5c)
        });
        if needs_encoding == 0 {
            output.push('"');
            output.reserve(self.0.len() + 1);
            // SAFETY: every appended unit was proven to be ASCII. Appending
            // those bytes keeps String's UTF-8 invariant, including on unwind.
            unsafe {
                output
                    .as_mut_vec()
                    .extend(self.0.iter().map(|&unit| unit as u8));
            }
            output.push('"');
            return;
        }
        output.push('"');
        let mut i = 0;
        while i < self.0.len() {
            let unit = self.0[i];
            i += 1;
            match unit {
                0x22 => output.push_str("\\\""),
                0x5c => output.push_str("\\\\"),
                0x08 => output.push_str("\\b"),
                0x0c => output.push_str("\\f"),
                0x0a => output.push_str("\\n"),
                0x0d => output.push_str("\\r"),
                0x09 => output.push_str("\\t"),
                0..=0x1f => write_escape(unit, output),
                0xd800..=0xdbff if self.0.get(i).is_some_and(|u| (0xdc00..=0xdfff).contains(u)) => {
                    let low = self.0[i];
                    i += 1;
                    let scalar =
                        0x10000 + ((u32::from(unit) - 0xd800) << 10) + u32::from(low) - 0xdc00;
                    output.push(char::from_u32(scalar).expect("paired surrogate"));
                }
                0xd800..=0xdfff => write_escape(unit, output),
                _ => output.push(char::from_u32(u32::from(unit)).expect("BMP scalar")),
            }
        }
        output.push('"');
    }
}

fn write_escape(unit: u16, output: &mut String) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    output.push_str("\\u");
    for shift in [12, 8, 4, 0] {
        output.push(HEX[usize::from((unit >> shift) & 15)] as char);
    }
}

fn unit_bytes(unit: u16, previous_high: bool) -> usize {
    match unit {
        0xdc00..=0xdfff if previous_high => 1, // previous high already counted 3
        0..=0x7f => 1,
        0x80..=0x7ff => 2,
        _ => 3,
    }
}

/// ECMAScript WhiteSpace + LineTerminator, used by String.prototype.trim.
pub fn is_js_whitespace(unit: u16) -> bool {
    matches!(unit, 0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a
        | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)
}

/// The input string token has already been validated by the JSON scanner.
pub struct Units<'a> {
    token: &'a str,
    position: usize,
    pending_low: Option<u16>,
}

impl<'a> Units<'a> {
    pub fn new(token: &'a str) -> Self {
        Self {
            token,
            position: 1,
            pending_low: None,
        }
    }
}

impl Iterator for Units<'_> {
    type Item = u16;

    fn next(&mut self) -> Option<u16> {
        if let Some(low) = self.pending_low.take() {
            return Some(low);
        }
        if self.position >= self.token.len() - 1 {
            return None;
        }
        let bytes = self.token.as_bytes();
        let byte = bytes[self.position];
        self.position += 1;
        if byte == b'\\' {
            let escape = bytes[self.position];
            self.position += 1;
            return Some(match escape {
                b'"' => 0x22,
                b'\\' => 0x5c,
                b'/' => 0x2f,
                b'b' => 8,
                b'f' => 12,
                b'n' => 10,
                b'r' => 13,
                b't' => 9,
                b'u' => {
                    let mut value = 0u16;
                    for _ in 0..4 {
                        value = value * 16 + hex(bytes[self.position]);
                        self.position += 1;
                    }
                    value
                }
                _ => unreachable!("validated JSON escape"),
            });
        }
        if byte < 0x80 {
            return Some(u16::from(byte));
        }
        let ch = self.token[self.position - 1..]
            .chars()
            .next()
            .expect("valid UTF-8");
        self.position += ch.len_utf8() - 1;
        let scalar = u32::from(ch);
        if scalar <= 0xffff {
            Some(scalar as u16)
        } else {
            let scalar = scalar - 0x10000;
            self.pending_low = Some(0xdc00 + (scalar & 1023) as u16);
            Some(0xd800 + (scalar >> 10) as u16)
        }
    }
}

fn hex(byte: u8) -> u16 {
    u16::from(match byte {
        b'0'..=b'9' => byte - b'0',
        b'a'..=b'f' => byte - b'a' + 10,
        b'A'..=b'F' => byte - b'A' + 10,
        _ => unreachable!("validated hex escape"),
    })
}

/// Stop retaining a value as soon as its UTF-8 byte budget is exceeded.
/// NaN intentionally disables the comparison, matching JS undefined limits.
pub fn decode(token: &str, max_bytes: f64) -> Result<JsString, ()> {
    let inner = &token.as_bytes()[1..token.len() - 1];
    if inner.is_ascii() && memchr::memchr(b'\\', inner).is_none() {
        if inner.len() as f64 > max_bytes {
            return Err(());
        }
        return Ok(JsString(
            inner.iter().map(|&byte| u16::from(byte)).collect(),
        ));
    }
    let mut result = JsString::default();
    let mut bytes = 0;
    let mut previous_high = false;
    if 0.0 > max_bytes {
        return Err(());
    }
    for unit in Units::new(token) {
        bytes += unit_bytes(unit, previous_high);
        if bytes as f64 > max_bytes {
            return Err(());
        }
        result.0.push(unit);
        previous_high = (0xd800..=0xdbff).contains(&unit);
    }
    Ok(result)
}

pub fn token_equals_ascii(token: &str, expected: &str) -> bool {
    let inner = &token.as_bytes()[1..token.len() - 1];
    if inner == expected.as_bytes() {
        return true;
    }
    if memchr::memchr(b'\\', inner).is_none() {
        return false;
    }
    Units::new(token).eq(expected.bytes().map(u16::from))
}

pub fn token_trim_is_empty(token: &str) -> bool {
    Units::new(token).all(is_js_whitespace)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_surrogates_and_node_byte_lengths() {
        for (token, units, bytes, json) in [
            (r#""\ud800""#, vec![0xd800], 3, r#""\ud800""#),
            (r#""\ud800\udc00""#, vec![0xd800, 0xdc00], 4, "\"𐀀\""),
            (
                r#""\ud800x\udc00""#,
                vec![0xd800, 120, 0xdc00],
                7,
                r#""\ud800x\udc00""#,
            ),
        ] {
            let value = decode(token, f64::INFINITY).unwrap();
            assert_eq!(value.0, units);
            assert_eq!(value.byte_len(), bytes);
            let mut output = String::new();
            value.write_json(&mut output);
            assert_eq!(output, json);
            assert!(decode(token, (bytes - 1) as f64).is_err());
            assert_eq!(decode(token, bytes as f64).unwrap(), value);
        }
    }

    #[test]
    fn matches_js_trim_not_rust_trim() {
        assert!(JsString::ascii("\u{feff}\u{a0}\u{2028}").trim_is_empty());
        assert!(!JsString::ascii("\u{85}").trim_is_empty());
    }
}
