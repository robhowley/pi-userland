use super::json_support::{num_string, num_value, number_text, optional_string};
use super::xml_support::{read_report, Node};
use crate::common::{basename, relative, result, Context};
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::LazyLock;

#[derive(Clone, Default)]
struct Location {
    file: Option<String>,
    line: Option<f64>,
    message: Option<String>,
}
static LOCATIONS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
    r"^at\s+\S+\s+\(([^)]+\.(?:[jt]sx?|mjs|cjs)):([0-9]+):[0-9]+\)",
    r"^at\s+(.+?\.(?:[jt]sx?|mjs|cjs)):([0-9]+):[0-9]+$",
    r"^at\s+(.+?\.php):([0-9]+)$",
    r"^([^:\s]+\.[A-Za-z0-9_]+):([0-9]+):\s*(.*)",
    r"\bin ([^\s]+\.(?:cs|fs|vb)):line ([0-9]+)",
    r"^at (?:[A-Za-z0-9_.$]+/)?([A-Za-z0-9_.$]+)\.[A-Za-z0-9_]+\(([A-Za-z0-9_]+\.(?:java|kt|scala|groovy)):([0-9]+)\)$",
    r"^(.+?\.php):([0-9]+)$",
    r"(?:^#[0-9]+\s+)?(.+?\.php)\(([0-9]+)\)(?::|$)",
].iter().map(|p| Regex::new(p).unwrap()).collect()
});
static PHP_SKIP: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"^[A-Za-z0-9_]+::[A-Za-z0-9_]+",
        r"^at\s+.+?\.php:[0-9]+$",
        r"^.+?\.php:[0-9]+$",
    ]
    .iter()
    .map(|p| Regex::new(p).unwrap())
    .collect()
});
static CLASS_FILE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\.(?:[jt]sx?|mjs|cjs|py|rb|go|php|cs|fs|vb|java|kt|scala|groovy)$").unwrap()
});
static CLASS_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_$]+(?:\.[A-Za-z0-9_$]+)*$").unwrap());
static PANIC_SUFFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*\[.*\]$").unwrap());
static PANIC_FRAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([^:]+\.go):([0-9]+)").unwrap());
static ASSERTION_DIFF: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(Expected|Received|Actual)\s*:").unwrap());
static HEX_ENTITY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"&#[xX]([0-9a-fA-F]+);").unwrap());
static DEC_ENTITY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"&#([0-9]+);").unwrap());

fn location(file: String, line: &str, message: Option<String>) -> Location {
    Location {
        file: Some(file),
        line: Some(number_text(line)),
        message,
    }
}
fn body_location(text: &str, classname: Option<&str>) -> Option<Location> {
    let lines: Vec<_> = text
        .split('\n')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    for regex in &LOCATIONS[0..2] {
        for line in &lines {
            if let Some(m) = regex.captures(line) {
                if !m[1].contains("node_modules") {
                    return Some(location(basename(&m[1]), &m[2], None));
                }
            }
        }
    }
    for line in &lines {
        if let Some(m) = LOCATIONS[2].captures(line) {
            return Some(location(m[1].into(), &m[2], None));
        }
    }
    for line in &lines {
        if let Some(m) = LOCATIONS[3].captures(line) {
            return Some(location(
                m[1].into(),
                &m[2],
                if m[3].is_empty() {
                    None
                } else {
                    Some(m[3].into())
                },
            ));
        }
    }
    for line in &lines {
        if let Some(m) = LOCATIONS[4].captures(line) {
            return Some(location(basename(&m[1]), &m[2], None));
        }
    }
    let prefixes = [
        "java.",
        "javax.",
        "sun.",
        "com.sun.",
        "org.junit.",
        "org.opentest4j.",
        "junit.",
    ];
    let simple_class = classname.and_then(|s| s.rsplit('.').next());
    let mut first = None;
    for line in &lines {
        if let Some(m) = LOCATIONS[5].captures(line) {
            // Prefer the testcase's qualified class; preserve short-name reports.
            if classname.is_some_and(|name| !name.is_empty() && name == &m[1])
                || simple_class.is_some_and(|name| !name.is_empty() && name == &m[1])
            {
                return Some(location(m[2].into(), &m[3], None));
            }
            if first.is_none() && !prefixes.iter().any(|p| m[1].starts_with(p)) {
                first = Some(location(m[2].into(), &m[3], None));
            }
        }
    }
    if first.is_some() {
        return first;
    }
    let php_message = || {
        lines
            .iter()
            .find(|line| !PHP_SKIP.iter().any(|r| r.is_match(line)))
            .map(|s| (*s).to_owned())
    };
    for regex in &LOCATIONS[6..8] {
        for line in &lines {
            if let Some(m) = regex.captures(line) {
                return Some(location(m[1].into(), &m[2], php_message()));
            }
        }
    }
    None
}
fn panic_info(text: &str, test_name: &str) -> Option<Location> {
    let lines: Vec<_> = text.split('\n').collect();
    let panic = lines
        .iter()
        .find(|s| s.trim().starts_with("panic:"))?
        .trim();
    let message = PANIC_SUFFIX
        .replace(panic.strip_prefix("panic:").unwrap().trim_start(), "")
        .trim()
        .to_owned();
    let marker = format!(".{test_name}(");
    for pair in lines.windows(2) {
        if pair[0].contains(&marker) {
            if let Some(m) = PANIC_FRAME.captures(pair[1].trim()) {
                return Some(location(
                    m[1].rsplit('/').next().unwrap_or("").into(),
                    &m[2],
                    Some(message),
                ));
            }
        }
    }
    Some(Location {
        message: Some(message),
        ..Location::default()
    })
}
fn classname_file(classname: Option<&str>) -> Option<String> {
    let classname = classname.filter(|s| !s.is_empty())?;
    let normalized = classname.replace('\\', "/");
    if CLASS_FILE.is_match(&normalized) {
        return Some(normalized);
    }
    if normalized.contains('/') {
        return None;
    }
    CLASS_NAME
        .is_match(classname)
        .then(|| format!("{}.java", classname.replace('.', "/")))
}
fn resolve_file(tc: &Node, suite: &Node, cwd: &str) -> Option<String> {
    let raw = tc
        .attr("file")
        .or_else(|| suite.attr("file"))
        .and_then(|s| s.split("::").next());
    if let Some(raw) = raw.filter(|s| !s.is_empty()) {
        Some(relative(cwd, raw))
    } else {
        classname_file(tc.attr("classname"))
    }
}
fn is_php(file: Option<&str>) -> bool {
    file.is_some_and(|s| {
        s.split("::")
            .next()
            .unwrap_or("")
            .replace('\\', "/")
            .ends_with(".php")
    })
}
fn decode_entities(s: &str) -> String {
    let decode = |digits: &str, radix| {
        let n = u64::from_str_radix(digits, radix).unwrap_or(0) as u16;
        char::from_u32(n as u32).unwrap_or('\u{fffd}').to_string()
    };
    let hex = HEX_ENTITY.replace_all(s, |c: &regex::Captures<'_>| decode(&c[1], 16));
    DEC_ENTITY
        .replace_all(&hex, |c: &regex::Captures<'_>| decode(&c[1], 10))
        .into_owned()
}
fn process_suite(suite: &Node, ctx: &Context, failures: &mut Vec<Value>) -> Result<(), String> {
    for (tc, problem) in suite.children_named("testcase").flat_map(|tc| {
        tc.children
            .iter()
            .filter(|problem| matches!(problem.name.as_str(), "failure" | "error"))
            .map(move |problem| (tc, problem))
    }) {
        // Element presence marks failure independently of its textual content.
        let empty_problem = problem.body().is_empty();
        let body = (!empty_problem).then(|| problem.body());
        let body_loc = body.and_then(|s| body_location(s, tc.attr("classname")));
        let panic = if body_loc.is_none() {
            suite
                .child("system-out")
                .filter(|n| !n.body().is_empty())
                .and_then(|n| {
                    tc.attr("name")
                        .filter(|s| !s.is_empty())
                        .and_then(|name| panic_info(n.body(), name))
                })
        } else {
            None
        };
        let file = if tc
            .attr("file")
            .or_else(|| suite.attr("file"))
            .is_some_and(|s| !s.is_empty())
        {
            resolve_file(tc, suite, &ctx.cwd)
        } else {
            body_loc
                .as_ref()
                .and_then(|l| l.file.clone())
                .or_else(|| panic.as_ref().and_then(|l| l.file.clone()))
                .or_else(|| resolve_file(tc, suite, &ctx.cwd))
        };
        let tc_line = tc.attr("line").map(number_text);
        let body_line = body_loc.as_ref().and_then(|l| l.line);
        let panic_line = panic.as_ref().and_then(|l| l.line);
        let prefer_body = is_php(file.as_deref())
            || is_php(tc.attr("file"))
            || is_php(suite.attr("file"))
            || is_php(body_loc.as_ref().and_then(|l| l.file.as_deref()));
        let line = if prefer_body {
            body_line.or(panic_line).or(tc_line)
        } else {
            tc_line.or(body_line).or(panic_line)
        };
        let mut id_parts = Vec::new();
        if let Some(file) = file.as_ref().filter(|s| !s.is_empty()) {
            id_parts.push(file.clone());
        }
        if let Some(line) = line.filter(|n| *n != 0.0 && !n.is_nan()) {
            id_parts.push(num_string(line));
        }
        if let Some(name) = tc.attr("name").filter(|s| !s.is_empty()) {
            id_parts.push(name.to_owned());
        }
        let id = if id_parts.is_empty() {
            failures.len().to_string()
        } else {
            id_parts.join(":")
        };
        let problem_message = problem.attr("message");
        let raw = if problem_message.is_some_and(|s| !s.is_empty() && s.to_lowercase() != "failed")
        {
            problem_message.map(str::to_owned)
        } else {
            body_loc
                .as_ref()
                .and_then(|l| l.message.clone())
                .or_else(|| panic.as_ref().and_then(|l| l.message.clone()))
                .or_else(|| body.map(|s| s.trim().split('\n').next().unwrap_or("").to_owned()))
                .or_else(|| problem_message.map(str::to_owned))
        };
        let raw = raw.filter(|s| !s.is_empty()).or_else(|| {
            empty_problem.then(|| {
                if problem.name == "error" {
                    "test error".into()
                } else {
                    "test failed".into()
                }
            })
        });
        let message = raw.filter(|s| !s.is_empty()).map(|raw| {
            let raw = tc
                .attr("name")
                .filter(|name| !name.is_empty())
                .and_then(|name| raw.strip_prefix(name))
                .map(|s| s.trim_start().to_owned())
                .unwrap_or(raw);
            let decoded = decode_entities(&raw);
            if let Some(body) = body.filter(|_| {
                !decoded.contains("Expected")
                    && !decoded.contains("Received")
                    && !decoded.contains("Actual")
            }) {
                let diff: Vec<_> = body
                    .split('\n')
                    .map(str::trim)
                    .filter(|l| ASSERTION_DIFF.is_match(l))
                    .collect();
                if !diff.is_empty() {
                    return format!("{decoded}\n{}", diff.join("\n"));
                }
            }
            decoded
        });
        let mut out = Map::new();
        out.insert("id".into(), Value::String(id));
        optional_string(&mut out, "file", file);
        if let Some(line) = line.filter(|n| !n.is_nan()) {
            out.insert("line".into(), num_value(line));
        }
        optional_string(&mut out, "message", message);
        optional_string(&mut out, "rule", problem.attr("type").map(str::to_owned));
        failures.push(Value::Object(out));
    }
    for child in suite.children_named("testsuite") {
        process_suite(child, ctx, failures)?;
    }
    Ok(())
}
fn count_attr(node: &Node, name: &str) -> Option<f64> {
    node.attr(name)
        .map(number_text)
        .filter(|n| n.is_finite() && *n >= 0.0 && n.fract() == 0.0)
}

fn suite_counts(suite: &Node) -> [f64; 4] {
    let mut counts = [
        suite.direct_cases.tests as f64,
        suite.direct_cases.failures as f64,
        suite.direct_cases.errors as f64,
        suite.direct_cases.skipped as f64,
    ];
    for child in suite.children_named("testsuite") {
        let nested = suite_counts(child);
        for (total, value) in counts.iter_mut().zip(nested) {
            *total += value;
        }
    }
    // A suite's declared totals already include its nested suites.
    for (index, name) in ["tests", "failures", "errors", "skipped"]
        .iter()
        .enumerate()
    {
        if let Some(value) = count_attr(suite, name) {
            counts[index] = value;
        }
    }
    counts
}

// Return a lower bound and whether the represented total is complete.
// Failure and error outcomes can overlap on one test, so count them separately.
fn represented_outcome(node: &Node, name: &str) -> (f64, bool) {
    let mut known = node.direct_cases.tests > 0;
    let mut complete = true;
    let mut total = match name {
        "failures" => node.direct_cases.failures,
        "errors" => node.direct_cases.errors,
        "skipped" => node.direct_cases.skipped,
        _ => unreachable!(),
    } as f64;
    for child in node.children_named("testsuite") {
        let (count, comparable) = count_attr(child, name)
            .map(|count| (count, true))
            .unwrap_or_else(|| represented_outcome(child, name));
        total += count;
        known = true;
        complete &= comparable;
    }
    (total, known && complete)
}

fn minimum_tests(node: &Node) -> f64 {
    count_attr(node, "tests").unwrap_or_else(|| {
        node.direct_cases.minimum_tests() as f64
            + node
                .children_named("testsuite")
                .map(minimum_tests)
                .sum::<f64>()
    })
}

fn check_counts(node: &Node, source: &str, issues: &mut Vec<String>) -> bool {
    let mut ambiguous = node
        .children_named("testcase")
        .any(|case| case.child("failure").is_some() && case.child("error").is_some());
    for child in node.children_named("testsuite") {
        ambiguous |= check_counts(child, source, issues);
    }
    for name in ["tests", "failures", "errors", "skipped"] {
        if node.attr(name).is_some() && count_attr(node, name).is_none() {
            issues.push(format!("invalid {name} count in report {source:?}"));
        }
    }
    for name in ["failures", "errors", "skipped"] {
        if let Some(declared) = count_attr(node, name) {
            if count_attr(node, "tests").is_some_and(|tests| declared > tests) {
                issues.push(format!(
                    "partial report {source:?}: {name} exceed total tests"
                ));
            }
            let (represented, complete) = represented_outcome(node, name);
            if declared < represented || (complete && declared > represented) {
                issues.push(format!(
                    "partial report {source:?}: declared {} {name}, represented {} {name}",
                    num_string(declared),
                    num_string(represented)
                ));
            }
        }
    }
    // Compare testcase counts only, never problem elements against test totals.
    // Aggregate-only reports are valid and do not promise testcase records.
    let represented = node.direct_cases.tests as f64
        + node
            .children_named("testsuite")
            .map(|child| suite_counts(child)[0])
            .sum::<f64>();
    if represented > 0.0 {
        if let Some(declared) = count_attr(node, "tests") {
            if declared > represented {
                issues.push(format!("partial report {source:?}: declared {} tests, represented {} testcases/aggregate tests", num_string(declared), num_string(represented)));
            } else if declared < represented {
                // Pytest can emit call/teardown records for the same test.
                // Only matching testcase identities can explain extra records.
                let minimum = node.direct_cases.minimum_tests() as f64
                    + node
                        .children_named("testsuite")
                        .map(minimum_tests)
                        .sum::<f64>();
                if declared < minimum {
                    issues.push(format!("partial report {source:?}: declared {} tests, represented at least {} distinct testcases/aggregate tests", num_string(declared), num_string(minimum)));
                }
                ambiguous = true;
            }
        }
    }
    ambiguous
}

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let sources: Vec<&str> = if ctx.artifact_paths.is_empty() {
        vec![&ctx.stdout_path]
    } else {
        ctx.artifact_paths.iter().map(String::as_str).collect()
    };
    let mut tests = 0.0;
    let mut failed = 0.0;
    let mut errors = 0.0;
    let mut skipped = 0.0;
    let mut failures = Vec::new();
    let mut issues = Vec::new();
    let mut valid_reports = 0;
    let mut ambiguous = false;
    for source in sources {
        let (doc, error) = match read_report(source) {
            Ok(report) => report,
            Err(error) => {
                issues.push(error);
                continue;
            }
        };
        if let Some(error) = error {
            issues.push(error);
        }
        if doc.children.len() != 1
            || !doc.text.trim().is_empty()
            || !matches!(doc.children[0].name.as_str(), "testsuite" | "testsuites")
        {
            issues.push(format!(
                "wrong-format JUnit report {source:?}: expected testsuite or testsuites root"
            ));
            continue;
        }
        valid_reports += 1;
        ambiguous |= check_counts(&doc.children[0], source, &mut issues);
        let suites: Vec<&Node> = match doc.child("testsuites") {
            Some(root) if root.children_named("testsuite").next().is_some() => {
                root.children_named("testsuite").collect()
            }
            _ => doc.children_named("testsuite").collect(),
        };
        let mut counts = [0.0; 4];
        for suite in &suites {
            let local = suite_counts(suite);
            for (total, value) in counts.iter_mut().zip(local) {
                *total += value;
            }
        }
        if let Some(container) = doc.child("testsuites") {
            // Some reporters put totals only on the container. Prefer a suite's
            // own declared totals when present, and otherwise use the container.
            for (index, name) in ["tests", "failures", "errors", "skipped"]
                .iter()
                .enumerate()
            {
                if !suites.iter().any(|suite| count_attr(suite, name).is_some()) {
                    if let Some(value) = count_attr(container, name) {
                        counts[index] = value;
                    }
                }
            }
        }
        if counts[3] > counts[0] {
            issues.push(format!(
                "partial report {source:?}: skipped tests exceed total tests"
            ));
        }
        tests += counts[0];
        failed += counts[1];
        errors += counts[2];
        skipped += counts[3];
        for suite in suites {
            process_suite(suite, ctx, &mut failures)?;
        }
    }
    let problems = failed + errors;
    let summary = if !issues.is_empty() || ambiguous || problems + skipped > tests {
        format!(
            "reported: {} tests, {} failures, {} errors, {} skipped",
            num_string(tests),
            num_string(failed),
            num_string(errors),
            num_string(skipped)
        )
    } else if problems > 0.0 {
        format!(
            "{} failed, {} passed",
            num_string(problems),
            num_string(tests - problems - skipped)
        )
    } else {
        format!("{} passed", num_string(tests - skipped))
    };
    let summary = if skipped > 0.0 && issues.is_empty() && !ambiguous && problems + skipped <= tests
    {
        format!("{summary}, {} skipped", num_string(skipped))
    } else {
        summary
    };
    let summary = if issues.is_empty() {
        summary
    } else if valid_reports == 0 {
        issues.join("; ")
    } else {
        format!("partial report results; {summary}; {}", issues.join("; "))
    };
    Ok(result(
        "junit",
        if !issues.is_empty() {
            "error"
        } else if problems > 0.0 || !failures.is_empty() {
            "fail"
        } else {
            "pass"
        },
        summary,
        failures,
        ctx,
    ))
}
