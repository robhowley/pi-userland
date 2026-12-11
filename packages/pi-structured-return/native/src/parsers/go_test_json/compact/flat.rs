use super::{clean_message, located, test_main_line, Run, Terminal, TestState, MAX_BODY_BYTES};
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Number, Value};
use std::collections::HashMap;
use std::sync::LazyLock;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Skip {
    package: String,
    test_id: String,
    file: String,
    line: u64,
    reason: String,
    elapsed: f64,
}

impl Skip {
    pub(super) fn new(package: &str, test: &str, output: &str, elapsed: &Number) -> Option<Self> {
        if package.len().saturating_add(output.len()) > MAX_BODY_BYTES {
            return None;
        }
        let elapsed = elapsed.as_f64()?;
        let (body, "") = test_output(test, output, "SKIP", elapsed)? else {
            return None;
        };
        let (file, line, reason) = located(body)?;
        Some(Self {
            package: package.to_owned(),
            test_id: test.to_owned(),
            file: file.to_owned(),
            line,
            reason: reason.to_owned(),
            elapsed,
        })
    }
}

pub(super) fn located_pass(test: &str, output: &str) -> bool {
    // These logs are not returned inline, but remain in the saved stdout.
    test_output(test, output, "PASS", 0.0)
        .is_some_and(|(body, after)| after.is_empty() && located_log(body))
}

fn test_output<'a>(
    test: &str,
    output: &'a str,
    action: &str,
    elapsed: f64,
) -> Option<(&'a str, &'a str)> {
    let printed = format!("{elapsed:.2}");
    if elapsed < 0.0 || printed.parse::<f64>().ok()? != elapsed {
        return None;
    }
    output
        .strip_prefix(&format!("=== RUN   {test}\n"))?
        .split_once(&format!("--- {action}: {test} ({printed}s)\n"))
}

fn located_log(body: &str) -> bool {
    let mut lines = body.split_inclusive('\n');
    lines.next().and_then(located).is_some()
        && lines.all(|line| {
            line.strip_prefix("        ")
                .and_then(|line| line.strip_suffix('\n'))
                .is_some_and(clean_message)
        })
}

pub(super) fn display(
    run: Run,
    package_output: &str,
    failed: &[(String, String, TestState)],
    passed: usize,
    findings: usize,
    build_output: &HashMap<String, String>,
) -> Option<Value> {
    let package = &run.package;
    let terminal = run.terminal?;
    if terminal == Terminal::Build {
        let (target, _) = run.build.as_ref()?;
        let compiler = build_output.get(target)?;
        if findings != 1 || compiler.len() > MAX_BODY_BYTES {
            return None;
        }
        let compiler = compiler.strip_suffix('\n')?;
        let (header, diagnostics) = compiler.split_once('\n')?;
        if header != format!("# {target}") || diagnostics.is_empty() {
            return None;
        }
        return Some(view(
            "fail",
            format!("{package}: build failed\n{compiler}"),
            None,
        ));
    }
    if !run.whole_lines || run.tree.is_some() || package_output.len() > MAX_BODY_BYTES {
        return None;
    }
    if terminal == Terminal::Pass {
        if passed == 0 || findings != 0 || run.footer(package_output, "ok  ")? != "PASS\n" {
            return None;
        }
        let body = if run.skip.is_some() {
            format!("{passed} passed, 1 skipped (see details)")
        } else {
            format!("{package}: {passed} passed")
        };
        return Some(view("pass", body, run.skip));
    }
    let [(_, test, state)] = failed else {
        return None;
    };
    if findings != 1 || state.output.len() > MAX_BODY_BYTES {
        return None;
    }
    let footer = run.footer(package_output, "FAIL")?;
    let elapsed = run.failure_elapsed.as_ref()?.as_f64()?;
    let (body, after) = test_output(test, &state.output, "FAIL", elapsed)?;
    if !located_log(body) {
        return None;
    }
    let ordinary_footer = footer == "FAIL\nexit status 1\n";
    let heading = format!("FAIL {test}");
    let text = if let Some(skip) = &run.skip {
        let (file, line, message) = located(body)?;
        if !ordinary_footer || !after.is_empty() || passed == 0 || skip.file != file {
            return None;
        }
        format!(
            "{passed} passed\n{file}\nSKIP {} {}: {}\n{heading} {line}: {message}",
            skip.test_id, skip.line, skip.reason
        )
    } else if !after.is_empty() {
        if !footer.is_empty() || passed != 0 {
            return None;
        }
        let stack = cleanup_stack(after, package, test)?;
        format!(
            "{heading}\n{}{stack}test binary exit 2; go test exit 1",
            unindent(body)
        )
    } else if ordinary_footer {
        if passed != 0 || (elapsed == 0.0 && body.lines().nth(1).is_none()) {
            // A zero-time single diagnostic belongs to the ordinary proof,
            // not a second route around its stricter checks.
            return None;
        }
        format!(
            "{package}\n{heading}\n{}",
            unindent(body).strip_suffix('\n')?
        )
    } else {
        if passed != 0 {
            return None;
        }
        let (before, end) = footer.split_at_checked(run.preamble_bytes)?;
        let after = end
            .strip_prefix("FAIL\n")?
            .strip_suffix("exit status 1\n")?;
        if !test_main(before) || !test_main(after) {
            return None;
        }
        format!("{package}\n{before}{heading}\n{}{after}", unindent(body))
            .strip_suffix('\n')?
            .to_owned()
    };
    (text.len() <= MAX_BODY_BYTES).then(|| view("fail", text, run.skip))
}

fn unindent(body: &str) -> String {
    // Remove only the four spaces checked by located_log.
    body.split_inclusive('\n').map(|line| &line[4..]).collect()
}

pub(super) fn test_main(output: &str) -> bool {
    !output.is_empty()
        && output.len() <= MAX_BODY_BYTES
        && output.split_inclusive('\n').all(test_main_line)
}

fn cleanup_stack<'a>(after: &'a str, package: &str, test: &str) -> Option<&'a str> {
    static GOROUTINE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\Agoroutine [1-9][0-9]* \[running\]:\z").unwrap());
    static FRAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\A\t/[^\t\r\n]+\.go:[1-9][0-9]* \+0x[0-9a-f]+\z").unwrap());
    static CREATOR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\Acreated by testing\.\(\*T\)\.Run in goroutine [1-9][0-9]*\z").unwrap()
    });
    let stack = after.strip_suffix("exit status 2\n")?;
    let (panic, frames) = stack.split_once("\n\n")?;
    let (goroutine, frames) = frames.split_once('\n')?;
    if !panic.starts_with("panic: ")
        || !panic.ends_with(" [recovered, repanicked]")
        || !clean_message(panic)
        || !GOROUTINE.is_match(goroutine)
    {
        return None;
    }
    let mut lines = frames.lines().peekable();
    let mut user_frame = false;
    let mut cleanup = false;
    let prefix = format!("{package}.{test}.");
    while let Some(call) = lines.next() {
        if !clean_message(call) || !FRAME.is_match(lines.next()?) {
            return None;
        }
        if lines.peek().is_none() {
            return (user_frame && cleanup && CREATOR.is_match(call)).then_some(stack);
        }
        if !call.ends_with(')') || !call.contains('(') {
            return None;
        }
        user_frame |= call.starts_with(&prefix);
        cleanup |= call.starts_with("testing.(*common).runCleanup(");
    }
    None
}

pub(super) fn view(status: &str, body: String, skip: Option<Skip>) -> Value {
    let mut proof = json!({"compact": {"status": status, "body": body}});
    if let Some(skip) = skip {
        proof["compact"]["skip"] = json!(skip);
    }
    proof
}
