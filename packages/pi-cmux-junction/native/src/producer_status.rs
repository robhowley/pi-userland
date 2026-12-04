//! Process-local producer output. No persisted ownership or prior-process cleanup.
use crate::{commands::CommandResult, compat::sha256};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    ops::Bound::{Excluded, Unbounded},
};

pub fn status_key(source: &str, producer: &str, item: &str) -> String {
    let tuple = json!(["pi-junction-producer-v1", source, producer, item]);
    format!("pi-junction-producer-v1-{}", sha256(tuple.to_string()))
}

// cmux CLI shell-quotes argv; its native tokenizer still interprets backslashes
// inside either quote kind. Double them once at this output boundary.
fn native_argument(text: &str) -> String {
    text.replace('\\', "\\\\")
}

pub fn status_args(target: &Value, key: &str, entry: Option<&Value>) -> Vec<String> {
    let mut args = vec![
        "--socket".into(),
        target["socketPath"].as_str().unwrap_or_default().into(),
        if entry.is_some() {
            "set-status"
        } else {
            "clear-status"
        }
        .into(),
        key.into(),
    ];
    if let Some(entry) = entry {
        args.push(native_argument(entry["value"].as_str().unwrap()));
    }
    args.extend([
        "--workspace".into(),
        target["workspaceId"].as_str().unwrap_or_default().into(),
    ]);
    if let Some(entry) = entry {
        args.extend([
            "--priority".into(),
            entry["priority"].as_i64().unwrap_or(0).to_string(),
            "--format".into(),
            entry["format"].as_str().unwrap_or("plain").into(),
        ]);
        for field in ["icon", "color", "url"] {
            if let Some(value) = entry[field].as_str() {
                if value.starts_with("--") {
                    args.push(format!("--{field}={}", native_argument(value)));
                } else {
                    args.extend([format!("--{field}"), native_argument(value)]);
                }
            }
        }
    }
    args
}

#[derive(Default)]
struct Entry {
    desired: Option<Value>,
    acknowledged: Option<Value>,
    possibly_set: bool,
    failures: u32,
    retry_at: f64,
}
impl Entry {
    fn dirty(&self) -> bool {
        match &self.desired {
            Some(text) => self.acknowledged.as_ref() != Some(text),
            None => self.possibly_set,
        }
    }
}

struct Attempt {
    key: String,
    text: Option<Value>,
}

#[derive(Default)]
pub struct ProducerStatus {
    entries: BTreeMap<String, Entry>,
    attempted: Option<Attempt>,
    cursor: String,
}

impl ProducerStatus {
    pub fn reconcile(&mut self, blocks: &Value, now: f64) {
        let mut desired = BTreeMap::new();
        for block in blocks.as_array().into_iter().flatten() {
            for item in block["statuses"].as_array().into_iter().flatten() {
                let key = status_key(
                    block["sourceId"].as_str().unwrap(),
                    block["producer"].as_str().unwrap(),
                    item["key"].as_str().unwrap(),
                );
                let mut entry = item.clone();
                let object = entry.as_object_mut().unwrap();
                object.entry("priority").or_insert(json!(0));
                object.entry("format").or_insert(json!("plain"));
                desired.insert(key, entry);
            }
        }
        for key in desired.keys() {
            self.entries.entry(key.clone()).or_default();
        }
        for (key, entry) in &mut self.entries {
            let text = desired.remove(key);
            if entry.desired != text {
                entry.desired = text;
                entry.failures = 0;
                entry.retry_at = now;
            }
        }
        self.prune();
    }

    fn prune(&mut self) {
        self.entries.retain(|key, entry| {
            entry.desired.is_some()
                || entry.possibly_set
                || self.attempted.as_ref().is_some_and(|a| a.key == *key)
        });
    }

    pub fn next_deadline(&self) -> Option<f64> {
        if self.attempted.is_some() {
            return None;
        }
        self.entries
            .values()
            .filter(|entry| entry.dirty())
            .map(|entry| entry.retry_at)
            .reduce(f64::min)
    }

    pub fn next_command(&mut self, target: &Value, now: f64) -> Option<Vec<String>> {
        if self.attempted.is_some() {
            return None;
        }
        // Round-robin over due keys, including keys whose writes keep failing.
        let key = self
            .entries
            .range((Excluded(self.cursor.clone()), Unbounded))
            .chain(self.entries.range(..=self.cursor.clone()))
            .find(|(_, entry)| entry.dirty() && entry.retry_at <= now)
            .map(|(key, _)| key.clone())?;
        self.cursor = key.clone();
        let entry = self.entries.get_mut(&key).unwrap();
        let text = entry.desired.clone();
        // Even a failed/timed-out set might have reached cmux. Its key must be
        // cleared later, and any previously acknowledged text is now uncertain.
        entry.possibly_set |= text.is_some();
        entry.acknowledged = None;
        let args = status_args(target, &key, text.as_ref());
        self.attempted = Some(Attempt { key, text });
        Some(args)
    }

    pub fn completed(&mut self, result: &CommandResult, now: f64) {
        let Some(attempt) = self.attempted.take() else {
            return;
        };
        let entry = self.entries.get_mut(&attempt.key).expect("tracked attempt");
        let ok = result.ok
            && std::str::from_utf8(&result.stdout).is_ok_and(|stdout| stdout.trim() == "OK");
        if ok {
            entry.acknowledged = attempt.text.clone();
            entry.possibly_set = attempt.text.is_some();
        }
        if ok || entry.desired != attempt.text {
            entry.failures = 0;
            entry.retry_at = now;
        } else {
            let delay = match entry.failures {
                0 => 500.0,
                1 => 1_000.0,
                2 => 2_000.0,
                _ => 5_000.0,
            };
            entry.failures = entry.failures.saturating_add(1);
            entry.retry_at = now + delay;
        }
        self.prune();
    }

    pub fn is_quiescent(&self) -> bool {
        self.attempted.is_none() && self.entries.is_empty()
    }

    /// Only this process's attempted sets, never enumerated cmux or disk keys.
    pub fn cleanup_commands(&self, target: &Value) -> Vec<Vec<String>> {
        self.entries
            .iter()
            .filter(|(_, entry)| entry.possibly_set)
            .map(|(key, _)| status_args(target, key, None))
            .collect()
    }
}
