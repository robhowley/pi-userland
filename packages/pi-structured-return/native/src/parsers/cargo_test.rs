use crate::common::{read_file, relative, result, Context};
use regex::Regex;
use serde_json::{json, Map, Value};

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let log = read_file(&ctx.log_path)?;
    let count_re = Regex::new(
        r"^test result: [A-Za-z0-9_]+\. ([0-9]+) passed; ([0-9]+) failed(?:; ([0-9]+) ignored)?",
    )
    .unwrap();
    let header_re = Regex::new(r"^---- (.+) stdout ----$").unwrap();
    let run_re = Regex::new(r"^running [0-9]+ tests?$").unwrap();
    let diagnostic_re = Regex::new(r"^(error|warning)(?:\[([^\]]+)\])?: (.+)").unwrap();
    let source_re = Regex::new(r"^\s*--> (.+):([0-9]+):([0-9]+)").unwrap();
    let mut passed = 0_u64;
    let mut failed = 0_u64;
    let mut ignored = 0_u64;
    let mut found_summary = false;
    let mut captured_stdout = false;
    let mut capture_footer = None;
    let mut capture_names = Vec::new();
    let mut blocks: Vec<(String, Vec<&str>)> = Vec::new();
    let mut diagnostics: Vec<(String, Option<String>, String, Vec<&str>)> = Vec::new();
    let mut in_diagnostic = false;
    let mut compiler_output = true;
    let lines: Vec<_> = log.lines().collect();
    for (index, raw) in lines.iter().copied().enumerate() {
        let line = raw.trim();
        if let Some(m) = header_re
            .captures(line)
            .filter(|m| !captured_stdout || capture_names.contains(&&m[1]))
        {
            if !captured_stdout {
                // Use the last closing name list in this run. Earlier lists and
                // footers may be saved output printed by the failing test.
                let end = lines[index + 1..]
                    .iter()
                    .position(|line| run_re.is_match(line.trim()))
                    .map_or(lines.len(), |offset| index + 1 + offset);
                let footer = (index + 1..end).rev().find_map(|start| {
                    if !matches!(lines[start].trim(), "failures:" | "successes:") {
                        return None;
                    }
                    let count = lines[start + 1..end]
                        .iter()
                        .position(|line| count_re.is_match(line.trim()))?;
                    let names: Vec<_> = lines[start + 1..start + 1 + count]
                        .iter()
                        .map(|line| line.trim())
                        .filter(|line| !line.is_empty())
                        .collect();
                    names.contains(&&m[1]).then_some((start, names))
                });
                capture_footer = footer.as_ref().map(|(start, _)| *start);
                capture_names = footer.map(|(_, names)| names).unwrap_or_default();
            }
            captured_stdout = true;
            in_diagnostic = false;
            blocks.push((m[1].to_owned(), Vec::new()));
        } else if capture_footer == Some(index)
            || (!captured_stdout && (line == "failures:" || line == "successes:"))
        {
            captured_stdout = false;
            in_diagnostic = false;
        } else if captured_stdout {
            blocks.last_mut().unwrap().1.push(raw);
        } else if let Some(m) = count_re.captures(line) {
            found_summary = true;
            passed += m[1].parse::<u64>().unwrap_or(0);
            failed += m[2].parse::<u64>().unwrap_or(0);
            ignored += m
                .get(3)
                .and_then(|m| m.as_str().parse::<u64>().ok())
                .unwrap_or(0);
            in_diagnostic = false;
        } else if let Some(m) = diagnostic_re.captures(line).filter(|_| compiler_output) {
            // These are Cargo's summaries, not additional compiler problems.
            let summary = m[3].starts_with("could not compile ")
                || m[3].starts_with("test failed,")
                || m[3].starts_with("doctest failed,")
                || (&m[1] == "warning" && m[3].contains(" generated "));
            if summary {
                if in_diagnostic {
                    diagnostics.last_mut().unwrap().3.push(raw);
                }
            } else {
                diagnostics.push((
                    m[1].to_owned(),
                    m.get(2).map(|m| m.as_str().to_owned()),
                    m[3].to_owned(),
                    vec![raw],
                ));
                in_diagnostic = true;
            }
        } else if line.starts_with("Compiling ") {
            compiler_output = true;
            in_diagnostic = false;
        } else if line.starts_with("Finished ")
            || line.starts_with("Running ")
            || line.starts_with("Doc-tests ")
            || line.starts_with("running ")
        {
            compiler_output = false;
            in_diagnostic = false;
        } else if in_diagnostic {
            diagnostics.last_mut().unwrap().3.push(raw);
        }
    }

    let new_re =
        Regex::new(r"^thread '.+?' (?:\([0-9]+\) )?panicked at (.+):([0-9]+):([0-9]+):?$").unwrap();
    let old_re =
        Regex::new(r"(?s)thread '.+?' panicked at '(.*?)', ([^\r\n]+):([0-9]+):([0-9]+)").unwrap();
    let mut failures = Vec::new();
    for (name, lines) in blocks {
        let details = lines.join("\n").trim_matches('\n').to_owned();
        let mut location = None;
        let mut message = None;
        for (i, line) in lines.iter().enumerate() {
            if let Some(m) = new_re.captures(line.trim()) {
                location = Some((
                    relative(&ctx.cwd, &m[1]),
                    m[2].parse::<u64>().unwrap_or(0),
                    m[3].parse::<u64>().unwrap_or(0),
                ));
                message = Some(lines[i + 1..].join("\n").trim_matches('\n').to_owned());
                break;
            }
        }
        if location.is_none() {
            if let Some(m) = old_re.captures(&details) {
                message = Some(m[1].to_owned());
                location = Some((
                    relative(&ctx.cwd, &m[2]),
                    m[3].parse::<u64>().unwrap_or(0),
                    m[4].parse::<u64>().unwrap_or(0),
                ));
            }
        }
        let mut value = Map::new();
        let id = location
            .as_ref()
            .map(|(file, line, _)| format!("{file}:{line}:{name}"))
            .unwrap_or_else(|| name.clone());
        value.insert("id".into(), json!(id));
        value.insert("testName".into(), json!(name));
        value.insert("testId".into(), json!(name));
        if let Some((file, line, column)) = location {
            value.insert("file".into(), json!(file));
            value.insert("line".into(), json!(line));
            value.insert("column".into(), json!(column));
        }
        value.insert(
            "message".into(),
            json!(message.unwrap_or_else(|| if details.is_empty() {
                name
            } else {
                details.clone()
            })),
        );
        value.insert("details".into(), json!(details));
        failures.push(Value::Object(value));
    }

    let mut compile_errors = 0;
    for (severity, rule, message, lines) in diagnostics {
        if severity == "error" {
            compile_errors += 1;
        }
        let mut value = Map::new();
        value.insert(
            "id".into(),
            json!(format!("{severity}:{}:{message}", failures.len())),
        );
        value.insert("severity".into(), json!(severity));
        value.insert("message".into(), json!(message));
        value.insert(
            "details".into(),
            json!(lines.join("\n").trim_end_matches('\n')),
        );
        if let Some(rule) = rule {
            value.insert("rule".into(), json!(rule));
        }
        if let Some(m) = lines.iter().find_map(|line| source_re.captures(line)) {
            value.insert("file".into(), json!(relative(&ctx.cwd, &m[1])));
            value.insert("line".into(), json!(m[2].parse::<u64>().unwrap_or(0)));
            value.insert("column".into(), json!(m[3].parse::<u64>().unwrap_or(0)));
        }
        failures.push(Value::Object(value));
    }
    let status = if compile_errors > 0 || !found_summary {
        "error"
    } else if failed > 0 {
        "fail"
    } else {
        "pass"
    };
    let mut summary = if !found_summary {
        if compile_errors > 0 {
            "compilation failed".to_owned()
        } else if failures.is_empty() {
            "no test summary; inspect the log, or for ordinary test targets use `cargo test --no-run --message-format=json` with the same package/features/target selection".to_owned()
        } else {
            "test run incomplete; no test summary".to_owned()
        }
    } else if failed > 0 {
        format!("{failed} failed, {passed} passed")
    } else {
        format!("{passed} passed")
    };
    if ignored > 0 {
        summary.push_str(&format!(", {ignored} ignored"));
    }
    if found_summary && compile_errors > 0 {
        summary.push_str(", compilation failed");
    }
    Ok(result("cargo", status, summary, failures, ctx))
}
