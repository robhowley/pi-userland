use super::json_support::{num_string, num_value, number_text, optional_string};
use super::xml_support::{read_report, Node};
use crate::common::{relative, result, Context};
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::LazyLock;

mod pytest_display;

#[derive(Clone, Default)]
struct Location {
    file: Option<String>,
    line: Option<f64>,
    column: Option<f64>,
    message: Option<String>,
}
static LOCATIONS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
    r"^at\s+\S+\s+\(([^)]+\.(?:[jt]sx?|mjs|cjs)):([0-9]+):([0-9]+)\)",
    r"^at\s+(.+?\.(?:[jt]sx?|mjs|cjs)):([0-9]+):([0-9]+)$",
    r"^at\s+(.+?\.php):([0-9]+)$",
    r"^(.+?\.[A-Za-z0-9_]+):([0-9]+):\s*(.*)",
    r"\bin (.+?\.(?:cs|fs|vb)):line ([0-9]+)",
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
static PANIC_SUFFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*\[.*\]$").unwrap());
static PANIC_FRAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([^:]+\.go):([0-9]+)").unwrap());

fn location(file: String, line: &str, message: Option<String>) -> Location {
    Location {
        file: Some(file),
        line: Some(number_text(line)),
        column: None,
        message,
    }
}
fn body_location(text: &str, pytest: bool) -> Option<Location> {
    let lines: Vec<_> = text
        .split('\n')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|s| !pytest || !s.starts_with("E   ") && !PYTEST_SHORT_FRAME.is_match(s))
        .collect();
    for line in &lines {
        for regex in &LOCATIONS[0..2] {
            if let Some(m) = regex.captures(line) {
                if !m[1].contains("node_modules") {
                    let mut found = location(m[1].into(), &m[2], None);
                    found.column = Some(number_text(&m[3]));
                    return Some(found);
                }
            }
        }
    }
    for line in &lines {
        if let Some(m) = LOCATIONS[2].captures(line) {
            return Some(location(m[1].into(), &m[2], None));
        }
    }
    let mut found = None;
    for line in &lines {
        if let Some(m) = LOCATIONS[3].captures(line) {
            found = Some(location(
                m[1].into(),
                &m[2],
                if m[3].is_empty() {
                    None
                } else {
                    Some(m[3].into())
                },
            ));
            // Pytest ends with the exception origin. Other producers retain
            // their existing first diagnostic location.
            if !pytest {
                break;
            }
        }
    }
    if found.is_some() {
        return found;
    }
    for line in &lines {
        if let Some(m) = LOCATIONS[4].captures(line) {
            return Some(location(m[1].into(), &m[2], None));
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
    for line in &lines {
        if let Some(m) = LOCATIONS[5].captures(line) {
            if !prefixes.iter().any(|p| m[1].starts_with(p)) {
                return Some(location(m[2].into(), &m[3], None));
            }
        }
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
                return Some(location(m[1].into(), &m[2], Some(message)));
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
    None
}
fn resolve_file(tc: &Node, suite: &Node, cwd: &str, pytest: bool) -> Option<String> {
    let raw = tc
        .attr("file")
        .or_else(|| suite.attr("file"))
        .and_then(|s| s.split("::").next());
    if let Some(raw) = raw.filter(|s| !s.is_empty()) {
        Some(relative(cwd, raw))
    } else if pytest {
        None
    } else {
        classname_file(tc.attr("classname")).map(|f| relative(cwd, &f))
    }
}

static PYTEST_DEFINITION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*(?:async )?def ([A-Za-z_][A-Za-z0-9_]*)\(").unwrap());
static PYTEST_FRAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.+\.py):([0-9]+):(?: .*)?$").unwrap());
static PYTEST_SHORT_FRAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^([^:\s<>][^:\r\n]*\.py):([1-9][0-9]*): in ",
        r"([_\p{XID_Start}]\p{XID_Continue}*|<[a-z_]+>)$",
    ))
    .unwrap()
});
static PYTEST_CHAIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"\r?\n\r?\n(?:The above exception was the direct cause of the following exception:",
        r"|During handling of the above exception, another exception occurred:)\r?\n",
    ))
    .unwrap()
});

// Short tracebacks put each frame before its indented source, with E rows on
// the last frame. Once recognized, an ambiguous run must not use loose footers.
fn pytest_short_locations(
    text: &str,
    name: Option<&str>,
) -> Option<(Option<Location>, Option<Location>)> {
    let mut lines = PYTEST_CHAIN.split(text).last()?.lines().peekable();
    let first = lines.peek()?;
    if first.starts_with("E   ") || !PYTEST_SHORT_FRAME.is_match(first) {
        return None;
    }
    let function = name.and_then(|name| name.split('[').next());
    let mut origin = None;
    let mut test = None;
    let mut named_frames = 0;
    while let Some(line) = lines.next() {
        if line.starts_with("E   ") {
            if lines.all(|line| line.starts_with("E   ")) {
                return Some((origin, test.filter(|_| named_frames == 1)));
            }
            break;
        }
        if line.starts_with("    ") {
            continue;
        }
        let Some(frame) = PYTEST_SHORT_FRAME.captures(line) else {
            break;
        };
        if !lines.peek().is_some_and(|line| line.starts_with("    ")) {
            break;
        }
        let site = location(frame[1].into(), &frame[2], None);
        if Some(&frame[3]) == function {
            named_frames += 1;
            test = Some(site.clone());
        }
        origin = Some(site);
    }
    Some((None, None))
}

fn pytest_test_location(text: &str, name: &str) -> Option<Location> {
    // Parameter text cannot occur in a Python function identifier. Use only the
    // source definition and its own footer, never classname-to-path inference.
    let function = name.split('[').next()?;
    let mut matches_test = false;
    for line in text.lines() {
        if let Some(definition) = PYTEST_DEFINITION.captures(line) {
            matches_test = &definition[1] == function;
        }
        if let Some(frame) = PYTEST_FRAME.captures(line) {
            if matches_test && !line.starts_with("E   ") && !PYTEST_SHORT_FRAME.is_match(line) {
                return Some(location(frame[1].into(), &frame[2], None));
            }
            matches_test = false;
        }
    }
    None
}

// Only the usual long traceback with one test frame and at most one helper.
// Any additional frame, source context, locals block, or diagnostic lines
// outside this shape leave the whole body inline.
static PYTEST_ASSERTION_BODY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"\A(?:async )?def (?P<test>[A-Za-z_][A-Za-z0-9_]*)\([^\n]*\):\n",
        r"(?:> +(?P<call>[^\n]+)\n\n(?P<call_site>[^:\n]+\.py:[1-9][0-9]*): *\n_(?: _)+ *\n\n",
        r"(?P<args>[A-Za-z_][A-Za-z0-9_]* = [^\n]+)\n\n",
        r"    def (?P<helper>[A-Za-z_][A-Za-z0-9_]*)\((?P<parameters>[^\n]*)\):\n)?",
        r"(?P<source>> +(?P<assertion>assert [^\n]+)(?:\n +\^+)?)\n",
        r"(?P<exception>E +(?:assert [^\n]+|AssertionError: [^\n]+(?:\nE +assert [^\n]+)?))\n\n",
        r"(?P<origin_site>[^:\n]+\.py:[1-9][0-9]*): AssertionError\z",
    ))
    .unwrap()
});

fn compact_pytest_assertion(
    body: &str,
    name: &str,
    message: &str,
    site: &str,
    origin_site: &str,
) -> Option<String> {
    let trace = PYTEST_ASSERTION_BODY.captures(body)?;
    let footer = &trace["origin_site"];
    // Drop footers only when the displayed locations match their raw coordinates.
    if Some(&trace["test"]) != name.split('[').next()
        || footer != origin_site
        || trace.name("call_site").map_or(footer, |m| m.as_str()) != site
        || !trace["exception"]
            .split('\n')
            .map(|line| line[1..].trim_start_matches(' '))
            .eq(message.split('\n'))
    {
        return None;
    }
    // A caret needs its original source and indentation, even when the
    // message already includes the assertion text.
    let source = &trace["source"];
    let assertion = if source.contains('\n') {
        source
    } else {
        &trace["assertion"]
    };
    Some(
        ["call", "args"]
            .iter()
            .filter_map(|key| trace.name(key).map(|part| part.as_str()))
            .chain([assertion])
            .filter(|part| !message.split('\n').any(|line| line == *part))
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

fn process_suite(
    suite: &Node,
    ctx: &Context,
    pytest: bool,
    compact_assertions: bool,
    failures: &mut Vec<Value>,
    skipped: &mut Vec<Value>,
) -> Result<(), String> {
    for (tc, problem) in suite.children_named("testcase").flat_map(|tc| {
        tc.children
            .iter()
            .filter(|problem| {
                matches!(
                    problem.name.as_str(),
                    "failure"
                        | "error"
                        | "skipped"
                        | "flakyFailure"
                        | "flakyError"
                        | "rerunFailure"
                        | "rerunError"
                )
            })
            .map(move |problem| (tc, problem))
    }) {
        let is_skipped = problem.name == "skipped";
        // Element presence identifies an outcome even without textual content.
        let details = std::iter::once(problem.text.clone())
            .chain(problem.children.iter().map(|child| {
                if child.name == "stackTrace" {
                    child.text.clone()
                } else {
                    format!("{}:\n{}", child.name, child.text)
                }
            }))
            .filter(|text| !text.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        let empty_problem = details.is_empty();
        let body = (!empty_problem).then_some(details.trim());
        let (body_loc, test_frame) = body.map_or((None, None), |text| {
            if pytest {
                let name = tc.attr("name");
                if !is_skipped {
                    if let Some(sites) = pytest_short_locations(&details, name) {
                        return sites;
                    }
                }
                return (
                    body_location(text, true),
                    name.and_then(|name| pytest_test_location(text, name)),
                );
            }
            // Java reports can supply both the named test frame and a distinct
            // throwing frame without an explicit testcase file attribute.
            let test = (|| {
                let class = tc.attr("classname")?;
                let name = tc.attr("name")?;
                let marker = format!(".{name}(");
                text.lines()
                    .filter(|line| line.contains(&marker))
                    .find_map(|line| {
                        let frame = LOCATIONS[5].captures(line.trim())?;
                        (class == &frame[1] || Some(&frame[1]) == class.rsplit('.').next())
                            .then(|| location(frame[2].into(), &frame[3], None))
                    })
            })();
            (body_location(text, false), test)
        });
        let panic = if !is_skipped && body_loc.is_none() {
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
        let origin = body_loc.as_ref().or(panic.as_ref());
        let origin_file = origin
            .filter(|_| !is_skipped)
            .and_then(|l| l.file.as_ref())
            .map(|f| relative(&ctx.cwd, f));
        let declared_file = resolve_file(tc, suite, &ctx.cwd, pytest);
        let (file, line, column) = if declared_file.is_some() {
            let tc_line = tc.attr("line").map(number_text).map(|line| {
                // Pytest's xunit1 line attribute is zero-based. Only use the
                // producer signature, not a Python-looking classname.
                if pytest {
                    line + 1.0
                } else {
                    line
                }
            });
            // Only borrow stack coordinates when they identify this same file.
            let same_file = origin.filter(|l| {
                l.file
                    .as_ref()
                    .is_some_and(|f| Some(relative(&ctx.cwd, f)) == declared_file)
            });
            (
                declared_file,
                tc_line.or_else(|| same_file.and_then(|l| l.line)),
                if tc_line.is_none() {
                    same_file.and_then(|l| l.column)
                } else {
                    None
                },
            )
        } else {
            // An exception frame is not evidence of a pytest test-call site.
            // A skipped element's own location is an explicit skip site.
            let primary = test_frame
                .as_ref()
                .or(if !pytest || is_skipped { origin } else { None });
            (
                primary
                    .and_then(|l| l.file.as_ref())
                    .map(|f| relative(&ctx.cwd, f)),
                primary.and_then(|l| l.line),
                primary.and_then(|l| l.column),
            )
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
        let problem_message = problem.raw_attr("message");
        let raw = if problem_message
            .is_some_and(|s| !s.is_empty() && (is_skipped || s.to_lowercase() != "failed"))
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
                if is_skipped {
                    "test skipped".into()
                } else if matches!(problem.name.as_str(), "error" | "flakyError" | "rerunError") {
                    "test error".into()
                } else {
                    "test failed".into()
                }
            })
        });
        // XML text and attributes have already been decoded once. Preserve
        // messages verbatim, even when they start with the testcase name.
        let message = raw.filter(|s| !s.is_empty());
        let compact_details = if compact_assertions
            && problem.name == "failure"
            && tc.children.len() == 1
            && problem.children.is_empty()
            && problem
                .attr("type")
                .is_none_or(|kind| kind == "AssertionError")
            && origin.is_some_and(|origin| origin.message.as_deref() == Some("AssertionError"))
        {
            (|| {
                let site = format!("{}:{}", file.as_deref()?, num_string(line?));
                let origin_site =
                    format!("{}:{}", origin_file.as_deref()?, num_string(origin?.line?));
                compact_pytest_assertion(
                    &details,
                    tc.attr("name")?,
                    problem_message?,
                    &site,
                    &origin_site,
                )
            })()
        } else {
            None
        };
        let mut out = Map::new();
        out.insert("id".into(), Value::String(id));
        optional_string(&mut out, "file", file);
        if let Some(line) = line.filter(|n| !n.is_nan()) {
            out.insert("line".into(), num_value(line));
        }
        if let Some(column) = column {
            out.insert("column".into(), num_value(column));
        }
        if let Some(origin) = origin.filter(|l| !is_skipped && l.file.is_some()) {
            let mut source = Map::new();
            optional_string(&mut source, "file", origin_file);
            if let Some(line) = origin.line {
                source.insert("line".into(), num_value(line));
            }
            if let Some(column) = origin.column {
                source.insert("column".into(), num_value(column));
            }
            out.insert("origin".into(), Value::Object(source));
        }
        optional_string(&mut out, "testName", tc.raw_attr("name").map(str::to_owned));
        optional_string(
            &mut out,
            "className",
            tc.raw_attr("classname").map(str::to_owned),
        );
        optional_string(&mut out, "testId", tc.raw_attr("id").map(str::to_owned));
        let kind = if is_skipped {
            if problem.attr("type") == Some("pytest.xfail") {
                "xfail"
            } else {
                "skipped"
            }
        } else {
            &problem.name
        };
        out.insert("problemKind".into(), Value::String(kind.into()));
        optional_string(
            &mut out,
            "details",
            compact_details
                .or_else(|| (!empty_problem).then_some(details))
                .filter(|details| !details.is_empty()),
        );
        optional_string(&mut out, "message", message);
        optional_string(
            &mut out,
            "rule",
            problem.raw_attr("type").map(str::to_owned),
        );
        if is_skipped {
            skipped.push(Value::Object(out));
        } else {
            failures.push(Value::Object(out));
        }
    }
    for child in suite.children_named("testsuite") {
        process_suite(child, ctx, pytest, false, failures, skipped)?;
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
    let mut skipped_cases = Vec::new();
    let mut issues = Vec::new();
    let mut valid_reports = 0;
    let mut ambiguous = false;
    let mut pytest_display = None;
    for source in sources {
        let (doc, error) = match read_report(source) {
            Ok(report) => report,
            Err(error) => {
                issues.push(error);
                continue;
            }
        };
        let complete = error.is_none();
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
        let root = &doc.children[0];
        let pytest = root.name == "testsuites" && root.attr("name") == Some("pytest tests");
        // A default pytest report has one immediate leaf suite. Keep full
        // bodies if the report may mix producers or split call/teardown records.
        let compact_assertions = complete
            && pytest
            && root.direct_cases.tests == 0
            && root.text.trim().is_empty()
            && matches!(root.children.as_slice(), [suite]
                if suite.name == "testsuite"
                    && suite.raw_attr("name") == Some("pytest")
                    && suite.child("testsuite").is_none()
                    && suite.direct_cases.tests == suite.direct_cases.minimum_tests());
        for suite in suites {
            process_suite(
                suite,
                ctx,
                pytest,
                compact_assertions,
                &mut failures,
                &mut skipped_cases,
            )?;
        }
        if complete && pytest && issues.is_empty() && ctx.artifact_paths.len() == 1 {
            pytest_display = pytest_display::display(root, source, ctx, &failures);
        }
    }
    let problems = failed + errors;
    let summary = if !issues.is_empty() || ambiguous || errors > 0.0 || problems + skipped > tests {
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
    let summary = if skipped > 0.0
        && errors == 0.0
        && issues.is_empty()
        && !ambiguous
        && problems + skipped <= tests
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
    let mut parsed = result(
        "junit",
        if !issues.is_empty() {
            "error"
        } else if problems > 0.0
            || failures
                .iter()
                .any(|f| matches!(f["problemKind"].as_str(), Some("failure" | "error")))
        {
            "fail"
        } else {
            "pass"
        },
        summary,
        failures,
        ctx,
    );
    if !skipped_cases.is_empty() {
        parsed["skipped"] = Value::Array(skipped_cases);
    }
    if let Some(display) = pytest_display {
        parsed["pytestDisplay"] = Value::String(display);
    }
    Ok(parsed)
}
