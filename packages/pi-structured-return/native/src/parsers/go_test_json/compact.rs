use super::{GoEvent, PackageState, TestState};
use regex::Regex;
use serde::{Deserialize, Deserializer};
use serde_json::{json, Map, Number, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fmt::Write;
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
    package: String,
    active: Option<String>,
    whole_root_lines: bool,
    tree: Option<Tree>,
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
        if let Some(tree) = self.tree.as_mut().filter(|tree| !tree.stack.is_empty()) {
            return tree.observe(record, tests);
        }
        let package_output = || packages.get(package).map_or("", |p| p.output.as_str());
        match (self.active.as_deref(), fields) {
            (Some(root), ("run", Some(child), None, None))
                if self.whole_root_lines && tests.len() == 1 && direct_child(root, child) =>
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
                    && package_output().is_empty() =>
            {
                self.active = Some(test.to_owned());
                self.whole_root_lines = tests.is_empty();
                true
            }
            (active, ("output", test, Some(chunk), None))
                if active == test && !chunk.is_empty() =>
            {
                self.whole_root_lines = self.whole_root_lines
                    && chunk
                        .strip_suffix('\n')
                        .is_some_and(|line| !line.contains('\n'));
                true
            }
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

    pub(super) fn display(self, failed: usize, passed: usize) -> Value {
        let mut proof = json!({"package": self.package, "failed": failed, "passed": passed});
        if let Some(tree) = self.tree {
            proof["tree"] = json!({"file": tree.file, "body": tree.body.trim_end_matches('\n')});
        }
        proof
    }

    pub(super) fn failure_matches(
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
        static LOCATION: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"\A    ([A-Za-z0-9_.-]+\.go):([1-9][0-9]*): (.+)\n\z").unwrap()
        });
        let Some(at) = LOCATION.captures(line) else {
            return false;
        };
        let (file, number, message) = (&at[1], &at[2], &at[3]);
        if (!self.file.is_empty() && self.file != file)
            || !number
                .parse::<u64>()
                .is_ok_and(|n| n <= 9_007_199_254_740_991)
            || message.trim() != message
            || !clean_message(message)
        {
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
