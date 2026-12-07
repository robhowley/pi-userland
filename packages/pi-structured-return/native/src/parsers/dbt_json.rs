use super::test_helpers::{js_string, number, optional};
use crate::common::{read_file, result, truthy, Context};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashMap;

fn info(event: &Value) -> Result<&Value, String> {
    event
        .get("info")
        .filter(|v| !v.is_null())
        .ok_or_else(|| "dbt event info is missing".to_owned())
}
fn data(event: &Value) -> Result<&Value, String> {
    event
        .get("data")
        .filter(|v| !v.is_null())
        .ok_or_else(|| "dbt event data is missing".to_owned())
}

fn compilation_failures(events: &[Value]) -> Result<Vec<Value>, String> {
    let mut failures = Vec::new();
    for event in events {
        let event_info = info(event)?;
        if event_info.get("level").and_then(Value::as_str) != Some("error") {
            continue;
        }
        let node = event
            .get("data")
            .and_then(|v| v.get("node_info"))
            .filter(|v| !v.is_null());
        let mut failure = Map::new();
        failure.insert(
            "id".to_owned(),
            node.and_then(|v| v.get("node_name"))
                .filter(|v| !v.is_null())
                .cloned()
                .unwrap_or_else(|| json!(failures.len().to_string())),
        );
        optional(&mut failure, "file", node.and_then(|v| v.get("node_path")));
        if let Some(node) = node {
            failure.insert(
                "details".to_owned(),
                json!(serde_json::to_string_pretty(node).map_err(|e| e.to_string())?),
            );
        }
        optional(&mut failure, "message", event_info.get("msg"));
        failures.push(Value::Object(failure));
    }
    Ok(failures)
}

// Number.toFixed(2) rounds the exact binary value, with ties away from zero.
// Integer arithmetic avoids Rust's ties-to-even formatting and the extra
// rounding introduced by simply multiplying an f64 by 100 first.
fn fixed_two(value: f64) -> String {
    if !value.is_finite() || value.abs() >= 1e21 {
        return super::test_helpers::number_text(value);
    }
    let negative = value < 0.0;
    let bits = value.abs().to_bits();
    let raw_exp = ((bits >> 52) & 0x7ff) as i32;
    let mut mantissa = (bits & ((1_u64 << 52) - 1)) as u128;
    let exponent = if raw_exp == 0 {
        -1074
    } else {
        mantissa |= 1_u128 << 52;
        raw_exp - 1023 - 52
    };
    let numerator = mantissa * 100;
    let rounded = if exponent >= 0 {
        numerator << exponent
    } else if -exponent >= 128 {
        0
    } else {
        let divisor = 1_u128 << (-exponent);
        numerator / divisor + u128::from((numerator % divisor) * 2 >= divisor)
    };
    format!(
        "{}{}.{:02}",
        if negative { "-" } else { "" },
        rounded / 100,
        rounded % 100
    )
}

pub fn parse(ctx: &Context) -> Result<Value, String> {
    let raw = read_file(&ctx.stdout_path)?;
    // SR-019: retain the first JSON event when the stream begins with a UTF-8 BOM.
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let mut events: Vec<Value> = Vec::new();
    for line in raw.split('\n') {
        if !line.trim().starts_with('{') {
            continue;
        }
        if let Ok(value) = super::json_support::parse_json(line) {
            events.push(value);
        }
    }
    let mut summary = None;
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let mut compiled = Vec::new();
    for event in &events {
        match info(event)?.get("name").and_then(Value::as_str) {
            Some("EndOfRunSummary") if summary.is_none() => summary = Some(event),
            Some("RunResultError") => errors.push(event),
            Some("RunResultWarning") => warnings.push(event),
            Some("CompiledNode") => compiled.push(event),
            _ => {}
        }
    }
    if !compiled.is_empty() && summary.is_none() {
        let mut names = Vec::new();
        let mut sql_parts = Vec::new();
        for event in &compiled {
            let event_data = data(event)?;
            let node = event_data.get("node_info").filter(|v| !v.is_null());
            let name = node.and_then(|v| v.get("node_name"));
            if let Some(name) = name.filter(|v| truthy(v)) {
                names.push(js_string(Some(name)));
            }
            if let Some(sql) = event_data.get("compiled").filter(|v| truthy(v)) {
                let name = name
                    .filter(|v| !v.is_null())
                    .map(|v| js_string(Some(v)))
                    .unwrap_or_else(|| "model".to_owned());
                sql_parts.push(format!("-- {name}\n{}", js_string(Some(sql))));
            }
        }
        let failures = compilation_failures(&events)?;
        let compiled_summary = format!(
            "compiled {} model{}: {}",
            compiled.len(),
            if compiled.len() == 1 { "" } else { "s" },
            names.join(", ")
        );
        let summary = if failures.is_empty() {
            compiled_summary
        } else {
            format!(
                "{} error{}; {compiled_summary}",
                failures.len(),
                if failures.len() == 1 { "" } else { "s" }
            )
        };
        let mut output = result(
            "dbt",
            if failures.is_empty() { "pass" } else { "error" },
            summary,
            failures,
            ctx,
        );
        output
            .as_object_mut()
            .unwrap()
            .insert("rawTail".to_owned(), json!(sql_parts.join("\n\n")));
        return Ok(output);
    }
    let Some(summary) = summary else {
        let failures = compilation_failures(&events)?;
        let summary = if failures.is_empty() {
            "failed".to_owned()
        } else {
            format!(
                "{} error{}",
                failures.len(),
                if failures.len() == 1 { "" } else { "s" }
            )
        };
        return Ok(result("dbt", "error", summary, failures, ctx));
    };
    let summary_info = info(summary)?;
    let summary_data = data(summary)?;
    let summary_message = summary_info
        .get("msg")
        .and_then(Value::as_str)
        .ok_or("dbt summary message must be a string")?;
    let count_re = Regex::new(r"([A-Za-z0-9_]+)=([0-9]+)").unwrap();
    let mut counts = HashMap::new();
    for m in count_re.captures_iter(summary_message) {
        counts.insert(m[1].to_owned(), json!(m[2].parse::<f64>().unwrap_or(0.0)));
    }
    let zero = json!(0);
    let count = |key: &str, fallback: &str| -> &Value {
        counts
            .get(key)
            .or_else(|| summary_data.get(fallback).filter(|v| !v.is_null()))
            .unwrap_or(&zero)
    };
    let num_errors = count("ERROR", "num_errors");
    let num_warnings = count("WARN", "num_warnings");
    let num_skipped = count("SKIP", "num_skipped");
    let num_passed = counts.get("PASS").unwrap_or(&zero);
    let elapsed = summary_data
        .get("elapsed_time")
        .filter(|v| !v.is_null())
        .unwrap_or(&zero)
        .as_f64()
        .ok_or("dbt elapsed_time.toFixed is not a function")?;
    let mut failures = Vec::new();
    for (is_warning, events) in [(false, errors), (true, warnings)] {
        for event in events {
            let event_data = data(event)?;
            let node = event_data.get("node_info").filter(|v| !v.is_null());
            let name = node
                .and_then(|v| v.get("node_name"))
                .filter(|v| !v.is_null())
                .cloned()
                .unwrap_or_else(|| json!(failures.len().to_string()));
            let message = event_data
                .get("msg")
                .filter(|v| !v.is_null())
                .or_else(|| info(event).ok().and_then(|v| v.get("msg")));
            let mut failure = Map::new();
            failure.insert("id".to_owned(), name);
            optional(&mut failure, "file", node.and_then(|v| v.get("node_path")));
            // The renderer intentionally hides internal dedup IDs. Preserve
            // supplied dbt identity in the existing visible details field.
            if let Some(node) = node {
                failure.insert(
                    "details".to_owned(),
                    json!(serde_json::to_string_pretty(node).map_err(|e| e.to_string())?),
                );
            }
            if is_warning {
                failure.insert(
                    "message".to_owned(),
                    json!(format!("[warn] {}", js_string(message))),
                );
            } else {
                optional(&mut failure, "message", message);
            }
            failures.push(Value::Object(failure));
        }
    }
    let mut parts = Vec::new();
    if number(Some(num_errors)) > 0.0 {
        parts.push(format!("{} failed", js_string(Some(num_errors))));
    }
    if number(Some(num_passed)) > 0.0 {
        parts.push(format!("{} passed", js_string(Some(num_passed))));
    }
    if number(Some(num_warnings)) > 0.0 {
        parts.push(format!(
            "{} warning{}",
            js_string(Some(num_warnings)),
            if num_warnings.as_f64() == Some(1.0) {
                ""
            } else {
                "s"
            }
        ));
    }
    if number(Some(num_skipped)) > 0.0 {
        parts.push(format!("{} skipped", js_string(Some(num_skipped))));
    }
    Ok(result(
        "dbt",
        if number(Some(num_errors)) > 0.0 {
            "fail"
        } else {
            "pass"
        },
        format!("{} in {}s", parts.join(", "), fixed_two(elapsed)),
        failures,
        ctx,
    ))
}
