//! Prove the raw runner envelope before shortening any of the parsed findings.
use crate::common::{normalize, Context};
use regex::Regex;
use serde_json::{json, Value};
use std::{collections::HashSet, fs, path::Path, sync::LazyLock};

const RECORD: &str = "======================================================================";
const DASH: &str = "----------------------------------------------------------------------";
const TRACE: &str = "Traceback (most recent call last):";
// Bound the extra pass over stderr used to prove eligibility.
const MAX_STDERR_BYTES: usize = 256 * 1024;

static TEST_ID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A[A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*){2,}\z").unwrap()
});
static FRAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\A  File "([^"]+)", line ([1-9][0-9]*), in ([A-Za-z_][A-Za-z_0-9]*)\z"#).unwrap()
});
static FOOTER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\ARan ([1-9][0-9]*) (tests?) in [0-9]+\.[0-9]{3}s\n\nFAILED \(failures=([1-9][0-9]*)\)\n\z")
        .unwrap()
});

#[derive(PartialEq, Eq)]
struct Frame<'a> {
    file: &'a str,
    line: u64,
    function: &'a str,
    source: &'a str,
    marker: &'a str,
}

fn frame<'a>(rows: &mut impl Iterator<Item = &'a str>, cwd: &Path) -> Option<Frame<'a>> {
    let header = FRAME.captures(rows.next()?)?;
    let absolute = header.get(1)?.as_str();
    let path = Path::new(absolute);
    let relative = path.strip_prefix(cwd).ok()?;
    let file = relative.to_str()?;
    // Path components alone ignore some spellings (e.g. /./ and doubled /).
    if !path.is_absolute()
        || normalize(path).as_os_str() != path.as_os_str()
        || cwd.join(relative).to_str()? != absolute
        || !file.ends_with(".py")
        || file.contains(':')
    {
        return None;
    }
    let source = rows.next()?.strip_prefix("    ")?;
    let marker = rows.next()?.strip_prefix("    ")?;
    let span = marker.trim_start_matches(' ');
    if source.is_empty()
        || source != source.trim()
        || marker.len() > source.chars().count()
        || !span.contains('^')
        || !span.bytes().all(|byte| matches!(byte, b'^' | b'~'))
    {
        return None;
    }
    Some(Frame {
        file,
        line: header[2].parse().ok()?,
        function: header.get(3)?.as_str(),
        source,
        marker,
    })
}

pub(super) fn prove_shared_origin(
    stderr: &str,
    ctx: &Context,
    failures: &[Value],
    summary: &str,
) -> Option<()> {
    let cwd = Path::new(&ctx.cwd);
    if failures.is_empty()
        || stderr.len() > MAX_STDERR_BYTES
        || !ctx.artifact_paths.is_empty()
        || !cwd.is_absolute()
        || cwd.as_os_str() != normalize(cwd).as_os_str()
        // read_file decodes lossily. Do not shorten replacements or control output.
        || stderr.chars().any(|c| {
            (c.is_control() && c != '\n') || matches!(c, '\u{fffd}' | '\u{2028}' | '\u{2029}')
        })
        || !fs::metadata(&ctx.stdout_path).is_ok_and(|m| m.is_file() && m.len() == 0)
    {
        return None;
    }

    let (progress, mut rest) = if stderr.starts_with(RECORD) {
        (None, stderr)
    } else {
        let (progress, rest) = stderr.split_once('\n')?;
        (Some(progress), rest)
    };
    let mut ids = HashSet::new();
    let mut shared = None;
    for finding in failures {
        let id = finding["testId"].as_str()?;
        let (class, method) = id.rsplit_once('.')?;
        if !TEST_ID.is_match(id) || id.starts_with("__main__.") || !ids.insert(id) {
            return None;
        }
        let details = finding["details"].as_str()?;
        // Match the parser's full record in place, including exact runner padding.
        rest = rest
            .strip_prefix(RECORD)?
            .strip_prefix(&format!("\nFAIL: {method} ({id})\n{DASH}\n"))?
            .strip_prefix(details)?
            .strip_prefix("\n\n")?;
        let mut rows = details.split('\n');
        if rows.next()? != TRACE {
            return None;
        }
        let call = frame(&mut rows, cwd)?;
        let origin = frame(&mut rows, cwd)?;
        let message = rows.next()?;
        if call.function != method
            || rows.next().is_some()
            || message.strip_prefix("AssertionError: ")?.trim().is_empty()
            || finding
                != &json!({
                    "id": id, "testId": id, "testName": method, "className": class,
                    "file": call.file, "line": call.line,
                    "origin": {"file": origin.file, "line": origin.line},
                    "details": details, "message": message,
                    "problemKind": "failure", "rule": "assertion"
                })
        {
            return None;
        }
        match &shared {
            Some(first) if first != &origin => return None,
            Some(_) => (),
            None => shared = Some(origin),
        }
    }
    let footer = FOOTER.captures(rest.strip_prefix(DASH)?.strip_prefix('\n')?)?;
    let total: usize = footer[1].parse().ok()?;
    let failed = failures.len();
    let passed = total.checked_sub(failed)?;
    if &footer[2] != if total == 1 { "test" } else { "tests" }
        || footer[3].parse::<usize>().ok()? != failed
        || summary != format!("{failed} failed, {passed} passed")
        || progress.is_some_and(|p| {
            p.len() != total
                || p.bytes().filter(|&b| b == b'F').count() != failed
                || !p.bytes().all(|b| matches!(b, b'F' | b'.'))
        })
    {
        return None;
    }

    Some(())
}
