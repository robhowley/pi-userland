use crate::{
    error::{Failure, Result},
    js_string::{self, JsString},
    json::{Scanner, Span},
};

#[derive(Clone, Debug)]
pub struct Limits {
    pub record_bytes: f64,
    pub source_entries: f64,
    pub source_bytes: f64,
    pub source_text_bytes: f64,
    pub source_branches: f64,
    pub source_branch_entries: f64,
}

#[derive(Clone, Debug)]
pub struct Request {
    pub file: JsString,
    pub resolved_file: JsString,
    pub prefix: Option<JsString>,
    pub limits: Limits,
}

impl Request {
    pub fn parse(source: &str) -> Result<Self> {
        let invalid = || Failure::plain("Invalid native session reader request");
        let fields = Scanner::new(source)
            .fields(&["file", "resolvedFile", "prefix", "limits"])
            .map_err(|_| invalid())?;
        let text = |span: Option<Span>| -> Result<Option<JsString>> {
            match span.filter(|span| span.is_string(source)) {
                Some(span) => js_string::decode(span.text(source), f64::INFINITY)
                    .map(Some)
                    .map_err(|_| invalid()),
                None => Ok(None),
            }
        };
        let file = text(fields[0])?.ok_or_else(invalid)?;
        let resolved_file = text(fields[1])?.ok_or_else(invalid)?;
        let prefix = text(fields[2])?;
        let names = [
            "recordBytes",
            "sourceEntries",
            "sourceBytes",
            "sourceTextBytes",
            "sourceBranches",
            "sourceBranchEntries",
        ];
        let limits = match fields[3] {
            Some(span) => Scanner::within(source, span)
                .fields(&names)
                .map_err(|_| invalid())?,
            None => vec![None; names.len()],
        };
        Ok(Self {
            file,
            resolved_file,
            prefix,
            limits: Limits {
                record_bytes: number(source, limits[0]),
                source_entries: number(source, limits[1]),
                source_bytes: number(source, limits[2]),
                source_text_bytes: number(source, limits[3]),
                source_branches: number(source, limits[4]),
                source_branch_entries: number(source, limits[5]),
            },
        })
    }
}

/// Missing properties compare as JS undefined (NaN). The bridge tags nonfinite
/// numbers as strings, preserving Infinity/NaN instead of JSON's null coercion.
fn number(source: &str, mut span: Option<Span>) -> f64 {
    let mut array_element = false;
    loop {
        let Some(current) = span else {
            return f64::NAN;
        };
        let text = current.text(source);
        match text.as_bytes()[0] {
            b'n' => return 0.0,
            b't' => return if array_element { f64::NAN } else { 1.0 },
            b'f' => return if array_element { f64::NAN } else { 0.0 },
            b'"' => {
                return js_string::decode(text, f64::INFINITY)
                    .ok()
                    .map_or(f64::NAN, |s| string_number(&s))
            }
            b'{' => return f64::NAN,
            b'[' => {
                let mut values = Vec::new();
                if Scanner::within(source, current)
                    .array_items(|value| {
                        if values.len() < 2 {
                            values.push(value);
                        }
                        Ok(())
                    })
                    .is_err()
                {
                    return f64::NAN;
                }
                match values.len() {
                    0 => return 0.0,
                    1 => {
                        span = Some(values[0]);
                        array_element = true;
                    }
                    _ => return f64::NAN,
                }
            }
            _ => return text.parse::<f64>().unwrap_or(f64::NAN),
        }
    }
}

fn string_number(value: &JsString) -> f64 {
    let first = value
        .0
        .iter()
        .position(|&u| !js_string::is_js_whitespace(u))
        .unwrap_or(value.0.len());
    let last = value
        .0
        .iter()
        .rposition(|&u| !js_string::is_js_whitespace(u))
        .map_or(first, |i| i + 1);
    if first == last {
        return 0.0;
    }
    if value.0[first..last].iter().any(|&u| u > 127) {
        return f64::NAN;
    }
    let text: String = value.0[first..last]
        .iter()
        .map(|&u| u as u8 as char)
        .collect();
    match text.as_str() {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        "NaN" => return f64::NAN,
        _ => {}
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() {
                return f64::NAN;
            }
            let mut number = 0.0;
            for ch in digits.chars() {
                let Some(digit) = ch.to_digit(radix) else {
                    return f64::NAN;
                };
                number = number * f64::from(radix) + f64::from(digit);
            }
            return number;
        }
    }
    // Rust additionally accepts inf/NaN spellings that Number(string) does not.
    if text
        .bytes()
        .any(|b| !matches!(b, b'0'..=b'9' | b'+' | b'-' | b'.' | b'e' | b'E'))
    {
        return f64::NAN;
    }
    text.parse::<f64>().unwrap_or(f64::NAN)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_partial_nonfinite_and_zero_limits() {
        let request = Request::parse(r#"{"file":"x","resolvedFile":"/x","limits":{"recordBytes":"Infinity","sourceEntries":"NaN","sourceBytes":null,"sourceTextBytes":"-Infinity"}}"#).unwrap();
        assert_eq!(request.limits.record_bytes, f64::INFINITY);
        assert!(request.limits.source_entries.is_nan());
        assert_eq!(request.limits.source_bytes, 0.0);
        assert_eq!(request.limits.source_text_bytes, f64::NEG_INFINITY);
        assert!(request.limits.source_branches.is_nan());
    }
}
