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

/// The JS transport sends normalized numbers, tagging nonfinite values because
/// JSON would otherwise replace them with null. Missing limits stay unbounded.
fn number(source: &str, span: Option<Span>) -> f64 {
    match span.map(|span| span.text(source)) {
        Some("\"Infinity\"") => f64::INFINITY,
        Some("\"-Infinity\"") => f64::NEG_INFINITY,
        Some(text) => text.parse::<f64>().unwrap_or(f64::NAN),
        None => f64::NAN,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_partial_nonfinite_and_zero_limits() {
        let request = Request::parse(r#"{"file":"x","resolvedFile":"/x","limits":{"recordBytes":"Infinity","sourceEntries":"NaN","sourceBytes":0,"sourceTextBytes":"-Infinity"}}"#).unwrap();
        assert_eq!(request.limits.record_bytes, f64::INFINITY);
        assert!(request.limits.source_entries.is_nan());
        assert_eq!(request.limits.source_bytes, 0.0);
        assert_eq!(request.limits.source_text_bytes, f64::NEG_INFINITY);
        assert!(request.limits.source_branches.is_nan());
    }
}
