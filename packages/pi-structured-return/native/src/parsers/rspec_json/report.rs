//! Stock JSONFormatter emits one object. In mixed stdout accept only complete
//! plain side lines (or a standalone, scalar-valued application JSON object).
//! Never restart the decoder inside a malformed object or array.
use super::{add_frames, failure, totals_match};
use crate::common::{result, trim, trim_start, Context};
use regex::Regex;
use serde::de::{value::MapAccessDeserializer, IgnoredAny, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Map, Value};
use std::{fmt, marker::PhantomData, sync::LazyLock};

const MIXED_LIMIT: usize = 1024 * 1024;
const SIDE_LIMIT: usize = 16 * 1024;

// Derived structs also deserialize from positional arrays. JSONFormatter
// emits named objects for these records, including the nested ones.
struct Object<T>(T);
impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Named<T>(PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for Named<T> {
            type Value = Object<T>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("an RSpec JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                T::deserialize(MapAccessDeserializer::new(map)).map(Object)
            }
        }
        d.deserialize_map(Named(PhantomData))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Report {
    version: String,
    examples: Vec<Object<Example>>,
    summary: Object<Summary>,
    summary_line: String,
    #[serde(default)]
    messages: Vec<String>,
    #[serde(default, rename = "seed", deserialize_with = "present_seed")]
    has_seed: bool,
    #[serde(default, deserialize_with = "profile")]
    profile: bool,
}

fn present_seed<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    IgnoredAny::deserialize(d).map(|_| true)
}

// Ruby Integers have no fixed width. Only for a report with a seed, locate
// its top-level JSON token without converting it through f64 or a JS number.
// Use the JSON decoder to skip nested values and decode escaped field names.
fn integer_seed(report: &str) -> Option<&str> {
    let mut fields = report.strip_prefix('{')?;
    loop {
        let mut key = serde_json::Deserializer::from_str(fields).into_iter::<String>();
        let name = key.next()?.ok()?;
        let value = fields[key.byte_offset()..]
            .trim_start()
            .strip_prefix(':')?
            .trim_start();
        let mut token = serde_json::Deserializer::from_str(value).into_iter::<IgnoredAny>();
        token.next()?.ok()?;
        let (raw, rest) = value.split_at(token.byte_offset());
        if name == "seed" {
            let digits = raw.strip_prefix('-').unwrap_or(raw);
            return (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
                .then_some(raw);
        }
        fields = rest.trim_start().strip_prefix(',')?;
    }
}

// The profile is additional output, not a second source of test outcomes.
// Validate its stock fields before recovering a mixed report. The full table
// stays in saved stdout; the handler supplies that source alongside findings.
fn profile<'de, D: Deserializer<'de>>(d: D) -> Result<bool, D::Error> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Profile {
        examples: Vec<Object<Example>>,
        slowest: f64,
        total: f64,
        #[serde(default)]
        groups: Vec<Object<Group>>,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Group {
        location: String,
        #[serde(rename = "description")]
        _description: String,
        start: String,
        count: u64,
        total_time: f64,
        average: f64,
    }
    let Object(p) = Object::<Profile>::deserialize(d)?;
    if p.slowest < 0.0
        || p.total < 0.0
        || !p.examples.iter().all(|Object(e)| {
            e.line_number > 0
                && e.run_time >= 0.0
                && e.exception.is_none()
                && matches!(e.status.as_str(), "passed" | "failed" | "pending")
        })
        || !p.groups.iter().all(|Object(g)| {
            !g.location.is_empty()
                && !g.start.is_empty()
                && g.count > 0
                && g.average >= 0.0
                && g.total_time >= 0.0
        })
    {
        return Err(serde::de::Error::custom("invalid RSpec profile"));
    }
    Ok(true)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Summary {
    example_count: usize,
    failure_count: usize,
    pending_count: usize,
    errors_outside_of_examples_count: u32,
    duration: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Example {
    id: String,
    status: String,
    #[serde(rename = "description")]
    _description: String,
    full_description: String,
    file_path: String,
    line_number: u32,
    run_time: f64,
    pending_message: Option<String>,
    exception: Option<Object<Exception>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Exception {
    class: String,
    message: String,
    backtrace: Vec<String>,
}

fn safe(s: &str, multiline: bool) -> bool {
    static UNSAFE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{C}&&[^\t\n]]|[\u2028\u2029\uFFFD]").unwrap());
    !UNSAFE.is_match(s) && (multiline || (!s.is_empty() && !s.contains(['\t', '\n'])))
}

// JSON-looking fragments in free text might be another report, even without
// a separating LF. Braces in ordinary prose are not themselves JSON.
fn side_line(line: &str) -> bool {
    static OBJECT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"\{\s*["}]|[\[{]\s*$"#).unwrap());
    let line = line.trim();
    if line.starts_with('{') {
        return serde_json::from_str::<Map<String, Value>>(line).is_ok_and(|map| {
            !map.is_empty()
                && map.iter().all(|(k, v)| {
                    !matches!(
                        k.as_str(),
                        "examples" | "summary" | "version" | "summary_line"
                    ) && !v.is_object()
                        && !v.is_array()
                })
        });
    }
    !line.starts_with(['[', '"', '}', ']']) && !OBJECT.is_match(line)
}

pub(super) fn parse(stdout: &str, ctx: &Context) -> Option<Value> {
    let leading = stdout.len() - trim_start(stdout).len();
    let mut start = leading;
    let mixed = stdout.len() <= MIXED_LIMIT;
    loop {
        let rest = &stdout[start..];
        if rest.starts_with('{') {
            let mut decoder = serde_json::Deserializer::from_str(rest).into_iter::<Report>();
            if let Some(Ok(report)) = decoder.next() {
                let end = start + decoder.byte_offset();
                let suffix = &stdout[end..];
                let covered = (start == 0 && suffix.is_empty())
                    || (mixed
                        && start <= SIDE_LIMIT
                        && suffix.len() <= SIDE_LIMIT
                        && safe(&stdout[..start], true)
                        && safe(suffix, true)
                        && suffix.split('\n').all(side_line));
                // Whitespace around a whole report can preclude the compact
                // spelling without invalidating its semantic result.
                if !covered && !(start == leading && trim(suffix).is_empty()) {
                    return None;
                }
                let seed = if report.has_seed {
                    Some(integer_seed(&stdout[start..end])?)
                } else {
                    None
                };
                return report.result(ctx, start, end, covered, seed);
            }
        }
        if !mixed {
            return None;
        }
        let (line, _) = rest.split_once('\n')?;
        start += line.len() + 1;
        if start > SIDE_LIMIT || !safe(line, true) || !side_line(line) {
            return None;
        }
    }
}

impl Report {
    fn result(
        self,
        ctx: &Context,
        start: usize,
        end: usize,
        covered: bool,
        seed: Option<&str>,
    ) -> Option<Value> {
        let Object(s) = self.summary;
        let outside = s.errors_outside_of_examples_count;
        if self.version != "3.13.6"
            || s.duration < 0.0
            || s.example_count != self.examples.len()
            || totals_match(
                &self.summary_line,
                [
                    s.example_count as u64,
                    s.failure_count as u64,
                    s.pending_count as u64,
                    u64::from(outside),
                ],
            ) != Some(true)
        {
            return None;
        }
        let mut inline = covered
            && self.messages.iter().all(|m| safe(m, true))
            && (outside == 0
                || self
                    .messages
                    .iter()
                    .any(|m| m.lines().filter(|l| !l.trim().is_empty()).nth(1).is_some()));
        static ID: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\A(?s:(.+))\[[0-9]+(?::[0-9]+)*\]\z").unwrap());
        let mut entries = Vec::new();
        let mut failures = Vec::new();
        let mut pending = 0;
        for Object(e) in self.examples {
            let path = ID.captures(&e.id)?.get(1)?.as_str();
            if e.file_path.is_empty() || e.line_number == 0 || e.run_time < 0.0 {
                return None;
            }
            if e.status == "passed" && e.exception.is_none() && e.pending_message.is_none() {
                continue;
            }
            // These checks authorize a spelling, not a test result. Passing
            // descriptions aren't printed; failed ones can use the detailed view.
            inline &= [&e.id, &e.file_path, &e.full_description]
                .iter()
                .all(|s| safe(s, false))
                && e.pending_message.as_ref().is_none_or(|m| safe(m, true));
            let mut entry = Map::new();
            if path != e.file_path {
                entry.insert("definitionFile".into(), json!(e.file_path));
            }
            if let Some(reason) = e.pending_message {
                entry.insert("reason".into(), json!(reason));
            }
            match (e.status.as_str(), e.exception) {
                ("pending", None) => {
                    pending += 1;
                    entry.insert(
                        "pending".into(),
                        json!({"id":e.id,"name":e.full_description,"line":e.line_number}),
                    );
                }
                ("failed", Some(Object(ex))) => {
                    inline &= safe(&ex.class, false)
                        && safe(&ex.message, true)
                        && ex.backtrace.iter().all(|s| safe(s, false));
                    let mut f = failure(
                        ctx,
                        &e.file_path,
                        Some(&e.id.into()),
                        Some(&e.full_description.into()),
                        Some(&e.line_number.into()),
                    );
                    f.insert("rule".into(), ex.class.into());
                    f.insert("message".into(), ex.message.into());
                    add_frames(&mut f, &ex.backtrace, ctx);
                    failures.push(Value::Object(f));
                }
                _ => return None,
            }
            entries.push(Value::Object(entry));
        }
        if failures.len() != s.failure_count || pending != s.pending_count {
            return None;
        }
        let failed = failures.len();
        let mut counts = Vec::new();
        if failed > 0 {
            counts.push(format!("{failed} failed"));
        }
        counts.push(if s.example_count == 0 {
            "0 examples".into()
        } else {
            format!("{} passed", s.example_count - failed - pending)
        });
        if pending > 0 {
            counts.push(format!("{pending} pending"));
        }
        if outside > 0 {
            counts.push(format!(
                "{outside} error{} outside examples",
                if outside == 1 { "" } else { "s" }
            ));
        }
        let status = if failed > 0 || outside > 0 {
            "fail"
        } else {
            "pass"
        };
        let mut r = result("rspec", status, counts.join(", "), failures, ctx);
        // Actual reporter diagnostics are not optional display proof.
        if !self.messages.is_empty() {
            r["rspecMessages"] = json!(self.messages);
        }
        if inline {
            r["rspecDisplay"] = json!({"entries":entries, "start":start, "end":end, "seed":seed});
            if self.profile {
                r["rspecDisplay"]["profile"] = json!(true);
            }
        }
        Some(r)
    }
}
