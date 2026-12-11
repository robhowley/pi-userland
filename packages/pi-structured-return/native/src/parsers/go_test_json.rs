use super::test_helpers::{relative_if_absolute, without_failures};
use crate::common::{result, trim, trim_end, trim_start, Context};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader};

mod compact;

#[derive(Default)]
struct TestState {
    output: String,
    panic: Option<String>,
    frame: Option<(String, u64)>,
    previous_was_frame: bool,
}

#[derive(Default)]
struct PackageState {
    output: String,
    test_failed: bool,
    terminal_failed: bool,
    build_failed: bool,
    failed_build: Option<String>,
    panic: Option<String>,
    diagnostic: Option<String>,
}

fn observe_package(state: &mut PackageState, output: &str) {
    state.output.push_str(output);
    for line in output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        if line.starts_with("panic:") || line.starts_with("fatal error:") {
            if state.panic.is_none() {
                state.panic = Some(line.to_owned());
            }
        } else if line.contains("[build failed]") {
            state.build_failed = true;
        } else if state.diagnostic.is_none()
            && line != "PASS"
            && line != "FAIL"
            && !line.starts_with("FAIL\t")
            && !line.starts_with("FAIL ")
            && !line.starts_with("ok\t")
            && !line.starts_with("ok ")
            && !line.starts_with("?\t")
            && !line.starts_with("=== ")
        {
            state.diagnostic = Some(line.to_owned());
        }
    }
}

#[derive(Deserialize)]
struct GoEvent<'a> {
    #[serde(rename = "Action", borrow, default)]
    action: Cow<'a, str>,
    #[serde(rename = "Package", borrow, default)]
    package: Cow<'a, str>,
    #[serde(rename = "Test", borrow, default)]
    test: Cow<'a, str>,
    #[serde(rename = "Output", borrow, default)]
    output: Cow<'a, str>,
    #[serde(rename = "ImportPath", borrow, default)]
    import_path: Cow<'a, str>,
    #[serde(rename = "FailedBuild", borrow, default)]
    failed_build: Cow<'a, str>,
}

fn observe(state: &mut TestState, test: &str, output: &str, frame: &Regex) {
    state.output.push_str(output);
    if state.panic.is_none() {
        if let Some(message) = output.trim().strip_prefix("panic:") {
            state.panic = Some(message.trim_start().to_owned());
        }
    }
    if state.frame.is_none() && state.previous_was_frame {
        if let Some(m) = frame.captures(output) {
            state.frame = Some((m[1].to_owned(), m[2].parse().unwrap_or(0)));
        }
    }
    state.previous_was_frame = output.contains(&format!(".{test}("));
}

// Match readFile(...).trim().split('\n') without retaining the whole log.
// Only the first and last nonblank records may lose boundary whitespace.
// One-record lookahead distinguishes a final BOM from an internal invalid BOM.
fn records(
    reader: &mut impl BufRead,
    mut consume: impl FnMut(&str, bool) -> Result<(), String>,
) -> Result<bool, String> {
    let mut raw = Vec::new();
    let mut pending = Vec::new();
    let mut has_pending = false;
    let mut first = true;
    let mut exact = true;
    loop {
        raw.clear();
        if reader
            .read_until(b'\n', &mut raw)
            .map_err(|e| e.to_string())?
            == 0
        {
            break;
        }
        // The display proof cannot use the detailed parser's whitespace recovery.
        exact &= raw.starts_with(b"{") && raw.ends_with(b"}\n");
        if trim(&String::from_utf8_lossy(&raw)).is_empty() {
            continue;
        }
        if has_pending {
            let text = String::from_utf8_lossy(&pending);
            consume(
                if first { trim_start(&text) } else { &text },
                exact && matches!(text, Cow::Borrowed(_)),
            )?;
            first = false;
        }
        std::mem::swap(&mut raw, &mut pending);
        has_pending = true;
    }
    if has_pending {
        let text = String::from_utf8_lossy(&pending);
        consume(
            if first { trim(&text) } else { trim_end(&text) },
            exact && matches!(text, Cow::Borrowed(_)),
        )?;
    }
    Ok(has_pending)
}

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let assertion = Regex::new(r"(?m)^[ \t]+([^\r\n]+\.go):([0-9]+):[ \t]*(.*)").unwrap();
    let frame = Regex::new(r"\t([^\t]+\.go):([0-9]+)").unwrap();
    let mut reader = BufReader::with_capacity(
        64 * 1024,
        File::open(&ctx.stdout_path).map_err(|e| e.to_string())?,
    );
    // A Go test name is unique only within a package. Keeping the package
    // states beneath each name also tells us when its public ID needs scope.
    let mut states: HashMap<String, HashMap<String, TestState>> = HashMap::new();
    let mut failed_names = Vec::new();
    let mut packages: HashMap<String, PackageState> = HashMap::new();
    let mut build_output: HashMap<String, String> = HashMap::new();
    let mut failed_packages = Vec::new();
    let mut passed = 0;
    let stderr_bytes = std::fs::metadata(&ctx.stderr_path)
        .ok()
        .filter(|meta| meta.is_file())
        .map(|meta| meta.len());
    let mut proof =
        (ctx.artifact_paths.is_empty() && stderr_bytes == Some(0)).then(compact::Run::default);
    let has_content = records(&mut reader, |line, exact| {
        let source = super::json_support::json_source(line);
        let line = source.as_ref();
        let event = match compact::event(
            &mut proof,
            line,
            exact && matches!(source, Cow::Borrowed(_)),
            &states,
            &packages,
        ) {
            Ok(event) => event,
            Err(_) => {
                // Invalid JSON lines are ignored. JSON null is valid JSON but
                // the legacy implementation throws when accessing its Test.
                if matches!(serde_json::from_str::<Value>(line), Ok(Value::Null)) {
                    return Err("Cannot read properties of null (reading 'Test')".to_owned());
                }
                return Ok(());
            }
        };
        // Only a package failure linking FailedBuild can claim compiler
        // output. An incomplete build uses the original raw tail on nonzero exit.
        if event.action == "build-output" {
            let diagnostics = build_output
                .entry(event.import_path.into_owned())
                .or_default();
            diagnostics.push_str(&event.output);
            return Ok(());
        }
        let package = event.package.as_ref();
        let test = event.test.as_ref();
        if test.is_empty() {
            if event.action == "output" || event.action == "fail" {
                if !packages.contains_key(package) {
                    packages.insert(package.to_owned(), PackageState::default());
                }
                let state = packages.get_mut(package).unwrap();
                if event.action == "output" {
                    observe_package(state, &event.output);
                } else if !state.terminal_failed {
                    state.terminal_failed = true;
                    if !event.failed_build.is_empty() {
                        state.build_failed = true;
                        state.failed_build = Some(event.failed_build.into_owned());
                    }
                    failed_packages.push(package.to_owned());
                }
            }
            return Ok(());
        }
        if !states.contains_key(test) {
            states.insert(test.to_owned(), HashMap::new());
        }
        let by_package = states.get_mut(test).unwrap();
        if !by_package.contains_key(package) {
            by_package.insert(package.to_owned(), TestState::default());
        }
        match event.action.as_ref() {
            "run" => *by_package.get_mut(package).unwrap() = TestState::default(),
            "pass" => {
                passed += 1;
                // Passing output is not needed after its terminal event.
                *by_package.get_mut(package).unwrap() = TestState::default();
            }
            "fail" => {
                packages.entry(package.to_owned()).or_default().test_failed = true;
                let snapshot = std::mem::take(by_package.get_mut(package).unwrap());
                failed_names.push((
                    event.package.into_owned(),
                    event.test.into_owned(),
                    snapshot,
                ));
            }
            "output" => {
                observe(
                    by_package.get_mut(package).unwrap(),
                    test,
                    &event.output,
                    &frame,
                );
            }
            _ => {}
        }
        Ok(())
    })?;
    if !has_content {
        let mut parsed = without_failures("go test", "error", "no output", ctx);
        if ctx.artifact_paths.is_empty() && reader.get_ref().metadata().is_ok_and(|m| m.len() == 0)
        {
            if let Some(display) = compact::driver(&ctx.stderr_path) {
                parsed["goDisplay"] = display;
            }
        }
        return Ok(parsed);
    }
    let mut failures = Vec::with_capacity(failed_names.len());
    for (package, test, state) in &failed_names {
        let mut failure = Map::new();
        let by_package = states.get(test);
        let id = if by_package.is_some_and(|packages| packages.len() > 1) {
            format!(
                "{}::{test}",
                if package.is_empty() {
                    "<unknown>"
                } else {
                    package
                }
            )
        } else {
            test.clone()
        };
        failure.insert("id".to_owned(), json!(id));
        failure.insert("testName".to_owned(), json!(test));
        failure.insert("testId".to_owned(), json!(test));
        failure.insert(
            "details".to_owned(),
            json!(format!("package: {package}\n{}", state.output)),
        );
        // Output events can split a line. Find the first source line in this
        // failed occurrence's output, without treating chunk boundaries as newlines.
        if let Some(m) = assertion.captures(&state.output) {
            failure.insert(
                "file".to_owned(),
                json!(relative_if_absolute(&ctx.cwd, &m[1])),
            );
            failure.insert("line".to_owned(), json!(m[2].parse::<u64>().unwrap_or(0)));
            failure.insert("message".to_owned(), json!(m[3].trim()));
        } else if let Some(message) = state.panic.as_ref() {
            failure.insert("message".to_owned(), json!(message));
            if let Some((file, line)) = state.frame.as_ref() {
                failure.insert(
                    "file".to_owned(),
                    json!(relative_if_absolute(&ctx.cwd, file)),
                );
                failure.insert("line".to_owned(), json!(line));
            }
        } else {
            failure.insert("message".to_owned(), json!("test failed"));
        }
        failures.push(Value::Object(failure));
    }
    let mut package_count = 0;
    for package in failed_packages {
        let state = &packages[&package];
        // Suppress the ordinary package footer after failed tests, but keep
        // an independently observed cleanup panic/fatal or build failure.
        if state.test_failed && state.panic.is_none() && !state.build_failed {
            continue;
        }
        package_count += 1;
        let label = if package.is_empty() {
            "unknown package"
        } else {
            &package
        };
        let build_diagnostic = state
            .failed_build
            .as_ref()
            .and_then(|import| build_output.get(import))
            .filter(|output| !output.is_empty());
        let build_summary = build_diagnostic.map(|output| {
            output
                .lines()
                .map(str::trim)
                .filter(|line| !line.is_empty() && !line.starts_with("# "))
                .collect::<Vec<_>>()
                .join("\n")
        });
        let diagnostic = state.panic.as_deref().unwrap_or_else(|| {
            if state.build_failed {
                build_summary.as_deref().unwrap_or("build failed")
            } else {
                state.diagnostic.as_deref().unwrap_or("package failed")
            }
        });
        failures.push(json!({
            "id": format!("package::{label}"),
            "message": format!("{label}: {diagnostic}"),
            "details": format!("package: {package}\n{}{}", state.output, build_diagnostic.map(String::as_str).unwrap_or("")),
        }));
    }
    let failed = failed_names.len();
    let mut parts = Vec::new();
    if failed > 0 {
        parts.push(format!("{failed} failed"));
    }
    if package_count > 0 {
        parts.push(format!(
            "{package_count} package{} failed",
            if package_count == 1 { "" } else { "s" }
        ));
    }
    parts.push(format!("{passed} passed"));
    let display = proof
        .and_then(|run| run.display(&failed_names, passed, &failures, &packages, &build_output))
        .or_else(|| {
            if stderr_bytes.is_some_and(|bytes| bytes > 0) {
                compact::test_main_fallback(&packages, &ctx.stderr_path)
            } else {
                None
            }
        });
    let mut parsed = result(
        "go test",
        if failed > 0 || package_count > 0 {
            "fail"
        } else {
            "pass"
        },
        parts.join(", "),
        failures,
        ctx,
    );
    if let Some(display) = display {
        parsed["goDisplay"] = display;
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn nested_proof_uses_the_complete_wire_stream_without_changing_findings() {
        let nested =
            include_str!("../../../__tests__/fixtures/go-test-json/compact-nested-1.26.1.jsonl");
        let interleaved = include_str!(
            "../../../__tests__/fixtures/go-test-json/compact-interleaved-1.26.1.jsonl"
        );
        let dir = std::env::temp_dir().join(format!("sr-rust-go-tree-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let mut ctx = Context {
            command: String::new(),
            argv: vec![],
            cwd: dir.to_str().unwrap().into(),
            artifact_paths: vec![],
            stdout_path: dir.join("stdout").to_str().unwrap().into(),
            stderr_path: dir.join("stderr").to_str().unwrap().into(),
            log_path: dir.join("combined").to_str().unwrap().into(),
        };
        fs::write(&ctx.stderr_path, "").unwrap();
        fs::write(&ctx.stdout_path, nested).unwrap();
        let mut result = parse(&ctx).unwrap();
        let proof = result.as_object_mut().unwrap().remove("goDisplay").unwrap();
        assert_eq!(proof["failed"], 4);
        assert_eq!(proof["passed"], 0);
        assert_eq!(proof["tree"]["file"], "probe_test.go");
        let body = proof["tree"]["body"].as_str().unwrap();
        assert_eq!(body.matches(" [parallel]").count(), 2);
        assert!(body.contains("\n      10 denied restart, want allowed\n"));
        assert!(body.ends_with("\n  17 parent: refill cache before next policy lookup"));
        ctx.artifact_paths.push("report".into());
        assert_eq!(result, parse(&ctx).unwrap());
        ctx.artifact_paths.clear();

        fs::write(&ctx.stdout_path, interleaved).unwrap();
        assert!(parse(&ctx).unwrap().get("goDisplay").is_none());
        let pause = nested
            .split_inclusive('\n')
            .find(|row| row.contains(r#""Action":"pause""#))
            .unwrap();
        for (before, after) in [
            (pause, ""), // A CONT-like output without a complete lifecycle proves nothing.
            (
                "=== CONT  TestTree/group/parallel_leaf",
                "=== CONT  TestTree/group/parallel_peer",
            ),
            (
                r"denied restart, want allowed\n",
                r"denied restart, want allowed\n        continuation\n",
            ),
            ("probe_test.go:10", "other_test.go:10"),
            (
                r"    probe_test.go:10: denied restart, want allowed\n",
                r"extra output\n",
            ),
            (
                "TestTree/group/parallel_peer",
                "TestTree/group/parallel_leaf",
            ),
            (
                "TestTree/group/parallel_peer",
                "TestTree/group//parallel_peer",
            ),
            ("TestTree", "Testtree"),
            (r#""Elapsed":0}"#, r#""Elapsed":0.01}"#),
            ("(0.00s)", "(0.01s)"),
            ("exit status 1", "exit status 2"),
            (r#""Action":"pause""#, r#""Action":"pause","Extra":true"#),
            (r#""Action":"fail""#, r#""Action":"skip""#),
        ] {
            let stdout = nested.replace(before, after);
            assert_ne!(nested, stdout, "{before}");
            fs::write(&ctx.stdout_path, stdout).unwrap();
            assert!(
                parse(&ctx).unwrap().get("goDisplay").is_none(),
                "{before} -> {after}"
            );
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
