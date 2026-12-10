//! Only render the pytest shapes we can match against the entire current console.
//! The JUnit findings (including their original diagnostics) remain the fallback.
use super::{Context, Node, PYTEST_ASSERTION_BODY};
use regex::Regex;
use serde_json::Value;
use std::{collections::BTreeMap, fs, io::Read, path::Path, sync::LazyLock};

macro_rules! pattern {
    ($($arg:tt)*) => {{
        static PATTERN: LazyLock<Regex> = LazyLock::new(|| Regex::new($($arg)*).unwrap());
        &*PATTERN
    }};
}

const MAX_CONSOLE_BYTES: u64 = 256 * 1024;

pub(super) fn display(
    root: &Node,
    report: &str,
    ctx: &Context,
    findings: &[Value],
) -> Option<String> {
    let [suite] = root.children.as_slice() else {
        return None;
    };
    if root.attrs.len() != 1
        || !root.text.is_empty()
        || root.direct_cases.tests != 0
        || suite.name != "testsuite"
        || suite.raw_attr("name") != Some("pytest")
        || !suite.text.is_empty()
        || suite.attrs.keys().any(|key| {
            !matches!(
                key.as_str(),
                "name"
                    | "tests"
                    | "failures"
                    | "errors"
                    | "skipped"
                    | "time"
                    | "timestamp"
                    | "hostname"
            )
        })
    {
        return None;
    }
    let count = |key| {
        let raw = suite.raw_attr(key)?;
        let n = raw.parse::<usize>().ok()?;
        (raw == n.to_string()).then_some(n)
    };
    let tests = count("tests")?;
    let failed = count("failures")?;
    let errors = count("errors")?;
    let cases = &suite.direct_cases;
    let rich = (tests, failed, errors) == (1, 1, 1);
    let passed = tests.checked_sub(failed)?;
    if failed == 0
        || (errors != 0 && !rich)
        || count("skipped")? != 0
        || cases.failures != failed
        || cases.errors != errors
        || cases.skipped != 0
        || cases.tests != tests.checked_add(errors)?
        || cases.minimum_tests() != tests
        || cases.plain_passes_by_class.values().sum::<usize>() != passed
        || suite.children.len() != failed + errors
    {
        return None;
    }
    let entries: Vec<_> = suite
        .children
        .iter()
        .zip(findings)
        .map(|(case, finding)| Entry::new(case, finding))
        .collect::<Option<_>>()?;
    if entries.len() != suite.children.len() || entries.len() != findings.len() {
        return None;
    }

    let console = read_console(ctx, report)?;
    let mut log = enter_console(
        &console,
        &ctx.cwd,
        tests,
        &cases.plain_passes_by_class,
        &entries,
    )?;
    let mut lines = Vec::new();
    if rich {
        let [call, teardown] = entries.as_slice() else {
            return None;
        };
        lines.extend(rich_display(call, teardown, &mut log, &ctx.cwd, report)?);
        lines.push("1 failed, 1 error, 1 warning".into());
    } else {
        eat_banner(&mut log, '=', "FAILURES")?;
        for entry in &entries {
            if entry.kind != "failure" {
                return None;
            }
            eat_trace(&mut log, entry, entry.name)?;
        }
        let first = entries.first()?;
        if entries
            .iter()
            .all(|entry| helper_assertion(entry).is_some())
        {
            let shared = entries.iter().all(|entry| entry.origin == first.origin);
            if shared {
                lines.push(format!("origin: {}", first.origin_at()));
            }
            for entry in &entries {
                let suffix = if shared {
                    String::new()
                } else {
                    format!(" (origin: {})", entry.origin_at())
                };
                lines.push(format!(
                    "{}:{} {}{suffix}",
                    entry.node, entry.line, entry.message
                ));
            }
        } else if entries.len() == 1 {
            lines.extend(explicit_cause(first)?);
        } else {
            return None;
        }
        summary_header(&mut log, report)?;
        for entry in &entries {
            short_summary(&mut log, "FAILED", entry, entry.message)?;
        }
        let counts = format!("{failed} failed");
        let with_passed = format!("{counts}, {passed} passed");
        finish_console(log, if passed == 0 { &counts } else { &with_passed })?;
        lines.push(with_passed);
    }
    Some(lines.join("\n"))
}

struct Entry<'a> {
    name: &'a str,
    node: String,
    kind: &'a str,
    message: &'a str,
    body: &'a str,
    file: &'a str,
    line: usize,
    origin: (&'a str, usize),
}

impl<'a> Entry<'a> {
    fn new(case: &'a Node, finding: &'a Value) -> Option<Self> {
        let [problem] = case.children.as_slice() else {
            return None;
        };
        let kind = problem.name.as_str();
        let name = case.raw_attr("name")?;
        let origin = site(
            finding["origin"]["file"].as_str()?,
            &finding["origin"]["line"],
        )?;
        let (file, line) = if kind == "error" {
            origin
        } else {
            site(finding["file"].as_str()?, &finding["line"])?
        };
        // Only top-level functions. The dotted XML classname alone does not
        // distinguish a Python class from a module; the console node must agree.
        if case.name != "testcase"
            || !case.has_plain_case_attributes()
            || !matches!(kind, "failure" | "error")
            || !problem.children.is_empty()
            || problem.attrs.len() != 1
            || finding["problemKind"].as_str()? != kind
            || !finding["column"].is_null()
            || !finding["origin"]["column"].is_null()
            || !pattern!(r"\A[A-Za-z_]\w*\z").is_match(name)
            || case.raw_attr("classname")? != file.strip_suffix(".py")?.replace('/', ".")
        {
            return None;
        }
        Some(Self {
            name,
            node: format!("{file}::{name}"),
            kind,
            message: problem.raw_attr("message")?,
            body: &problem.text,
            file,
            line,
            origin,
        })
    }

    fn at(&self) -> String {
        format!("{}:{}", self.file, self.line)
    }
    fn origin_at(&self) -> String {
        format!("{}:{}", self.origin.0, self.origin.1)
    }
}

fn site<'a>(file: &'a str, line: &Value) -> Option<(&'a str, usize)> {
    let line = line.as_f64()?;
    (line > 0.0
        && line <= u32::MAX as f64
        && line.fract() == 0.0
        && pattern!(r"\A(?:[\w-]+/)*[\w-]+\.py\z").is_match(file))
    .then_some((file, line as usize))
}

fn helper_assertion(entry: &Entry<'_>) -> Option<()> {
    let trace = PYTEST_ASSERTION_BODY.captures(entry.body)?;
    let (left, right) = trace.name("parameters")?.as_str().split_once(", ")?;
    let values =
        pattern!(r"\A([A-Za-z_]\w*) = (0|-?[1-9][0-9]*), ([A-Za-z_]\w*) = (0|-?[1-9][0-9]*)\z")
            .captures(trace.name("args")?.as_str())?;
    let (actual, expected) = (&values[2], &values[4]);
    let expression = format!("{left} == {right}");
    let template = trace["assertion"]
        .strip_prefix(&format!("assert {expression}, f\""))?
        .strip_suffix('"')?;
    // Dropping the call/locals/caret is safe only for this bare equality:
    // both literal operands were passed straight through and reproduced once
    // each by the f-string. No evaluation of arbitrary Python source.
    let mut rendered = String::new();
    let mut rest = template;
    let mut seen = 0;
    while let Some((text, field)) = rest.split_once('{') {
        let (field, tail) = field.split_once('}')?;
        if text.contains(['}', '\\', '"']) {
            return None;
        }
        rendered.push_str(text);
        match field {
            f if f == left && seen & 1 == 0 => {
                seen |= 1;
                rendered.push_str(actual);
            }
            f if f == right && seen & 2 == 0 => {
                seen |= 2;
                rendered.push_str(expected);
            }
            _ => return None,
        }
        rest = tail;
    }
    rendered.push_str(rest);
    let (source, caret) = trace["source"]
        .split_once('\n')
        .map_or((&trace["source"], None), |(s, c)| (s, Some(c)));
    let column = source.len() - trace["assertion"].len() + "assert ".len();
    if trace.get(0)?.as_str().split('\n').next()? != format!("def {}():", entry.name)
        || left != &values[1]
        || right != &values[3]
        || left == right
        || actual == expected
        || seen != 3
        || rest.contains(['}', '\\', '"'])
        || trace["call"] != format!("{}({actual}, {expected})", &trace["helper"])
        || trace["call_site"] != entry.at()
        || trace["origin_site"] != entry.origin_at()
        || entry.origin == (entry.file, entry.line)
        || entry.message != format!("AssertionError: {rendered}")
        || trace["exception"].strip_prefix("E       ")? != entry.message
        || caret.is_some_and(|caret| {
            caret != format!("{}{}", " ".repeat(column), "^".repeat(expression.len()))
        })
    {
        return None;
    }
    Some(())
}

fn explicit_cause(entry: &Entry<'_>) -> Option<[String; 2]> {
    let t = pattern!(concat!(
        r#"\Adef (?P<test>[A-Za-z_]\w*)\(\):\n        try:\n>           \{\}\["(?P<key>[A-Za-z_0-9]+)"\]\n"#,
        r"E           (?P<cause>KeyError: '[A-Za-z_0-9]+')\n\n(?P<cause_site>[^\n]+): KeyError\n\n",
        "The above exception was the direct cause of the following exception:\n\n",
        r#"    def (?P<again>[A-Za-z_]\w*)\(\):\n        try:\n            \{\}\["(?P<same_key>[A-Za-z_0-9]+)"\]\n"#,
        r#"        except KeyError as (?P<binding>[A-Za-z_]\w*):\n>           raise (?P<type>[A-Za-z_]\w*)\("(?P<text>[^\n"\\]+)"\) from (?P<from>[A-Za-z_]\w*)\n"#,
        r"E           (?P<message>[^\n]+)\n\n(?P<origin>[^\n]+): (?P<footer>[A-Za-z_]\w*)\z",
    )).captures(entry.body)?;
    // The two excerpts are from one function; the raise follows the lookup
    // and its except header. Check both footers, rather than deriving a site.
    if t["test"] != *entry.name
        || t["again"] != t["test"]
        || t["key"] != t["same_key"]
        || t["cause"] != format!("KeyError: '{}'", &t["key"])
        || t["cause_site"] != entry.at()
        || t["binding"] != t["from"]
        || t["type"] != t["footer"]
        || t["origin"] != entry.origin_at()
        || entry.origin.0 != entry.file
        || entry.line.checked_add(2)? != entry.origin.1
        || t["message"] != format!("{}: {}", &t["type"], &t["text"])
        || t["message"] != *entry.message
    {
        return None;
    }
    Some([
        format!(
            "{}:{} {} (origin: {})",
            entry.node,
            entry.line,
            entry.message,
            entry.origin_at()
        ),
        format!("  caused by: {} {}", entry.at(), &t["cause"]),
    ])
}

fn read_console(ctx: &Context, report: &str) -> Option<String> {
    // This is the direct pytest invocation, not a shell pipeline or command
    // whose output only happens to look like pytest. Unknown options fall back.
    let args = pattern!(r"\A(?:[A-Za-z0-9_./-]+/)?pytest +--junitxml=([A-Za-z0-9_./-]+)\z")
        .captures(&ctx.command)?;
    let path = Path::new(&args[1]);
    let path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        Path::new(&ctx.cwd).join(path)
    };
    let stderr = fs::metadata(&ctx.stderr_path).ok()?;
    if path.as_os_str() != report
        || !stderr.is_file()
        || stderr.len() != 0
        || ctx.cwd.chars().any(unfamiliar_console_char)
    {
        return None;
    }
    let stat = fs::symlink_metadata(&ctx.stdout_path).ok()?;
    if !stat.is_file() || stat.len() > MAX_CONSOLE_BYTES {
        return None;
    }
    let mut console = String::new();
    fs::File::open(&ctx.stdout_path)
        .ok()?
        .take(MAX_CONSOLE_BYTES + 1)
        .read_to_string(&mut console)
        .ok()?;
    (console.len() as u64 == stat.len()
        && !console
            .chars()
            .any(|c| c != '\n' && unfamiliar_console_char(c)))
    .then_some(console)
}

fn unfamiliar_console_char(c: char) -> bool {
    c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')
}

fn next_line<'a>(log: &mut &'a str) -> Option<&'a str> {
    let (line, rest) = log.split_once('\n')?;
    *log = rest;
    Some(line)
}
fn eat(log: &mut &str, text: &str) -> Option<()> {
    *log = log.strip_prefix(text)?;
    Some(())
}
fn banner(line: &str, border: char) -> Option<&str> {
    if !line.starts_with(border) || !line.ends_with(border) {
        return None;
    }
    line.trim_matches(border)
        .strip_prefix(' ')?
        .strip_suffix(' ')
}
fn eat_banner(log: &mut &str, border: char, title: &str) -> Option<()> {
    (banner(next_line(log)?, border)? == title).then_some(())
}

fn enter_console<'a>(
    mut log: &'a str,
    cwd: &str,
    tests: usize,
    passes_by_class: &BTreeMap<String, usize>,
    entries: &[Entry<'_>],
) -> Option<&'a str> {
    eat_banner(&mut log, '=', "test session starts")?;
    if !pattern!(r"\Aplatform [\w-]+ -- Python [0-9.]+, pytest-[0-9.]+, pluggy-[0-9.]+\z")
        .is_match(next_line(&mut log)?)
    {
        return None;
    }
    eat(
        &mut log,
        &format!(
            "rootdir: {cwd}\ncollected {tests} item{}\n\n",
            if tests == 1 { "" } else { "s" }
        ),
    )?;
    let with_teardown = entries.iter().any(|entry| entry.kind == "error");
    let mut outcomes = BTreeMap::new();
    let mut file = None;
    let mut percent = 0;
    loop {
        let line = next_line(&mut log)?;
        if line.is_empty() {
            break;
        }
        let p =
            pattern!(r"\A(?:((?:[\w-]+/)*[\w-]+\.py) )?([.FE]+) +\[ *(\d+)%\]\z").captures(line)?;
        file = p.get(1).map(|p| p.as_str()).or(file);
        let n = p[3].parse().ok()?;
        if n < percent || n > 100 || (with_teardown && &p[2] != "FE") {
            return None;
        }
        percent = n;
        for mark in p[2].bytes() {
            *outcomes.entry((file?, mark)).or_insert(0) += 1;
        }
    }
    let mut expected = BTreeMap::new();
    for e in entries {
        *expected
            .entry((e.file, if e.kind == "error" { b'E' } else { b'F' }))
            .or_insert(0) += 1;
    }
    let mut passing_modules = BTreeMap::new();
    for (&(file, mark), &count) in &outcomes {
        if mark != b'.' {
            if expected.remove(&(file, mark)) != Some(count) {
                return None;
            }
            continue;
        }
        let module = file.strip_suffix(".py")?;
        // With both pkg.py and pkg/TestCase.py in progress, pkg.TestCase
        // could be either a class or a module. Do not infer ownership.
        for (end, _) in module.match_indices('/') {
            let ancestor_file = format!("{}.py", &module[..end]);
            if [b'.', b'F', b'E']
                .iter()
                .any(|mark| outcomes.contains_key(&(ancestor_file.as_str(), *mark)))
            {
                return None;
            }
        }
        passing_modules.insert(module.replace('/', "."), count);
    }
    (percent == 100 && expected.is_empty() && &passing_modules == passes_by_class).then_some(log)
}

fn eat_trace(log: &mut &str, entry: &Entry<'_>, title: &str) -> Option<()> {
    eat_banner(log, '_', title)?;
    eat(log, "\n")?;
    // Pytest's XML drops the initial indent, not the remainder of the body.
    if entry.body.starts_with("def ") || entry.body.starts_with('@') {
        eat(log, "    ")?;
    }
    eat(log, entry.body)?;
    eat(log, "\n")
}
fn summary_header(log: &mut &str, report: &str) -> Option<()> {
    eat_banner(log, '-', &format!("generated xml file: {report}"))?;
    eat_banner(log, '=', "short test summary info")
}
fn short_summary(log: &mut &str, label: &str, entry: &Entry<'_>, message: &str) -> Option<()> {
    eat(log, &format!("{label} {} - {message}\n", entry.node))
}
fn finish_console(mut log: &str, counts: &str) -> Option<()> {
    let duration = banner(next_line(&mut log)?, '=')?
        .strip_prefix(counts)?
        .strip_prefix(" in ")?;
    (log.is_empty() && pattern!(r"\A[0-9]+\.[0-9]{2}s\z").is_match(duration)).then_some(())
}

fn rich_display(
    call: &Entry<'_>,
    teardown: &Entry<'_>,
    log: &mut &str,
    cwd: &str,
    report: &str,
) -> Option<[String; 8]> {
    if call.kind != "failure"
        || teardown.kind != "error"
        || call.node != teardown.node
        || call.origin != (call.file, call.line)
        || call.line == teardown.line
    {
        return None;
    }
    let t = pattern!(concat!(
        r"\A(?P<arg>[A-Za-z_]\w*) = (?P<locals>\{[^\n]+\})\n\n",
        r"    def (?P<test>[A-Za-z_]\w*)\((?P<param>[A-Za-z_]\w*)\):\n",
        r"(?P<source>        (?P<var>[A-Za-z_]\w*) = [A-Za-z_]\w*\((?P<used>[A-Za-z_]\w*)\))\n",
        r#">       assert (?P<asserted>[A-Za-z_]\w*) == "(?P<literal>[^"\n]+)"\n"#,
        r"E       AssertionError: assert (?P<left>'[^\n]+') == (?P<right>'[^\n]+')\nE {9}\n",
        r"E {11}(?P<context>[^\n]+)\nE {9}- (?P<minus>[^\n]+)\nE {9}\+ (?P<plus>[^\n]+)\n\n",
        r"(?P<site>[^\n]+): AssertionError\z",
    ))
    .captures(call.body)?;
    let expected = format!("{}\\n{}", &t["context"], &t["minus"]);
    let actual = format!("{}\\n{}", &t["context"], &t["plus"]);
    if t["test"] != *call.name
        || t["arg"] != t["param"]
        || t["arg"] != t["used"]
        || t["var"] != t["asserted"]
        || t["site"] != call.at()
        || t["literal"] != expected
        || t["minus"] == t["plus"]
        || ![&t["context"], &t["minus"], &t["plus"]].iter().all(|line| {
            line == &line.trim()
                && line
                    .bytes()
                    .all(|b| matches!(b, b' '..=b'~') && !b"'\"\\".contains(&b))
        })
        || !abbreviates(&t["left"], &actual)
        || !abbreviates(&t["right"], &expected)
        || call.message
            != format!(
                "AssertionError: assert {} == {}\n  \n    {}\n  - {}\n  + {}",
                &t["left"], &t["right"], &t["context"], &t["minus"], &t["plus"]
            )
    {
        return None;
    }

    let error = teardown_message(teardown, &t["locals"])?;
    eat_banner(log, '=', "ERRORS")?;
    eat_trace(
        log,
        teardown,
        &format!("ERROR at teardown of {}", call.name),
    )?;
    let captured = stdout_call(log)?;
    eat_banner(log, '=', "FAILURES")?;
    eat_trace(log, call, call.name)?;
    // Teardown prints the same test's call capture again. A separate teardown
    // event would have its own heading; mismatched or additional rows fall back.
    if stdout_call(log)? != captured {
        return None;
    }
    eat_banner(log, '=', "warnings summary")?;
    eat(log, &format!("{}\n  {cwd}/{}:", call.node, call.file))?;
    let warning =
        pattern!(r"\A([1-9][0-9]*): ([A-Za-z_]*Warning: \S[^\n]*)\z").captures(next_line(log)?)?;
    let warning_line = warning[1].parse::<usize>().ok()?;
    if warning_line.checked_add(1)? != call.line || warning_line == teardown.line {
        return None;
    }
    // The warning's source excerpt is the preceding line of the matched call
    // traceback, so it contributes no second source line to the display.
    eat(
        log,
        &format!(
            "    {}\n\n-- Docs: https://docs.pytest.org/en/stable/how-to/capture-warnings.html\n",
            t["source"].trim_start()
        ),
    )?;
    summary_header(log, report)?;
    short_summary(log, "FAILED", call, call.message)?;
    short_summary(log, "ERROR", teardown, error)?;
    finish_console(log, "1 failed, 1 warning, 1 error")?;
    Some([
        format!("{}:{} AssertionError", call.node, call.line),
        format!("    {}", &t["context"]),
        format!("  - {}", &t["minus"]),
        format!("  + {}", &t["plus"]),
        // The matching fixture source repeats the map, but the diff and
        // messages do not establish which values belong to which keys.
        format!("  {} = {}", &t["arg"], &t["locals"]),
        format!("  teardown :{} {error}", teardown.line),
        format!("  :{} {}", &warning[1], &warning[2]),
        format!("  stdout (call): {captured}"),
    ])
}

fn abbreviates(preview: &str, value: &str) -> bool {
    let Some((prefix, suffix)) = preview.split_once("...") else {
        return false;
    };
    let full = format!("'{value}'");
    prefix.len() > 1
        && suffix.len() > 1
        && !suffix.contains("...")
        && prefix.len() + suffix.len() < full.len()
        && full.starts_with(prefix)
        && full.ends_with(suffix)
}

fn teardown_message<'a>(entry: &'a Entry<'_>, locals: &str) -> Option<&'a str> {
    let t = pattern!(concat!(
        r"\A@pytest\.fixture\n    def [A-Za-z_]\w*\(\):\n",
        r"        (?P<var>[A-Za-z_]\w*) = (?P<dict>\{[^\n]+\})\n        yield (?P<yield>[A-Za-z_]\w*)\n",
        r#"        if (?P<guard>[A-Za-z_]\w*)\["(?P<key>[A-Za-z_]\w*)"\] is not None:\n"#,
        r#">           raise (?P<kind>[A-Za-z_]\w*)\(f"(?P<prefix>[^"{}\\\n]*)\{(?P<value>[A-Za-z_]\w*)\['(?P<field>[A-Za-z_]\w*)'\]\}(?P<suffix>[^"{}\\\n]*)"\)\n"#,
        r"E           (?P<message>[^\n]+)\n\n(?P<site>[^\n]+): (?P<footer>[A-Za-z_]\w*)\z",
    )).captures(entry.body)?;
    let expected = string_dict(&t["dict"], '"')?;
    if t["var"] != t["yield"]
        || t["var"] != t["guard"]
        || t["var"] != t["value"]
        || t["key"] != t["field"]
        || t["kind"] != t["footer"]
        || t["site"] != entry.at()
        || expected != string_dict(locals, '\'')?
        || t["message"]
            != format!(
                "{}: {}{}{}",
                &t["kind"],
                &t["prefix"],
                expected.get(&t["key"])?,
                &t["suffix"]
            )
        || entry.message != format!("failed on teardown with \"{}\"", &t["message"])
    {
        return None;
    }
    Some(t.name("message")?.as_str())
}

fn string_dict(text: &str, quote: char) -> Option<BTreeMap<&str, &str>> {
    let mut dict = BTreeMap::new();
    for field in text.strip_prefix('{')?.strip_suffix('}')?.split(", ") {
        let (key, value) = field.split_once(": ")?;
        let key = key.strip_prefix(quote)?.strip_suffix(quote)?;
        let value = value.strip_prefix(quote)?.strip_suffix(quote)?;
        if key.is_empty()
            || ![key, value].iter().all(|s| {
                s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b" _-".contains(&b))
            })
            || dict.insert(key, value).is_some()
        {
            return None;
        }
    }
    Some(dict)
}

fn stdout_call<'a>(log: &mut &'a str) -> Option<&'a str> {
    eat_banner(log, '-', "Captured stdout call")?;
    let line = next_line(log)?;
    (!line.trim().is_empty() && !line.starts_with(['-', '=', '_'])).then_some(line)
}
