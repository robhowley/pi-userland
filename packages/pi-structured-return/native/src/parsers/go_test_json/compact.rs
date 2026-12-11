use super::{GoEvent, PackageState, TestState};
use regex::Regex;
use serde::{Deserialize, Deserializer};
use serde_json::{json, Map, Number, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fmt::Write;
use std::fs::File;
use std::io::Read;
use std::sync::LazyLock;

mod flat;

// Optional views must not copy arbitrarily large output into the response.
const MAX_BODY_BYTES: usize = 16 * 1024;

pub(super) fn driver(stderr_path: &str) -> Option<Value> {
    const MISSING_MODULE: &str = "go: go.mod file not found in current directory or any parent directory; see 'go help modules'\n";
    let stderr = File::open(stderr_path).ok()?;
    if !stderr.metadata().ok()?.is_file() {
        return None;
    }
    let mut text = String::new();
    stderr
        .take(MISSING_MODULE.len() as u64 + 1)
        .read_to_string(&mut text)
        .ok()?;
    (text == MISSING_MODULE).then(|| {
        text.pop();
        flat::view("error", text, None)
    })
}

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
    #[serde(default, deserialize_with = "present")]
    failed_build: Option<&'a str>,
}

// Go's compiler events carry ImportPath, not Package or Time.
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase", deny_unknown_fields)]
struct BuildRecord<'a> {
    action: &'a str,
    import_path: &'a str,
    #[serde(default, deserialize_with = "present")]
    output: Option<String>,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Default)]
pub(super) struct Run {
    package: String,
    active: Option<String>,
    whole_lines: bool,
    tree: Option<Tree>,
    pass_logs: bool,
    skip: Option<flat::Skip>,
    failure_elapsed: Option<Number>,
    preamble_bytes: usize,
    build: Option<(String, bool)>,
    terminal: Option<Terminal>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Terminal {
    Pass,
    Fail,
    Build,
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
                    failed_build: Cow::Borrowed(record.failed_build.unwrap_or_default()),
                });
            }
            if let Ok(record) = serde_json::from_str::<BuildRecord<'_>>(line) {
                if !run.observe_build(&record, tests, packages) {
                    *proof = None;
                }
                return Ok(GoEvent {
                    action: Cow::Borrowed(record.action),
                    output: Cow::Owned(record.output.unwrap_or_default()),
                    import_path: Cow::Borrowed(record.import_path),
                    package: Cow::default(),
                    test: Cow::default(),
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
        if self.terminal.is_some() || !TIME.is_match(record.time) {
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
            if fields != ("start", None, None, None)
                || record.failed_build.is_some()
                || !PACKAGE.is_match(package)
            {
                return false;
            }
            self.package = package.to_owned();
            self.whole_lines = self.build.is_none();
            return true;
        }
        if self.package != package {
            return false;
        }
        let package_output = || packages.get(package).map_or("", |p| p.output.as_str());
        if self.build.is_some() {
            return self.build_terminal(fields, record.failed_build, package_output());
        }
        if record.failed_build.is_some() {
            return false;
        }
        if let Some(tree) = self.tree.as_mut().filter(|tree| !tree.stack.is_empty()) {
            return tree.observe(record, tests);
        }
        match (self.active.as_deref(), fields) {
            (Some(root), ("run", Some(child), None, None))
                if self.whole_lines
                    && self.preamble_bytes == 0
                    && tests.len() == 1
                    && direct_child(root, child) =>
            {
                let Some(mut tree) = Tree::new(root, &tests[root][package].output) else {
                    return false;
                };
                if !tree.observe(record, tests) {
                    return false;
                }
                self.active = None;
                self.tree = Some(tree);
                true
            }
            (None, ("run", Some(test), None, None))
                if self.tree.is_none()
                    && TEST.is_match(test)
                    && !tests.contains_key(test)
                    && self
                        .failure_elapsed
                        .as_ref()
                        .is_none_or(|e| e.as_u64() == Some(0))
                    && (package_output().is_empty()
                        || (tests.is_empty()
                            && self.whole_lines
                            && flat::test_main(package_output()))) =>
            {
                self.active = Some(test.to_owned());
                self.preamble_bytes = package_output().len();
                true
            }
            (active, ("output", test, Some(chunk), None))
                if active == test && !chunk.is_empty() =>
            {
                self.whole_lines &= whole_line(chunk);
                true
            }
            (Some(active), ("pass", Some(test), None, Some(elapsed)))
                if active == test && elapsed.as_u64() == Some(0) =>
            {
                let output = &tests[test][package].output;
                if *output != format!("=== RUN   {test}\n--- PASS: {test} (0.00s)\n") {
                    if !self.whole_lines || !flat::located_pass(test, output) {
                        return false;
                    }
                    self.pass_logs = true;
                }
                self.active = None;
                true
            }
            (Some(active), ("skip", Some(test), None, Some(elapsed)))
                if active == test
                    && self.whole_lines
                    && self.skip.is_none()
                    && self.failure_elapsed.is_none() =>
            {
                let Some(skip) =
                    flat::Skip::new(package, test, &tests[test][package].output, elapsed)
                else {
                    return false;
                };
                self.skip = Some(skip);
                self.active = None;
                true
            }
            (Some(active), ("fail", Some(test), None, Some(elapsed)))
                if active == test && elapsed.as_f64().is_some_and(|v| v >= 0.0) =>
            {
                self.failure_elapsed = Some(elapsed.clone());
                self.active = None;
                // The ordinary proof must still require integer zero on every failure.
                elapsed.as_u64() == Some(0) || (tests.len() == 1 && self.whole_lines)
            }
            (None, (action @ ("pass" | "fail"), None, None, Some(elapsed)))
                if elapsed.as_f64().is_some_and(|v| v >= 0.0) =>
            {
                self.terminal = Some(if action == "pass" {
                    Terminal::Pass
                } else {
                    Terminal::Fail
                });
                true
            }
            _ => false,
        }
    }

    fn observe_build(
        &mut self,
        record: &BuildRecord<'_>,
        tests: &HashMap<String, HashMap<String, TestState>>,
        packages: &HashMap<String, PackageState>,
    ) -> bool {
        if self.terminal.is_some() || !tests.is_empty() || !packages.is_empty() {
            return false;
        }
        match (record.action, record.output.as_deref(), &mut self.build) {
            ("build-output", Some(line), build) if whole_line(line) => {
                let (target, failed) =
                    build.get_or_insert_with(|| (record.import_path.to_owned(), false));
                !*failed && target == record.import_path
            }
            ("build-fail", None, Some((target, failed)))
                if !*failed && target == record.import_path =>
            {
                *failed = true;
                true
            }
            _ => false,
        }
    }

    fn build_terminal(
        &mut self,
        fields: (&str, Option<&str>, Option<&str>, Option<&Number>),
        failed_build: Option<&str>,
        output: &str,
    ) -> bool {
        let (target, failed) = self.build.as_ref().unwrap();
        if !*failed || *target != format!("{} [{}.test]", self.package, self.package) {
            return false;
        }
        let footer = format!("FAIL\t{} [build failed]\n", self.package);
        match fields {
            ("output", None, Some(chunk), None)
                if failed_build.is_none() && output.is_empty() && chunk == footer =>
            {
                true
            }
            ("fail", None, None, Some(elapsed))
                if elapsed.as_u64() == Some(0)
                    && failed_build == Some(target)
                    && output == footer =>
            {
                self.terminal = Some(Terminal::Build);
                true
            }
            _ => false,
        }
    }

    pub(super) fn display(
        self,
        failed: &[(String, String, TestState)],
        passed: usize,
        failures: &[Value],
        packages: &HashMap<String, PackageState>,
        build_output: &HashMap<String, String>,
    ) -> Option<Value> {
        let output = packages
            .get(&self.package)
            .map_or("", |p| p.output.as_str());
        if self.terminal == Some(Terminal::Fail)
            && self.preamble_bytes == 0
            && !self.pass_logs
            && self.skip.is_none()
            && self
                .failure_elapsed
                .as_ref()
                .is_none_or(|e| e.as_u64() == Some(0))
            && !failed.is_empty()
            && failed.len() == failures.len()
            && self
                .footer(output, "FAIL")
                .is_some_and(|body| body == "FAIL\nexit status 1\n")
            && failed
                .iter()
                .zip(failures)
                .all(|((package, test, state), finding)| {
                    self.failure_matches(package, test, &state.output, finding.as_object().unwrap())
                })
        {
            return Some(self.ordinary_display(failed.len(), passed));
        }
        flat::display(self, output, failed, passed, failures.len(), build_output)
    }

    fn footer<'a>(&self, output: &'a str, marker: &str) -> Option<&'a str> {
        static TIME: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"\A[0-9]+\.[0-9]{3}s\n\z").unwrap());
        // Package elapsed is measured by a different timer from the footer.
        let (body, time) = output.rsplit_once(&format!("{marker}\t{}\t", self.package))?;
        TIME.is_match(time).then_some(body)
    }

    fn ordinary_display(self, failed: usize, passed: usize) -> Value {
        let mut proof = json!({"package": self.package, "failed": failed, "passed": passed});
        if let Some(tree) = self.tree {
            proof["tree"] = json!({"file": tree.file, "body": tree.body.trim_end_matches('\n')});
        }
        proof
    }

    fn failure_matches(
        &self,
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
        // The tree already checked every output line at its wire position.
        // For a flat failure, check the entire assembled output here.
        FILE.is_match(file)
            && (1..=9_007_199_254_740_991).contains(&line)
            && !message.is_empty()
            && clean_message(message)
            && if let Some(tree) = &self.tree {
                tree.file == file
            } else {
                let ordinary = format!(
                    "=== RUN   {test}\n    {file}:{line}: {message}\n--- FAIL: {test} (0.00s)\n"
                );
                output == ordinary
            }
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
}

fn whole_line(chunk: &str) -> bool {
    chunk
        .strip_suffix('\n')
        .is_some_and(|line| !line.contains('\n'))
}

fn test_main_line(line: &str) -> bool {
    line.strip_prefix("TestMain stdout: ")
        .or_else(|| line.strip_prefix("TestMain stderr: "))
        .and_then(|line| line.strip_suffix('\n'))
        .is_some_and(|line| !line.is_empty() && clean_message(line))
}

pub(super) fn test_main_fallback(
    packages: &HashMap<String, PackageState>,
    stderr_path: &str,
) -> Option<Value> {
    // These package-owned lines are otherwise omitted by the detailed parser
    // after a test failure. Present stdout and command stderr separately.
    let side = packages.iter().next().filter(|(package, state)| {
        packages.len() == 1
            && state.terminal_failed
            && state.test_failed
            && state.panic.is_none()
            && !state.build_failed
            && package.len().saturating_add(state.output.len()) <= MAX_BODY_BYTES
    });
    let mut text = String::new();
    if let Some((package, state)) = side {
        for line in state
            .output
            .split_inclusive('\n')
            .filter(|line| test_main_line(line))
        {
            if text.is_empty() {
                writeln!(text, "Go package output from stdout ({package}):").unwrap();
            }
            text.push_str(line);
        }
    }
    if text.is_empty() {
        return None;
    }
    if let Ok(stderr) =
        super::super::tail_fallback::read_tail_bytes(stderr_path, MAX_BODY_BYTES as u64)
    {
        if !stderr.is_empty() {
            text.push_str("command stderr (tail):\n");
            text.push_str(&stderr);
        }
    }
    Some(json!({"fallback": text}))
}

fn located(line: &str) -> Option<(&str, u64, &str)> {
    static LOCATION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\A    ([A-Za-z0-9_.-]+\.go):([1-9][0-9]*): (.+)\n\z").unwrap()
    });
    let at = LOCATION.captures(line)?;
    let (file, number, message) = (
        at.get(1)?.as_str(),
        at[2].parse::<u64>().ok()?,
        at.get(3)?.as_str(),
    );
    (number <= 9_007_199_254_740_991 && message.trim() == message && clean_message(message))
        .then_some((file, number, message))
}

fn clean_message(message: &str) -> bool {
    !message
        .chars()
        .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}' | '\u{fffd}'))
}

fn direct_child(parent: &str, child: &str) -> bool {
    child.rsplit_once('/').is_some_and(|(prefix, name)| {
        prefix == parent
            && !name.is_empty()
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    })
}

struct Tree {
    stack: Vec<Test>,
    file: String,
    body: String,
}

struct Test {
    name: String,
    next: Next,
    diagnosed: bool,
    parallel: bool,
    paused_children: HashSet<String>,
}

#[derive(PartialEq)]
enum Next {
    RunMarker,
    ContMarker,
    Body,
    Pause,
    Fail,
}

impl Test {
    fn new(name: &str, next: Next) -> Self {
        Self {
            name: name.to_owned(),
            parallel: next == Next::ContMarker,
            next,
            diagnosed: false,
            paused_children: HashSet::new(),
        }
    }
}

impl Tree {
    fn new(root: &str, output: &str) -> Option<Self> {
        // Go does not discover Test functions with a lowercase suffix start.
        if root
            .strip_prefix("Test")?
            .starts_with(|c: char| c.is_ascii_lowercase())
        {
            return None;
        }
        // Before the first child starts, the flat proof has only seen the root.
        let diagnostics = output.strip_prefix(&format!("=== RUN   {root}\n"))?;
        let mut tree = Self {
            stack: vec![Test::new(root, Next::Body)],
            file: String::new(),
            body: String::new(),
        };
        diagnostics
            .split_inclusive('\n')
            .all(|line| tree.diagnostic(line))
            .then_some(tree)
    }

    fn observe(
        &mut self,
        record: &Record<'_>,
        tests: &HashMap<String, HashMap<String, TestState>>,
    ) -> bool {
        let Some(name) = record.test.as_deref() else {
            return false;
        };
        let depth = self.stack.len() - 1;
        let active = &mut self.stack[depth];
        match (
            record.action,
            record.output.as_deref(),
            record.elapsed.as_ref(),
        ) {
            // Headings are emitted on first diagnostic. Only descend from an
            // already displayed parent, and never re-open a displayed sibling.
            ("run", None, None)
                if active.next == Next::Body
                    && active.diagnosed
                    && !active.parallel
                    && direct_child(&active.name, name)
                    && !tests.contains_key(name) =>
            {
                self.stack.push(Test::new(name, Next::RunMarker));
                true
            }
            ("cont", None, None)
                if active.next == Next::Body && active.paused_children.remove(name) =>
            {
                self.stack.push(Test::new(name, Next::ContMarker));
                true
            }
            ("pause", None, None) if active.name == name && active.next == Next::Pause => {
                let test = self.stack.pop().unwrap();
                self.stack
                    .last_mut()
                    .unwrap()
                    .paused_children
                    .insert(test.name)
            }
            ("fail", None, Some(elapsed))
                if active.name == name
                    && active.next == Next::Fail
                    && elapsed.as_u64() == Some(0) =>
            {
                self.stack.pop();
                true
            }
            ("output", Some(line), None) if active.name == name => {
                active.next = match active.next {
                    Next::RunMarker if line == format!("=== RUN   {name}\n") => Next::Body,
                    Next::ContMarker if line == format!("=== CONT  {name}\n") => Next::Body,
                    Next::Body
                        if depth > 0
                            && !active.parallel
                            && !active.diagnosed
                            && line == format!("=== PAUSE {name}\n") =>
                    {
                        Next::Pause
                    }
                    Next::Body
                        if active.diagnosed
                            && active.paused_children.is_empty()
                            && line == format!("--- FAIL: {name} (0.00s)\n") =>
                    {
                        Next::Fail
                    }
                    Next::Body => return self.diagnostic(line),
                    _ => return false,
                };
                true
            }
            _ => false,
        }
    }

    fn diagnostic(&mut self, line: &str) -> bool {
        let Some((file, number, message)) = located(line) else {
            return false;
        };
        if !self.file.is_empty() && self.file != file {
            return false;
        }
        if self.file.is_empty() {
            self.file = file.to_owned();
        }
        let depth = self.stack.len() - 1;
        let test = &mut self.stack[depth];
        if !test.diagnosed {
            let (relative, label) = test
                .name
                .rsplit_once('/')
                .map_or(("", test.name.as_str()), |(_, leaf)| ("/", leaf));
            let parallel = if test.parallel { " [parallel]" } else { "" };
            writeln!(
                self.body,
                "{:width$}{relative}{label}{parallel}",
                "",
                width = 2 * depth
            )
            .unwrap();
            test.diagnosed = true;
        }
        writeln!(
            self.body,
            "{:width$}{number} {message}",
            "",
            width = 2 * (depth + 1)
        )
        .unwrap();
        true
    }
}
