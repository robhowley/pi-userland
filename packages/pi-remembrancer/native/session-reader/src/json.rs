//! A validating, non-recursive JSON scanner. It retains spans only for selected
//! object fields. Strings/objects/arrays in discarded payloads are never decoded
//! or allocated. Number syntax is checked without an f64 conversion, matching
//! JSON.parse's acceptance of values such as 1e999999 in ignored fields.

use crate::js_string;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Span {
    pub start: usize,
    pub end: usize,
}

impl Span {
    pub fn text(self, source: &str) -> &str {
        &source[self.start..self.end]
    }
    pub fn is_string(self, source: &str) -> bool {
        source.as_bytes()[self.start] == b'"'
    }
    pub fn is_null(self, source: &str) -> bool {
        self.text(source) == "null"
    }
}

#[derive(Clone, Copy, Debug)]
pub struct SyntaxError;
type Result<T> = std::result::Result<T, SyntaxError>;

fn has_control_byte(bytes: &[u8]) -> bool {
    // The standard word-at-a-time "has byte below n" test. It works for both
    // ASCII and UTF-8 bytes and avoids one scalar branch per discarded byte.
    let (words, remainder) = bytes.as_chunks::<8>();
    for word in words {
        let word = u64::from_ne_bytes(*word);
        if word.wrapping_sub(0x2020_2020_2020_2020) & !word & 0x8080_8080_8080_8080 != 0 {
            return true;
        }
    }
    remainder.iter().any(|&byte| byte < 0x20)
}

pub struct Scanner<'a> {
    source: &'a str,
    position: usize,
    end: usize,
}

impl<'a> Scanner<'a> {
    pub fn new(source: &'a str) -> Self {
        Self {
            source,
            position: 0,
            end: source.len(),
        }
    }

    pub fn within(source: &'a str, span: Span) -> Self {
        Self {
            source,
            position: span.start,
            end: span.end,
        }
    }

    fn ws(&mut self) {
        while self.position < self.end
            && matches!(
                self.source.as_bytes()[self.position],
                b' ' | b'\t' | b'\n' | b'\r'
            )
        {
            self.position += 1;
        }
    }

    fn byte(&self) -> Result<u8> {
        self.source
            .as_bytes()
            .get(self.position)
            .copied()
            .filter(|_| self.position < self.end)
            .ok_or(SyntaxError)
    }

    fn eat(&mut self, expected: u8) -> Result<()> {
        if self.byte()? != expected {
            return Err(SyntaxError);
        }
        self.position += 1;
        Ok(())
    }

    fn string(&mut self) -> Result<Span> {
        let start = self.position;
        self.eat(b'"')?;
        let bytes = self.source.as_bytes();
        while self.position < self.end {
            // Search delimiters with memchr and validate controls a word at a
            // time; neither path materializes a discarded tool/image string.
            let remaining = &bytes[self.position..self.end];
            let special = memchr::memchr2(b'"', b'\\', remaining).unwrap_or(remaining.len());
            if has_control_byte(&remaining[..special]) {
                return Err(SyntaxError);
            }
            self.position += special;
            if self.position == self.end {
                return Err(SyntaxError);
            }
            match bytes[self.position] {
                b'"' => {
                    self.position += 1;
                    return Ok(Span {
                        start,
                        end: self.position,
                    });
                }
                b'\\' => {
                    self.position += 1;
                    match self.byte()? {
                        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {
                            self.position += 1
                        }
                        b'u' => {
                            self.position += 1;
                            if self.position + 4 > self.end
                                || !bytes[self.position..self.position + 4]
                                    .iter()
                                    .all(u8::is_ascii_hexdigit)
                            {
                                return Err(SyntaxError);
                            }
                            self.position += 4;
                        }
                        _ => return Err(SyntaxError),
                    }
                }
                _ => unreachable!(),
            }
        }
        Err(SyntaxError)
    }

    fn number(&mut self) -> Result<()> {
        let bytes = self.source.as_bytes();
        if self.byte()? == b'-' {
            self.position += 1;
        }
        match self.byte()? {
            b'0' => self.position += 1,
            b'1'..=b'9' => {
                self.position += 1;
                while self.position < self.end && bytes[self.position].is_ascii_digit() {
                    self.position += 1;
                }
            }
            _ => return Err(SyntaxError),
        }
        if self.position < self.end && bytes[self.position] == b'.' {
            self.position += 1;
            let start = self.position;
            while self.position < self.end && bytes[self.position].is_ascii_digit() {
                self.position += 1;
            }
            if self.position == start {
                return Err(SyntaxError);
            }
        }
        if self.position < self.end && matches!(bytes[self.position], b'e' | b'E') {
            self.position += 1;
            if self.position < self.end && matches!(bytes[self.position], b'+' | b'-') {
                self.position += 1;
            }
            let start = self.position;
            while self.position < self.end && bytes[self.position].is_ascii_digit() {
                self.position += 1;
            }
            if self.position == start {
                return Err(SyntaxError);
            }
        }
        Ok(())
    }

    pub fn value(&mut self) -> Result<Span> {
        #[derive(Clone, Copy)]
        enum State {
            Value,
            ArrayFirst,
            ArrayNext,
            ArrayAfter,
            ObjectFirst,
            ObjectNext,
            ObjectAfter,
        }
        self.ws();
        let start = self.position;
        // Most selected metadata are scalar values. They need no nesting stack.
        match self.byte()? {
            b'"' => return self.string(),
            b'-' | b'0'..=b'9' => {
                self.number()?;
                return Ok(Span {
                    start,
                    end: self.position,
                });
            }
            b't' | b'f' | b'n' => {
                let word = match self.byte()? {
                    b't' => "true",
                    b'f' => "false",
                    _ => "null",
                };
                if !self.source[self.position..self.end].starts_with(word) {
                    return Err(SyntaxError);
                }
                self.position += word.len();
                return Ok(Span {
                    start,
                    end: self.position,
                });
            }
            _ => {}
        }
        let mut states = vec![State::Value];
        while let Some(state) = states.pop() {
            self.ws();
            match state {
                State::Value => match self.byte()? {
                    b'"' => {
                        self.string()?;
                    }
                    b'[' => {
                        self.position += 1;
                        states.push(State::ArrayFirst);
                    }
                    b'{' => {
                        self.position += 1;
                        states.push(State::ObjectFirst);
                    }
                    b'-' | b'0'..=b'9' => self.number()?,
                    b't' | b'f' | b'n' => {
                        let word = match self.byte()? {
                            b't' => "true",
                            b'f' => "false",
                            _ => "null",
                        };
                        if !self.source[self.position..self.end].starts_with(word) {
                            return Err(SyntaxError);
                        }
                        self.position += word.len();
                    }
                    _ => return Err(SyntaxError),
                },
                State::ArrayFirst if self.byte()? == b']' => self.position += 1,
                State::ArrayFirst | State::ArrayNext => {
                    states.push(State::ArrayAfter);
                    states.push(State::Value);
                }
                State::ArrayAfter => match self.byte()? {
                    b']' => self.position += 1,
                    b',' => {
                        self.position += 1;
                        states.push(State::ArrayNext);
                    }
                    _ => return Err(SyntaxError),
                },
                State::ObjectFirst if self.byte()? == b'}' => self.position += 1,
                State::ObjectFirst | State::ObjectNext => {
                    self.string()?;
                    self.ws();
                    self.eat(b':')?;
                    states.push(State::ObjectAfter);
                    states.push(State::Value);
                }
                State::ObjectAfter => match self.byte()? {
                    b'}' => self.position += 1,
                    b',' => {
                        self.position += 1;
                        states.push(State::ObjectNext);
                    }
                    _ => return Err(SyntaxError),
                },
            }
        }
        Ok(Span {
            start,
            end: self.position,
        })
    }

    /// Validate one entire value and retain the last occurrence of each wanted
    /// field. Non-objects have no named own properties used by this reader.
    pub fn fields(&mut self, keys: &[&str]) -> Result<Vec<Option<Span>>> {
        let mut fields = vec![None; keys.len()];
        self.ws();
        if self.byte()? != b'{' {
            self.value()?;
        } else {
            self.position += 1;
            self.ws();
            if self.byte()? == b'}' {
                self.position += 1;
            } else {
                loop {
                    self.ws();
                    let key = self.string()?;
                    self.ws();
                    self.eat(b':')?;
                    let value = self.value()?;
                    for (index, expected) in keys.iter().enumerate() {
                        if js_string::token_equals_ascii(key.text(self.source), expected) {
                            fields[index] = Some(value);
                            break;
                        }
                    }
                    self.ws();
                    match self.byte()? {
                        b'}' => {
                            self.position += 1;
                            break;
                        }
                        b',' => self.position += 1,
                        _ => return Err(SyntaxError),
                    }
                }
            }
        }
        self.ws();
        if self.position != self.end {
            return Err(SyntaxError);
        }
        Ok(fields)
    }

    pub fn array_items(&mut self, mut consume: impl FnMut(Span) -> Result<()>) -> Result<()> {
        self.ws();
        self.eat(b'[')?;
        self.ws();
        if self.byte()? == b']' {
            self.position += 1;
            return Ok(());
        }
        loop {
            consume(self.value()?)?;
            self.ws();
            match self.byte()? {
                b']' => {
                    self.position += 1;
                    return Ok(());
                }
                b',' => self.position += 1,
                _ => return Err(SyntaxError),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn word_control_scan_matches_byte_scan() {
        for size in 0..40 {
            for position in 0..size {
                for byte in 0..=255 {
                    let mut bytes = vec![0xff; size];
                    bytes[position] = byte;
                    assert_eq!(has_control_byte(&bytes), bytes.iter().any(|&b| b < 0x20));
                }
            }
        }
    }

    #[test]
    fn last_duplicate_property_wins_including_escaped_keys() {
        let source = r#"{"id":"first","\u0069d":"last","ignored":1e999999}"#;
        let fields = Scanner::new(source).fields(&["id"]).unwrap();
        assert_eq!(fields[0].unwrap().text(source), r#""last""#);
    }

    #[test]
    fn deep_discarded_values_do_not_recurse() {
        let source = format!(
            "{{\"id\":\"ok\",\"ignored\":{}0{}}}",
            "[".repeat(50_000),
            "]".repeat(50_000)
        );
        let fields = Scanner::new(&source).fields(&["id"]).unwrap();
        assert_eq!(fields[0].unwrap().text(&source), "\"ok\"");
    }

    #[test]
    fn validates_discarded_json_syntax() {
        for source in [
            "[1,]",
            "{\"a\":1,}",
            "01",
            "1e",
            "-",
            "{\"a\":truex}",
            "\"a\n\"",
            "\"\\u000z\"",
            "null null",
            "[}",
        ] {
            assert!(Scanner::new(source).fields(&[]).is_err(), "{source}");
        }
        for source in ["null", "true", "1e999999", "[[],{},null]", "\"\\ud800\""] {
            assert!(Scanner::new(source).fields(&[]).is_ok(), "{source}");
        }
    }
}
