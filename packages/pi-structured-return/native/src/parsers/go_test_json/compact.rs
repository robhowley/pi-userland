use super::{GoEvent, PackageState, TestState};
use regex::Regex;
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Number, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::LazyLock;

// Recognize only the captured Go wire fields. If this decode declines, the
// detailed parser still uses its original, tolerant event schema.
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase", deny_unknown_fields)]
struct Record<'a> {
    time: &'a str,
    action: &'a str,
    package: &'a str,
    #[serde(default, deserialize_with = "present")]
    test: Option<String>,
    #[serde(default, deserialize_with = "present")]
    output: Option<String>,
    #[serde(default, deserialize_with = "present")]
    elapsed: Option<Number>,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Default)]
pub(super) struct Run {
    pub package: String,
    active: Option<String>,
    pub finished: bool,
}

pub(super) fn event<'a>(
    proof: &mut Option<Run>,
    line: &'a str,
    exact: bool,
    tests: &HashMap<String, HashMap<String, TestState>>,
    packages: &HashMap<String, PackageState>,
) -> Result<GoEvent<'a>, serde_json::Error> {
    if exact {
        if let Some(run) = proof {
            if let Ok(record) = serde_json::from_str::<Record<'_>>(line) {
                if !run.observe(&record, tests, packages) {
                    *proof = None;
                }
                return Ok(GoEvent {
                    action: Cow::Borrowed(record.action),
                    package: Cow::Borrowed(record.package),
                    test: Cow::Owned(record.test.unwrap_or_default()),
                    output: Cow::Owned(record.output.unwrap_or_default()),
                    import_path: Cow::default(),
                    failed_build: Cow::default(),
                });
            }
        }
    }
    *proof = None;
    serde_json::from_str(line)
}

impl Run {
    fn observe(
        &mut self,
        record: &Record<'_>,
        tests: &HashMap<String, HashMap<String, TestState>>,
        packages: &HashMap<String, PackageState>,
    ) -> bool {
        static TIME: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"\A[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])T",
                r"(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?",
                r"(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\z",
            ))
            .unwrap()
        });
        static PACKAGE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\A[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*\z").unwrap());
        static TEST: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\ATest[A-Za-z0-9_]+\z").unwrap());
        static FOOTER_TIME: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\A[0-9]+\.[0-9]{3}s\n\z").unwrap());
        if self.finished || !TIME.is_match(record.time) {
            return false;
        }
        let fields = (
            record.action,
            record.test.as_deref(),
            record.output.as_deref(),
            record.elapsed.as_ref(),
        );
        let package = record.package;
        if self.package.is_empty() {
            if fields != ("start", None, None, None) || !PACKAGE.is_match(package) {
                return false;
            }
            self.package = package.to_owned();
            return true;
        }
        if self.package != package {
            return false;
        }
        let package_output = || packages.get(package).map_or("", |p| p.output.as_str());
        match (self.active.as_deref(), fields) {
            (None, ("run", Some(test), None, None))
                if TEST.is_match(test)
                    && !tests.contains_key(test)
                    && package_output().is_empty() =>
            {
                self.active = Some(test.to_owned());
                true
            }
            (active, ("output", test, Some(chunk), None)) => active == test && !chunk.is_empty(),
            (Some(active), (action @ ("pass" | "fail"), Some(test), None, Some(elapsed)))
                if active == test && elapsed.as_u64() == Some(0) =>
            {
                // Failed bodies are checked against the actual parsed finding below.
                if action == "pass"
                    && tests[test][package].output
                        != format!("=== RUN   {test}\n--- PASS: {test} (0.00s)\n")
                {
                    return false;
                }
                self.active = None;
                true
            }
            (None, ("fail", None, None, Some(elapsed)))
                if elapsed.as_f64().is_some_and(|v| v >= 0.0) =>
            {
                // Package elapsed is measured by a different timer from the footer.
                self.finished = package_output()
                    .strip_prefix(&format!("FAIL\nexit status 1\nFAIL\t{package}\t"))
                    .is_some_and(|time| FOOTER_TIME.is_match(time));
                self.finished
            }
            _ => false,
        }
    }
}

pub(super) fn failure_matches(
    package: &str,
    test: &str,
    output: &str,
    finding: &Map<String, Value>,
) -> bool {
    static FILE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\A[A-Za-z0-9_.-]+\.go\z").unwrap());
    let (Some(file), Some(line), Some(message)) = (
        finding.get("file").and_then(Value::as_str),
        finding.get("line").and_then(Value::as_u64),
        finding.get("message").and_then(Value::as_str),
    ) else {
        return false;
    };
    // Compare the entire assembled output to the parser's location and message.
    // A first located line alone says nothing about the rest of the test output.
    FILE.is_match(file)
        && (1..=9_007_199_254_740_991).contains(&line)
        && !message.is_empty()
        && !message
            .chars()
            .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}' | '\u{fffd}'))
        && output
            == format!("=== RUN   {test}\n    {file}:{line}: {message}\n--- FAIL: {test} (0.00s)\n")
        && finding.len() == 7
        && ["id", "testName", "testId"]
            .into_iter()
            .all(|key| finding.get(key).and_then(Value::as_str) == Some(test))
        && finding
            .get("details")
            .and_then(Value::as_str)
            .and_then(|details| {
                details
                    .strip_prefix("package: ")?
                    .strip_prefix(package)?
                    .strip_prefix('\n')
            })
            == Some(output)
}
